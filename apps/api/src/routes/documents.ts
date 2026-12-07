/**
 * Document repository: upload, version, verify, link and download compliance documents (IDs,
 * insurance, permits, NDAs, challans, invoices). Files are encrypted at rest (documents/storage.ts).
 *
 *   GET  /api/v1/document-types
 *   GET  /api/v1/documents                    — list/search (document.read)
 *   POST /api/v1/documents                    — upload (document.upload); JSON with base64 content
 *   GET  /api/v1/documents/:id                — details, versions, links, verifications
 *   GET  /api/v1/documents/:id/file?version=N — the file itself (audited)
 *   POST /api/v1/documents/:id/versions       — upload a replacement (document.upload)
 *   POST /api/v1/documents/:id/verify         — VERIFIED / REJECTED with notes (document.verify)
 *   POST /api/v1/documents/:id/links          — attach to a visitor, worker, vehicle, delivery... (document.upload)
 *   POST /api/v1/documents/:id/archive        — archive with a reason (document.delete); nothing is erased
 *
 * Sensitive types (government IDs) are visible only with document.read.sensitive.
 */
import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { RouteContext } from '../app.js';
import { writeAudit } from '../audit.js';
import { authorize, can, type AuthenticatedUser } from '../context.js';
import { isUuid, type Tx } from '../db.js';
import { HttpError, notFound } from '../errors.js';
import { cleanFileName, DocumentStore, MAX_DOCUMENT_BYTES, sniffType } from '../documents/storage.js';

/** What a document can be attached to, and where to check that the record exists (under RLS). */
export const LINK_TARGETS: Record<string, { table: string; key: string; label: string }> = {
  PERSON: { table: 'persons', key: 'person_id', label: 'Person' },
  VISITOR_TRANSACTION: { table: 'visitor_transactions', key: 'transaction_id', label: 'Visit' },
  CONTRACTOR_COMPANY: { table: 'contractor_companies', key: 'company_id', label: 'Contractor company' },
  CONTRACTOR_WORKER: { table: 'contractor_workers', key: 'contractor_worker_id', label: 'Contractor worker' },
  VEHICLE: { table: 'vehicles', key: 'vehicle_id', label: 'Vehicle' },
  MATERIAL_ENTRY: { table: 'material_gate_entries', key: 'entry_id', label: 'Material delivery' },
  CUSTOMER_ACCOUNT: { table: 'customer_accounts', key: 'customer_account_id', label: 'Customer' },
  CUSTOMER_VISIT: { table: 'customer_visit_transactions', key: 'transaction_id', label: 'Customer visit' },
  SERVICE_REQUEST: { table: 'service_requests', key: 'request_id', label: 'Service request' },
};
const RELATIONSHIPS = ['GOVERNMENT_ID', 'VISIT_AUTHORIZATION', 'NDA', 'INSURANCE', 'SAFETY_CERTIFICATE', 'PERMIT', 'INVOICE', 'CHALLAN', 'PHOTO', 'OTHER'] as const;

const Uuid = z.string().refine(isUuid, 'Invalid id');
const Link = z.object({
  entityType: z.enum(Object.keys(LINK_TARGETS) as [string, ...string[]]),
  entityId: Uuid,
  relationship: z.enum(RELATIONSHIPS).default('OTHER'),
});
const FileBody = z.object({
  fileName: z.string().trim().min(1).max(255),
  contentBase64: z.string().min(16).max(Math.ceil((MAX_DOCUMENT_BYTES * 4) / 3) + 8),
});
const UploadBody = FileBody.extend({
  typeId: Uuid,
  title: z.string().trim().min(2).max(255),
  validUntil: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  links: z.array(Link).max(10).default([]),
});
const ListQuery = z.object({
  q: z.string().trim().max(100).optional(),
  typeId: Uuid.optional(),
  status: z.enum(['ACTIVE', 'ARCHIVED']).optional(),
  verification: z.enum(['PENDING', 'VERIFIED', 'REJECTED', 'NONE']).optional(),
  expiring: z.coerce.boolean().optional(),
  entityType: z.string().max(40).optional(),
  entityId: Uuid.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});
const VerifyBody = z.object({ status: z.enum(['VERIFIED', 'REJECTED']), notes: z.string().trim().max(2000).optional() });
const ArchiveBody = z.object({ reason: z.string().trim().min(3).max(500) });

const UPLOAD = { bodyLimit: Math.ceil((MAX_DOCUMENT_BYTES * 4) / 3) + 64 * 1024 };

export async function registerDocumentRoutes(app: FastifyInstance, ctx: RouteContext): Promise<void> {
  const store = new DocumentStore(ctx.config.jwtSecret);
  const sensitiveOk = (user: AuthenticatedUser) => can(user, 'DOCUMENT_READ_SENSITIVE');
  const readable = (user: AuthenticatedUser) => {
    if (!can(user, 'document.read') && !can(user, 'DOCUMENT_READ_STANDARD')) throw new HttpError(403, 'FORBIDDEN', 'You do not have permission to see documents.');
  };
  const audit = (tx: Tx, user: AuthenticatedUser, request: FastifyRequest, action: string, id: string, after?: Record<string, unknown>) =>
    writeAudit(tx, { tenantId: user.tenantId, actorId: user.userId, actorRole: user.role, action, entityType: 'DOCUMENT', entityId: id, requestId: request.id, after });

  const decode = (b64: string): Buffer => {
    const clean = b64.replace(/^data:[^;,]+;base64,/, '');
    if (!/^[A-Za-z0-9+/=\s]+$/.test(clean)) throw new HttpError(400, 'VALIDATION_ERROR', 'The file could not be read.');
    const buf = Buffer.from(clean, 'base64');
    if (!buf.length) throw new HttpError(400, 'VALIDATION_ERROR', 'The file is empty.');
    if (buf.length > MAX_DOCUMENT_BYTES) throw new HttpError(413, 'FILE_TOO_LARGE', 'Files can be up to 10 MB.');
    return buf;
  };
  const accept = (content: Buffer) => {
    const type = sniffType(content);
    if (!type) throw new HttpError(415, 'UNSUPPORTED_FILE', 'Upload a PDF, PNG, JPEG or WebP file.');
    return type;
  };

  /** Loads a document the user may see, or 404 (also for sensitive ones they may not see). */
  const loadDoc = async (tx: Tx, user: AuthenticatedUser, id: string, lock = false) => {
    if (!isUuid(id)) throw notFound('Document');
    const { rows } = await tx.query<{
      id: string; title: string; status: string; is_sensitive: boolean; current_version: number;
      file_storage_key: string; file_mime_type: string; original_file_name: string; type_name: string;
    }>(
      `SELECT d.id, d.title, d.status, t.is_sensitive, d.current_version, d.file_storage_key, d.file_mime_type, d.original_file_name, t.name AS type_name
         FROM documents d JOIN document_types t ON t.type_id = d.document_type_id WHERE d.id = $1 ${lock ? 'FOR UPDATE OF d' : ''}`,
      [id]
    );
    const d = rows[0];
    if (!d || (d.is_sensitive && !sensitiveOk(user))) throw notFound('Document');
    return d;
  };

  const assertTarget = async (tx: Tx, link: z.infer<typeof Link>) => {
    const t = LINK_TARGETS[link.entityType];
    const { rowCount } = await tx.query(`SELECT 1 FROM ${t.table} WHERE ${t.key} = $1`, [link.entityId]);
    if (!rowCount) throw new HttpError(400, 'VALIDATION_ERROR', `${t.label} not found.`);
  };
  const addLink = async (tx: Tx, user: AuthenticatedUser, docId: string, link: z.infer<typeof Link>) => {
    await assertTarget(tx, link);
    await tx.query(
      `INSERT INTO document_links (tenant_id, document_id, entity_type, entity_id, relationship_type, linked_by)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT ON CONSTRAINT uq_doc_link DO NOTHING`,
      [user.tenantId, docId, link.entityType, link.entityId, link.relationship, user.userId]
    );
  };

  app.get('/api/v1/document-types', async request =>
    ctx.asUser(request, async (tx, user) => {
      readable(user);
      const { rows } = await tx.query(
        `SELECT type_id AS id, code, name, is_sensitive AS "sensitive", retention_days AS "retentionDays"
           FROM document_types WHERE is_active AND ($1 OR NOT is_sensitive) ORDER BY name`,
        [sensitiveOk(user)]
      );
      return { items: rows, linkTargets: Object.entries(LINK_TARGETS).map(([code, t]) => ({ code, label: t.label })), relationships: RELATIONSHIPS };
    })
  );

  app.get('/api/v1/documents', async request =>
    ctx.asUser(request, async (tx, user) => {
      readable(user);
      const q = ListQuery.parse(request.query);
      const { rows } = await tx.query(
        `WITH last_check AS (
           SELECT DISTINCT ON (document_id) document_id, status, verified_at FROM document_verifications ORDER BY document_id, created_at DESC
         )
         SELECT d.id, d.reference_number AS "reference", d.title, t.name AS "typeName", t.code AS "typeCode", t.is_sensitive AS "sensitive",
                d.original_file_name AS "fileName", d.file_mime_type AS "mimeType", d.file_size_bytes::int AS "size", d.current_version AS "version",
                d.valid_until AS "validUntil", d.status, d.created_at AS "createdAt", u.full_name AS "uploadedBy",
                lc.status AS "verification", lc.verified_at AS "verifiedAt",
                (SELECT count(*)::int FROM document_links l WHERE l.document_id = d.id) AS "linkCount",
                count(*) OVER()::int AS total
           FROM documents d
           JOIN document_types t ON t.type_id = d.document_type_id
           LEFT JOIN users u ON u.user_id::text = d.created_by
           LEFT JOIN last_check lc ON lc.document_id = d.id
          WHERE ($1 OR NOT t.is_sensitive)
            AND ($2::text IS NULL OR d.title ILIKE '%' || $2 || '%' OR d.reference_number ILIKE '%' || $2 || '%' OR d.original_file_name ILIKE '%' || $2 || '%')
            AND ($3::uuid IS NULL OR d.document_type_id = $3)
            AND d.status = COALESCE($4, 'ACTIVE')
            AND ($5::text IS NULL OR ($5 = 'NONE' AND lc.status IS NULL) OR lc.status = $5)
            AND (NOT $6 OR (d.valid_until IS NOT NULL AND d.valid_until <= current_date + 30))
            AND ($7::text IS NULL OR EXISTS (SELECT 1 FROM document_links l WHERE l.document_id = d.id AND l.entity_type = $7 AND ($8::uuid IS NULL OR l.entity_id = $8)))
          ORDER BY d.created_at DESC LIMIT $9 OFFSET $10`,
        [sensitiveOk(user), q.q || null, q.typeId ?? null, q.status ?? null, q.verification ?? null, q.expiring === true, q.entityType ?? null, q.entityId ?? null, q.limit, q.offset]
      );
      return { total: (rows[0] as { total?: number } | undefined)?.total ?? 0, items: rows.map(({ total: _t, ...r }) => r) };
    })
  );

  app.post('/api/v1/documents', UPLOAD, async (request, reply) =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'document.upload');
      if (!ctx.rateLimiter.checkRateLimit(`doc-upload:${user.userId}`, 'DEFAULT').allowed) throw new HttpError(429, 'RATE_LIMITED', 'Too many uploads. Please wait a minute.');
      const body = UploadBody.parse(request.body);
      const type = (
        await tx.query<{ is_sensitive: boolean; name: string }>('SELECT is_sensitive, name FROM document_types WHERE type_id = $1 AND is_active', [body.typeId])
      ).rows[0];
      if (!type) throw new HttpError(400, 'VALIDATION_ERROR', 'Choose a document type.');
      if (type.is_sensitive && !sensitiveOk(user)) throw new HttpError(403, 'FORBIDDEN', 'You may not upload this type of document.');
      for (const l of body.links) await assertTarget(tx, l);
      const content = decode(body.contentBase64);
      const kind = accept(content);
      const fileName = cleanFileName(body.fileName, kind.ext);
      const stored = await store.put(tx, user.tenantId, content);
      const reference = `DOC-${new Date().getUTCFullYear()}-${randomBytes(5).toString('hex').toUpperCase()}`;
      const { rows } = await tx.query<{ id: string }>(
        `INSERT INTO documents (reference_number, tenant_id, document_type_id, title, file_storage_key, original_file_name, file_mime_type,
                                file_size_bytes, checksum_sha256, is_encrypted, created_by, valid_until)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, TRUE, $10, $11) RETURNING id`,
        [reference, user.tenantId, body.typeId, body.title, stored.storageKey, fileName, kind.mime, stored.size, stored.sha256, user.userId, body.validUntil ?? null]
      );
      const id = rows[0].id;
      await tx.query(
        `INSERT INTO document_versions (tenant_id, document_id, version_number, file_storage_key, file_size_bytes, checksum_sha256, original_file_name, file_mime_type, created_by)
         VALUES ($1, $2, 1, $3, $4, $5, $6, $7, $8)`,
        [user.tenantId, id, stored.storageKey, stored.size, stored.sha256, fileName, kind.mime, user.userId]
      );
      for (const l of body.links) await addLink(tx, user, id, l);
      await audit(tx, user, request, 'DOCUMENT_UPLOADED', id, { reference, type: type.name, fileName, size: stored.size, sha256: stored.sha256 });
      reply.code(201);
      return { id, reference, fileName, mimeType: kind.mime, size: stored.size, sha256: stored.sha256 };
    })
  );

  app.get('/api/v1/documents/:id', async request =>
    ctx.asUser(request, async (tx, user) => {
      readable(user);
      const d = await loadDoc(tx, user, (request.params as { id: string }).id);
      const detail = await tx.query(
        `SELECT d.id, d.reference_number AS "reference", d.title, t.name AS "typeName", t.is_sensitive AS "sensitive", d.original_file_name AS "fileName",
                d.file_mime_type AS "mimeType", d.file_size_bytes::int AS "size", d.checksum_sha256 AS "sha256", d.current_version AS "version",
                d.valid_until AS "validUntil", d.status, d.archive_reason AS "archiveReason", d.archived_at AS "archivedAt", d.created_at AS "createdAt",
                u.full_name AS "uploadedBy"
           FROM documents d JOIN document_types t ON t.type_id = d.document_type_id LEFT JOIN users u ON u.user_id::text = d.created_by
          WHERE d.id = $1`,
        [d.id]
      );
      const versions = await tx.query(
        `SELECT v.version_number AS "version", v.original_file_name AS "fileName", v.file_size_bytes::int AS "size", v.checksum_sha256 AS "sha256",
                v.created_at AS "createdAt", u.full_name AS "uploadedBy"
           FROM document_versions v LEFT JOIN users u ON u.user_id = v.created_by WHERE v.document_id = $1 ORDER BY v.version_number DESC`,
        [d.id]
      );
      const links = await tx.query(
        `SELECT l.entity_type AS "entityType", l.entity_id AS "entityId", l.relationship_type AS "relationship", l.linked_at AS "linkedAt",
                CASE l.entity_type
                  WHEN 'PERSON' THEN (SELECT COALESCE(display_name, first_name || ' ' || last_name) FROM persons WHERE person_id = l.entity_id)
                  WHEN 'CONTRACTOR_COMPANY' THEN (SELECT trade_name FROM contractor_companies WHERE company_id = l.entity_id)
                  WHEN 'VEHICLE' THEN (SELECT registration_plate FROM vehicles WHERE vehicle_id = l.entity_id)
                  WHEN 'MATERIAL_ENTRY' THEN (SELECT supplier_name FROM material_gate_entries WHERE entry_id = l.entity_id)
                  WHEN 'CUSTOMER_ACCOUNT' THEN (SELECT account_name FROM customer_accounts WHERE customer_account_id = l.entity_id)
                  ELSE NULL END AS "name"
           FROM document_links l WHERE l.document_id = $1 ORDER BY l.linked_at`,
        [d.id]
      );
      const checks = await tx.query(
        `SELECT v.status, v.verification_notes AS "notes", v.verified_at AS "verifiedAt", u.full_name AS "verifiedBy"
           FROM document_verifications v LEFT JOIN users u ON u.user_id::text = v.verified_by WHERE v.document_id = $1 ORDER BY v.created_at DESC`,
        [d.id]
      );
      return {
        ...detail.rows[0],
        versions: versions.rows,
        links: links.rows,
        verifications: checks.rows,
        can: { upload: can(user, 'document.upload'), verify: can(user, 'document.verify'), archive: can(user, 'document.delete') },
      };
    })
  );

  app.get('/api/v1/documents/:id/file', async (request, reply) => {
    // The file is sent only after the transaction (with its audit entry) has committed.
    const out = await ctx.asUser(request, async (tx, user) => {
      readable(user);
      const d = await loadDoc(tx, user, (request.params as { id: string }).id);
      const version = Number((request.query as { version?: string }).version ?? d.current_version);
      const v = (
        await tx.query<{ file_storage_key: string; original_file_name: string | null; file_mime_type: string | null; checksum_sha256: string }>(
          'SELECT file_storage_key, original_file_name, file_mime_type, checksum_sha256 FROM document_versions WHERE document_id = $1 AND version_number = $2',
          [d.id, Number.isInteger(version) ? version : -1]
        )
      ).rows[0];
      if (!v) throw notFound('Version');
      let content: Buffer;
      try {
        content = await store.get(tx, user.tenantId, v.file_storage_key);
      } catch (err) {
        request.log.error({ err: (err as Error).message, document: d.id }, 'stored document could not be read');
        throw new HttpError(500, 'DOCUMENT_UNREADABLE', 'The stored file could not be read. Ask an administrator to check the document storage settings.');
      }
      await audit(tx, user, request, 'DOCUMENT_DOWNLOADED', d.id, { version, sensitive: d.is_sensitive });
      return { content, name: v.original_file_name ?? d.original_file_name, mime: v.file_mime_type ?? d.file_mime_type, sha256: v.checksum_sha256 };
    });
    const ascii = out.name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
    return reply
      .header('Content-Type', out.mime)
      .header('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(out.name)}`)
      .header('Cache-Control', 'no-store')
      .header('X-Content-Type-Options', 'nosniff')
      .header('X-Document-SHA256', out.sha256)
      .send(out.content);
  });

  app.post('/api/v1/documents/:id/versions', UPLOAD, async (request, reply) =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'document.upload');
      if (!ctx.rateLimiter.checkRateLimit(`doc-upload:${user.userId}`, 'DEFAULT').allowed) throw new HttpError(429, 'RATE_LIMITED', 'Too many uploads. Please wait a minute.');
      const d = await loadDoc(tx, user, (request.params as { id: string }).id, true);
      if (d.status !== 'ACTIVE') throw new HttpError(409, 'DOCUMENT_ARCHIVED', 'This document is archived.');
      const body = FileBody.extend({ validUntil: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional() }).parse(request.body);
      const content = decode(body.contentBase64);
      const kind = accept(content);
      const fileName = cleanFileName(body.fileName, kind.ext);
      const stored = await store.put(tx, user.tenantId, content);
      const next = d.current_version + 1;
      await tx.query(
        `INSERT INTO document_versions (tenant_id, document_id, version_number, file_storage_key, file_size_bytes, checksum_sha256, original_file_name, file_mime_type, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [user.tenantId, d.id, next, stored.storageKey, stored.size, stored.sha256, fileName, kind.mime, user.userId]
      );
      await tx.query(
        `UPDATE documents SET current_version = $2, file_storage_key = $3, original_file_name = $4, file_mime_type = $5, file_size_bytes = $6,
                checksum_sha256 = $7, valid_until = CASE WHEN $8::boolean THEN $9::date ELSE valid_until END, updated_at = now()
          WHERE id = $1`,
        [d.id, next, stored.storageKey, fileName, kind.mime, stored.size, stored.sha256, body.validUntil !== undefined, body.validUntil ?? null]
      );
      await audit(tx, user, request, 'DOCUMENT_VERSION_ADDED', d.id, { version: next, fileName, sha256: stored.sha256 });
      reply.code(201);
      return { id: d.id, version: next };
    })
  );

  app.post('/api/v1/documents/:id/verify', async request =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'document.verify');
      const d = await loadDoc(tx, user, (request.params as { id: string }).id);
      const body = VerifyBody.parse(request.body);
      if (body.status === 'REJECTED' && !body.notes) throw new HttpError(400, 'VALIDATION_ERROR', 'Say why the document is rejected.');
      await tx.query(
        `INSERT INTO document_verifications (tenant_id, document_id, verification_method, status, verified_by, verified_at, verification_notes)
         VALUES ($1, $2, 'MANUAL', $3, $4, now(), $5)`,
        [user.tenantId, d.id, body.status, user.userId, body.notes ?? null]
      );
      await audit(tx, user, request, body.status === 'VERIFIED' ? 'DOCUMENT_VERIFIED' : 'DOCUMENT_REJECTED', d.id, { notes: body.notes ?? null, version: d.current_version });
      return { id: d.id, status: body.status };
    })
  );

  app.post('/api/v1/documents/:id/links', async request =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'document.upload');
      const d = await loadDoc(tx, user, (request.params as { id: string }).id);
      const link = Link.parse(request.body);
      await addLink(tx, user, d.id, link);
      await audit(tx, user, request, 'DOCUMENT_LINKED', d.id, link);
      return { id: d.id };
    })
  );

  app.post('/api/v1/documents/:id/archive', async request =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'document.delete');
      const d = await loadDoc(tx, user, (request.params as { id: string }).id, true);
      const { reason } = ArchiveBody.parse(request.body);
      if (d.status !== 'ACTIVE') throw new HttpError(409, 'DOCUMENT_ARCHIVED', 'This document is already archived.');
      await tx.query(`UPDATE documents SET status = 'ARCHIVED', archived_at = now(), archive_reason = $2, updated_at = now() WHERE id = $1`, [d.id, reason]);
      await audit(tx, user, request, 'DOCUMENT_ARCHIVED', d.id, { reason });
      return { id: d.id, status: 'ARCHIVED' };
    })
  );
}
