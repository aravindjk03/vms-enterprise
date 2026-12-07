/**
 * Material gate entry: goods coming in (or going out) at the gate, checked against the purchase order and
 * invoice and an administrator-defined checklist, then stamped APPROVED, REJECTED or WAITLIST by the guard.
 *
 * Who does what (permissions from @vms/permissions):
 *   material.gate_entry  record a delivery and decide it at the gate (security guard, security manager, site admin)
 *   material.approve     also decide waitlisted deliveries and record returns (stores: site admin)
 *   material.create      announce expected deliveries before they arrive (stores / purchase)
 *   material.configure   edit the gate checklist; tenant-wide administrators also set the two seals
 *   material.read        read entries and download the stamped soft copy
 *
 * Tamper-evidence: every decision is a new append-only row whose hash covers the previous row's hash and
 * whose Ed25519 signature only the server can make (see security/recordSigning.ts). The stamped PDF is made
 * once and stored with its SHA-256. The public verification endpoints need the code printed on the document
 * (or the exact file) and show only what the document itself shows.
 */
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { RouteContext } from '../../app.js';
import { can, type AuthenticatedUser } from '../../context.js';
import { withTenant, type Tx } from '../../db.js';
import { HttpError } from '../../errors.js';
import { GENESIS_HASH, chainHash, sha256Hex, signHash, signingKey, verificationCode, verifyHash } from '../../security/recordSigning.js';
import { siteToday } from '../contractor.js';
import { DateOnly, Paging, audit, isTenantWideRole, likePattern, referenceNumber, requireSite, siteScope, Uuid } from '../service/common.js';
import { buildEntryDocument, type SealArt } from './document.js';
import { notifyUser } from '../../notifications/index.js';
import { publicBaseUrl } from '../../util/publicUrl.js';

const forbidden = () => new HttpError(403, 'FORBIDDEN', 'You do not have permission to perform this action.');
const need = (user: AuthenticatedUser, ...any: string[]) => {
  if (!any.some(p => can(user, p as never))) throw forbidden();
};

const ROLE_LABEL: Record<string, string> = {
  SUPER_ADMIN: 'Super administrator',
  ORGANIZATION_ADMIN: 'Organization administrator',
  SITE_ADMIN: 'Site administrator',
  SECURITY_MANAGER: 'Security manager',
  SECURITY_GUARD: 'Security guard',
  GATE_OPERATOR: 'Security guard',
};

// ---------------------------------------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------------------------------------

const Text = (max: number) => z.string().trim().max(max);
const Opt = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .nullable()
    .transform(v => (v ? v : null));

const ChecklistItem = z.object({
  id: z.string().trim().regex(/^[a-z0-9-]{1,40}$/, 'item id: lowercase letters, digits and dashes'),
  text: Text(200).min(3),
  required: z.boolean(),
});
const ChecklistBody = z.object({
  siteId: Uuid.nullable().optional(),
  items: z.array(ChecklistItem).min(1).max(30),
  changeNote: Opt(300),
});

const DataUrl = z
  .string()
  .max(1_400_000)
  .regex(/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/, 'must be a PNG or JPEG image');
const SealBody = z.object({
  kind: z.enum(['COMPANY', 'SECURITY']),
  label: Text(120).min(2),
  image: DataUrl.optional().nullable(),
});

const ExpectedBody = z.object({
  siteId: Uuid,
  direction: z.enum(['INWARD', 'OUTWARD']).default('INWARD'),
  poNumber: Opt(64),
  supplierName: Text(255).min(2),
  invoiceNumber: Opt(64),
  expectedDate: DateOnly,
  vehicleRegistration: Opt(32),
  itemsDescription: Text(2000).min(2),
  isReturnable: z.boolean().default(false),
  returnDueDate: DateOnly.optional().nullable(),
  notes: Opt(1000),
});

const Answer = z.enum(['YES', 'NO', 'NA']);
const Decision = z.enum(['APPROVED', 'REJECTED', 'WAITLIST']);
const EntryBody = z.object({
  siteId: Uuid,
  gateId: Uuid.optional().nullable(),
  expectedId: Uuid.optional().nullable(),
  direction: z.enum(['INWARD', 'OUTWARD']).default('INWARD'),
  supplierName: Text(255).min(2),
  poNumber: Opt(64),
  invoiceNumber: Opt(64),
  invoiceDate: DateOnly.optional().nullable(),
  invoiceAmount: z.number().nonnegative().max(1e12).optional().nullable(),
  challanNumber: Opt(64),
  vehicleRegistration: Opt(32),
  driverName: Opt(120),
  itemsDescription: Text(2000).min(2),
  isReturnable: z.boolean().default(false),
  returnDueDate: DateOnly.optional().nullable(),
  checklistId: Uuid,
  answers: z.record(z.string(), Answer),
  decision: Decision,
  reason: Opt(1000),
  photo: DataUrl.optional().nullable(),
});
const DecideBody = z.object({
  decision: Decision,
  reason: Opt(1000),
  answers: z.record(z.string(), Answer).optional(),
});

function decodeImage(dataUrl: string, maxBytes: number): { mimeType: 'image/png' | 'image/jpeg'; bytes: Buffer } {
  const m = /^data:(image\/(?:png|jpeg));base64,(.+)$/.exec(dataUrl);
  if (!m) throw new HttpError(400, 'VALIDATION_ERROR', 'The image must be a PNG or JPEG.');
  const bytes = Buffer.from(m[2], 'base64');
  if (bytes.length > maxBytes) throw new HttpError(400, 'VALIDATION_ERROR', `The image is too large (at most ${Math.round(maxBytes / 1024)} KB).`);
  const png = bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if ((m[1] === 'image/png' && !png) || (m[1] === 'image/jpeg' && !jpeg)) throw new HttpError(400, 'VALIDATION_ERROR', 'The file is not a valid PNG or JPEG image.');
  return { mimeType: m[1] as 'image/png' | 'image/jpeg', bytes };
}

// ---------------------------------------------------------------------------------------------------------
// Checklist and seals
// ---------------------------------------------------------------------------------------------------------

export const DEFAULT_CHECKLIST = [
  { id: 'papers', text: 'Invoice or delivery challan handed over', required: true },
  { id: 'po-match', text: 'Supplier and items match the purchase order', required: true },
  { id: 'seal', text: 'Truck / container seal intact', required: true },
  { id: 'count', text: 'Number of packages matches the papers', required: true },
  { id: 'damage', text: 'No visible damage or leakage', required: true },
  { id: 'hazard', text: 'Hazardous goods labelled (if any)', required: false },
  { id: 'driver-id', text: 'Driver showed photo ID', required: false },
];

interface ChecklistRow {
  checklist_id: string;
  site_id: string | null;
  version: number;
  items: Array<{ id: string; text: string; required: boolean }>;
  change_note: string | null;
  created_by_name: string;
  created_at: Date;
}

/** The checklist in force at a site: the site's own latest version, else the organization's latest. */
async function currentChecklist(tx: Tx, user: AuthenticatedUser, siteId: string): Promise<ChecklistRow | null> {
  const { rows } = await tx.query<ChecklistRow>(
    `SELECT checklist_id, site_id, version, items, change_note, created_by_name, created_at
       FROM material_checklist_versions
      WHERE site_id = $1 OR site_id IS NULL
      ORDER BY (site_id IS NULL), version DESC LIMIT 1`,
    [siteId]
  );
  if (rows[0]) return rows[0];
  // First use: the organization starts with the built-in standard checklist (version 1), written once.
  // It is attributed to the system, not to whoever opened the screen first (often a guard, who cannot
  // change the checklist); created_by still records which account's visit wrote it.
  const name = 'System (built-in standard checklist)';
  const ins = await tx.query<ChecklistRow>(
    `INSERT INTO material_checklist_versions (tenant_id, site_id, version, items, change_note, created_by, created_by_name)
     VALUES ($1, NULL, 1, $2, 'Built-in standard checklist; an administrator can change it', $3, $4)
     ON CONFLICT DO NOTHING
     RETURNING checklist_id, site_id, version, items, change_note, created_by_name, created_at`,
    [user.tenantId, JSON.stringify(DEFAULT_CHECKLIST), user.userId, name]
  );
  return ins.rows[0] ?? (await currentChecklist(tx, user, siteId));
}

interface SealRow {
  kind: 'COMPANY' | 'SECURITY';
  version: number;
  label: string;
  mime_type: string | null;
  image: Buffer | null;
  created_by_name: string;
  created_at: Date;
}

async function currentSeals(tx: Tx, user: AuthenticatedUser): Promise<{ company: SealArt & { version: number }; security: SealArt & { version: number }; rows: SealRow[] }> {
  const { rows } = await tx.query<SealRow>(
    `SELECT DISTINCT ON (kind) kind, version, label, mime_type, image, created_by_name, created_at
       FROM material_seals ORDER BY kind, version DESC`
  );
  const pick = (kind: 'COMPANY' | 'SECURITY', fallback: string) => {
    const r = rows.find(s => s.kind === kind);
    return r ? { label: r.label, mimeType: r.mime_type, image: r.image, version: r.version } : { label: fallback, mimeType: null, image: null, version: 0 };
  };
  return {
    company: pick('COMPANY', user.organizationName),
    security: pick('SECURITY', `${user.organizationName} Security`),
    rows,
  };
}

// ---------------------------------------------------------------------------------------------------------
// PO / invoice check
// ---------------------------------------------------------------------------------------------------------

export interface PaperCheck {
  problems: string[];
  warnings: string[];
  passed: string[];
  po: { number: string; supplier: string; status: string; total: number | null; currency: string; alreadyReceived: number } | null;
}

const money = (n: number, currency: string) => `${currency} ${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

export async function checkPapers(
  tx: Tx,
  input: { direction: string; supplierName: string; poNumber: string | null; invoiceNumber: string | null; invoiceAmount?: number | null; challanNumber: string | null },
  excludeReference?: string
): Promise<PaperCheck> {
  const out: PaperCheck = { problems: [], warnings: [], passed: [], po: null };
  if (input.direction === 'INWARD' && !input.poNumber && !input.invoiceNumber && !input.challanNumber) {
    out.problems.push('No PO, invoice or delivery challan. Material cannot come in without papers.');
  }
  if (input.poNumber) {
    const { rows } = await tx.query<{ po_id: string; po_number: string; status: string; total_amount: string | null; currency: string; supplier: string }>(
      `SELECT p.po_id, p.po_number, p.status, p.total_amount, p.currency, coalesce(o.trade_name, o.legal_name) AS supplier
         FROM purchase_orders p JOIN external_organizations o ON o.org_id = p.supplier_org_id
        WHERE lower(p.po_number) = lower($1)`,
      [input.poNumber]
    );
    const po = rows[0];
    if (!po) out.problems.push(`PO ${input.poNumber} was not found. Check the number with stores.`);
    else {
      const used = await tx.query<{ s: string | null }>(
        `SELECT sum((e.payload->>'invoiceAmount')::numeric) AS s
           FROM material_gate_entries e
          WHERE lower(e.po_number) = lower($1) AND e.decision = 'APPROVED' AND e.direction = 'INWARD'
            AND NOT EXISTS (SELECT 1 FROM material_gate_entries n WHERE n.supersedes_entry_id = e.entry_id)
            AND ($2::text IS NULL OR e.reference_number <> $2)`,
        [po.po_number, excludeReference ?? null]
      );
      const received = Number(used.rows[0]?.s ?? 0);
      const total = po.total_amount === null ? null : Number(po.total_amount);
      out.po = { number: po.po_number, supplier: po.supplier, status: po.status, total, currency: po.currency, alreadyReceived: received };
      if (!['ACTIVE', 'OPEN', 'APPROVED', 'PARTIAL'].includes(po.status)) out.problems.push(`PO ${po.po_number} is ${po.status.toLowerCase()}: nothing more can be received on it.`);
      else out.passed.push(`PO ${po.po_number} is open.`);
      const a = norm(po.supplier);
      const b = norm(input.supplierName);
      if (a && b && !a.includes(b) && !b.includes(a)) out.warnings.push(`The PO is for "${po.supplier}", but the supplier given is "${input.supplierName}".`);
      else out.passed.push(`Supplier matches the PO (${po.supplier}).`);
      if (total !== null && input.invoiceAmount !== null && input.invoiceAmount !== undefined) {
        const left = total - received;
        if (input.invoiceAmount > left + 0.005) out.problems.push(`Invoice amount ${money(input.invoiceAmount, po.currency)} is more than is left on the PO (${money(Math.max(left, 0), po.currency)}).`);
        else out.passed.push(`Invoice amount is within the PO (${money(Math.max(left, 0), po.currency)} left before this delivery).`);
      }
    }
  } else if (input.direction === 'INWARD') {
    out.warnings.push('No purchase order given.');
  }
  if (input.invoiceNumber) {
    const { rows } = await tx.query<{ reference_number: string; decided_at: Date }>(
      `SELECT e.reference_number, e.decided_at FROM material_gate_entries e
        WHERE lower(e.invoice_number) = lower($1) AND e.decision = 'APPROVED'
          AND lower(e.supplier_name) = lower($2)
          AND NOT EXISTS (SELECT 1 FROM material_gate_entries n WHERE n.supersedes_entry_id = e.entry_id)
          AND ($3::text IS NULL OR e.reference_number <> $3)
        ORDER BY e.decided_at LIMIT 1`,
      [input.invoiceNumber, input.supplierName, excludeReference ?? null]
    );
    if (rows[0]) out.problems.push(`Invoice ${input.invoiceNumber} was already let in on ${rows[0].decided_at.toISOString().slice(0, 10)} (${rows[0].reference_number}). The same invoice cannot be used twice.`);
    else out.passed.push(`Invoice ${input.invoiceNumber} has not been used before.`);
  }
  return out;
}

function checklistResult(items: ChecklistRow['items'], answers: Record<string, string>) {
  const answered = items.map(i => ({ ...i, answer: answers[i.id] ?? '' }));
  const failed = answered.filter(i => i.required && i.answer !== 'YES').map(i => i.text);
  const unknown = Object.keys(answers).filter(k => !items.some(i => i.id === k));
  const naOnRequired = answered.filter(i => i.required && i.answer === 'NA');
  return { answered, failed, unknown, naOnRequired };
}

// ---------------------------------------------------------------------------------------------------------
// Recording a decision (append + chain + sign + document)
// ---------------------------------------------------------------------------------------------------------

interface EntryRow {
  entry_id: string;
  site_id: string;
  gate_id: string | null;
  reference_number: string;
  chain_seq: string;
  prev_hash: string;
  record_hash: string;
  signature: string;
  signing_key_id: string;
  verification_code: string;
  supersedes_entry_id: string | null;
  expected_id: string | null;
  direction: 'INWARD' | 'OUTWARD';
  decision: 'APPROVED' | 'REJECTED' | 'WAITLIST';
  reason: string | null;
  payload: Record<string, unknown>;
  po_number: string | null;
  invoice_number: string | null;
  supplier_name: string;
  vehicle_registration: string | null;
  is_returnable: boolean;
  return_due_date: string | null;
  has_photo: boolean;
  decided_by: string;
  decided_by_name: string;
  decided_at: Date;
}

/** The content a row's hash covers. Must be rebuilt identically from a stored row to verify it. */
function hashedContent(r: Omit<EntryRow, 'prev_hash' | 'record_hash' | 'signature' | 'signing_key_id'> & { tenant_id: string }) {
  return {
    tenantId: r.tenant_id,
    entryId: r.entry_id,
    chainSeq: Number(r.chain_seq),
    reference: r.reference_number,
    verificationCode: r.verification_code,
    siteId: r.site_id,
    gateId: r.gate_id,
    supersedes: r.supersedes_entry_id,
    expectedId: r.expected_id,
    direction: r.direction,
    decision: r.decision,
    reason: r.reason,
    payload: r.payload,
    poNumber: r.po_number,
    invoiceNumber: r.invoice_number,
    supplierName: r.supplier_name,
    vehicleRegistration: r.vehicle_registration,
    isReturnable: r.is_returnable,
    returnDueDate: r.return_due_date,
    hasPhoto: r.has_photo,
    decidedBy: r.decided_by,
    decidedByName: r.decided_by_name,
    decidedAt: new Date(r.decided_at).toISOString(),
  };
}

function verifyRow(r: EntryRow, tenantId: string): { hashOk: boolean; signature: 'valid' | 'invalid' | 'unknown-key' } {
  const hashOk = chainHash(r.prev_hash, hashedContent({ ...r, tenant_id: tenantId })) === r.record_hash;
  return { hashOk, signature: verifyHash(r.record_hash, r.signature, r.signing_key_id) };
}

interface NewEntry {
  siteId: string;
  gateId: string | null;
  reference: string;
  supersedes: EntryRow | null;
  expectedId: string | null;
  direction: 'INWARD' | 'OUTWARD';
  decision: 'APPROVED' | 'REJECTED' | 'WAITLIST';
  reason: string | null;
  payload: Record<string, unknown>;
  poNumber: string | null;
  invoiceNumber: string | null;
  supplierName: string;
  vehicleRegistration: string | null;
  isReturnable: boolean;
  returnDueDate: string | null;
  photo: { mimeType: string; bytes: Buffer } | null;
}

let publicUrlWarned = false;
function publicBase(request: FastifyRequest, env: string): string {
  const configured = publicBaseUrl(request, env);
  if (configured) return configured;
  // Production without PUBLIC_BASE_URL: the signed-in guard's own address is used for the QR link (the
  // record itself is verified by its code and signature, not by the link), and the operator is told.
  if (!publicUrlWarned) {
    request.log.warn('PUBLIC_BASE_URL is not set: QR codes on stamped documents use the address of the request.');
    publicUrlWarned = true;
  }
  return `${request.protocol}://${request.host}`;
}

async function recordEntry(tx: Tx, user: AuthenticatedUser, request: FastifyRequest, e: NewEntry): Promise<EntryRow> {
  // One writer at a time per tenant chain (transaction-scoped lock).
  await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended('material-chain:' || $1, 0))`, [user.tenantId]);
  const last = await tx.query<{ chain_seq: string; record_hash: string }>(
    'SELECT chain_seq, record_hash FROM material_gate_entries ORDER BY chain_seq DESC LIMIT 1'
  );
  const seq = last.rows[0] ? Number(last.rows[0].chain_seq) + 1 : 1;
  const prevHash = last.rows[0]?.record_hash ?? GENESIS_HASH;
  const decidedAt = new Date(Math.floor(Date.now()));
  const row = {
    tenant_id: user.tenantId,
    entry_id: randomUUID(),
    site_id: e.siteId,
    gate_id: e.gateId,
    reference_number: e.reference,
    chain_seq: String(seq),
    verification_code: verificationCode(),
    supersedes_entry_id: e.supersedes?.entry_id ?? null,
    expected_id: e.expectedId,
    direction: e.direction,
    decision: e.decision,
    reason: e.reason,
    payload: e.payload,
    po_number: e.poNumber,
    invoice_number: e.invoiceNumber,
    supplier_name: e.supplierName,
    vehicle_registration: e.vehicleRegistration,
    is_returnable: e.isReturnable,
    return_due_date: e.returnDueDate,
    has_photo: !!e.photo,
    decided_by: user.userId,
    decided_by_name: user.fullName || user.username,
    decided_at: decidedAt,
  };
  const recordHash = chainHash(prevHash, hashedContent(row));
  const { signature, keyId } = signHash(recordHash);
  try {
    await tx.query(
      `INSERT INTO material_gate_entries
         (entry_id, tenant_id, site_id, gate_id, reference_number, chain_seq, prev_hash, record_hash, signature, signing_key_id,
          verification_code, supersedes_entry_id, expected_id, direction, decision, reason, payload, po_number, invoice_number,
          supplier_name, vehicle_registration, is_returnable, return_due_date, has_photo, decided_by, decided_by_name, decided_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27)`,
      [
        row.entry_id, row.tenant_id, row.site_id, row.gate_id, row.reference_number, seq, prevHash, recordHash, signature, keyId,
        row.verification_code, row.supersedes_entry_id, row.expected_id, row.direction, row.decision, row.reason, JSON.stringify(row.payload),
        row.po_number, row.invoice_number, row.supplier_name, row.vehicle_registration, row.is_returnable, row.return_due_date, row.has_photo,
        row.decided_by, row.decided_by_name, decidedAt,
      ]
    );
  } catch (err) {
    if ((err as { code?: string }).code === '23505' && e.supersedes) throw new HttpError(409, 'ALREADY_DECIDED', 'This waitlisted delivery has just been decided by someone else. Refresh the list.');
    throw err;
  }
  if (e.photo) {
    await tx.query(
      `INSERT INTO material_entry_photos (entry_id, tenant_id, mime_type, image, image_sha256) VALUES ($1, $2, $3, $4, $5)`,
      [row.entry_id, user.tenantId, e.photo.mimeType, e.photo.bytes, sha256Hex(e.photo.bytes)]
    );
  }

  // The stamped soft copy, made now and kept as issued.
  const site = await tx.query<{ name: string; timezone: string }>('SELECT name, coalesce(timezone, \'UTC\') AS timezone FROM sites WHERE site_id = $1', [e.siteId]);
  const gate = e.gateId ? await tx.query<{ name: string }>('SELECT name FROM gates WHERE gate_id = $1', [e.gateId]) : null;
  const seals = await currentSeals(tx, user);
  const p = e.payload as {
    checklist: { version: number; items: Array<{ text: string; required: boolean; answer: string }> };
    checks: { problems: string[]; warnings: string[]; passed: string[] };
    invoiceDate?: string | null;
    invoiceAmount?: number | null;
    currency?: string | null;
    challanNumber?: string | null;
    driverName?: string | null;
    itemsDescription: string;
  };
  const pdf = await buildEntryDocument({
    organization: user.organizationName,
    siteName: site.rows[0]?.name ?? '',
    gateName: gate?.rows[0]?.name ?? null,
    reference: row.reference_number,
    chainSeq: seq,
    recordHash,
    verificationCode: row.verification_code,
    verifyUrl: `${publicBase(request, process.env['NODE_ENV'] || 'production')}/#/verify/${row.verification_code}`,
    direction: row.direction,
    decision: row.decision,
    reason: row.reason,
    decidedByName: row.decided_by_name,
    decidedByRole: ROLE_LABEL[user.role] ?? user.role.replace(/_/g, ' ').toLowerCase(),
    decidedAt,
    timeZone: site.rows[0]?.timezone ?? 'UTC',
    supersedes: e.supersedes ? { reference: e.supersedes.reference_number, decision: e.supersedes.decision, decidedAt: e.supersedes.decided_at.toISOString().slice(0, 16).replace('T', ' ') + ' UTC' } : null,
    details: [
      ['Supplier', row.supplier_name],
      ['Purchase order', row.po_number ?? ''],
      ['Invoice', row.invoice_number ? `${row.invoice_number}${p.invoiceDate ? ` dated ${p.invoiceDate}` : ''}` : ''],
      ['Invoice amount', p.invoiceAmount !== null && p.invoiceAmount !== undefined ? money(p.invoiceAmount, p.currency ?? '') : ''],
      ['Delivery challan', p.challanNumber ?? ''],
      ['Vehicle', row.vehicle_registration ?? ''],
      ['Driver', p.driverName ?? ''],
      ['Material', p.itemsDescription],
      ['Returnable', row.is_returnable ? `Yes, due back by ${row.return_due_date ?? 'not set'}` : ''],
    ],
    checklist: p.checklist,
    checks: p.checks,
    seals: { company: seals.company, security: seals.security },
    photo: e.photo ? { mimeType: e.photo.mimeType, image: e.photo.bytes } : null,
  });
  await tx.query(
    'INSERT INTO material_entry_documents (entry_id, tenant_id, pdf, pdf_sha256) VALUES ($1, $2, $3, $4)',
    [row.entry_id, user.tenantId, pdf, sha256Hex(pdf)]
  );

  // The gate log shows material movements next to people.
  if (e.gateId) {
    await tx.query(
      `INSERT INTO gate_events (tenant_id, site_id, gate_id, source_domain, source_transaction_id, event_type, result, reason, actor_id)
       VALUES ($1, $2, $3, 'MATERIAL', $4, $5, $6, $7, $8)`,
      [
        user.tenantId, e.siteId, e.gateId, row.entry_id,
        e.direction === 'OUTWARD' ? 'MATERIAL_EXIT' : 'MATERIAL_ENTRY',
        e.decision === 'APPROVED' ? 'GRANTED' : e.decision === 'REJECTED' ? 'DENIED' : 'HELD',
        e.reason, user.userId,
      ]
    );
  }
  if (e.expectedId) {
    await tx.query(`UPDATE material_expected_deliveries SET status = 'ARRIVED', updated_at = now() WHERE expected_id = $1 AND status = 'EXPECTED'`, [e.expectedId]);
    // Whoever announced the delivery hears what the gate decided (stores act on a held or refused truck).
    const announced = await tx.query<{ created_by: string; reference_number: string }>(
      'SELECT created_by, reference_number FROM material_expected_deliveries WHERE expected_id = $1',
      [e.expectedId]
    );
    const a = announced.rows[0];
    if (a && a.created_by !== user.userId) {
      const what = e.decision === 'APPROVED' ? 'was let in' : e.decision === 'WAITLIST' ? 'is waiting outside the gate' : 'was sent back';
      await notifyUser(tx, user.tenantId, a.created_by, {
        kind: `MATERIAL_${e.decision}`,
        relatedType: 'MATERIAL_GATE_ENTRY',
        relatedId: row.entry_id,
        subject: `Delivery from ${e.supplierName} ${what}`,
        body: `The delivery you announced (${a.reference_number}) from ${e.supplierName}${e.poNumber ? `, PO ${e.poNumber}` : ''} ${what}.${e.reason ? `\nReason: ${e.reason}` : ''}\nGate record ${row.reference_number}, decided by ${row.decided_by_name}.`,
        sms: `VMS: delivery from ${e.supplierName} ${what}.${e.reason ? ` ${e.reason}` : ''}`,
      });
    }
  }
  await audit(tx, user, request.id, `MATERIAL_ENTRY_${e.decision}`, 'MATERIAL_GATE_ENTRY', row.entry_id, {
    after: { reference: row.reference_number, decision: row.decision, supplier: row.supplier_name, po: row.po_number, invoice: row.invoice_number },
    reason: row.reason,
  });
  return { ...row, prev_hash: prevHash, record_hash: recordHash, signature, signing_key_id: keyId };
}

// ---------------------------------------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------------------------------------

const ENTRY_COLUMNS = `e.entry_id, e.site_id, e.gate_id, e.reference_number, e.chain_seq, e.prev_hash, e.record_hash, e.signature,
  e.signing_key_id, e.verification_code, e.supersedes_entry_id, e.expected_id, e.direction, e.decision, e.reason, e.payload,
  e.po_number, e.invoice_number, e.supplier_name, e.vehicle_registration, e.is_returnable, e.return_due_date::text AS return_due_date,
  e.has_photo, e.decided_by, e.decided_by_name, e.decided_at`;

function listItem(r: EntryRow & { site_name?: string; gate_name?: string | null; superseded_by?: string | null; returned_at?: Date | null }) {
  const p = r.payload as { itemsDescription?: string; invoiceAmount?: number | null; currency?: string | null; checks?: { problems: string[] } };
  return {
    id: r.entry_id,
    reference: r.reference_number,
    siteId: r.site_id,
    siteName: r.site_name ?? null,
    gateName: r.gate_name ?? null,
    direction: r.direction,
    decision: r.decision,
    reason: r.reason,
    supplierName: r.supplier_name,
    poNumber: r.po_number,
    invoiceNumber: r.invoice_number,
    vehicleRegistration: r.vehicle_registration,
    itemsDescription: p.itemsDescription ?? '',
    isReturnable: r.is_returnable,
    returnDueDate: r.return_due_date,
    returnedAt: r.returned_at ?? null,
    hasPhoto: r.has_photo,
    decidedByName: r.decided_by_name,
    decidedAt: r.decided_at,
    supersedes: r.supersedes_entry_id,
    supersededBy: r.superseded_by ?? null,
    verificationCode: r.verification_code,
    chainSeq: Number(r.chain_seq),
  };
}

async function loadEntry(tx: Tx, user: AuthenticatedUser, id: string): Promise<EntryRow & { site_name: string; gate_name: string | null; superseded_by: string | null }> {
  const { rows } = await tx.query<EntryRow & { site_name: string; gate_name: string | null; superseded_by: string | null }>(
    `SELECT ${ENTRY_COLUMNS}, s.name AS site_name, g.name AS gate_name,
            (SELECT n.entry_id FROM material_gate_entries n WHERE n.supersedes_entry_id = e.entry_id) AS superseded_by
       FROM material_gate_entries e JOIN sites s ON s.site_id = e.site_id LEFT JOIN gates g ON g.gate_id = e.gate_id
      WHERE e.entry_id = $1`,
    [id]
  );
  const r = rows[0];
  if (!r) throw new HttpError(404, 'NOT_FOUND', 'Material entry not found.');
  requireSite(user, r.site_id);
  return r;
}

// ---------------------------------------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------------------------------------

export async function registerMaterialRoutes(app: FastifyInstance, ctx: RouteContext): Promise<void> {
  const LARGE = { bodyLimit: 2 * 1024 * 1024 };

  /** Everything the gate screen needs: the checklist in force, the seals, what this user may do. */
  app.get('/api/v1/material/setup', async request =>
    ctx.asUser(request, async (tx, user) => {
      need(user, 'material.read', 'material.gate_entry', 'material.configure');
      const { siteId } = z.object({ siteId: Uuid }).parse(request.query);
      requireSite(user, siteId);
      const checklist = await currentChecklist(tx, user, siteId);
      const seals = await currentSeals(tx, user);
      const sealInfo = (s: typeof seals.company) => ({ label: s.label, version: s.version, hasImage: !!s.image, image: s.image ? `data:${s.mimeType};base64,${s.image.toString('base64')}` : null });
      return {
        checklist: checklist && { id: checklist.checklist_id, version: checklist.version, scope: checklist.site_id ? 'SITE' : 'ORGANIZATION', items: checklist.items, changedBy: checklist.created_by_name, changedAt: checklist.created_at, changeNote: checklist.change_note },
        seals: { company: sealInfo(seals.company), security: sealInfo(seals.security) },
        organizationName: user.organizationName,
        can: {
          enter: can(user, 'material.gate_entry' as never),
          decideWaitlist: can(user, 'material.gate_entry' as never) || can(user, 'material.approve' as never),
          announce: can(user, 'material.create' as never),
          configure: can(user, 'material.configure' as never),
          configureSeals: can(user, 'material.configure' as never) && isTenantWideRole(user),
          configureOrganization: can(user, 'material.configure' as never) && isTenantWideRole(user),
        },
        signingKey: { id: signingKey().id, publicKey: signingKey().publicKeyBase64 },
      };
    })
  );

  // --- Checklist (administrators) ---------------------------------------------------------------------------
  app.get('/api/v1/material/checklist/history', async request =>
    ctx.asUser(request, async (tx, user) => {
      need(user, 'material.configure', 'material.read');
      const { siteId } = z.object({ siteId: Uuid }).parse(request.query);
      requireSite(user, siteId);
      const { rows } = await tx.query<ChecklistRow>(
        `SELECT checklist_id, site_id, version, items, change_note, created_by_name, created_at
           FROM material_checklist_versions WHERE site_id = $1 OR site_id IS NULL ORDER BY created_at DESC LIMIT 50`,
        [siteId]
      );
      return { items: rows.map(r => ({ id: r.checklist_id, scope: r.site_id ? 'SITE' : 'ORGANIZATION', version: r.version, items: r.items, changeNote: r.change_note, changedBy: r.created_by_name, changedAt: r.created_at })) };
    })
  );

  app.post('/api/v1/material/checklist', async request =>
    ctx.asUser(request, async (tx, user) => {
      need(user, 'material.configure');
      const body = ChecklistBody.parse(request.body);
      const siteId = body.siteId ?? null;
      if (siteId) requireSite(user, siteId);
      else if (!isTenantWideRole(user)) throw new HttpError(403, 'FORBIDDEN', 'Only organization administrators change the organization checklist. Save it for your site instead.');
      const ids = new Set<string>();
      for (const i of body.items) {
        if (ids.has(i.id)) throw new HttpError(400, 'VALIDATION_ERROR', `Two checklist items have the id "${i.id}".`);
        ids.add(i.id);
      }
      if (!body.items.some(i => i.required)) throw new HttpError(400, 'VALIDATION_ERROR', 'At least one checklist item must be required.');
      await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended('material-checklist:' || $1 || ':' || coalesce($2, ''), 0))`, [user.tenantId, siteId]);
      const v = await tx.query<{ v: number }>(
        `SELECT coalesce(max(version), 0)::int AS v FROM material_checklist_versions WHERE site_id IS NOT DISTINCT FROM $1`,
        [siteId]
      );
      const version = v.rows[0].v + 1;
      const ins = await tx.query<{ checklist_id: string }>(
        `INSERT INTO material_checklist_versions (tenant_id, site_id, version, items, change_note, created_by, created_by_name)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING checklist_id`,
        [user.tenantId, siteId, version, JSON.stringify(body.items), body.changeNote, user.userId, user.fullName || user.username]
      );
      await audit(tx, user, request.id, 'MATERIAL_CHECKLIST_CHANGED', 'MATERIAL_CHECKLIST', ins.rows[0].checklist_id, {
        after: { siteId, version, items: body.items.length },
        reason: body.changeNote,
      });
      return { id: ins.rows[0].checklist_id, version };
    })
  );

  // --- Seals (tenant-wide administrators) -------------------------------------------------------------------
  app.post('/api/v1/material/seals', LARGE, async request =>
    ctx.asUser(request, async (tx, user) => {
      need(user, 'material.configure');
      if (!isTenantWideRole(user)) throw new HttpError(403, 'FORBIDDEN', 'Only organization administrators change the company and security seals.');
      const body = SealBody.parse(request.body);
      const img = body.image ? decodeImage(body.image, 400 * 1024) : null;
      await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended('material-seal:' || $1 || ':' || $2, 0))`, [user.tenantId, body.kind]);
      const v = await tx.query<{ v: number }>('SELECT coalesce(max(version), 0)::int AS v FROM material_seals WHERE kind = $1', [body.kind]);
      const version = v.rows[0].v + 1;
      await tx.query(
        `INSERT INTO material_seals (tenant_id, kind, version, label, mime_type, image, image_sha256, created_by, created_by_name)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [user.tenantId, body.kind, version, body.label, img?.mimeType ?? null, img?.bytes ?? null, img ? sha256Hex(img.bytes) : null, user.userId, user.fullName || user.username]
      );
      await audit(tx, user, request.id, 'MATERIAL_SEAL_CHANGED', 'MATERIAL_SEAL', `${body.kind}:${version}`, {
        after: { kind: body.kind, version, label: body.label, image: img ? sha256Hex(img.bytes) : null },
      });
      return { kind: body.kind, version };
    })
  );

  // --- Expected deliveries ----------------------------------------------------------------------------------
  app.get('/api/v1/material/expected', async request =>
    ctx.asUser(request, async (tx, user) => {
      need(user, 'material.read', 'material.gate_entry', 'material.create');
      const q = z.object({ siteId: Uuid, status: z.enum(['EXPECTED', 'ALL']).default('EXPECTED'), days: z.coerce.number().int().min(0).max(31).default(1) }).parse(request.query);
      requireSite(user, q.siteId);
      const today = await siteToday(tx, q.siteId);
      const { rows } = await tx.query(
        `SELECT expected_id AS "id", reference_number AS "reference", direction, po_number AS "poNumber", supplier_name AS "supplierName",
                invoice_number AS "invoiceNumber", expected_date::text AS "expectedDate", vehicle_registration AS "vehicleRegistration",
                items_description AS "itemsDescription", is_returnable AS "isReturnable", return_due_date::text AS "returnDueDate",
                notes, status
           FROM material_expected_deliveries
          WHERE site_id = $1 AND ($2 = 'ALL' OR status = 'EXPECTED')
            AND expected_date BETWEEN ($3::date - 2) AND ($3::date + $4::int)
          ORDER BY expected_date, created_at LIMIT 200`,
        [q.siteId, q.status, today, q.days]
      );
      return { today, items: rows };
    })
  );

  app.post('/api/v1/material/expected', async request =>
    ctx.asUser(request, async (tx, user) => {
      need(user, 'material.create');
      const b = ExpectedBody.parse(request.body);
      requireSite(user, b.siteId);
      if (b.isReturnable && !b.returnDueDate) throw new HttpError(400, 'VALIDATION_ERROR', 'Give the date the returnable material is due back.');
      const reference = referenceNumber('EXP');
      const ins = await tx.query<{ expected_id: string }>(
        `INSERT INTO material_expected_deliveries
           (tenant_id, site_id, reference_number, direction, po_number, supplier_name, invoice_number, expected_date, vehicle_registration,
            items_description, is_returnable, return_due_date, notes, created_by,
            po_id, supplier_org_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,
            (SELECT po_id FROM purchase_orders WHERE lower(po_number) = lower($5)),
            (SELECT supplier_org_id FROM purchase_orders WHERE lower(po_number) = lower($5)))
         RETURNING expected_id`,
        [user.tenantId, b.siteId, reference, b.direction, b.poNumber, b.supplierName, b.invoiceNumber, b.expectedDate, b.vehicleRegistration?.toUpperCase() ?? null,
          b.itemsDescription, b.isReturnable, b.returnDueDate ?? null, b.notes, user.userId]
      );
      await audit(tx, user, request.id, 'MATERIAL_EXPECTED_CREATED', 'MATERIAL_EXPECTED_DELIVERY', ins.rows[0].expected_id, { after: { reference, supplier: b.supplierName, po: b.poNumber } });
      return { id: ins.rows[0].expected_id, reference };
    })
  );

  app.post('/api/v1/material/expected/:id/cancel', async request =>
    ctx.asUser(request, async (tx, user) => {
      need(user, 'material.create');
      const { id } = z.object({ id: Uuid }).parse(request.params);
      const { reason } = z.object({ reason: Text(500).min(3) }).parse(request.body);
      const { rows } = await tx.query<{ site_id: string; status: string }>('SELECT site_id, status FROM material_expected_deliveries WHERE expected_id = $1 FOR UPDATE', [id]);
      if (!rows[0]) throw new HttpError(404, 'NOT_FOUND', 'Expected delivery not found.');
      requireSite(user, rows[0].site_id);
      if (rows[0].status !== 'EXPECTED') throw new HttpError(409, 'CONFLICT', 'Only a delivery that has not arrived can be cancelled.');
      await tx.query(`UPDATE material_expected_deliveries SET status = 'CANCELLED', notes = coalesce(notes || E'\\n', '') || $2, updated_at = now() WHERE expected_id = $1`, [id, `Cancelled: ${reason}`]);
      await audit(tx, user, request.id, 'MATERIAL_EXPECTED_CANCELLED', 'MATERIAL_EXPECTED_DELIVERY', id, { reason });
      return { id, status: 'CANCELLED' };
    })
  );

  // --- Paper check (read-only preview of the server's rules) ------------------------------------------------
  app.get('/api/v1/material/check-papers', async request =>
    ctx.asUser(request, async (tx, user) => {
      need(user, 'material.gate_entry');
      const q = z
        .object({
          direction: z.enum(['INWARD', 'OUTWARD']).default('INWARD'),
          supplierName: Text(255).default(''),
          poNumber: Opt(64),
          invoiceNumber: Opt(64),
          challanNumber: Opt(64),
          invoiceAmount: z.coerce.number().nonnegative().optional(),
        })
        .parse(request.query);
      return checkPapers(tx, { ...q, invoiceAmount: q.invoiceAmount ?? null });
    })
  );

  // --- Gate entries -----------------------------------------------------------------------------------------
  app.post('/api/v1/material/entries', LARGE, async (request, reply) => {
    const result = await ctx.asUser(request, async (tx, user) => {
      need(user, 'material.gate_entry');
      const b = EntryBody.parse(request.body);
      requireSite(user, b.siteId);
      if (b.gateId) {
        const g = await tx.query<{ site_id: string }>('SELECT site_id FROM gates WHERE gate_id = $1 AND is_active', [b.gateId]);
        if (!g.rows[0] || g.rows[0].site_id !== b.siteId) throw new HttpError(400, 'VALIDATION_ERROR', 'The gate is not at this site.');
      }
      let currency: string | null = null;
      if (b.expectedId) {
        const ex = await tx.query<{ site_id: string; status: string }>('SELECT site_id, status FROM material_expected_deliveries WHERE expected_id = $1 FOR UPDATE', [b.expectedId]);
        if (!ex.rows[0] || ex.rows[0].site_id !== b.siteId) throw new HttpError(400, 'VALIDATION_ERROR', 'The expected delivery is not for this site.');
        if (ex.rows[0].status !== 'EXPECTED') throw new HttpError(409, 'CONFLICT', 'This expected delivery has already been dealt with.');
      }
      if (b.isReturnable && !b.returnDueDate) throw new HttpError(400, 'VALIDATION_ERROR', 'Give the date the returnable material is due back.');

      // The checklist must be the one in force now (an administrator may have just changed it).
      const checklist = await currentChecklist(tx, user, b.siteId);
      if (!checklist || checklist.checklist_id !== b.checklistId) throw new HttpError(409, 'CHECKLIST_CHANGED', 'The checklist was changed by an administrator. Reload and answer it again.');
      const cl = checklistResult(checklist.items, b.answers);
      if (cl.unknown.length) throw new HttpError(400, 'VALIDATION_ERROR', 'Answers were given for items that are not on the checklist.');
      if (cl.naOnRequired.length) throw new HttpError(400, 'VALIDATION_ERROR', `"${cl.naOnRequired[0].text}" is required: answer Yes or No.`);
      const unanswered = cl.answered.filter(i => !i.answer);
      if (unanswered.length) throw new HttpError(400, 'VALIDATION_ERROR', `Answer every checklist item ("${unanswered[0].text}").`);

      const checks = await checkPapers(tx, b);
      if (b.poNumber) {
        const po = await tx.query<{ currency: string }>('SELECT currency FROM purchase_orders WHERE lower(po_number) = lower($1)', [b.poNumber]);
        currency = po.rows[0]?.currency ?? null;
      }
      if (b.decision === 'APPROVED') {
        const blocks = [...cl.failed.map(t => `Checklist: "${t}" is not Yes.`), ...checks.problems];
        if (blocks.length) throw new HttpError(422, 'CANNOT_APPROVE', `Cannot approve: ${blocks.join(' ')} Choose Waitlist or Reject and give the reason.`);
      } else if (!b.reason || b.reason.length < 3) {
        throw new HttpError(400, 'VALIDATION_ERROR', b.decision === 'REJECTED' ? 'Give the reason for rejecting.' : 'Give the reason for the waitlist (what is missing).');
      }
      const photo = b.photo ? decodeImage(b.photo, 900 * 1024) : null;
      const entry = await recordEntry(tx, user, request, {
        siteId: b.siteId,
        gateId: b.gateId ?? null,
        reference: referenceNumber('MGE'),
        supersedes: null,
        expectedId: b.expectedId ?? null,
        direction: b.direction,
        decision: b.decision,
        reason: b.reason,
        payload: {
          itemsDescription: b.itemsDescription,
          invoiceDate: b.invoiceDate ?? null,
          invoiceAmount: b.invoiceAmount ?? null,
          currency,
          challanNumber: b.challanNumber,
          driverName: b.driverName,
          checklist: { id: checklist.checklist_id, version: checklist.version, items: cl.answered },
          checks: { problems: checks.problems, warnings: checks.warnings, passed: checks.passed },
          decidedByRole: user.role,
        },
        poNumber: b.poNumber,
        invoiceNumber: b.invoiceNumber,
        supplierName: b.supplierName,
        vehicleRegistration: b.vehicleRegistration?.toUpperCase() ?? null,
        isReturnable: b.isReturnable,
        returnDueDate: b.returnDueDate ?? null,
        photo,
      });
      return listItem(entry);
    });
    reply.code(201);
    return result;
  });

  /** Decide a waitlisted delivery: a new signed row that names the waitlisted one. */
  app.post('/api/v1/material/entries/:id/decide', async (request, reply) => {
    const result = await ctx.asUser(request, async (tx, user) => {
      need(user, 'material.gate_entry', 'material.approve');
      const { id } = z.object({ id: Uuid }).parse(request.params);
      const b = DecideBody.parse(request.body);
      const prev = await loadEntry(tx, user, id);
      if (prev.decision !== 'WAITLIST') throw new HttpError(409, 'CONFLICT', 'Only a waitlisted delivery can be decided again.');
      if (prev.superseded_by) throw new HttpError(409, 'ALREADY_DECIDED', 'This waitlisted delivery has already been decided.');
      if (b.decision === 'WAITLIST') throw new HttpError(400, 'VALIDATION_ERROR', 'Choose Approve or Reject.');
      const p = prev.payload as Record<string, unknown> & { checklist: { id: string; version: number; items: Array<{ id: string; text: string; required: boolean; answer: string }> } };
      // Answers may be updated (e.g. the missing invoice has now arrived); the checklist version stays the one used.
      const items = p.checklist.items.map(i => ({ ...i, answer: b.answers?.[i.id] ?? i.answer }));
      if (b.answers && Object.keys(b.answers).some(k => !items.some(i => i.id === k))) throw new HttpError(400, 'VALIDATION_ERROR', 'Answers were given for items that are not on the checklist.');
      if (items.some(i => i.required && i.answer === 'NA')) throw new HttpError(400, 'VALIDATION_ERROR', 'Required checklist items must be answered Yes or No.');
      const checks = await checkPapers(
        tx,
        { direction: prev.direction, supplierName: prev.supplier_name, poNumber: prev.po_number, invoiceNumber: prev.invoice_number, invoiceAmount: (p['invoiceAmount'] as number | null) ?? null, challanNumber: (p['challanNumber'] as string | null) ?? null },
        prev.reference_number
      );
      if (b.decision === 'APPROVED') {
        const blocks = [...items.filter(i => i.required && i.answer !== 'YES').map(i => `Checklist: "${i.text}" is not Yes.`), ...checks.problems];
        if (blocks.length) throw new HttpError(422, 'CANNOT_APPROVE', `Cannot approve: ${blocks.join(' ')}`);
      } else if (!b.reason || b.reason.length < 3) throw new HttpError(400, 'VALIDATION_ERROR', 'Give the reason for rejecting.');
      const photo = prev.has_photo
        ? (await tx.query<{ mime_type: string; image: Buffer }>('SELECT mime_type, image FROM material_entry_photos WHERE entry_id = $1', [prev.entry_id])).rows[0]
        : undefined;
      const entry = await recordEntry(tx, user, request, {
        siteId: prev.site_id,
        gateId: prev.gate_id,
        reference: prev.reference_number,
        supersedes: prev,
        expectedId: null,
        direction: prev.direction,
        decision: b.decision,
        reason: b.reason ?? (b.decision === 'APPROVED' ? `Cleared from waitlist (was: ${prev.reason ?? 'waitlisted'})` : null),
        payload: { ...p, checklist: { ...p.checklist, items }, checks: { problems: checks.problems, warnings: checks.warnings, passed: checks.passed }, decidedByRole: user.role, waitlistedAt: prev.decided_at.toISOString(), waitlistReason: prev.reason },
        poNumber: prev.po_number,
        invoiceNumber: prev.invoice_number,
        supplierName: prev.supplier_name,
        vehicleRegistration: prev.vehicle_registration,
        isReturnable: prev.is_returnable,
        returnDueDate: prev.return_due_date,
        photo: photo ? { mimeType: photo.mime_type, bytes: photo.image } : null,
      });
      return listItem(entry);
    });
    reply.code(201);
    return result;
  });

  app.get('/api/v1/material/entries', async request =>
    ctx.asUser(request, async (tx, user) => {
      need(user, 'material.read', 'material.gate_entry');
      const q = Paging.extend({
        siteId: Uuid.optional(),
        view: z.enum(['today', 'waitlist', 'returnables', 'all']).default('all'),
        decision: Decision.optional(),
        q: z.string().trim().max(80).optional(),
      }).parse(request.query);
      if (q.siteId) requireSite(user, q.siteId);
      const scope = siteScope(user);
      const where = [
        '($1::uuid IS NULL OR e.site_id = $1)',
        '($2::uuid[] IS NULL OR e.site_id = ANY($2))',
        "($3::text IS NULL OR e.decision = $3)",
        `($4::text IS NULL OR e.reference_number ILIKE '%' || $4 || '%' OR e.supplier_name ILIKE '%' || $4 || '%'
           OR coalesce(e.po_number, '') ILIKE '%' || $4 || '%' OR coalesce(e.invoice_number, '') ILIKE '%' || $4 || '%'
           OR coalesce(e.vehicle_registration, '') ILIKE '%' || $4 || '%')`,
      ];
      const notSuperseded = 'NOT EXISTS (SELECT 1 FROM material_gate_entries n WHERE n.supersedes_entry_id = e.entry_id)';
      if (q.view === 'waitlist') where.push(`e.decision = 'WAITLIST'`, notSuperseded);
      if (q.view === 'returnables') where.push(`e.decision = 'APPROVED' AND e.is_returnable`, notSuperseded, 'r.return_id IS NULL');
      if (q.view === 'today') where.push(`e.decided_at >= (date_trunc('day', now() AT TIME ZONE coalesce(s.timezone, 'UTC')) AT TIME ZONE coalesce(s.timezone, 'UTC'))`);
      const order = q.view === 'returnables' ? 'e.return_due_date ASC NULLS LAST' : q.view === 'waitlist' ? 'e.decided_at ASC' : 'e.decided_at DESC';
      const { rows } = await tx.query<EntryRow & { site_name: string; gate_name: string | null; superseded_by: string | null; returned_at: Date | null; total: number }>(
        `SELECT ${ENTRY_COLUMNS}, s.name AS site_name, g.name AS gate_name, r.returned_at,
                (SELECT n.entry_id FROM material_gate_entries n WHERE n.supersedes_entry_id = e.entry_id) AS superseded_by,
                count(*) OVER()::int AS total
           FROM material_gate_entries e JOIN sites s ON s.site_id = e.site_id LEFT JOIN gates g ON g.gate_id = e.gate_id
           LEFT JOIN material_entry_returns r ON r.entry_id = e.entry_id
          WHERE ${where.join(' AND ')}
          ORDER BY ${order} LIMIT $5 OFFSET $6`,
        [q.siteId ?? null, scope, q.decision ?? null, likePattern(q.q), q.limit, q.offset]
      );
      return { items: rows.map(listItem), total: rows[0]?.total ?? 0, limit: q.limit, offset: q.offset };
    })
  );

  app.get('/api/v1/material/entries/:id', async request =>
    ctx.asUser(request, async (tx, user) => {
      need(user, 'material.read', 'material.gate_entry');
      const { id } = z.object({ id: Uuid }).parse(request.params);
      const r = await loadEntry(tx, user, id);
      const v = verifyRow(r, user.tenantId);
      const prev = await tx.query<{ record_hash: string }>('SELECT record_hash FROM material_gate_entries WHERE chain_seq = $1', [Number(r.chain_seq) - 1]);
      const linkOk = Number(r.chain_seq) === 1 ? r.prev_hash === GENESIS_HASH : prev.rows[0]?.record_hash === r.prev_hash;
      const history = await tx.query<EntryRow>(`SELECT ${ENTRY_COLUMNS} FROM material_gate_entries e WHERE e.reference_number = $1 ORDER BY e.chain_seq`, [r.reference_number]);
      const doc = await tx.query<{ pdf_sha256: string }>('SELECT pdf_sha256 FROM material_entry_documents WHERE entry_id = $1', [id]);
      const ret = await tx.query<{ returned_at: Date; recorded_by_name: string; note: string | null }>('SELECT returned_at, recorded_by_name, note FROM material_entry_returns WHERE entry_id = $1', [id]);
      return {
        ...listItem(r),
        payload: r.payload,
        recordHash: r.record_hash,
        documentSha256: doc.rows[0]?.pdf_sha256 ?? null,
        integrity: { hashOk: v.hashOk, signature: v.signature, linkOk },
        history: history.rows.map(listItem),
        returned: ret.rows[0] ? { at: ret.rows[0].returned_at, by: ret.rows[0].recorded_by_name, note: ret.rows[0].note } : null,
      };
    })
  );

  app.get('/api/v1/material/entries/:id/document', async (request, reply) => {
    const doc = await ctx.asUser(request, async (tx, user) => {
      need(user, 'material.read', 'material.gate_entry');
      const { id } = z.object({ id: Uuid }).parse(request.params);
      const r = await loadEntry(tx, user, id);
      const d = await tx.query<{ pdf: Buffer }>('SELECT pdf FROM material_entry_documents WHERE entry_id = $1', [id]);
      if (!d.rows[0]) throw new HttpError(404, 'NOT_FOUND', 'Document not found.');
      return { pdf: d.rows[0].pdf, name: `${r.reference_number}-${r.decision.toLowerCase()}-${r.chain_seq}.pdf` };
    });
    reply.header('Content-Type', 'application/pdf');
    reply.header('Content-Disposition', `inline; filename="${doc.name}"`);
    reply.header('Cache-Control', 'private, no-store');
    return reply.send(doc.pdf);
  });

  app.get('/api/v1/material/entries/:id/photo', async (request, reply) => {
    const photo = await ctx.asUser(request, async (tx, user) => {
      need(user, 'material.read', 'material.gate_entry');
      const { id } = z.object({ id: Uuid }).parse(request.params);
      await loadEntry(tx, user, id);
      const p = await tx.query<{ mime_type: string; image: Buffer }>('SELECT mime_type, image FROM material_entry_photos WHERE entry_id = $1', [id]);
      if (!p.rows[0]) throw new HttpError(404, 'NOT_FOUND', 'No photo for this entry.');
      return p.rows[0];
    });
    reply.header('Content-Type', photo.mime_type);
    reply.header('Cache-Control', 'private, no-store');
    return reply.send(photo.image);
  });

  /** Returnable material has come back. */
  app.post('/api/v1/material/entries/:id/returned', async request =>
    ctx.asUser(request, async (tx, user) => {
      need(user, 'material.gate_entry', 'material.approve');
      const { id } = z.object({ id: Uuid }).parse(request.params);
      const { note } = z.object({ note: Opt(500) }).parse(request.body ?? {});
      const r = await loadEntry(tx, user, id);
      if (r.decision !== 'APPROVED' || !r.is_returnable || r.superseded_by) throw new HttpError(409, 'CONFLICT', 'This entry is not open returnable material.');
      try {
        await tx.query(
          'INSERT INTO material_entry_returns (tenant_id, entry_id, recorded_by, recorded_by_name, note) VALUES ($1, $2, $3, $4, $5)',
          [user.tenantId, id, user.userId, user.fullName || user.username, note]
        );
      } catch (err) {
        if ((err as { code?: string }).code === '23505') throw new HttpError(409, 'CONFLICT', 'The return has already been recorded.');
        throw err;
      }
      await audit(tx, user, request.id, 'MATERIAL_RETURNED', 'MATERIAL_GATE_ENTRY', id, { reason: note });
      return { id, returned: true };
    })
  );

  /** Waitlist and overdue returnables, for the task inbox and the dashboard. */
  app.get('/api/v1/material/attention', async request =>
    ctx.asUser(request, async (tx, user) => {
      need(user, 'material.read', 'material.gate_entry');
      const scope = siteScope(user);
      const { rows } = await tx.query<{ waitlist: number; oldest: Date | null; overdue: number; expected: number }>(
        `SELECT
           (SELECT count(*)::int FROM material_gate_entries e WHERE e.decision = 'WAITLIST' AND ($1::uuid[] IS NULL OR e.site_id = ANY($1))
              AND NOT EXISTS (SELECT 1 FROM material_gate_entries n WHERE n.supersedes_entry_id = e.entry_id)) AS waitlist,
           (SELECT min(e.decided_at) FROM material_gate_entries e WHERE e.decision = 'WAITLIST' AND ($1::uuid[] IS NULL OR e.site_id = ANY($1))
              AND NOT EXISTS (SELECT 1 FROM material_gate_entries n WHERE n.supersedes_entry_id = e.entry_id)) AS oldest,
           (SELECT count(*)::int FROM material_gate_entries e JOIN sites s ON s.site_id = e.site_id
             WHERE e.decision = 'APPROVED' AND e.is_returnable AND ($1::uuid[] IS NULL OR e.site_id = ANY($1))
               AND e.return_due_date < (now() AT TIME ZONE coalesce(s.timezone, 'UTC'))::date
               AND NOT EXISTS (SELECT 1 FROM material_gate_entries n WHERE n.supersedes_entry_id = e.entry_id)
               AND NOT EXISTS (SELECT 1 FROM material_entry_returns r WHERE r.entry_id = e.entry_id)) AS overdue,
           (SELECT count(*)::int FROM material_expected_deliveries x JOIN sites s ON s.site_id = x.site_id
             WHERE x.status = 'EXPECTED' AND ($1::uuid[] IS NULL OR x.site_id = ANY($1))
               AND x.expected_date = (now() AT TIME ZONE coalesce(s.timezone, 'UTC'))::date) AS expected`,
        [scope]
      );
      return rows[0];
    })
  );

  /** Walks the whole chain and reports any row whose hash, link or signature does not hold. */
  app.get('/api/v1/material/chain/verify', async request =>
    ctx.asUser(request, async (tx, user) => {
      need(user, 'material.configure', 'AUDIT_LOG_READ');
      const { rows } = await tx.query<EntryRow>(`SELECT ${ENTRY_COLUMNS} FROM material_gate_entries e ORDER BY e.chain_seq`);
      const problems: Array<{ reference: string; chainSeq: number; problem: string }> = [];
      let prevHash = GENESIS_HASH;
      let expectSeq = 1;
      for (const r of rows) {
        const seq = Number(r.chain_seq);
        if (seq !== expectSeq) problems.push({ reference: r.reference_number, chainSeq: seq, problem: `Records ${expectSeq} to ${seq - 1} are missing.` });
        if (r.prev_hash !== prevHash) problems.push({ reference: r.reference_number, chainSeq: seq, problem: 'Does not link to the record before it.' });
        const v = verifyRow(r, user.tenantId);
        if (!v.hashOk) problems.push({ reference: r.reference_number, chainSeq: seq, problem: 'Content was changed after it was recorded.' });
        if (v.signature === 'invalid') problems.push({ reference: r.reference_number, chainSeq: seq, problem: 'Signature is not valid.' });
        if (v.signature === 'unknown-key') problems.push({ reference: r.reference_number, chainSeq: seq, problem: 'Signed with a key this server does not know (key rotated without listing the old key).' });
        prevHash = r.record_hash;
        expectSeq = seq + 1;
      }
      await audit(tx, user, request.id, 'MATERIAL_CHAIN_VERIFIED', 'MATERIAL_GATE_ENTRY', 'chain', { after: { records: rows.length, problems: problems.length } });
      return { records: rows.length, intact: problems.length === 0, problems, keyId: signingKey().id };
    })
  );

  // --- Public verification (no sign-in) ---------------------------------------------------------------------
  const publicLimit = (request: FastifyRequest) => {
    if (!ctx.rateLimiter.checkRateLimit(`verify:${request.ip}`, 'LOGIN_IP').allowed) throw new HttpError(429, 'RATE_LIMITED', 'Too many checks. Please wait a minute and try again.');
  };

  async function publicView(tenantId: string, entryId: string) {
    return withTenant(ctx.db, tenantId, async tx => {
      const { rows } = await tx.query<EntryRow & { site_name: string; org_name: string; superseded_decision: string | null; superseded_at: Date | null }>(
        `SELECT ${ENTRY_COLUMNS}, s.name AS site_name, t.name AS org_name, n.decision AS superseded_decision, n.decided_at AS superseded_at
           FROM material_gate_entries e JOIN sites s ON s.site_id = e.site_id JOIN tenants t ON t.tenant_id = e.tenant_id
           LEFT JOIN material_gate_entries n ON n.supersedes_entry_id = e.entry_id
          WHERE e.entry_id = $1`,
        [entryId]
      );
      const r = rows[0];
      if (!r) return null;
      const v = verifyRow(r, tenantId);
      const prev = await tx.query<{ record_hash: string }>('SELECT record_hash FROM material_gate_entries WHERE chain_seq = $1', [Number(r.chain_seq) - 1]);
      const linkOk = Number(r.chain_seq) === 1 ? r.prev_hash === GENESIS_HASH : prev.rows[0]?.record_hash === r.prev_hash;
      const doc = await tx.query<{ pdf_sha256: string }>('SELECT pdf_sha256 FROM material_entry_documents WHERE entry_id = $1', [entryId]);
      return {
        genuine: v.hashOk && v.signature === 'valid' && linkOk,
        checks: { content: v.hashOk, signature: v.signature, chain: linkOk },
        organization: r.org_name,
        site: r.site_name,
        reference: r.reference_number,
        direction: r.direction,
        decision: r.decision,
        reason: r.reason,
        supplierName: r.supplier_name,
        poNumber: r.po_number,
        invoiceNumber: r.invoice_number,
        vehicleRegistration: r.vehicle_registration,
        decidedByName: r.decided_by_name,
        decidedAt: r.decided_at,
        recordFingerprint: r.record_hash.slice(0, 16),
        documentSha256: doc.rows[0]?.pdf_sha256 ?? null,
        laterDecision: r.superseded_decision ? { decision: r.superseded_decision, at: r.superseded_at } : null,
      };
    });
  }

  app.get('/api/v1/public/material/verify/:code', async request => {
    publicLimit(request);
    const { code } = z.object({ code: z.string().trim().toUpperCase().transform(s => s.replace(/[^A-Z0-9]/g, '')).pipe(z.string().length(12)) }).parse(request.params);
    const { rows } = await ctx.db.query<{ tenant_id: string; entry_id: string }>('SELECT * FROM material_verify_lookup($1)', [code]);
    const view = rows[0] ? await publicView(rows[0].tenant_id, rows[0].entry_id) : null;
    if (!view) throw new HttpError(404, 'NOT_FOUND', 'No document has this verification code. The code may be mistyped, or the document is not genuine.');
    return view;
  });

  /** A file is checked by its SHA-256, computed in the browser: the file itself is never uploaded. */
  app.get('/api/v1/public/material/document/:sha256', async request => {
    publicLimit(request);
    const { sha256 } = z.object({ sha256: z.string().regex(/^[0-9a-fA-F]{64}$/) }).parse(request.params);
    const { rows } = await ctx.db.query<{ tenant_id: string; entry_id: string }>('SELECT * FROM material_document_lookup($1)', [sha256.toLowerCase()]);
    if (!rows[0]) return { matches: false };
    const view = await publicView(rows[0].tenant_id, rows[0].entry_id);
    return { matches: !!view, entry: view };
  });

  app.get('/api/v1/public/material/signing-key', async () => ({ algorithm: 'Ed25519', keyId: signingKey().id, publicKey: signingKey().publicKeyBase64 }));
}
