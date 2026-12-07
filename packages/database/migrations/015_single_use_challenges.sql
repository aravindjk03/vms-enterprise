-- ============================================================================
-- 015 — Single-use sign-in challenges
-- ============================================================================
-- Passkey and single sign-on challenges are signed tokens (no server session). This table makes
-- each one usable once: the API records a hash of the challenge when it is used, and a second use
-- of the same challenge is refused. Rows are pruned once they could no longer be valid.
-- Not tenant data (the challenge is used before anyone is signed in), so it is reached only
-- through the function below; vms_app has no direct access to the table.

CREATE TABLE IF NOT EXISTS auth_used_challenges (
    challenge_hash CHAR(64) PRIMARY KEY,
    expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_used_challenges_expiry ON auth_used_challenges (expires_at);
REVOKE ALL ON auth_used_challenges FROM PUBLIC;

-- Returns TRUE the first time a challenge is used, FALSE afterwards.
CREATE OR REPLACE FUNCTION auth_consume_challenge(p_hash TEXT, p_expires_at TIMESTAMPTZ)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    inserted INTEGER;
BEGIN
    IF p_hash IS NULL OR length(p_hash) <> 64 OR p_expires_at IS NULL OR p_expires_at > now() + interval '1 hour' THEN
        RETURN FALSE;
    END IF;
    DELETE FROM auth_used_challenges WHERE expires_at < now() - interval '5 minutes';
    INSERT INTO auth_used_challenges (challenge_hash, expires_at) VALUES (p_hash, p_expires_at)
        ON CONFLICT (challenge_hash) DO NOTHING;
    GET DIAGNOSTICS inserted = ROW_COUNT;
    RETURN inserted = 1;
END;
$$;

REVOKE ALL ON FUNCTION auth_consume_challenge(TEXT, TIMESTAMPTZ) FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vms_app') THEN
        GRANT EXECUTE ON FUNCTION auth_consume_challenge(TEXT, TIMESTAMPTZ) TO vms_app;
    END IF;
END
$$;
