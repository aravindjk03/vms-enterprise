-- ============================================================================
-- 016 — Document storage
-- ============================================================================
-- Files uploaded to the document repository are encrypted by the API (AES-256-GCM) before they are
-- stored. By default the ciphertext lives in document_blobs (one backup covers everything); with
-- DOCUMENT_STORAGE=filesystem it lives on disk and only the key (path) is recorded here.
--
--   * document_versions gains tenant_id and row-level security (it had neither).
--   * documents gains valid_until (insurance, certificates) and archive details.
--   * document_blobs holds encrypted file contents for the database backend.

ALTER TABLE document_versions ADD COLUMN IF NOT EXISTS tenant_id UUID REFERENCES tenants(tenant_id) ON DELETE CASCADE;
UPDATE document_versions v SET tenant_id = d.tenant_id FROM documents d WHERE d.id = v.document_id AND v.tenant_id IS NULL;
ALTER TABLE document_versions ALTER COLUMN tenant_id SET NOT NULL;
ALTER TABLE document_versions ADD COLUMN IF NOT EXISTS original_file_name VARCHAR(255);
ALTER TABLE document_versions ADD COLUMN IF NOT EXISTS file_mime_type VARCHAR(64);
ALTER TABLE document_versions ADD COLUMN IF NOT EXISTS created_by UUID REFERENCES users(user_id);
CREATE INDEX IF NOT EXISTS idx_document_versions_doc ON document_versions (tenant_id, document_id, version_number DESC);

ALTER TABLE documents ADD COLUMN IF NOT EXISTS valid_until DATE;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS current_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS archive_reason TEXT;
CREATE INDEX IF NOT EXISTS idx_documents_tenant_created ON documents (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_document_links_entity ON document_links (tenant_id, entity_type, entity_id);

CREATE TABLE IF NOT EXISTS document_blobs (
    storage_key VARCHAR(512) PRIMARY KEY,
    tenant_id UUID NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
    ciphertext BYTEA NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

SELECT apply_tenant_rls(t::regclass) FROM unnest(ARRAY['document_versions', 'document_blobs']) AS t;

-- Versions and stored files are never rewritten; archiving a document keeps every version.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vms_app') THEN
        REVOKE UPDATE, DELETE ON document_versions, document_blobs FROM vms_app;
        REVOKE DELETE ON documents FROM vms_app;
    END IF;
END
$$;
