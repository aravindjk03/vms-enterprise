-- Row-level security that lets PostgreSQL use the tenant indexes.
--
-- Migration 006 gave every tenant table two permissive policies: tenant_read (FOR SELECT, own tenant OR
-- tenant_id IS NULL, for shared reference rows) and tenant_write (FOR ALL, own tenant only). PostgreSQL ORs
-- permissive policies, so every read carried "tenant_id IS NULL OR tenant_id = <tenant>", and that OR stops the
-- planner from using indexes that start with tenant_id: the audit log, gate events and visit lists were read in
-- full and sorted on every page (about 50 ms per request with 300,000 audit rows, instead of 0.1 ms).
--
-- Where tenant_id is NOT NULL no row can match the IS NULL branch, so tenant_read adds nothing that
-- tenant_write does not already allow. It is dropped there; tables that can hold shared rows keep it.
-- Isolation is unchanged: reads and writes remain limited to the caller's tenant.

CREATE OR REPLACE FUNCTION apply_tenant_rls(p_table regclass)
RETURNS VOID
LANGUAGE plpgsql
AS $$
DECLARE
    shared_rows BOOLEAN;
BEGIN
    SELECT NOT a.attnotnull INTO shared_rows
      FROM pg_attribute a WHERE a.attrelid = p_table AND a.attname = 'tenant_id' AND NOT a.attisdropped;
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', p_table);
    EXECUTE format('DROP POLICY IF EXISTS tenant_read ON %s', p_table);
    EXECUTE format('DROP POLICY IF EXISTS tenant_write ON %s', p_table);
    IF shared_rows THEN
        EXECUTE format(
            'CREATE POLICY tenant_read ON %s FOR SELECT USING (tenant_id IS NULL OR tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::UUID)',
            p_table);
    END IF;
    EXECUTE format(
        'CREATE POLICY tenant_write ON %s FOR ALL USING (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::UUID) WITH CHECK (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::UUID)',
        p_table);
END;
$$;

DO $$
DECLARE
    t RECORD;
BEGIN
    FOR t IN
        SELECT p.schemaname, p.tablename
          FROM pg_policies p
          JOIN information_schema.columns c
            ON c.table_schema = p.schemaname AND c.table_name = p.tablename AND c.column_name = 'tenant_id'
         WHERE p.schemaname = 'public' AND p.policyname = 'tenant_read' AND c.is_nullable = 'NO'
           -- only where the strict tenant_write policy is there to keep reads working
           AND EXISTS (SELECT 1 FROM pg_policies w WHERE w.schemaname = p.schemaname AND w.tablename = p.tablename
                        AND w.policyname = 'tenant_write' AND w.cmd = 'ALL')
    LOOP
        EXECUTE format('DROP POLICY tenant_read ON %I.%I', t.schemaname, t.tablename);
    END LOOP;
END $$;

-- Newest-first lists across all of a tenant's sites (visits, gate activity) read the first page from an index
-- instead of sorting every row.
CREATE INDEX IF NOT EXISTS idx_visitor_tx_tenant_start ON visitor_transactions (tenant_id, scheduled_start DESC);
CREATE INDEX IF NOT EXISTS idx_gate_events_tenant_recent ON gate_events (tenant_id, event_timestamp DESC);
-- Dashboard counts by status (visitors on site, approvals waiting) without reading every visit.
CREATE INDEX IF NOT EXISTS idx_visitor_tx_tenant_status ON visitor_transactions (tenant_id, status, scheduled_start);
