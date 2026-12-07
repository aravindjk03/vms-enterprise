/**
 * Contractor management (live, PostgreSQL): companies, contracts, workers, work orders, worker
 * assignments, permits to work and gate attendance.
 *
 * Lifecycle of a work order:
 *   PENDING_APPROVAL -> APPROVED (or REJECTED) -> ACTIVE (first worker enters) -> COMPLETED
 *   APPROVED/ACTIVE <-> ON_HOLD (stop work), PENDING_APPROVAL/APPROVED/ON_HOLD -> CANCELLED
 *
 * Gate entry is decided here, server-side, from the records (company, insurance, contract, work order,
 * assignment, medical fitness, permit to work, headcount cap, presence). A refused entry is still
 * recorded (gate event DENIED + audit) so security can see who was turned away and why.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { RouteContext } from '../app.js';
import { authorize, maskContacts, type AuthenticatedUser } from '../context.js';
import { isUuid, type Tx } from '../db.js';
import { HttpError, notFound } from '../errors.js';
import {
  audit,
  DateOnly,
  likePattern,
  Paging,
  Reason,
  referenceNumber,
  requireSite,
  siteScope,
  Uuid,
  withTotal,
} from './service/common.js';

const COMPANY_STATUSES = ['ACTIVE', 'SUSPENDED', 'INACTIVE'] as const;
const CLASSIFICATIONS = [
  'GENERAL_CONTRACTOR',
  'ELECTRICAL',
  'MECHANICAL',
  'CIVIL',
  'LOGISTICS',
  'SECURITY',
  'FACILITY_MANAGEMENT',
  'SPECIALIZED',
] as const;
const SAFETY_RATINGS = ['GRADE_A', 'GRADE_B', 'GRADE_C', 'PROBATION'] as const;
const CONTRACT_STATUSES = ['ACTIVE', 'SUSPENDED', 'TERMINATED', 'CLOSED'] as const;
const WORKER_STATUSES = ['ACTIVE', 'SUSPENDED', 'RESTRICTED', 'INACTIVE'] as const;
const WO_STATUSES = ['PENDING_APPROVAL', 'APPROVED', 'ACTIVE', 'ON_HOLD', 'COMPLETED', 'REJECTED', 'CANCELLED'] as const;
const OPEN_WO = ['PENDING_APPROVAL', 'APPROVED', 'ACTIVE', 'ON_HOLD'];

const Code = z
  .string()
  .trim()
  .min(2)
  .max(64)
  .regex(/^[A-Za-z0-9._-]+$/, 'letters, digits, ".", "_" or "-" only')
  .transform(v => v.toUpperCase());
const Email = z.string().trim().toLowerCase().email().max(128);
const Phone = z.string().trim().min(5).max(64).regex(/^[+0-9 ()-]+$/, 'digits, spaces, "+", "(", ")" or "-" only');
const Text = (max: number) => z.string().trim().min(1).max(max);

const CompanyInput = z.object({
  legalName: Text(255),
  tradeName: Text(255).optional(),
  vendorCode: Code,
  taxIdentifier: z.string().trim().min(3).max(64).optional(),
  classification: z.enum(CLASSIFICATIONS).default('GENERAL_CONTRACTOR'),
  safetyRating: z.enum(SAFETY_RATINGS).default('GRADE_B'),
  primaryContactName: Text(128).optional(),
  primaryContactPhone: Phone.optional(),
  primaryContactEmail: Email.optional(),
  insurancePolicyNumber: Text(128).optional(),
  insuranceExpiryDate: DateOnly.optional(),
  notes: z.string().trim().max(2000).optional(),
});

const CompanyPatch = CompanyInput.omit({ vendorCode: true, legalName: true, taxIdentifier: true })
  .partial()
  .extend({ status: z.enum(COMPANY_STATUSES).optional(), reason: Reason.optional() })
  .refine(v => Object.keys(v).some(k => k !== 'reason'), { message: 'Nothing to change.' });

const ContractInput = z
  .object({
    contractNumber: Code,
    title: Text(255),
    contractType: z.enum(['MASTER_SERVICES_AGREEMENT', 'FIXED_SCOPE', 'RATE_CONTRACT', 'ANNUAL_MAINTENANCE']).default('MASTER_SERVICES_AGREEMENT'),
    startDate: DateOnly,
    endDate: DateOnly,
    scopeOfWork: z.string().trim().max(4000).optional(),
    authorizedSiteIds: z.array(Uuid).max(100).optional(),
  })
  .refine(v => v.endDate >= v.startDate, { message: 'endDate must not be before startDate', path: ['endDate'] });

const ContractPatch = z.object({
  status: z.enum(CONTRACT_STATUSES),
  reason: Reason,
});

const WorkerInput = z.object({
  companyId: Uuid,
  firstName: Text(128),
  lastName: Text(128),
  badgeNumber: Code,
  tradeSkill: Text(64),
  designation: z.string().trim().max(128).optional(),
  workerCategory: z.enum(['SKILLED', 'SEMI_SKILLED', 'UNSKILLED', 'SUPERVISOR', 'SPECIALIST']).default('SKILLED'),
  phone: Phone.optional(),
  email: Email.optional(),
  medicalFitnessExpiry: DateOnly.optional(),
});

const WorkerPatch = z
  .object({
    tradeSkill: Text(64).optional(),
    designation: z.string().trim().max(128).optional(),
    phone: Phone.optional(),
    email: Email.optional(),
    medicalFitnessValid: z.boolean().optional(),
    medicalFitnessExpiry: DateOnly.nullable().optional(),
    status: z.enum(WORKER_STATUSES).optional(),
    reason: Reason.optional(),
  })
  .refine(v => Object.keys(v).some(k => k !== 'reason'), { message: 'Nothing to change.' });

const WorkOrderInput = z
  .object({
    siteId: Uuid,
    contractId: Uuid,
    title: Text(255),
    scopeOfWork: Text(4000),
    workCategory: z.enum(['GENERAL', 'MECHANICAL', 'ELECTRICAL', 'CIVIL', 'HOT_WORK', 'WORK_AT_HEIGHT', 'CONFINED_SPACE', 'CLEANING']).default('GENERAL'),
    workLocation: z.string().trim().max(255).optional(),
    authorizedWorkerCount: z.number().int().min(1).max(5000),
    safetyPermitRequired: z.boolean().default(false),
    startDate: DateOnly,
    endDate: DateOnly,
  })
  .refine(v => v.endDate >= v.startDate, { message: 'endDate must not be before startDate', path: ['endDate'] });

const AssignInput = z
  .object({ workerId: Uuid, assignedFrom: DateOnly.optional(), assignedTo: DateOnly.optional(), shiftPattern: z.enum(['GENERAL_SHIFT', 'SHIFT_A', 'SHIFT_B', 'SHIFT_C', 'NIGHT']).default('GENERAL_SHIFT') })
  .refine(v => !v.assignedFrom || !v.assignedTo || v.assignedTo >= v.assignedFrom, { message: 'assignedTo must not be before assignedFrom', path: ['assignedTo'] });

const PermitInput = z
  .object({
    permitType: z.enum(['GENERAL', 'HOT_WORK', 'WORK_AT_HEIGHT', 'CONFINED_SPACE', 'ELECTRICAL_ISOLATION', 'EXCAVATION']),
    zoneId: Uuid,
    validFrom: z.coerce.date(),
    validTo: z.coerce.date(),
  })
  .refine(v => v.validTo > v.validFrom, { message: 'validTo must be after validFrom', path: ['validTo'] })
  .refine(v => v.validTo.getTime() - v.validFrom.getTime() <= 31 * 86_400_000, { message: 'A permit to work is valid for at most 31 days.', path: ['validTo'] });

const CheckInInput = z.object({
  gateId: Uuid,
  workOrderId: Uuid,
  workerId: Uuid.optional(),
  badgeNumber: z.string().trim().min(2).max(64).optional(),
}).refine(v => !!v.workerId !== !!v.badgeNumber, { message: 'Give either workerId or badgeNumber.', path: ['workerId'] });

export interface WorkOrderRow {
  work_order_id: string;
  reference_number: string;
  site_id: string;
  company_id: string;
  contract_id: string;
  status: string;
  authorized_worker_count: number;
  safety_permit_required: boolean;
  start_date: string;
  end_date: string;
  created_by: string | null;
}

async function lockWorkOrder(tx: Tx, user: AuthenticatedUser, id: string): Promise<WorkOrderRow> {
  if (!isUuid(id)) throw notFound('Work order');
  const { rows } = await tx.query<WorkOrderRow>(
    `SELECT work_order_id, reference_number, site_id, company_id, contract_id, status, authorized_worker_count,
            safety_permit_required, start_date, end_date, created_by
       FROM contractor_work_orders WHERE work_order_id = $1 FOR UPDATE`,
    [id]
  );
  const wo = rows[0];
  const scope = siteScope(user);
  if (!wo || (scope && !scope.includes(wo.site_id))) throw notFound('Work order');
  return wo;
}

/** The calendar date at the site, so a night shift in Detroit is not counted against tomorrow's work order. */
export async function siteToday(tx: Tx, siteId: string): Promise<string> {
  const { rows } = await tx.query<{ d: string }>(`SELECT (now() AT TIME ZONE coalesce(timezone, 'UTC'))::date::text AS d FROM sites WHERE site_id = $1`, [siteId]);
  if (!rows[0]) throw new HttpError(400, 'VALIDATION_ERROR', 'Site not found.');
  return rows[0].d;
}

async function onSiteCount(tx: Tx, workOrderId: string): Promise<number> {
  const { rows } = await tx.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM contractor_attendance WHERE work_order_id = $1 AND exit_time IS NULL',
    [workOrderId]
  );
  return rows[0].n;
}

export interface EntryWorker {
  contractor_worker_id: string;
  name: string;
  company_id: string;
  status: string;
  medical_fitness_valid: boolean;
  medical_fitness_expiry: string | null;
}

/**
 * Why a worker may not enter for a work order today (empty when entry is allowed). The single source of the
 * gate rules: the check-in itself and the gate lookup's preview both use it, so they can never disagree.
 */
export async function contractorEntryReasons(tx: Tx, wo: WorkOrderRow, worker: EntryWorker, today: string): Promise<string[]> {
  const facts = await tx.query<{
    company_status: string;
    insurance_expiry: string | null;
    contract_status: string;
    contract_end: string;
    contract_start: string;
    assigned: boolean;
    on_site_elsewhere: boolean;
    permit_ok: boolean;
  }>(
    `SELECT c.status AS company_status, c.insurance_expiry_date AS insurance_expiry,
            k.status AS contract_status, k.start_date AS contract_start, k.end_date AS contract_end,
            EXISTS (SELECT 1 FROM contractor_assignments a WHERE a.work_order_id = $1 AND a.contractor_worker_id = $2
                      AND a.status = 'ACTIVE' AND a.assigned_from <= $3::date AND a.assigned_to >= $3::date) AS assigned,
            EXISTS (SELECT 1 FROM contractor_attendance t WHERE t.contractor_worker_id = $2 AND t.exit_time IS NULL) AS on_site_elsewhere,
            EXISTS (SELECT 1 FROM contractor_permits t WHERE t.work_order_id = $1 AND t.status = 'ACTIVE'
                      AND t.issued_date <= now() AND t.expiry_date > now()) AS permit_ok
       FROM contractor_companies c, contractor_contracts k
      WHERE c.company_id = $4 AND k.contract_id = $5`,
    [wo.work_order_id, worker.contractor_worker_id, today, wo.company_id, wo.contract_id]
  );
  const f = facts.rows[0];

  const reasons: string[] = [];
  if (worker.company_id !== wo.company_id) reasons.push('The worker belongs to a different contractor company.');
  if (f.company_status !== 'ACTIVE') reasons.push(`The contractor company is ${f.company_status.toLowerCase()}.`);
  if (f.insurance_expiry && f.insurance_expiry < today) reasons.push(`The company's insurance expired on ${f.insurance_expiry}.`);
  if (f.contract_status !== 'ACTIVE' || today < f.contract_start || today > f.contract_end) reasons.push('The contract is not in force today.');
  if (wo.status === 'ON_HOLD') reasons.push('Work is on hold (stop-work order).');
  else if (!['APPROVED', 'ACTIVE'].includes(wo.status)) reasons.push(`The work order is ${wo.status.replace(/_/g, ' ').toLowerCase()}.`);
  if (today < wo.start_date || today > wo.end_date) reasons.push(`The work order runs ${wo.start_date} to ${wo.end_date}.`);
  if (worker.status !== 'ACTIVE') reasons.push(`The worker is ${worker.status.toLowerCase()}.`);
  if (!worker.medical_fitness_valid || (worker.medical_fitness_expiry && worker.medical_fitness_expiry < today)) {
    reasons.push('Medical fitness is not valid.');
  }
  if (!f.assigned) reasons.push('The worker is not assigned to this work order today.');
  if (f.on_site_elsewhere) reasons.push('The worker is already recorded as on site.');
  if (wo.safety_permit_required && !f.permit_ok) reasons.push('No valid permit to work has been issued.');
  if (reasons.length === 0 && (await onSiteCount(tx, wo.work_order_id)) >= wo.authorized_worker_count) {
    reasons.push(`The authorized headcount (${wo.authorized_worker_count}) is already on site.`);
  }
  return reasons;
}

export async function registerContractorRoutes(app: FastifyInstance, ctx: RouteContext): Promise<void> {
  // ---------------------------------------------------------------------------
  // Companies
  // ---------------------------------------------------------------------------
  app.get('/api/v1/contractors/companies', async request =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'CONTRACTOR_READ');
      const q = Paging.extend({ search: z.string().trim().max(100).optional(), status: z.enum(COMPANY_STATUSES).optional() }).parse(request.query);
      const where = `($1::text IS NULL OR c.status = $1)
        AND ($2::text IS NULL OR c.vendor_code ILIKE '%' || $2 || '%' OR o.legal_name ILIKE '%' || $2 || '%' OR coalesce(c.trade_name, o.trade_name, '') ILIKE '%' || $2 || '%')`;
      const params = [q.status ?? null, likePattern(q.search)];
      const { rows } = await tx.query(
        `SELECT c.company_id AS "id", c.vendor_code AS "vendorCode", coalesce(c.trade_name, o.trade_name, o.legal_name) AS "name",
                o.legal_name AS "legalName", c.contractor_classification AS "classification", c.safety_rating AS "safetyRating", c.status,
                c.insurance_expiry_date AS "insuranceExpiry", c.primary_contact_name AS "primaryContactName",
                (SELECT count(*) FROM contractor_workers w WHERE w.company_id = c.company_id AND w.status = 'ACTIVE')::int AS "activeWorkers",
                (SELECT count(*) FROM contractor_work_orders w WHERE w.company_id = c.company_id)::int AS "workOrders",
                count(*) OVER()::int AS "total"
           FROM contractor_companies c JOIN external_organizations o ON o.org_id = c.external_org_id
          WHERE ${where}
          ORDER BY 3 LIMIT $3 OFFSET $4`,
        [...params, q.limit, q.offset]
      );
      return withTotal(rows, q, () =>
        tx.query(`SELECT count(*)::int AS n FROM contractor_companies c JOIN external_organizations o ON o.org_id = c.external_org_id WHERE ${where}`, params)
      );
    })
  );

  app.get('/api/v1/contractors/companies/:id', async request =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'CONTRACTOR_READ');
      const { id } = request.params as { id: string };
      if (!isUuid(id)) throw notFound('Contractor company');
      const { rows } = await tx.query(
        `SELECT c.company_id AS "id", c.vendor_code AS "vendorCode", o.legal_name AS "legalName",
                coalesce(c.trade_name, o.trade_name) AS "tradeName", o.tax_identifier AS "taxIdentifier",
                c.contractor_classification AS "classification", c.safety_rating AS "safetyRating", c.status, c.status_reason AS "statusReason",
                c.primary_contact_name AS "primaryContactName", c.primary_contact_phone AS "primaryContactPhone",
                c.primary_contact_email AS "primaryContactEmail", c.insurance_policy_number AS "insurancePolicyNumber",
                c.insurance_expiry_date AS "insuranceExpiryDate", c.notes, c.created_at AS "createdAt", c.updated_at AS "updatedAt"
           FROM contractor_companies c JOIN external_organizations o ON o.org_id = c.external_org_id WHERE c.company_id = $1`,
        [id]
      );
      if (!rows[0]) throw notFound('Contractor company');
      const contracts = await tx.query(
        `SELECT contract_id AS "id", contract_number AS "contractNumber", title, contract_type AS "contractType",
                start_date AS "startDate", end_date AS "endDate", status
           FROM contractor_contracts WHERE company_id = $1 ORDER BY end_date DESC`,
        [id]
      );
      return { ...maskContacts(user, [rows[0] as Record<string, unknown>])[0], contracts: contracts.rows };
    })
  );

  app.post('/api/v1/contractors/companies', async (request, reply) =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'CONTRACTOR_WRITE');
      const b = CompanyInput.parse(request.body);

      // One legal entity, one record: reuse the canonical organization when the tax ID is already known.
      let orgId: string | undefined;
      if (b.taxIdentifier) {
        const existing = await tx.query<{ org_id: string }>('SELECT org_id FROM external_organizations WHERE tax_identifier = $1 LIMIT 1', [b.taxIdentifier]);
        orgId = existing.rows[0]?.org_id;
        if (orgId) {
          const dup = await tx.query('SELECT 1 FROM contractor_companies WHERE external_org_id = $1', [orgId]);
          if (dup.rowCount) throw new HttpError(409, 'DUPLICATE', 'This company (same tax identifier) is already registered as a contractor.');
        }
      }
      if (!orgId) {
        const org = await tx.query<{ org_id: string }>(
          `INSERT INTO external_organizations (tenant_id, code, legal_name, trade_name, tax_identifier)
           VALUES ($1, $2, $3, $4, $5) RETURNING org_id`,
          [user.tenantId, `CTR-${b.vendorCode}`, b.legalName, b.tradeName ?? null, b.taxIdentifier ?? null]
        );
        orgId = org.rows[0].org_id;
      }
      const { rows } = await tx.query<{ company_id: string }>(
        `INSERT INTO contractor_companies
           (tenant_id, external_org_id, vendor_code, trade_name, contractor_classification, safety_rating, status,
            primary_contact_name, primary_contact_phone, primary_contact_email, insurance_policy_number, insurance_expiry_date, notes,
            responsible_internal_manager_id)
         VALUES ($1, $2, $3, $4, $5, $6, 'ACTIVE', $7, $8, $9, $10, $11, $12, $13) RETURNING company_id`,
        [
          user.tenantId,
          orgId,
          b.vendorCode,
          b.tradeName ?? null,
          b.classification,
          b.safetyRating,
          b.primaryContactName ?? null,
          b.primaryContactPhone ?? null,
          b.primaryContactEmail ?? null,
          b.insurancePolicyNumber ?? null,
          b.insuranceExpiryDate ?? null,
          b.notes ?? null,
          user.userId,
        ]
      );
      const id = rows[0].company_id;
      await audit(tx, user, request.id, 'CONTRACTOR_COMPANY_REGISTERED', 'CONTRACTOR_COMPANY', id, {
        after: { vendorCode: b.vendorCode, legalName: b.legalName, classification: b.classification, safetyRating: b.safetyRating },
      });
      reply.code(201);
      return { id, vendorCode: b.vendorCode, status: 'ACTIVE' };
    })
  );

  app.patch('/api/v1/contractors/companies/:id', async request =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'CONTRACTOR_WRITE');
      const { id } = request.params as { id: string };
      if (!isUuid(id)) throw notFound('Contractor company');
      const b = CompanyPatch.parse(request.body);
      const cur = await tx.query('SELECT * FROM contractor_companies WHERE company_id = $1 FOR UPDATE', [id]);
      const before = cur.rows[0];
      if (!before) throw notFound('Contractor company');
      const statusChange = b.status && b.status !== before.status;
      if (statusChange && !b.reason) throw new HttpError(400, 'VALIDATION_ERROR', 'Give a reason for changing the status.');

      const cols: Record<string, unknown> = {
        trade_name: b.tradeName,
        contractor_classification: b.classification,
        safety_rating: b.safetyRating,
        primary_contact_name: b.primaryContactName,
        primary_contact_phone: b.primaryContactPhone,
        primary_contact_email: b.primaryContactEmail,
        insurance_policy_number: b.insurancePolicyNumber,
        insurance_expiry_date: b.insuranceExpiryDate,
        notes: b.notes,
        status: b.status,
        status_reason: statusChange ? b.reason : undefined,
      };
      const set = Object.entries(cols).filter(([, v]) => v !== undefined);
      if (!set.length) return { id, status: before.status };
      await tx.query(
        `UPDATE contractor_companies SET ${set.map(([k], i) => `${k} = $${i + 2}`).join(', ')}, updated_at = now() WHERE company_id = $1`,
        [id, ...set.map(([, v]) => v)]
      );
      const changed = Object.fromEntries(set.map(([k]) => [k, before[k] ?? null]));
      await audit(tx, user, request.id, statusChange ? 'CONTRACTOR_COMPANY_STATUS_CHANGED' : 'CONTRACTOR_COMPANY_UPDATED', 'CONTRACTOR_COMPANY', id, {
        before: changed,
        after: Object.fromEntries(set),
        reason: b.reason ?? null,
      });
      // Suspending a company stops its people at the gate; anyone already inside is reported, not ejected.
      return { id, status: b.status ?? before.status };
    })
  );

  // ---------------------------------------------------------------------------
  // Contracts
  // ---------------------------------------------------------------------------
  app.post('/api/v1/contractors/companies/:id/contracts', async (request, reply) =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'CONTRACTOR_WRITE');
      const { id } = request.params as { id: string };
      if (!isUuid(id)) throw notFound('Contractor company');
      const b = ContractInput.parse(request.body);
      const company = await tx.query<{ status: string }>('SELECT status FROM contractor_companies WHERE company_id = $1', [id]);
      if (!company.rows[0]) throw notFound('Contractor company');
      if (company.rows[0].status !== 'ACTIVE') throw new HttpError(409, 'INVALID_STATE', 'Contracts can be added to active companies only.');
      if (b.authorizedSiteIds?.length) {
        const sites = await tx.query<{ n: number }>('SELECT count(*)::int AS n FROM sites WHERE site_id = ANY($1)', [b.authorizedSiteIds]);
        if (sites.rows[0].n !== new Set(b.authorizedSiteIds).size) throw new HttpError(400, 'VALIDATION_ERROR', 'Unknown site in authorizedSiteIds.');
      }
      const { rows } = await tx.query<{ contract_id: string }>(
        `INSERT INTO contractor_contracts
           (tenant_id, company_id, contract_number, title, start_date, end_date, status, contract_type, scope_of_work,
            authorized_site_ids, contract_owner_user_id, approval_state)
         VALUES ($1, $2, $3, $4, $5, $6, 'ACTIVE', $7, $8, $9, $10, 'APPROVED') RETURNING contract_id`,
        [
          user.tenantId,
          id,
          b.contractNumber,
          b.title,
          b.startDate,
          b.endDate,
          b.contractType,
          b.scopeOfWork ?? null,
          b.authorizedSiteIds?.length ? JSON.stringify(b.authorizedSiteIds) : null,
          user.userId,
        ]
      );
      const contractId = rows[0].contract_id;
      await audit(tx, user, request.id, 'CONTRACTOR_CONTRACT_CREATED', 'CONTRACTOR_CONTRACT', contractId, {
        after: { companyId: id, contractNumber: b.contractNumber, startDate: b.startDate, endDate: b.endDate },
      });
      reply.code(201);
      return { id: contractId, contractNumber: b.contractNumber, status: 'ACTIVE' };
    })
  );

  app.patch('/api/v1/contractors/contracts/:id', async request =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'CONTRACTOR_WRITE');
      const { id } = request.params as { id: string };
      if (!isUuid(id)) throw notFound('Contract');
      const b = ContractPatch.parse(request.body);
      const cur = await tx.query<{ status: string }>('SELECT status FROM contractor_contracts WHERE contract_id = $1 FOR UPDATE', [id]);
      if (!cur.rows[0]) throw notFound('Contract');
      if (['TERMINATED', 'CLOSED'].includes(cur.rows[0].status)) {
        throw new HttpError(409, 'INVALID_STATE', `The contract is ${cur.rows[0].status.toLowerCase()} and cannot change.`);
      }
      await tx.query('UPDATE contractor_contracts SET status = $2, updated_at = now() WHERE contract_id = $1', [id, b.status]);
      await audit(tx, user, request.id, 'CONTRACTOR_CONTRACT_STATUS_CHANGED', 'CONTRACTOR_CONTRACT', id, {
        before: { status: cur.rows[0].status },
        after: { status: b.status },
        reason: b.reason,
      });
      return { id, status: b.status };
    })
  );

  app.get('/api/v1/contractors/contracts', async request =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'CONTRACTOR_READ');
      const q = z.object({ companyId: Uuid.optional(), activeOnly: z.enum(['true', 'false']).optional() }).parse(request.query);
      const { rows } = await tx.query(
        `SELECT k.contract_id AS "id", k.contract_number AS "contractNumber", k.title, k.company_id AS "companyId",
                coalesce(c.trade_name, o.trade_name, o.legal_name) AS "companyName", k.start_date AS "startDate", k.end_date AS "endDate", k.status
           FROM contractor_contracts k
           JOIN contractor_companies c ON c.company_id = k.company_id
           JOIN external_organizations o ON o.org_id = c.external_org_id
          WHERE ($1::uuid IS NULL OR k.company_id = $1)
            AND ($2::boolean IS NOT TRUE OR (k.status = 'ACTIVE' AND k.end_date >= current_date AND c.status = 'ACTIVE'))
          ORDER BY 5, k.end_date DESC LIMIT 500`,
        [q.companyId ?? null, q.activeOnly === 'true']
      );
      return { items: rows };
    })
  );

  // ---------------------------------------------------------------------------
  // Workers
  // ---------------------------------------------------------------------------
  app.get('/api/v1/contractors/workers', async request =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'CONTRACTOR_READ');
      const q = Paging.extend({
        companyId: Uuid.optional(),
        status: z.enum(WORKER_STATUSES).optional(),
        search: z.string().trim().max(100).optional(),
      }).parse(request.query);
      const where = `($1::uuid IS NULL OR w.company_id = $1) AND ($2::text IS NULL OR w.status = $2)
        AND ($3::text IS NULL OR p.display_name ILIKE '%' || $3 || '%' OR w.badge_number ILIKE '%' || $3 || '%')`;
      const params = [q.companyId ?? null, q.status ?? null, likePattern(q.search)];
      const { rows } = await tx.query(
        `SELECT w.contractor_worker_id AS "id", p.display_name AS "name", w.badge_number AS "badgeNumber", w.trade_skill AS "tradeSkill",
                w.designation, w.worker_category AS "category", w.company_id AS "companyId",
                coalesce(c.trade_name, o.trade_name, o.legal_name) AS "companyName",
                w.medical_fitness_valid AS "medicalFitnessValid", w.medical_fitness_expiry AS "medicalFitnessExpiry", w.status,
                EXISTS (SELECT 1 FROM contractor_attendance a WHERE a.contractor_worker_id = w.contractor_worker_id AND a.exit_time IS NULL) AS "onSite",
                count(*) OVER()::int AS "total"
           FROM contractor_workers w
           JOIN persons p ON p.person_id = w.person_id
           JOIN contractor_companies c ON c.company_id = w.company_id
           JOIN external_organizations o ON o.org_id = c.external_org_id
          WHERE ${where}
          ORDER BY p.display_name LIMIT $4 OFFSET $5`,
        [...params, q.limit, q.offset]
      );
      return withTotal(rows, q, () =>
        tx.query(`SELECT count(*)::int AS n FROM contractor_workers w JOIN persons p ON p.person_id = w.person_id WHERE ${where}`, params)
      );
    })
  );

  app.post('/api/v1/contractors/workers', async (request, reply) =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'CONTRACTOR_WRITE');
      const b = WorkerInput.parse(request.body);
      const company = await tx.query<{ status: string }>('SELECT status FROM contractor_companies WHERE company_id = $1', [b.companyId]);
      if (!company.rows[0]) throw new HttpError(400, 'VALIDATION_ERROR', 'Contractor company not found.');
      if (company.rows[0].status !== 'ACTIVE') throw new HttpError(409, 'INVALID_STATE', 'Workers can be added to active companies only.');
      const person = await tx.query<{ person_id: string }>(
        `INSERT INTO persons (tenant_id, first_name, last_name, display_name, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $5) RETURNING person_id`,
        [user.tenantId, b.firstName, b.lastName, `${b.firstName} ${b.lastName}`, user.userId]
      );
      const { rows } = await tx.query<{ contractor_worker_id: string }>(
        `INSERT INTO contractor_workers
           (tenant_id, company_id, person_id, badge_number, trade_skill, full_name, designation, worker_category, phone, email,
            medical_fitness_valid, medical_fitness_expiry, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, TRUE, $11, 'ACTIVE') RETURNING contractor_worker_id`,
        [
          user.tenantId,
          b.companyId,
          person.rows[0].person_id,
          b.badgeNumber,
          b.tradeSkill,
          `${b.firstName} ${b.lastName}`,
          b.designation ?? null,
          b.workerCategory,
          b.phone ?? null,
          b.email ?? null,
          b.medicalFitnessExpiry ?? null,
        ]
      );
      const id = rows[0].contractor_worker_id;
      await audit(tx, user, request.id, 'CONTRACTOR_WORKER_REGISTERED', 'CONTRACTOR_WORKER', id, {
        after: { companyId: b.companyId, badgeNumber: b.badgeNumber, tradeSkill: b.tradeSkill },
      });
      reply.code(201);
      return { id, badgeNumber: b.badgeNumber, status: 'ACTIVE' };
    })
  );

  app.patch('/api/v1/contractors/workers/:id', async request =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'CONTRACTOR_WRITE');
      const { id } = request.params as { id: string };
      if (!isUuid(id)) throw notFound('Worker');
      const b = WorkerPatch.parse(request.body);
      const cur = await tx.query('SELECT * FROM contractor_workers WHERE contractor_worker_id = $1 FOR UPDATE', [id]);
      const before = cur.rows[0];
      if (!before) throw notFound('Worker');
      const statusChange = b.status && b.status !== before.status;
      if (statusChange && !b.reason) throw new HttpError(400, 'VALIDATION_ERROR', 'Give a reason for changing the status.');
      const cols: Record<string, unknown> = {
        trade_skill: b.tradeSkill,
        designation: b.designation,
        phone: b.phone,
        email: b.email,
        medical_fitness_valid: b.medicalFitnessValid,
        medical_fitness_expiry: b.medicalFitnessExpiry,
        status: b.status,
        status_reason: statusChange ? b.reason : undefined,
      };
      const set = Object.entries(cols).filter(([, v]) => v !== undefined);
      if (!set.length) return { id, status: before.status };
      await tx.query(
        `UPDATE contractor_workers SET ${set.map(([k], i) => `${k} = $${i + 2}`).join(', ')}, updated_at = now() WHERE contractor_worker_id = $1`,
        [id, ...set.map(([, v]) => v)]
      );
      // A worker who may no longer work loses their active assignments.
      if (statusChange && b.status !== 'ACTIVE') {
        await tx.query(
          "UPDATE contractor_assignments SET status = 'SUSPENDED', updated_at = now() WHERE contractor_worker_id = $1 AND status = 'ACTIVE'",
          [id]
        );
      }
      await audit(tx, user, request.id, statusChange ? 'CONTRACTOR_WORKER_STATUS_CHANGED' : 'CONTRACTOR_WORKER_UPDATED', 'CONTRACTOR_WORKER', id, {
        before: Object.fromEntries(set.map(([k]) => [k, before[k] ?? null])),
        after: Object.fromEntries(set),
        reason: b.reason ?? null,
      });
      return { id, status: b.status ?? before.status };
    })
  );

  // ---------------------------------------------------------------------------
  // Work orders
  // ---------------------------------------------------------------------------
  app.get('/api/v1/contractors/work-orders', async request =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'CONTRACTOR_READ');
      const q = Paging.extend({
        status: z.enum(WO_STATUSES).optional(),
        open: z.enum(['true', 'false']).optional(),
        siteId: Uuid.optional(),
        companyId: Uuid.optional(),
        search: z.string().trim().max(100).optional(),
      }).parse(request.query);
      if (q.siteId) requireSite(user, q.siteId);
      const where = `($1::text IS NULL OR w.status = $1)
        AND ($2::boolean IS NOT TRUE OR w.status = ANY($7::text[]))
        AND ($3::uuid IS NULL OR w.site_id = $3)
        AND ($4::uuid[] IS NULL OR w.site_id = ANY($4))
        AND ($5::uuid IS NULL OR w.company_id = $5)
        AND ($6::text IS NULL OR w.reference_number ILIKE '%' || $6 || '%' OR coalesce(w.title, '') ILIKE '%' || $6 || '%')`;
      const params = [q.status ?? null, q.open === 'true', q.siteId ?? null, siteScope(user), q.companyId ?? null, likePattern(q.search), OPEN_WO];
      const { rows } = await tx.query(
        `SELECT w.work_order_id AS "id", w.reference_number AS "referenceNumber", w.title, w.work_category AS "workCategory",
                w.status, w.site_id AS "siteId", s.name AS "siteName", w.company_id AS "companyId",
                coalesce(c.trade_name, o.trade_name, o.legal_name) AS "companyName", w.authorized_worker_count AS "authorizedWorkers",
                (SELECT count(*) FROM contractor_assignments a WHERE a.work_order_id = w.work_order_id AND a.status = 'ACTIVE')::int AS "assignedWorkers",
                (SELECT count(*) FROM contractor_attendance a WHERE a.work_order_id = w.work_order_id AND a.exit_time IS NULL)::int AS "onSite",
                w.safety_permit_required AS "permitRequired", w.start_date AS "startDate", w.end_date AS "endDate",
                w.created_by AS "createdBy", count(*) OVER()::int AS "total"
           FROM contractor_work_orders w
           JOIN sites s ON s.site_id = w.site_id
           JOIN contractor_companies c ON c.company_id = w.company_id
           JOIN external_organizations o ON o.org_id = c.external_org_id
          WHERE ${where}
          ORDER BY w.start_date DESC, w.reference_number LIMIT $8 OFFSET $9`,
        [...params, q.limit, q.offset]
      );
      return withTotal(rows, q, () => tx.query(`SELECT count(*)::int AS n FROM contractor_work_orders w WHERE ${where}`, params));
    })
  );

  app.get('/api/v1/contractors/work-orders/:id', async request =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'CONTRACTOR_READ');
      const { id } = request.params as { id: string };
      if (!isUuid(id)) throw notFound('Work order');
      const { rows } = await tx.query(
        `SELECT w.work_order_id AS "id", w.reference_number AS "referenceNumber", w.title, w.scope_of_work AS "scopeOfWork",
                w.work_category AS "workCategory", w.work_location AS "workLocation", w.status, w.site_id AS "siteId", s.name AS "siteName",
                w.company_id AS "companyId", coalesce(c.trade_name, o.trade_name, o.legal_name) AS "companyName",
                w.contract_id AS "contractId", k.contract_number AS "contractNumber",
                w.authorized_worker_count AS "authorizedWorkers", w.safety_permit_required AS "permitRequired",
                w.start_date AS "startDate", w.end_date AS "endDate", w.created_by AS "createdBy", cu.full_name AS "createdByName",
                w.decided_by AS "decidedBy", du.full_name AS "decidedByName", w.decided_at AS "decidedAt", w.decision_reason AS "decisionReason",
                w.created_at AS "createdAt"
           FROM contractor_work_orders w
           JOIN sites s ON s.site_id = w.site_id
           JOIN contractor_companies c ON c.company_id = w.company_id
           JOIN external_organizations o ON o.org_id = c.external_org_id
           JOIN contractor_contracts k ON k.contract_id = w.contract_id
           LEFT JOIN users cu ON cu.user_id = w.created_by
           LEFT JOIN users du ON du.user_id = w.decided_by
          WHERE w.work_order_id = $1 AND ($2::uuid[] IS NULL OR w.site_id = ANY($2))`,
        [id, siteScope(user)]
      );
      if (!rows[0]) throw notFound('Work order');
      const assignments = await tx.query(
        `SELECT a.assignment_id AS "id", a.contractor_worker_id AS "workerId", p.display_name AS "workerName", cw.badge_number AS "badgeNumber",
                cw.trade_skill AS "tradeSkill", a.assigned_from AS "assignedFrom", a.assigned_to AS "assignedTo", a.shift_pattern AS "shiftPattern",
                a.status, EXISTS (SELECT 1 FROM contractor_attendance t WHERE t.contractor_worker_id = a.contractor_worker_id AND t.work_order_id = a.work_order_id AND t.exit_time IS NULL) AS "onSite"
           FROM contractor_assignments a
           JOIN contractor_workers cw ON cw.contractor_worker_id = a.contractor_worker_id
           JOIN persons p ON p.person_id = cw.person_id
          WHERE a.work_order_id = $1 ORDER BY a.status, p.display_name`,
        [id]
      );
      const permits = await tx.query(
        `SELECT t.permit_id AS "id", t.permit_type AS "permitType", z.name AS "zoneName", t.issued_date AS "validFrom",
                t.expiry_date AS "validTo", t.status
           FROM contractor_permits t JOIN zones z ON z.zone_id = t.zone_id
          WHERE t.work_order_id = $1 ORDER BY t.issued_date DESC`,
        [id]
      );
      return { ...rows[0], assignments: assignments.rows, permits: permits.rows };
    })
  );

  app.post('/api/v1/contractors/work-orders', async (request, reply) =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'CONTRACTOR_WRITE');
      const b = WorkOrderInput.parse(request.body);
      requireSite(user, b.siteId);
      const k = await tx.query<{ company_id: string; status: string; start_date: string; end_date: string; authorized_site_ids: string[] | null; company_status: string }>(
        `SELECT k.company_id, k.status, k.start_date, k.end_date, k.authorized_site_ids, c.status AS company_status
           FROM contractor_contracts k JOIN contractor_companies c ON c.company_id = k.company_id WHERE k.contract_id = $1`,
        [b.contractId]
      );
      const contract = k.rows[0];
      if (!contract) throw new HttpError(400, 'VALIDATION_ERROR', 'Contract not found.');
      if (contract.company_status !== 'ACTIVE') throw new HttpError(409, 'INVALID_STATE', 'The contractor company is not active.');
      if (contract.status !== 'ACTIVE') throw new HttpError(409, 'INVALID_STATE', 'The contract is not active.');
      if (b.startDate < contract.start_date || b.endDate > contract.end_date) {
        throw new HttpError(400, 'VALIDATION_ERROR', `Work must fall within the contract period (${contract.start_date} to ${contract.end_date}).`);
      }
      if (contract.authorized_site_ids?.length && !contract.authorized_site_ids.includes(b.siteId)) {
        throw new HttpError(400, 'VALIDATION_ERROR', 'The contract does not cover this site.');
      }
      const ref = referenceNumber('CWO');
      const { rows } = await tx.query<{ work_order_id: string }>(
        `INSERT INTO contractor_work_orders
           (reference_number, tenant_id, site_id, contract_id, company_id, work_order_number, title, scope_of_work, work_category,
            work_location, authorized_worker_count, safety_permit_required, start_date, end_date, stage, status, approval_state,
            created_by, updated_by, responsible_internal_manager_id)
         VALUES ($1, $2, $3, $4, $5, $1, $6, $7, $8, $9, $10, $11, $12, $13, 'APPROVAL', 'PENDING_APPROVAL', 'PENDING', $14, $14, $14)
         RETURNING work_order_id`,
        [
          ref,
          user.tenantId,
          b.siteId,
          b.contractId,
          contract.company_id,
          b.title,
          b.scopeOfWork,
          b.workCategory,
          b.workLocation ?? null,
          b.authorizedWorkerCount,
          b.safetyPermitRequired,
          b.startDate,
          b.endDate,
          user.userId,
        ]
      );
      const id = rows[0].work_order_id;
      await audit(tx, user, request.id, 'CONTRACTOR_WORK_ORDER_CREATED', 'CONTRACTOR_WORK_ORDER', id, {
        after: { referenceNumber: ref, siteId: b.siteId, companyId: contract.company_id, authorizedWorkers: b.authorizedWorkerCount, status: 'PENDING_APPROVAL' },
      });
      reply.code(201);
      return { id, referenceNumber: ref, status: 'PENDING_APPROVAL' };
    })
  );

  const Decision = z.object({ reason: z.string().trim().max(1000).optional() });
  const RequiredReason = z.object({ reason: Reason });

  /** Moves a work order between states after checking permission, site, segregation of duties and the source state. */
  async function transition(
    request: Parameters<RouteContext['asUser']>[0],
    opts: {
      permission: 'CONTRACTOR_APPROVE' | 'CONTRACTOR_WRITE';
      from: string[];
      to: string;
      stage: string;
      action: string;
      reasonRequired?: boolean;
      decision?: boolean;
      nobodyOnSite?: boolean;
    }
  ) {
    return ctx.asUser(request, async (tx, user) => {
      const wo = await lockWorkOrder(tx, user, (request.params as { id: string }).id);
      authorize(user, opts.permission, {
        siteId: wo.site_id,
        ownerId: opts.decision ? (wo.created_by ?? undefined) : undefined,
        currentState: wo.status,
      });
      if (!opts.from.includes(wo.status)) {
        throw new HttpError(409, 'INVALID_STATE', `The work order is ${wo.status.replace(/_/g, ' ').toLowerCase()}; this action is not possible.`);
      }
      const { reason } = (opts.reasonRequired ? RequiredReason : Decision).parse(request.body ?? {});
      if (opts.nobodyOnSite) {
        const inside = await onSiteCount(tx, wo.work_order_id);
        if (inside > 0) throw new HttpError(409, 'WORKERS_ON_SITE', `${inside} worker(s) are still on site; check them out first.`);
      }
      await tx.query(
        `UPDATE contractor_work_orders
            SET status = $2::text, stage = $3::text, version = version + 1, updated_by = $4::uuid, updated_at = now(),
                decided_by = CASE WHEN $5::boolean THEN $4::uuid ELSE decided_by END,
                decided_at = CASE WHEN $5::boolean THEN now() ELSE decided_at END,
                decision_reason = CASE WHEN $5::boolean THEN $6::text ELSE decision_reason END,
                approval_state = CASE WHEN $2::text = 'APPROVED' THEN 'APPROVED' WHEN $2::text = 'REJECTED' THEN 'REJECTED' ELSE approval_state END,
                closed_at = CASE WHEN $2::text IN ('COMPLETED', 'CANCELLED', 'REJECTED') THEN now() ELSE closed_at END
          WHERE work_order_id = $1`,
        [wo.work_order_id, opts.to, opts.stage, user.userId, !!opts.decision, reason ?? null]
      );
      if (['COMPLETED', 'CANCELLED', 'REJECTED'].includes(opts.to)) {
        await tx.query(
          `UPDATE contractor_assignments SET status = CASE WHEN $2::text = 'COMPLETED' THEN 'COMPLETED' ELSE 'CANCELLED' END, updated_at = now()
            WHERE work_order_id = $1 AND status = 'ACTIVE'`,
          [wo.work_order_id, opts.to]
        );
      }
      await audit(tx, user, request.id, opts.action, 'CONTRACTOR_WORK_ORDER', wo.work_order_id, {
        before: { status: wo.status },
        after: { status: opts.to },
        reason: reason ?? null,
      });
      return { id: wo.work_order_id, referenceNumber: wo.reference_number, status: opts.to };
    });
  }

  app.post('/api/v1/contractors/work-orders/:id/approve', async request =>
    transition(request, { permission: 'CONTRACTOR_APPROVE', from: ['PENDING_APPROVAL'], to: 'APPROVED', stage: 'SCHEDULED', action: 'CONTRACTOR_WORK_ORDER_APPROVED', decision: true })
  );
  app.post('/api/v1/contractors/work-orders/:id/reject', async request =>
    transition(request, { permission: 'CONTRACTOR_APPROVE', from: ['PENDING_APPROVAL'], to: 'REJECTED', stage: 'CLOSED', action: 'CONTRACTOR_WORK_ORDER_REJECTED', decision: true, reasonRequired: true })
  );
  app.post('/api/v1/contractors/work-orders/:id/hold', async request =>
    transition(request, { permission: 'CONTRACTOR_APPROVE', from: ['APPROVED', 'ACTIVE'], to: 'ON_HOLD', stage: 'SUSPENDED', action: 'CONTRACTOR_WORK_ORDER_HELD', reasonRequired: true })
  );
  app.post('/api/v1/contractors/work-orders/:id/resume', async request =>
    transition(request, { permission: 'CONTRACTOR_APPROVE', from: ['ON_HOLD'], to: 'APPROVED', stage: 'SCHEDULED', action: 'CONTRACTOR_WORK_ORDER_RESUMED' })
  );
  app.post('/api/v1/contractors/work-orders/:id/complete', async request =>
    transition(request, { permission: 'CONTRACTOR_WRITE', from: ['APPROVED', 'ACTIVE', 'ON_HOLD'], to: 'COMPLETED', stage: 'CLOSED', action: 'CONTRACTOR_WORK_ORDER_COMPLETED', nobodyOnSite: true })
  );
  app.post('/api/v1/contractors/work-orders/:id/cancel', async request =>
    transition(request, { permission: 'CONTRACTOR_WRITE', from: ['PENDING_APPROVAL', 'APPROVED', 'ON_HOLD'], to: 'CANCELLED', stage: 'CLOSED', action: 'CONTRACTOR_WORK_ORDER_CANCELLED', reasonRequired: true, nobodyOnSite: true })
  );

  // ---------------------------------------------------------------------------
  // Assignments
  // ---------------------------------------------------------------------------
  app.post('/api/v1/contractors/work-orders/:id/assignments', async (request, reply) =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'CONTRACTOR_WRITE');
      const wo = await lockWorkOrder(tx, user, (request.params as { id: string }).id);
      requireSite(user, wo.site_id);
      if (!['PENDING_APPROVAL', 'APPROVED', 'ACTIVE'].includes(wo.status)) {
        throw new HttpError(409, 'INVALID_STATE', 'Workers can be assigned to open work orders only.');
      }
      const b = AssignInput.parse(request.body);
      const from = b.assignedFrom ?? wo.start_date;
      const to = b.assignedTo ?? wo.end_date;
      if (from < wo.start_date || to > wo.end_date) {
        throw new HttpError(400, 'VALIDATION_ERROR', `The assignment must fall within the work order (${wo.start_date} to ${wo.end_date}).`);
      }
      const w = await tx.query<{ company_id: string; status: string; medical_fitness_valid: boolean }>(
        'SELECT company_id, status, medical_fitness_valid FROM contractor_workers WHERE contractor_worker_id = $1',
        [b.workerId]
      );
      const worker = w.rows[0];
      if (!worker) throw new HttpError(400, 'VALIDATION_ERROR', 'Worker not found.');
      if (worker.company_id !== wo.company_id) throw new HttpError(400, 'VALIDATION_ERROR', 'The worker belongs to a different contractor company.');
      if (worker.status !== 'ACTIVE') throw new HttpError(409, 'INVALID_STATE', 'Only active workers can be assigned.');
      const active = await tx.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM contractor_assignments WHERE work_order_id = $1 AND status = 'ACTIVE'",
        [wo.work_order_id]
      );
      if (active.rows[0].n >= wo.authorized_worker_count) {
        throw new HttpError(409, 'HEADCOUNT_EXCEEDED', `The work order authorizes ${wo.authorized_worker_count} worker(s); all places are taken.`);
      }
      const { rows } = await tx.query<{ assignment_id: string }>(
        `INSERT INTO contractor_assignments
           (tenant_id, work_order_id, contractor_worker_id, assigned_from, assigned_to, status, site_id, shift_pattern, eligibility_status, created_by)
         VALUES ($1, $2, $3, $4, $5, 'ACTIVE', $6, $7, $8, $9) RETURNING assignment_id`,
        [user.tenantId, wo.work_order_id, b.workerId, from, to, wo.site_id, b.shiftPattern, worker.medical_fitness_valid ? 'ELIGIBLE' : 'INELIGIBLE', user.userId]
      );
      await audit(tx, user, request.id, 'CONTRACTOR_WORKER_ASSIGNED', 'CONTRACTOR_WORK_ORDER', wo.work_order_id, {
        after: { workerId: b.workerId, assignedFrom: from, assignedTo: to },
      });
      reply.code(201);
      return { id: rows[0].assignment_id, status: 'ACTIVE' };
    })
  );

  app.post('/api/v1/contractors/work-orders/:id/assignments/:assignmentId/end', async request =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'CONTRACTOR_WRITE');
      const wo = await lockWorkOrder(tx, user, (request.params as { id: string }).id);
      const { assignmentId } = request.params as { assignmentId: string };
      if (!isUuid(assignmentId)) throw notFound('Assignment');
      const { reason } = RequiredReason.parse(request.body ?? {});
      const cur = await tx.query<{ status: string; contractor_worker_id: string }>(
        'SELECT status, contractor_worker_id FROM contractor_assignments WHERE assignment_id = $1 AND work_order_id = $2 FOR UPDATE',
        [assignmentId, wo.work_order_id]
      );
      if (!cur.rows[0]) throw notFound('Assignment');
      if (cur.rows[0].status !== 'ACTIVE') throw new HttpError(409, 'INVALID_STATE', 'The assignment has already ended.');
      await tx.query("UPDATE contractor_assignments SET status = 'CANCELLED', updated_at = now() WHERE assignment_id = $1", [assignmentId]);
      await audit(tx, user, request.id, 'CONTRACTOR_ASSIGNMENT_ENDED', 'CONTRACTOR_WORK_ORDER', wo.work_order_id, {
        before: { assignmentId, status: 'ACTIVE' },
        after: { assignmentId, status: 'CANCELLED', workerId: cur.rows[0].contractor_worker_id },
        reason,
      });
      return { id: assignmentId, status: 'CANCELLED' };
    })
  );

  // ---------------------------------------------------------------------------
  // Permits to work (issued by EHS)
  // ---------------------------------------------------------------------------
  app.post('/api/v1/contractors/work-orders/:id/permits', async (request, reply) =>
    ctx.asUser(request, async (tx, user) => {
      const wo = await lockWorkOrder(tx, user, (request.params as { id: string }).id);
      authorize(user, 'PTW_APPROVE', { siteId: wo.site_id });
      if (!['APPROVED', 'ACTIVE', 'ON_HOLD'].includes(wo.status)) {
        throw new HttpError(409, 'INVALID_STATE', 'Permits are issued for approved work orders.');
      }
      const b = PermitInput.parse(request.body);
      const zone = await tx.query('SELECT 1 FROM zones WHERE zone_id = $1 AND site_id = $2', [b.zoneId, wo.site_id]);
      if (!zone.rowCount) throw new HttpError(400, 'VALIDATION_ERROR', 'The zone is not at the work order site.');
      const { rows } = await tx.query<{ permit_id: string }>(
        `INSERT INTO contractor_permits (tenant_id, work_order_id, permit_type, zone_id, issued_date, expiry_date, status)
         VALUES ($1, $2, $3, $4, $5, $6, 'ACTIVE') RETURNING permit_id`,
        [user.tenantId, wo.work_order_id, b.permitType, b.zoneId, b.validFrom, b.validTo]
      );
      await audit(tx, user, request.id, 'CONTRACTOR_PERMIT_ISSUED', 'CONTRACTOR_WORK_ORDER', wo.work_order_id, {
        after: { permitId: rows[0].permit_id, permitType: b.permitType, zoneId: b.zoneId, validFrom: b.validFrom, validTo: b.validTo },
      });
      reply.code(201);
      return { id: rows[0].permit_id, status: 'ACTIVE' };
    })
  );

  app.post('/api/v1/contractors/work-orders/:id/permits/:permitId/revoke', async request =>
    ctx.asUser(request, async (tx, user) => {
      const wo = await lockWorkOrder(tx, user, (request.params as { id: string }).id);
      authorize(user, 'PTW_APPROVE', { siteId: wo.site_id });
      const { permitId } = request.params as { permitId: string };
      if (!isUuid(permitId)) throw notFound('Permit');
      const { reason } = RequiredReason.parse(request.body ?? {});
      const res = await tx.query(
        "UPDATE contractor_permits SET status = 'REVOKED' WHERE permit_id = $1 AND work_order_id = $2 AND status = 'ACTIVE'",
        [permitId, wo.work_order_id]
      );
      if (!res.rowCount) throw new HttpError(409, 'INVALID_STATE', 'The permit is not active.');
      await audit(tx, user, request.id, 'CONTRACTOR_PERMIT_REVOKED', 'CONTRACTOR_WORK_ORDER', wo.work_order_id, { after: { permitId }, reason });
      return { id: permitId, status: 'REVOKED' };
    })
  );

  // ---------------------------------------------------------------------------
  // Gate attendance
  // ---------------------------------------------------------------------------
  app.post('/api/v1/contractors/attendance/check-in', async (request, reply) =>
    ctx.asUser(request, async (tx, user) => {
      const b = CheckInInput.parse(request.body);
      const wo = await lockWorkOrder(tx, user, b.workOrderId);
      authorize(user, 'CONTRACTOR_GATE_CHECKIN', { siteId: wo.site_id, gateId: b.gateId });
      const gate = await tx.query('SELECT 1 FROM gates WHERE gate_id = $1 AND site_id = $2 AND is_active', [b.gateId, wo.site_id]);
      if (!gate.rowCount) throw new HttpError(400, 'VALIDATION_ERROR', 'The gate is not an active gate of the work order site.');

      const w = await tx.query<EntryWorker>(
        `SELECT w.contractor_worker_id, p.display_name AS name, w.company_id, w.status, w.medical_fitness_valid, w.medical_fitness_expiry
           FROM contractor_workers w JOIN persons p ON p.person_id = w.person_id
          WHERE ${b.workerId ? 'w.contractor_worker_id = $1' : 'upper(w.badge_number) = upper($1)'}`,
        [b.workerId ?? b.badgeNumber]
      );
      const worker = w.rows[0];
      if (!worker) throw new HttpError(404, 'NOT_FOUND', 'No contractor worker with this badge.');

      const today = await siteToday(tx, wo.site_id);
      const reasons = await contractorEntryReasons(tx, wo, worker, today);

      if (reasons.length) {
        // The refusal is part of the security record: it is committed even though entry is denied.
        await tx.query(
          `INSERT INTO gate_events (tenant_id, site_id, gate_id, source_domain, source_transaction_id, event_type, result, reason, actor_id)
           VALUES ($1, $2, $3, 'CONTRACTOR', $4, 'ENTRY', 'DENIED', $5, $6)`,
          [user.tenantId, wo.site_id, b.gateId, worker.contractor_worker_id, reasons.join(' '), user.userId]
        );
        await audit(tx, user, request.id, 'CONTRACTOR_ENTRY_DENIED', 'CONTRACTOR_WORKER', worker.contractor_worker_id, {
          after: { workOrderId: wo.work_order_id, gateId: b.gateId, reasons },
        });
        reply.code(409);
        return {
          error: { code: 'ENTRY_DENIED', message: `Entry refused for ${worker.name}.`, reasons, requestId: request.id },
        };
      }

      const { rows } = await tx.query<{ attendance_id: string }>(
        `INSERT INTO contractor_attendance
           (tenant_id, site_id, work_order_id, contractor_worker_id, shift_date, entry_time, gate_id, presence_status, operator_user_id,
            assignment_id)
         VALUES ($1, $2, $3, $4, $5, now(), $6, 'CHECKED_IN', $7,
                 (SELECT assignment_id FROM contractor_assignments WHERE work_order_id = $3 AND contractor_worker_id = $4 AND status = 'ACTIVE' LIMIT 1))
         RETURNING attendance_id`,
        [user.tenantId, wo.site_id, wo.work_order_id, worker.contractor_worker_id, today, b.gateId, user.userId]
      );
      await tx.query(
        `INSERT INTO gate_events (tenant_id, site_id, gate_id, source_domain, source_transaction_id, event_type, result, actor_id)
         VALUES ($1, $2, $3, 'CONTRACTOR', $4, 'ENTRY', 'GRANTED', $5)`,
        [user.tenantId, wo.site_id, b.gateId, worker.contractor_worker_id, user.userId]
      );
      if (wo.status === 'APPROVED') {
        await tx.query("UPDATE contractor_work_orders SET status = 'ACTIVE', stage = 'ACTIVE', updated_at = now() WHERE work_order_id = $1", [wo.work_order_id]);
      }
      await audit(tx, user, request.id, 'CONTRACTOR_CHECKED_IN', 'CONTRACTOR_WORKER', worker.contractor_worker_id, {
        after: { attendanceId: rows[0].attendance_id, workOrderId: wo.work_order_id, gateId: b.gateId },
      });
      reply.code(201);
      return { id: rows[0].attendance_id, workerName: worker.name, status: 'CHECKED_IN' };
    })
  );

  app.post('/api/v1/contractors/attendance/:id/check-out', async request =>
    ctx.asUser(request, async (tx, user) => {
      const { id } = request.params as { id: string };
      if (!isUuid(id)) throw notFound('Attendance record');
      const { gateId } = z.object({ gateId: Uuid }).parse(request.body);
      const cur = await tx.query<{ site_id: string; contractor_worker_id: string; exit_time: Date | null; work_order_id: string }>(
        'SELECT site_id, contractor_worker_id, exit_time, work_order_id FROM contractor_attendance WHERE attendance_id = $1 FOR UPDATE',
        [id]
      );
      const rec = cur.rows[0];
      const scope = siteScope(user);
      if (!rec || (scope && !scope.includes(rec.site_id))) throw notFound('Attendance record');
      authorize(user, 'CONTRACTOR_GATE_CHECKIN', { siteId: rec.site_id, gateId });
      if (rec.exit_time) throw new HttpError(409, 'INVALID_STATE', 'The worker has already left.');
      const gate = await tx.query('SELECT 1 FROM gates WHERE gate_id = $1 AND site_id = $2 AND is_active', [gateId, rec.site_id]);
      if (!gate.rowCount) throw new HttpError(400, 'VALIDATION_ERROR', 'The gate is not an active gate of this site.');
      const { rows } = await tx.query<{ hours: string }>(
        `UPDATE contractor_attendance
            SET exit_time = now(), presence_status = 'CHECKED_OUT', updated_at = now(),
                hours_worked = round(extract(epoch FROM (now() - entry_time)) / 3600.0, 2)
          WHERE attendance_id = $1 RETURNING hours_worked::text AS hours`,
        [id]
      );
      await tx.query(
        `INSERT INTO gate_events (tenant_id, site_id, gate_id, source_domain, source_transaction_id, event_type, result, actor_id)
         VALUES ($1, $2, $3, 'CONTRACTOR', $4, 'EXIT', 'GRANTED', $5)`,
        [user.tenantId, rec.site_id, gateId, rec.contractor_worker_id, user.userId]
      );
      await audit(tx, user, request.id, 'CONTRACTOR_CHECKED_OUT', 'CONTRACTOR_WORKER', rec.contractor_worker_id, {
        after: { attendanceId: id, workOrderId: rec.work_order_id, gateId, hoursWorked: Number(rows[0].hours) },
      });
      return { id, status: 'CHECKED_OUT', hoursWorked: Number(rows[0].hours) };
    })
  );

  app.get('/api/v1/contractors/attendance', async request =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'CONTRACTOR_READ');
      const q = Paging.extend({
        siteId: Uuid.optional(),
        date: DateOnly.optional(),
        onSite: z.enum(['true', 'false']).optional(),
        workOrderId: Uuid.optional(),
      }).parse(request.query);
      if (q.siteId) requireSite(user, q.siteId);
      const where = `($1::uuid IS NULL OR a.site_id = $1) AND ($2::uuid[] IS NULL OR a.site_id = ANY($2))
        AND ($3::date IS NULL OR a.shift_date = $3) AND ($4::boolean IS NOT TRUE OR a.exit_time IS NULL)
        AND ($5::uuid IS NULL OR a.work_order_id = $5)`;
      const params = [q.siteId ?? null, siteScope(user), q.date ?? null, q.onSite === 'true', q.workOrderId ?? null];
      const { rows } = await tx.query(
        `SELECT a.attendance_id AS "id", a.contractor_worker_id AS "workerId", p.display_name AS "workerName", w.badge_number AS "badgeNumber",
                coalesce(c.trade_name, o.trade_name, o.legal_name) AS "companyName", wo.reference_number AS "workOrderRef",
                a.work_order_id AS "workOrderId", s.name AS "siteName", a.gate_id AS "gateId", g.name AS "gateName",
                a.shift_date AS "shiftDate", a.entry_time AS "entryTime", a.exit_time AS "exitTime", a.hours_worked AS "hoursWorked",
                a.presence_status AS "presenceStatus", count(*) OVER()::int AS "total"
           FROM contractor_attendance a
           JOIN contractor_workers w ON w.contractor_worker_id = a.contractor_worker_id
           JOIN persons p ON p.person_id = w.person_id
           JOIN contractor_companies c ON c.company_id = w.company_id
           JOIN external_organizations o ON o.org_id = c.external_org_id
           JOIN contractor_work_orders wo ON wo.work_order_id = a.work_order_id
           JOIN sites s ON s.site_id = a.site_id
           LEFT JOIN gates g ON g.gate_id = a.gate_id
          WHERE ${where}
          ORDER BY a.entry_time DESC NULLS LAST LIMIT $6 OFFSET $7`,
        [...params, q.limit, q.offset]
      );
      return withTotal(rows, q, () => tx.query(`SELECT count(*)::int AS n FROM contractor_attendance a WHERE ${where}`, params));
    })
  );
}
