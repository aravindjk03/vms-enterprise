-- Customer visits go live: participants were the one customer table without a tenant column,
-- so any query that forgot to join the visit could read another tenant's participants.
ALTER TABLE customer_visit_participants ADD COLUMN IF NOT EXISTS tenant_id UUID REFERENCES tenants(tenant_id) ON DELETE CASCADE;
UPDATE customer_visit_participants p SET tenant_id = v.tenant_id
  FROM customer_visit_transactions v WHERE v.transaction_id = p.customer_visit_id AND p.tenant_id IS NULL;
ALTER TABLE customer_visit_participants ALTER COLUMN tenant_id SET NOT NULL;
SELECT apply_tenant_rls('customer_visit_participants'::regclass);

CREATE INDEX IF NOT EXISTS idx_customer_visit_schedule ON customer_visit_transactions (tenant_id, site_id, scheduled_start);
CREATE INDEX IF NOT EXISTS idx_customer_visit_participants_visit ON customer_visit_participants (customer_visit_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_customer_visit_reference ON customer_visit_transactions (tenant_id, reference_number);
