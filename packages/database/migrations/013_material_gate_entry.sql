-- ============================================================================
-- 013 — Material gate entry, and the duplicate-role clean-up
-- ============================================================================
-- 1. Roles. Gate operator had exactly the Security guard's permissions: its holders become security
--    guards and the role is retired (kept for history, no longer assignable).
--
-- 2. Material gate entry (inward and outward goods at the gate):
--    * material_checklist_versions — the gate checklist, written by administrators. Every edit is a new
--      version (append-only), so an entry always shows the exact checklist it was checked against.
--    * material_seals — the company seal and the security department seal printed on the soft copy.
--      Append-only: replacing a seal adds a version, the old one stays for old documents.
--    * material_expected_deliveries — deliveries announced by stores before the truck arrives, so the
--      guard picks the truck instead of typing.
--    * material_gate_entries — one row per decision (APPROVED / REJECTED / WAITLIST). Append-only and
--      chained: each row carries the SHA-256 of the previous row of the tenant (prev_hash) and its own
--      record_hash, plus an Ed25519 signature made by the server. Removing or altering any row breaks
--      the chain; a waitlisted entry is decided by a NEW row that names it (supersedes_entry_id).
--    * material_entry_documents — the stamped PDF exactly as issued, with its SHA-256, so a copy can be
--      checked byte for byte.
--    * material_entry_returns — returnable material coming back (append-only).
--    * material_verify_lookup() — the only path for the public verification page: it needs the random
--      verification code printed on the document and returns no more than the record's identifiers.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Retire GATE_OPERATOR
-- ----------------------------------------------------------------------------
INSERT INTO user_roles (user_id, role_id, tenant_id, assigned_at)
SELECT ur.user_id, g.role_id, ur.tenant_id, ur.assigned_at
  FROM user_roles ur
  JOIN roles o ON o.role_id = ur.role_id AND o.code = 'GATE_OPERATOR'
  JOIN roles g ON g.tenant_id = o.tenant_id AND g.code = 'SECURITY_GUARD'
ON CONFLICT DO NOTHING;

DELETE FROM user_roles ur USING roles o WHERE o.role_id = ur.role_id AND o.code = 'GATE_OPERATOR';

UPDATE roles SET status = 'RETIRED', description = 'Retired: merged into Security Guard', updated_at = now()
 WHERE code = 'GATE_OPERATOR';

UPDATE roles SET description = 'Workforce records (approvals are the HR manager''s)' WHERE code = 'HR' AND is_system;
UPDATE roles SET description = 'Read-only access to legal documents' WHERE code = 'LEGAL_USER' AND is_system;

-- New tenants get the catalog without the retired role.
CREATE OR REPLACE FUNCTION seed_tenant_roles(p_tenant_id UUID)
RETURNS VOID
LANGUAGE sql
AS $$
    INSERT INTO roles (tenant_id, code, name, description, is_system)
    SELECT p_tenant_id, c.code, c.name, c.description, TRUE
      FROM (VALUES
        ('SUPER_ADMIN',           'Super Administrator',            'Full administration of the tenant'),
        ('ORGANIZATION_ADMIN',    'Organization Administrator',     'Tenant-wide administration across all sites'),
        ('IT_ADMIN',              'IT Administrator',               'Integrations, devices and technical configuration'),
        ('SITE_ADMIN',            'Site Administrator',             'Administration of assigned sites'),
        ('SECURITY_MANAGER',      'Security Manager',               'Security operations, approvals and gate oversight'),
        ('SERVICE_MANAGER',       'Service / Maintenance Manager',  'Plans, approves and accepts service and maintenance work'),
        ('EHS_MANAGER',           'EHS Manager',                    'Safety inductions, permits and prerequisite checks'),
        ('ESG_METHODOLOGY_ADMIN', 'ESG Methodology Administrator',  'Emission factors and calculation methodology'),
        ('ESG_MANAGER',           'ESG Manager',                    'GHG activity data and sustainability reporting'),
        ('HR_MANAGER',            'HR Manager',                     'Workforce records and approvals'),
        ('HR',                    'HR Officer',                     'Workforce records (approvals are the HR manager''s)'),
        ('LEGAL',                 'Legal Counsel',                  'Legal documents, agreements and holds'),
        ('LEGAL_USER',            'Legal User',                     'Read-only access to legal documents'),
        ('AUDITOR',               'Auditor',                        'Read-only access to records and audit trail'),
        ('MANAGEMENT',            'Management',                     'Read-only dashboards and reports'),
        ('SECURITY_GUARD',        'Security Guard',                 'Gate operations and arrival recording'),
        ('RECEPTIONIST',          'Receptionist',                   'Visitor reception and arrival recording'),
        ('HOST',                  'Host / Employee',                'Invites visitors and raises service requests')
      ) AS c(code, name, description)
    ON CONFLICT (tenant_id, code) DO NOTHING;
$$;

-- ----------------------------------------------------------------------------
-- 2. Checklist versions (administrators write, gate staff only answer)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS material_checklist_versions (
    checklist_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
    -- NULL: the organization's checklist; otherwise a site's own checklist (takes precedence there).
    site_id UUID REFERENCES sites(site_id) ON DELETE CASCADE,
    version INTEGER NOT NULL CHECK (version > 0),
    -- [{ "id": "seal", "text": "Truck seal intact", "required": true }]
    items JSONB NOT NULL CHECK (jsonb_typeof(items) = 'array'),
    change_note TEXT,
    created_by UUID NOT NULL REFERENCES users(user_id),
    created_by_name VARCHAR(255) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_material_checklist_scope_version
    ON material_checklist_versions (tenant_id, coalesce(site_id, '00000000-0000-0000-0000-000000000000'::uuid), version);

-- ----------------------------------------------------------------------------
-- 3. Seals (company and security department)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS material_seals (
    seal_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
    kind VARCHAR(16) NOT NULL CHECK (kind IN ('COMPANY', 'SECURITY')),
    version INTEGER NOT NULL CHECK (version > 0),
    -- Text drawn on the system seal when no image is uploaded (e.g. the company name).
    label VARCHAR(120) NOT NULL,
    mime_type VARCHAR(32) CHECK (mime_type IN ('image/png', 'image/jpeg')),
    image BYTEA,
    image_sha256 CHAR(64),
    created_by UUID NOT NULL REFERENCES users(user_id),
    created_by_name VARCHAR(255) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_material_seal_version UNIQUE (tenant_id, kind, version),
    CONSTRAINT ck_material_seal_image CHECK ((image IS NULL) = (mime_type IS NULL) AND (image IS NULL) = (image_sha256 IS NULL))
);

-- ----------------------------------------------------------------------------
-- 4. Expected deliveries (raised by stores / purchase before arrival)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS material_expected_deliveries (
    expected_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
    site_id UUID NOT NULL REFERENCES sites(site_id) ON DELETE CASCADE,
    reference_number VARCHAR(32) NOT NULL,
    direction VARCHAR(8) NOT NULL DEFAULT 'INWARD' CHECK (direction IN ('INWARD', 'OUTWARD')),
    po_id UUID REFERENCES purchase_orders(po_id) ON DELETE SET NULL,
    po_number VARCHAR(64),
    supplier_org_id UUID REFERENCES external_organizations(org_id) ON DELETE SET NULL,
    supplier_name VARCHAR(255) NOT NULL,
    invoice_number VARCHAR(64),
    expected_date DATE NOT NULL,
    vehicle_registration VARCHAR(32),
    items_description TEXT NOT NULL,
    is_returnable BOOLEAN NOT NULL DEFAULT FALSE,
    return_due_date DATE,
    notes TEXT,
    status VARCHAR(16) NOT NULL DEFAULT 'EXPECTED' CHECK (status IN ('EXPECTED', 'ARRIVED', 'CANCELLED')),
    created_by UUID NOT NULL REFERENCES users(user_id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_material_expected_ref UNIQUE (tenant_id, reference_number)
);
CREATE INDEX IF NOT EXISTS idx_material_expected_day ON material_expected_deliveries (tenant_id, site_id, expected_date, status);

-- ----------------------------------------------------------------------------
-- 5. Gate entries (append-only, hash-chained, signed)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS material_gate_entries (
    entry_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
    site_id UUID NOT NULL REFERENCES sites(site_id),
    gate_id UUID REFERENCES gates(gate_id),
    reference_number VARCHAR(32) NOT NULL,
    -- Position in the tenant's chain (1, 2, 3 ...), and the links.
    chain_seq BIGINT NOT NULL,
    prev_hash CHAR(64) NOT NULL,
    record_hash CHAR(64) NOT NULL,
    signature TEXT NOT NULL,
    signing_key_id VARCHAR(32) NOT NULL,
    verification_code VARCHAR(32) NOT NULL,
    -- A waitlisted entry is decided by a later row pointing at it; the first row of a delivery has NULL.
    supersedes_entry_id UUID REFERENCES material_gate_entries(entry_id),
    expected_id UUID REFERENCES material_expected_deliveries(expected_id),
    direction VARCHAR(8) NOT NULL CHECK (direction IN ('INWARD', 'OUTWARD')),
    decision VARCHAR(16) NOT NULL CHECK (decision IN ('APPROVED', 'REJECTED', 'WAITLIST')),
    reason TEXT,
    -- The canonical content that was hashed and signed (supplier, PO, invoice, vehicle, checklist answers,
    -- PO check results, names). Columns above duplicate what lists and filters need.
    payload JSONB NOT NULL,
    po_number VARCHAR(64),
    invoice_number VARCHAR(64),
    supplier_name VARCHAR(255) NOT NULL,
    vehicle_registration VARCHAR(32),
    is_returnable BOOLEAN NOT NULL DEFAULT FALSE,
    return_due_date DATE,
    has_photo BOOLEAN NOT NULL DEFAULT FALSE,
    decided_by UUID NOT NULL REFERENCES users(user_id),
    decided_by_name VARCHAR(255) NOT NULL,
    decided_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_material_entry_chain UNIQUE (tenant_id, chain_seq),
    CONSTRAINT uq_material_entry_code UNIQUE (verification_code),
    CONSTRAINT ck_material_entry_reason CHECK (decision = 'APPROVED' OR length(trim(coalesce(reason, ''))) >= 3)
);
CREATE INDEX IF NOT EXISTS idx_material_entries_site_time ON material_gate_entries (tenant_id, site_id, decided_at DESC);
CREATE INDEX IF NOT EXISTS idx_material_entries_ref ON material_gate_entries (tenant_id, reference_number);
CREATE INDEX IF NOT EXISTS idx_material_entries_invoice ON material_gate_entries (tenant_id, lower(invoice_number)) WHERE invoice_number IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_material_entries_po ON material_gate_entries (tenant_id, lower(po_number)) WHERE po_number IS NOT NULL;
-- One decision may supersede a waitlisted row at most once (no double decisions under concurrency).
CREATE UNIQUE INDEX IF NOT EXISTS uq_material_entry_supersedes ON material_gate_entries (supersedes_entry_id) WHERE supersedes_entry_id IS NOT NULL;

-- Load photo (optional evidence), kept apart from the entry so lists stay light.
CREATE TABLE IF NOT EXISTS material_entry_photos (
    entry_id UUID PRIMARY KEY REFERENCES material_gate_entries(entry_id),
    tenant_id UUID NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
    mime_type VARCHAR(32) NOT NULL CHECK (mime_type IN ('image/png', 'image/jpeg')),
    image BYTEA NOT NULL,
    image_sha256 CHAR(64) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- The stamped soft copy exactly as issued.
CREATE TABLE IF NOT EXISTS material_entry_documents (
    entry_id UUID PRIMARY KEY REFERENCES material_gate_entries(entry_id),
    tenant_id UUID NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
    pdf BYTEA NOT NULL,
    pdf_sha256 CHAR(64) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_material_documents_hash ON material_entry_documents (pdf_sha256);

-- ----------------------------------------------------------------------------
-- 6. Returnable material coming back
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS material_entry_returns (
    return_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
    entry_id UUID NOT NULL REFERENCES material_gate_entries(entry_id),
    returned_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    recorded_by UUID NOT NULL REFERENCES users(user_id),
    recorded_by_name VARCHAR(255) NOT NULL,
    note TEXT,
    CONSTRAINT uq_material_entry_return UNIQUE (entry_id)
);

-- ----------------------------------------------------------------------------
-- 7. Row-level security, append-only guards and grants
-- ----------------------------------------------------------------------------
SELECT apply_tenant_rls(t::regclass) FROM unnest(ARRAY[
    'material_checklist_versions', 'material_seals', 'material_expected_deliveries', 'material_gate_entries',
    'material_entry_photos', 'material_entry_documents', 'material_entry_returns'
]) AS t;

SELECT make_append_only(t::regclass) FROM unnest(ARRAY[
    'material_checklist_versions', 'material_seals', 'material_gate_entries', 'material_entry_photos',
    'material_entry_documents', 'material_entry_returns'
]) AS t;

-- Public verification: a valid code (printed on the document) yields the tenant and entry to show, nothing
-- else. SECURITY DEFINER so it can find the row without a tenant context; it reads one indexed row.
CREATE OR REPLACE FUNCTION material_verify_lookup(p_code TEXT)
RETURNS TABLE (tenant_id UUID, entry_id UUID)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
    SELECT e.tenant_id, e.entry_id FROM material_gate_entries e WHERE e.verification_code = upper(p_code) LIMIT 1;
$$;

-- A document file checked by its fingerprint: which entry (if any) issued exactly these bytes.
CREATE OR REPLACE FUNCTION material_document_lookup(p_sha256 TEXT)
RETURNS TABLE (tenant_id UUID, entry_id UUID)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
    SELECT d.tenant_id, d.entry_id FROM material_entry_documents d WHERE d.pdf_sha256 = lower(p_sha256) LIMIT 1;
$$;

REVOKE ALL ON FUNCTION material_verify_lookup(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION material_document_lookup(TEXT) FROM PUBLIC;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vms_app') THEN
        GRANT SELECT, INSERT ON material_checklist_versions, material_seals, material_gate_entries,
            material_entry_photos, material_entry_documents, material_entry_returns TO vms_app;
        REVOKE UPDATE, DELETE, TRUNCATE ON material_checklist_versions, material_seals, material_gate_entries,
            material_entry_photos, material_entry_documents, material_entry_returns FROM vms_app;
        GRANT SELECT, INSERT, UPDATE ON material_expected_deliveries TO vms_app;
        REVOKE DELETE, TRUNCATE ON material_expected_deliveries FROM vms_app;
        GRANT EXECUTE ON FUNCTION material_verify_lookup(TEXT), material_document_lookup(TEXT) TO vms_app;
    END IF;
END $$;
