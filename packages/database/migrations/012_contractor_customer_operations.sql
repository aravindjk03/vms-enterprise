-- ============================================================================
-- 012 — Live contractor and customer operations
-- ============================================================================
-- Supports the contractor (companies, contracts, workers, work orders, assignments, gate attendance)
-- and customer (accounts, representatives) APIs:
--   * who created / decided a contractor work order (segregation of duties needs the creator);
--   * a worker can be on site at most once at a time, and assigned to a work order at most once
--     while that assignment is active — enforced by the database, so concurrent gate scans cannot
--     double-count headcount;
--   * representatives keep their own business contact details;
--   * indexes for the list screens and the on-site / ESG read models.
-- ============================================================================

ALTER TABLE contractor_work_orders ADD COLUMN IF NOT EXISTS created_by UUID REFERENCES users(user_id);
ALTER TABLE contractor_work_orders ADD COLUMN IF NOT EXISTS updated_by UUID REFERENCES users(user_id);
ALTER TABLE contractor_work_orders ADD COLUMN IF NOT EXISTS decided_by UUID REFERENCES users(user_id);
ALTER TABLE contractor_work_orders ADD COLUMN IF NOT EXISTS decided_at TIMESTAMPTZ;
ALTER TABLE contractor_work_orders ADD COLUMN IF NOT EXISTS decision_reason TEXT;
ALTER TABLE contractor_work_orders ADD COLUMN IF NOT EXISTS closed_at TIMESTAMPTZ;

ALTER TABLE contractor_companies ADD COLUMN IF NOT EXISTS status_reason TEXT;
ALTER TABLE contractor_workers ADD COLUMN IF NOT EXISTS status_reason TEXT;
ALTER TABLE contractor_assignments ADD COLUMN IF NOT EXISTS created_by UUID REFERENCES users(user_id);

ALTER TABLE customer_representatives ADD COLUMN IF NOT EXISTS contact_email VARCHAR(255);
ALTER TABLE customer_representatives ADD COLUMN IF NOT EXISTS contact_phone VARCHAR(64);
ALTER TABLE customer_accounts ADD COLUMN IF NOT EXISTS status_reason TEXT;

-- One open presence per worker (entry without exit).
CREATE UNIQUE INDEX IF NOT EXISTS uq_contractor_attendance_open
    ON contractor_attendance (tenant_id, contractor_worker_id) WHERE exit_time IS NULL;

-- One active assignment of a worker to a work order.
CREATE UNIQUE INDEX IF NOT EXISTS uq_contractor_assignment_active
    ON contractor_assignments (work_order_id, contractor_worker_id) WHERE status = 'ACTIVE';

-- A legal entity is registered as a contractor company once per tenant.
CREATE UNIQUE INDEX IF NOT EXISTS uq_contractor_company_org ON contractor_companies (tenant_id, external_org_id);

-- A legal entity is one customer account per tenant.
CREATE UNIQUE INDEX IF NOT EXISTS uq_customer_account_org ON customer_accounts (tenant_id, external_org_id);

CREATE INDEX IF NOT EXISTS idx_contractor_wo_site_status ON contractor_work_orders (tenant_id, site_id, status);
CREATE INDEX IF NOT EXISTS idx_contractor_workers_company ON contractor_workers (tenant_id, company_id);
CREATE INDEX IF NOT EXISTS idx_contractor_contracts_company ON contractor_contracts (tenant_id, company_id);
CREATE INDEX IF NOT EXISTS idx_contractor_attendance_day ON contractor_attendance (tenant_id, site_id, shift_date);
CREATE INDEX IF NOT EXISTS idx_contractor_assignments_wo ON contractor_assignments (tenant_id, work_order_id);
CREATE INDEX IF NOT EXISTS idx_customer_reps_account ON customer_representatives (tenant_id, customer_account_id);
CREATE INDEX IF NOT EXISTS idx_ext_org_tax ON external_organizations (tenant_id, tax_identifier) WHERE tax_identifier IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ghg_activities_date ON ghg_activities (tenant_id, activity_date DESC);
CREATE INDEX IF NOT EXISTS idx_visitor_tx_site_status ON visitor_transactions (tenant_id, site_id, status);
