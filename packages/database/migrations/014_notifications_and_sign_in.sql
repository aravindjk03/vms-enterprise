-- ============================================================================
-- 014: notification delivery (e-mail via SMTP, SMS via Twilio), password reset by e-mail,
--      passkeys (WebAuthn) and single sign-on (OpenID Connect).
--
--   * users.phone / notify_email / notify_sms — where and how a user wants to be told.
--   * notifications — one row per message to one recipient; delivered by the API's outbox worker
--     (event vms.notification.deliver.v1). notification_deliveries keeps every attempt.
--   * password_reset_tokens — single-use, 30-minute tokens; only the SHA-256 of the token is stored.
--   * user_passkeys — WebAuthn credentials (public keys only).
--   * tenant_sso_providers / user_identities — OpenID Connect providers per organization and the
--     external accounts linked to users. Client secrets are stored encrypted by the API.
--   * Pre-authentication lookups are narrow SECURITY DEFINER functions, as for password sign-in.
-- ============================================================================

ALTER TABLE users ADD COLUMN IF NOT EXISTS phone VARCHAR(32);
ALTER TABLE users ADD COLUMN IF NOT EXISTS notify_email BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS notify_sms BOOLEAN NOT NULL DEFAULT FALSE;

INSERT INTO notification_channels (code, name) VALUES ('EMAIL', 'E-mail'), ('SMS', 'SMS text message')
ON CONFLICT (code) DO NOTHING;

-- ----------------------------------------------------------------------------
-- Messages and delivery attempts
-- ----------------------------------------------------------------------------
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS kind VARCHAR(64);
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS related_type VARCHAR(64);
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS related_id VARCHAR(64);
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS last_error TEXT;
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS provider_message_id VARCHAR(128);
-- Message bodies can hold a one-time link (password reset): redacted once sent.
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS sensitive BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS idx_notifications_tenant_created ON notifications (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_recipient ON notifications (tenant_id, recipient_user_id, created_at DESC);

ALTER TABLE notification_deliveries ADD COLUMN IF NOT EXISTS tenant_id UUID REFERENCES tenants(tenant_id) ON DELETE CASCADE;
UPDATE notification_deliveries d SET tenant_id = n.tenant_id FROM notifications n WHERE n.notification_id = d.notification_id AND d.tenant_id IS NULL;
ALTER TABLE notification_deliveries ALTER COLUMN tenant_id SET NOT NULL;

-- ----------------------------------------------------------------------------
-- Password reset by e-mail
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS password_reset_tokens (
    token_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    token_hash CHAR(64) NOT NULL UNIQUE,
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ,
    requested_ip VARCHAR(64),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
ALTER TABLE user_password_history DROP CONSTRAINT IF EXISTS ck_password_history_reason;
ALTER TABLE user_password_history ADD CONSTRAINT ck_password_history_reason
    CHECK (reason IN ('INITIAL', 'ADMIN_RESET', 'SELF_CHANGE', 'BOOTSTRAP', 'EMAIL_RESET'));

CREATE INDEX IF NOT EXISTS idx_password_reset_user ON password_reset_tokens (tenant_id, user_id, created_at DESC);

-- Finds the account a reset is asked for, by username or e-mail, before any tenant context exists.
CREATE OR REPLACE FUNCTION auth_lookup_reset_target(p_tenant_code TEXT, p_identifier TEXT)
RETURNS TABLE (user_id UUID, tenant_id UUID, username TEXT, full_name TEXT, email TEXT, usable BOOLEAN)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT u.user_id, u.tenant_id, u.username::TEXT, u.full_name::TEXT, u.email::TEXT,
           (u.is_active AND u.status = 'ACTIVE')
    FROM tenants t
    JOIN users u ON u.tenant_id = t.tenant_id
    WHERE t.code = p_tenant_code
      AND t.status = 'ACTIVE'
      AND (u.username = p_identifier::citext OR u.email = p_identifier::citext)
    LIMIT 1;
$$;

-- Resolves a reset token (by its hash only) to its tenant, so the rest runs under RLS.
CREATE OR REPLACE FUNCTION auth_lookup_reset_token(p_token_hash TEXT)
RETURNS TABLE (token_id UUID, tenant_id UUID, user_id UUID, expires_at TIMESTAMPTZ, used_at TIMESTAMPTZ)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT token_id, tenant_id, user_id, expires_at, used_at FROM password_reset_tokens WHERE token_hash = p_token_hash LIMIT 1;
$$;

-- ----------------------------------------------------------------------------
-- Passkeys (WebAuthn)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS user_passkeys (
    passkey_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    credential_id TEXT NOT NULL UNIQUE,           -- base64url
    public_key BYTEA NOT NULL,                    -- COSE public key
    sign_count BIGINT NOT NULL DEFAULT 0,
    transports TEXT[] NOT NULL DEFAULT '{}',
    device_type VARCHAR(32),
    backed_up BOOLEAN NOT NULL DEFAULT FALSE,
    name VARCHAR(100) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_used_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_user_passkeys_user ON user_passkeys (tenant_id, user_id);

-- Resolves a passkey (by credential id) to its user and tenant at sign-in.
CREATE OR REPLACE FUNCTION auth_lookup_passkey(p_credential_id TEXT)
RETURNS TABLE (passkey_id UUID, tenant_id UUID, user_id UUID, tenant_code TEXT, usable BOOLEAN, locked_until TIMESTAMPTZ)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT p.passkey_id, p.tenant_id, p.user_id, t.code::TEXT,
           (u.is_active AND u.status = 'ACTIVE' AND t.status = 'ACTIVE'), c.locked_until
    FROM user_passkeys p
    JOIN users u ON u.user_id = p.user_id
    JOIN tenants t ON t.tenant_id = p.tenant_id
    LEFT JOIN user_credentials c ON c.user_id = p.user_id
    WHERE p.credential_id = p_credential_id
    LIMIT 1;
$$;

-- ----------------------------------------------------------------------------
-- Single sign-on (OpenID Connect)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tenant_sso_providers (
    provider_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
    name VARCHAR(100) NOT NULL,                   -- shown on the sign-in button: "Sign in with <name>"
    issuer_url TEXT NOT NULL,
    client_id TEXT NOT NULL,
    client_secret_encrypted TEXT,
    scopes TEXT NOT NULL DEFAULT 'openid email profile',
    -- Only accounts whose verified e-mail ends in one of these domains may sign in (empty: any).
    allowed_domains TEXT[] NOT NULL DEFAULT '{}',
    -- Link to an existing user with the same e-mail on first sign-in. Never creates users.
    link_by_email BOOLEAN NOT NULL DEFAULT TRUE,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    created_by UUID REFERENCES users(user_id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_sso_provider_name UNIQUE (tenant_id, name)
);

CREATE TABLE IF NOT EXISTS user_identities (
    identity_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    provider_id UUID NOT NULL REFERENCES tenant_sso_providers(provider_id) ON DELETE CASCADE,
    subject TEXT NOT NULL,
    email TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_login_at TIMESTAMPTZ,
    CONSTRAINT uq_identity_subject UNIQUE (provider_id, subject)
);
CREATE INDEX IF NOT EXISTS idx_user_identities_user ON user_identities (tenant_id, user_id);

-- The sign-in page lists an organization's enabled providers (no secrets).
CREATE OR REPLACE FUNCTION auth_list_sso_providers(p_tenant_code TEXT)
RETURNS TABLE (provider_id UUID, name TEXT)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT p.provider_id, p.name::TEXT
    FROM tenants t JOIN tenant_sso_providers p ON p.tenant_id = t.tenant_id
    WHERE t.code = p_tenant_code AND t.status = 'ACTIVE' AND p.enabled
    ORDER BY p.name;
$$;

-- Resolves a provider to its tenant before sign-in (the API then reads it under RLS).
CREATE OR REPLACE FUNCTION auth_lookup_sso_provider(p_provider_id UUID)
RETURNS TABLE (provider_id UUID, tenant_id UUID, tenant_code TEXT)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT p.provider_id, p.tenant_id, t.code::TEXT
    FROM tenant_sso_providers p JOIN tenants t ON t.tenant_id = p.tenant_id
    WHERE p.provider_id = p_provider_id AND p.enabled AND t.status = 'ACTIVE';
$$;

SELECT apply_tenant_rls(t::regclass) FROM unnest(ARRAY[
    'notifications', 'notification_deliveries', 'password_reset_tokens', 'user_passkeys',
    'tenant_sso_providers', 'user_identities'
]) AS t;

SELECT make_append_only('notification_deliveries'::regclass);

-- SECURITY DEFINER functions are executable by PUBLIC unless revoked; only the API role may call them.
-- (Also closes this for the material verification lookups added in 013.)
REVOKE ALL ON FUNCTION auth_lookup_reset_target(TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_lookup_reset_token(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_lookup_passkey(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_list_sso_providers(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_lookup_sso_provider(UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION material_verify_lookup(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION material_document_lookup(TEXT) FROM PUBLIC;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vms_app') THEN
        REVOKE UPDATE, DELETE ON notification_deliveries FROM vms_app;
        GRANT EXECUTE ON FUNCTION auth_lookup_reset_target(TEXT, TEXT), auth_lookup_reset_token(TEXT),
            auth_lookup_passkey(TEXT), auth_list_sso_providers(TEXT), auth_lookup_sso_provider(UUID) TO vms_app;
    END IF;
END
$$;
