-- ============================================================================
-- 017 — Gate barrier relay
-- ============================================================================
-- Each gate can have a barrier controller reached over HTTP(S). The API sends signed commands
-- (HMAC-SHA256 with a per-device secret, timestamped, short expiry) and records every one.
--   * gate_devices gains the controller address, encrypted secret and behaviour settings.
--   * gate_commands is the log of every command sent (who, why, result). Rows are only ever
--     created and then completed; source_event_id makes automatic opens happen once even when
--     several API instances are running.
--   * A trigger announces granted gate events (pg_notify after commit) so the API can open the
--     barrier straight after a check-in, whichever screen recorded it.

ALTER TABLE gate_devices ADD COLUMN IF NOT EXISTS name VARCHAR(100);
ALTER TABLE gate_devices ADD COLUMN IF NOT EXISTS endpoint_url TEXT;
ALTER TABLE gate_devices ADD COLUMN IF NOT EXISTS secret_encrypted TEXT;
ALTER TABLE gate_devices ADD COLUMN IF NOT EXISTS auto_open_on_entry BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE gate_devices ADD COLUMN IF NOT EXISTS auto_open_on_exit BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE gate_devices ADD COLUMN IF NOT EXISTS timeout_ms INTEGER NOT NULL DEFAULT 3000 CHECK (timeout_ms BETWEEN 500 AND 15000);
ALTER TABLE gate_devices ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ;
ALTER TABLE gate_devices ADD COLUMN IF NOT EXISTS last_status VARCHAR(32);
ALTER TABLE gate_devices ADD COLUMN IF NOT EXISTS last_error TEXT;
ALTER TABLE gate_devices ADD COLUMN IF NOT EXISTS created_by UUID REFERENCES users(user_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_gate_devices_code ON gate_devices (tenant_id, device_code);
-- One active barrier controller per gate keeps "open this gate" unambiguous.
CREATE UNIQUE INDEX IF NOT EXISTS uq_gate_devices_active_gate ON gate_devices (gate_id) WHERE is_active;

CREATE TABLE IF NOT EXISTS gate_commands (
    command_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
    gate_id UUID NOT NULL REFERENCES gates(gate_id),
    device_id UUID NOT NULL REFERENCES gate_devices(device_id),
    action VARCHAR(16) NOT NULL CHECK (action IN ('OPEN', 'PING')),
    direction VARCHAR(8) CHECK (direction IN ('ENTRY', 'EXIT')),
    trigger VARCHAR(16) NOT NULL CHECK (trigger IN ('MANUAL', 'AUTOMATIC', 'TEST')),
    reason TEXT,
    source_domain VARCHAR(32),
    source_transaction_id VARCHAR(64),
    source_event_id UUID UNIQUE,
    requested_by UUID REFERENCES users(user_id),
    requested_by_name VARCHAR(255),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at TIMESTAMPTZ NOT NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'SENDING' CHECK (status IN ('SENDING', 'DONE', 'FAILED', 'EXPIRED')),
    response_code INTEGER,
    error TEXT,
    duration_ms INTEGER,
    completed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_gate_commands_gate ON gate_commands (tenant_id, gate_id, created_at DESC);

SELECT apply_tenant_rls('gate_commands'::regclass);

CREATE OR REPLACE FUNCTION notify_gate_event_granted() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF NEW.result = 'GRANTED' AND NEW.gate_id IS NOT NULL THEN
        PERFORM pg_notify('vms_gate_granted', json_build_object('t', NEW.tenant_id, 'e', NEW.event_id)::text);
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_gate_event_granted ON gate_events;
CREATE TRIGGER trg_gate_event_granted AFTER INSERT ON gate_events FOR EACH ROW EXECUTE FUNCTION notify_gate_event_granted();

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vms_app') THEN
        REVOKE DELETE ON gate_commands FROM vms_app;
    END IF;
END
$$;
