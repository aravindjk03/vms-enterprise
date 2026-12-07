/**
 * Customer visits (live, PostgreSQL): book, approve, record the NDA and requirements, check in and out
 * at the gate, close with a debrief. See docs/customer/customer-visit-lifecycle.md.
 *
 *   stage:  APPROVAL → SCHEDULED → IN_PROGRESS → CHECK_OUT → CLOSED
 *   status: PENDING  → CONFIRMED → ON_PREMISES → CHECKED_OUT → COMPLETED   (or REJECTED / CANCELLED)
 *
 * Visibility: the user's sites (all, for tenant-wide roles) plus visits they host or own the relationship for.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { RouteContext } from '../app.js';
import { authorize, can, maskContacts, type AuthenticatedUser } from '../context.js';
import { isUuid, type Tx } from '../db.js';
import { HttpError, notFound } from '../errors.js';
import { audit, enqueueNotification, likePattern, Paging, Reason, referenceNumber, requireSite, siteScope, Uuid, withTotal } from './service/common.js';

const VIEWS = ['today', 'upcoming', 'pending', 'nda', 'inside', 'overstay', 'completed', 'cancelled', 'all'] as const;
const PHOTO = ['PROHIBITED', 'RESTRICTED', 'ALLOWED_WITH_ESCORT', 'ALLOWED'] as const;

const VIEW_SQL: Record<(typeof VIEWS)[number], string> = {
  today: `v.scheduled_start < date_trunc('day', now()) + interval '1 day' AND v.scheduled_end >= date_trunc('day', now()) AND v.status NOT IN ('REJECTED','CANCELLED')`,
  upcoming: `v.scheduled_start >= now() AND v.status IN ('PENDING','CONFIRMED')`,
  pending: `v.status = 'PENDING'`,
  nda: `coalesce((v.metadata->>'ndaRequired')::boolean, false) AND NOT v.nda_signed AND v.status IN ('PENDING','CONFIRMED')`,
  inside: `v.status = 'ON_PREMISES'`,
  overstay: `v.status = 'ON_PREMISES' AND v.scheduled_end < now()`,
  completed: `v.status IN ('CHECKED_OUT','COMPLETED')`,
  cancelled: `v.status IN ('CANCELLED','REJECTED') OR (v.status = 'CONFIRMED' AND v.scheduled_end < now())`,
  all: 'TRUE',
};

const Participant = z.union([
  z.object({ repId: Uuid }),
  z.object({ fullName: z.string().trim().min(2).max(200), designation: z.string().trim().max(128).optional() }),
]);
const Requirement = z.object({ type: z.string().trim().min(2).max(64), description: z.string().trim().min(2).max(1000), mandatory: z.boolean().default(true) });

const VisitInput = z
  .object({
    accountId: Uuid,
    siteId: Uuid,
    typeCode: z.string().trim().min(2).max(64),
    title: z.string().trim().min(3).max(255),
    purpose: z.string().trim().max(255).optional(),
    description: z.string().trim().max(4000).optional(),
    department: z.string().trim().max(128).optional(),
    scheduledStart: z.string().datetime({ offset: true }),
    scheduledEnd: z.string().datetime({ offset: true }),
    hostUserId: Uuid.optional(),
    ndaRequired: z.boolean().optional(),
    escortRequired: z.boolean().optional(),
    photographyPolicy: z.enum(PHOTO).optional(),
    accessRequirement: z.string().trim().max(1000).optional(),
    participants: z.array(Participant).min(1).max(50),
    requirements: z.array(Requirement).max(20).default([]),
  })
  .refine(v => Date.parse(v.scheduledEnd) > Date.parse(v.scheduledStart), { message: 'The visit must end after it starts.', path: ['scheduledEnd'] });

interface VisitRow {
  transaction_id: string;
  tenant_id: string;
  site_id: string;
  status: string;
  stage: string;
  executive_host_id: string;
  relationship_owner_user_id: string | null;
  nda_signed: boolean;
  metadata: Record<string, unknown> | null;
  reference_number: string;
  title: string;
  version: number;
}

/** Visits the user may see (site scope, or their own as host / relationship owner). */
function scopeSql(user: AuthenticatedUser, first: number): { sql: string; params: unknown[] } {
  return {
    sql: `($${first}::uuid[] IS NULL OR v.site_id = ANY($${first}) OR v.executive_host_id = $${first + 1} OR v.relationship_owner_user_id = $${first + 1})`,
    params: [siteScope(user), user.userId],
  };
}

async function lockVisit(tx: Tx, user: AuthenticatedUser, id: string): Promise<VisitRow> {
  if (!isUuid(id)) throw notFound('Customer visit');
  const s = scopeSql(user, 2);
  const { rows } = await tx.query<VisitRow>(`SELECT v.* FROM customer_visit_transactions v WHERE v.transaction_id = $1 AND ${s.sql} FOR UPDATE`, [id, ...s.params]);
  if (!rows[0]) throw notFound('Customer visit');
  return rows[0];
}

function expect(v: VisitRow, allowed: string[], action: string) {
  if (!allowed.includes(v.status)) throw new HttpError(409, 'INVALID_STATE', `This visit is ${v.status.toLowerCase().replace(/_/g, ' ')}; it cannot be ${action}.`);
}

async function move(tx: Tx, user: AuthenticatedUser, v: VisitRow, stage: string, status: string, extra: Record<string, unknown> = {}) {
  const set = Object.entries(extra);
  await tx.query(
    `UPDATE customer_visit_transactions SET stage = $2, status = $3, updated_by = $4, updated_at = now()${set.map(([k], i) => `, ${k} = $${i + 5}`).join('')} WHERE transaction_id = $1`,
    [v.transaction_id, stage, status, user.userId, ...set.map(([, x]) => x)]
  );
}

export async function registerCustomerVisitRoutes(app: FastifyInstance, ctx: RouteContext): Promise<void> {
  app.get('/api/v1/customers/visit-types', async request =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'CUSTOMER_READ');
      const { rows } = await tx.query(`SELECT code, name FROM customer_visit_types WHERE is_active ORDER BY CASE WHEN code = 'OTHER' THEN 1 ELSE 0 END, name`);
      return { items: rows };
    })
  );

  app.get('/api/v1/customers/visits', async request =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'CUSTOMER_READ');
      const q = Paging.extend({
        view: z.enum(VIEWS).default('all'),
        type: z.string().trim().max(64).optional(),
        accountId: Uuid.optional(),
        siteId: Uuid.optional(),
        search: z.string().trim().max(100).optional(),
      }).parse(request.query);
      if (q.siteId) requireSite(user, q.siteId);
      const s = scopeSql(user, 5);
      const where = `(${VIEW_SQL[q.view]}) AND ($1::text IS NULL OR v.visit_type_code = $1) AND ($2::uuid IS NULL OR v.customer_account_id = $2)
        AND ($3::uuid IS NULL OR v.site_id = $3)
        AND ($4::text IS NULL OR v.title ILIKE '%' || $4 || '%' OR v.reference_number ILIKE '%' || $4 || '%' OR a.account_name ILIKE '%' || $4 || '%')
        AND ${s.sql}`;
      const params = [q.type ?? null, q.accountId ?? null, q.siteId ?? null, likePattern(q.search), ...s.params];
      const order = q.view === 'completed' || q.view === 'cancelled' || q.view === 'all' ? 'v.scheduled_start DESC' : 'v.scheduled_start';
      const { rows } = await tx.query(
        `SELECT v.transaction_id AS id, v.reference_number AS "reference", v.title, v.visit_type_code AS "typeCode", t.name AS "typeName",
                a.account_name AS "accountName", v.customer_account_id AS "accountId", s.name AS "siteName", v.site_id AS "siteId",
                h.full_name AS "hostName", v.scheduled_start AS "scheduledStart", v.scheduled_end AS "scheduledEnd",
                v.actual_entry AS "actualEntry", v.actual_exit AS "actualExit", v.status, v.stage, v.nda_signed AS "ndaSigned",
                coalesce((v.metadata->>'ndaRequired')::boolean, false) AS "ndaRequired",
                (SELECT count(*)::int FROM customer_visit_participants p WHERE p.customer_visit_id = v.transaction_id) AS "participants",
                (v.status = 'ON_PREMISES' AND v.scheduled_end < now()) AS "overstay",
                count(*) OVER()::int AS total
           FROM customer_visit_transactions v
           JOIN customer_accounts a ON a.customer_account_id = v.customer_account_id
           JOIN sites s ON s.site_id = v.site_id
           JOIN users h ON h.user_id = v.executive_host_id
           LEFT JOIN customer_visit_types t ON t.code = v.visit_type_code AND (t.tenant_id IS NULL OR t.tenant_id = v.tenant_id)
          WHERE ${where}
          ORDER BY ${order} LIMIT $7 OFFSET $8`,
        [...params, q.limit, q.offset]
      );
      return withTotal(rows, q, () =>
        tx.query(`SELECT count(*)::int AS n FROM customer_visit_transactions v JOIN customer_accounts a ON a.customer_account_id = v.customer_account_id WHERE ${where}`, params)
      );
    })
  );

  app.get('/api/v1/customers/visits/:id', async request =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'CUSTOMER_READ');
      const { id } = request.params as { id: string };
      if (!isUuid(id)) throw notFound('Customer visit');
      const s = scopeSql(user, 2);
      const { rows } = await tx.query(
        `SELECT v.transaction_id AS id, v.reference_number AS "reference", v.title, v.purpose, v.description, v.department,
                v.visit_type_code AS "typeCode", a.account_name AS "accountName", v.customer_account_id AS "accountId", s.name AS "siteName", v.site_id AS "siteId",
                h.full_name AS "hostName", v.executive_host_id AS "hostUserId", v.scheduled_start AS "scheduledStart", v.scheduled_end AS "scheduledEnd",
                v.actual_entry AS "actualEntry", v.actual_exit AS "actualExit", v.status, v.stage, v.version, v.nda_signed AS "ndaSigned",
                v.nda_document_ref AS "ndaDocumentRef", coalesce((v.metadata->>'ndaRequired')::boolean, false) AS "ndaRequired",
                v.escort_required AS "escortRequired", v.photography_policy AS "photographyPolicy", v.access_requirement AS "accessRequirement",
                v.closure_summary AS "closure", v.metadata->>'statusReason' AS "statusReason", v.created_at AS "createdAt"
           FROM customer_visit_transactions v
           JOIN customer_accounts a ON a.customer_account_id = v.customer_account_id
           JOIN sites s ON s.site_id = v.site_id
           JOIN users h ON h.user_id = v.executive_host_id
          WHERE v.transaction_id = $1 AND ${s.sql}`,
        [id, ...s.params]
      );
      if (!rows[0]) throw notFound('Customer visit');
      const participants = await tx.query(
        `SELECT participant_id AS id, coalesce(p.full_name, pe.display_name) AS name, p.designation, p.is_lead AS "isLead", p.presence_status AS "presence",
                p.actual_entry AS "actualEntry", p.actual_exit AS "actualExit", p.email, p.phone
           FROM customer_visit_participants p JOIN persons pe ON pe.person_id = p.person_id
          WHERE p.customer_visit_id = $1 ORDER BY p.is_lead DESC, name`,
        [id]
      );
      const requirements = await tx.query(
        `SELECT requirement_id AS id, requirement_type AS type, description, is_mandatory AS mandatory, is_fulfilled AS fulfilled, fulfilled_at AS "fulfilledAt"
           FROM customer_requirements WHERE customer_visit_id = $1 ORDER BY created_at`,
        [id]
      );
      return {
        ...rows[0],
        participants: maskContacts(user, participants.rows),
        requirements: requirements.rows,
        can: {
          approve: can(user, 'CUSTOMER_APPROVE') && rows[0].status === 'PENDING',
          edit: can(user, 'CUSTOMER_WRITE'),
          gate: can(user, 'CUSTOMER_WRITE') || can(user, 'GATE_ACTUATE'),
        },
      };
    })
  );

  app.post('/api/v1/customers/visits', async (request, reply) =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'CUSTOMER_WRITE');
      const b = VisitInput.parse(request.body);
      requireSite(user, b.siteId);
      const acct = (
        await tx.query<{ status: string; account_name: string; default_nda_required: boolean; default_escort_required: boolean; default_photography_policy: string }>(
          'SELECT status, account_name, default_nda_required, default_escort_required, default_photography_policy FROM customer_accounts WHERE customer_account_id = $1',
          [b.accountId]
        )
      ).rows[0];
      if (!acct) throw new HttpError(400, 'VALIDATION_ERROR', 'Customer account not found.');
      if (acct.status !== 'ACTIVE') throw new HttpError(409, 'INVALID_STATE', `${acct.account_name} is ${acct.status.toLowerCase()}; visits cannot be booked.`);
      const type = (await tx.query<{ visit_type_id: string; code: string }>('SELECT visit_type_id, code FROM customer_visit_types WHERE code = $1 AND is_active', [b.typeCode])).rows[0];
      if (!type) throw new HttpError(400, 'VALIDATION_ERROR', 'Unknown visit type.');
      const hostId = b.hostUserId ?? user.userId;
      if (!(await tx.query("SELECT 1 FROM users WHERE user_id = $1 AND status = 'ACTIVE'", [hostId])).rowCount) throw new HttpError(400, 'VALIDATION_ERROR', 'Host not found.');
      const ndaRequired = b.ndaRequired ?? acct.default_nda_required;
      const ref = referenceNumber('CV');
      const { rows } = await tx.query<{ transaction_id: string }>(
        `INSERT INTO customer_visit_transactions
           (tenant_id, reference_number, site_id, customer_account_id, visit_type_id, visit_type_code, executive_host_id, relationship_owner_user_id,
            title, purpose, description, department, scheduled_start, scheduled_end, stage, status, approval_state, escort_required, photography_policy,
            access_requirement, metadata, created_by, updated_by, booking_mode)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'APPROVAL', 'PENDING', 'PENDING', $15, $16, $17, $18, $19, $19, 'RESERVED')
         RETURNING transaction_id`,
        [
          user.tenantId, ref, b.siteId, b.accountId, type.visit_type_id, type.code, hostId, user.userId, b.title, b.purpose ?? null, b.description ?? null,
          b.department ?? null, b.scheduledStart, b.scheduledEnd, b.escortRequired ?? acct.default_escort_required,
          b.photographyPolicy ?? acct.default_photography_policy, b.accessRequirement ?? null, JSON.stringify({ ndaRequired }), user.userId,
        ]
      );
      const id = rows[0].transaction_id;
      let lead = true;
      for (const p of b.participants) {
        if ('repId' in p) {
          const rep = (
            await tx.query<{ person_id: string; display_name: string; job_title: string | null; contact_email: string | null; contact_phone: string | null }>(
              `SELECT r.person_id, pe.display_name, r.job_title, r.contact_email, r.contact_phone FROM customer_representatives r JOIN persons pe ON pe.person_id = r.person_id
                WHERE r.rep_id = $1 AND r.customer_account_id = $2 AND r.profile_status = 'ACTIVE'`,
              [p.repId, b.accountId]
            )
          ).rows[0];
          if (!rep) throw new HttpError(400, 'VALIDATION_ERROR', 'A participant is not an active representative of this customer.');
          await tx.query(
            `INSERT INTO customer_visit_participants (tenant_id, customer_visit_id, person_id, customer_rep_id, is_lead, full_name, designation, email, phone)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [user.tenantId, id, rep.person_id, p.repId, lead, rep.display_name, rep.job_title, rep.contact_email, rep.contact_phone]
          );
        } else {
          const [first, ...rest] = p.fullName.split(/\s+/);
          const person = await tx.query<{ person_id: string }>(
            `INSERT INTO persons (tenant_id, first_name, last_name, display_name, created_by, updated_by) VALUES ($1, $2, $3, $4, $5, $5) RETURNING person_id`,
            [user.tenantId, first, rest.join(' ') || '-', p.fullName, user.userId]
          );
          await tx.query(
            `INSERT INTO customer_visit_participants (tenant_id, customer_visit_id, person_id, is_lead, full_name, designation) VALUES ($1, $2, $3, $4, $5, $6)`,
            [user.tenantId, id, person.rows[0].person_id, lead, p.fullName, p.designation ?? null]
          );
        }
        lead = false;
      }
      for (const r of b.requirements) {
        await tx.query(
          `INSERT INTO customer_requirements (tenant_id, customer_visit_id, requirement_type, description, is_mandatory) VALUES ($1, $2, $3, $4, $5)`,
          [user.tenantId, id, r.type.toUpperCase(), r.description, r.mandatory]
        );
      }
      await audit(tx, user, request.id, 'CUSTOMER_VISIT_BOOKED', 'CUSTOMER_VISIT', id, {
        after: { reference: ref, account: acct.account_name, type: type.code, scheduledStart: b.scheduledStart, participants: b.participants.length, ndaRequired },
      });
      await enqueueNotification(tx, user.tenantId, 'CUSTOMER_VISIT_SUBMITTED', { visitId: id, reference: ref, title: b.title });
      reply.code(201);
      return { id, reference: ref, status: 'PENDING' };
    })
  );

  const action = (
    path: string,
    handler: (tx: Tx, user: AuthenticatedUser, v: VisitRow, body: unknown, requestId: string) => Promise<Record<string, unknown>>
  ) =>
    app.post(`/api/v1/customers/visits/:id/${path}`, async (request, reply) => {
      const result = await ctx.asUser(request, async (tx, user) => {
        const v = await lockVisit(tx, user, (request.params as { id: string }).id);
        return handler(tx, user, v, request.body ?? {}, request.id);
      });
      // A handler may answer with an error status yet keep its writes (a refused entry is recorded).
      if (typeof result['__status'] === 'number') {
        const { __status, ...body } = result;
        reply.code(__status as number);
        return body;
      }
      return result;
    });

  action('approve', async (tx, user, v, _b, rid) => {
    authorize(user, 'CUSTOMER_APPROVE');
    expect(v, ['PENDING'], 'approved');
    await move(tx, user, v, 'SCHEDULED', 'CONFIRMED', { approval_state: 'APPROVED' });
    await audit(tx, user, rid, 'CUSTOMER_VISIT_APPROVED', 'CUSTOMER_VISIT', v.transaction_id, { after: { status: 'CONFIRMED' } });
    await enqueueNotification(tx, user.tenantId, 'CUSTOMER_VISIT_APPROVED', { visitId: v.transaction_id, reference: v.reference_number, hostUserId: v.executive_host_id });
    return { id: v.transaction_id, status: 'CONFIRMED' };
  });

  action('reject', async (tx, user, v, body, rid) => {
    authorize(user, 'CUSTOMER_APPROVE');
    const { reason } = z.object({ reason: Reason }).parse(body);
    expect(v, ['PENDING'], 'rejected');
    await move(tx, user, v, 'CLOSED', 'REJECTED', { approval_state: 'REJECTED', metadata: JSON.stringify({ ...(v.metadata ?? {}), statusReason: reason }) });
    await audit(tx, user, rid, 'CUSTOMER_VISIT_REJECTED', 'CUSTOMER_VISIT', v.transaction_id, { after: { status: 'REJECTED' }, reason });
    return { id: v.transaction_id, status: 'REJECTED' };
  });

  action('cancel', async (tx, user, v, body, rid) => {
    authorize(user, 'CUSTOMER_WRITE');
    const { reason } = z.object({ reason: Reason }).parse(body);
    expect(v, ['PENDING', 'CONFIRMED'], 'cancelled');
    await move(tx, user, v, 'CLOSED', 'CANCELLED', { metadata: JSON.stringify({ ...(v.metadata ?? {}), statusReason: reason }) });
    await audit(tx, user, rid, 'CUSTOMER_VISIT_CANCELLED', 'CUSTOMER_VISIT', v.transaction_id, { after: { status: 'CANCELLED' }, reason });
    return { id: v.transaction_id, status: 'CANCELLED' };
  });

  action('reschedule', async (tx, user, v, body, rid) => {
    authorize(user, 'CUSTOMER_WRITE');
    const b = z
      .object({ scheduledStart: z.string().datetime({ offset: true }), scheduledEnd: z.string().datetime({ offset: true }), reason: Reason })
      .refine(x => Date.parse(x.scheduledEnd) > Date.parse(x.scheduledStart), { message: 'The visit must end after it starts.' })
      .parse(body);
    expect(v, ['PENDING', 'CONFIRMED'], 'rescheduled');
    const before = (await tx.query('SELECT scheduled_start, scheduled_end FROM customer_visit_transactions WHERE transaction_id = $1', [v.transaction_id])).rows[0];
    await tx.query(
      'UPDATE customer_visit_transactions SET scheduled_start = $2, scheduled_end = $3, version = version + 1, updated_by = $4, updated_at = now() WHERE transaction_id = $1',
      [v.transaction_id, b.scheduledStart, b.scheduledEnd, user.userId]
    );
    await audit(tx, user, rid, 'CUSTOMER_VISIT_RESCHEDULED', 'CUSTOMER_VISIT', v.transaction_id, { before, after: { scheduled_start: b.scheduledStart, scheduled_end: b.scheduledEnd }, reason: b.reason });
    return { id: v.transaction_id, version: v.version + 1 };
  });

  action('nda', async (tx, user, v, body, rid) => {
    authorize(user, 'CUSTOMER_WRITE');
    const b = z.object({ documentRef: z.string().trim().max(255).optional() }).parse(body);
    expect(v, ['PENDING', 'CONFIRMED'], 'given an NDA');
    await tx.query('UPDATE customer_visit_transactions SET nda_signed = TRUE, nda_document_ref = $2, updated_by = $3, updated_at = now() WHERE transaction_id = $1', [
      v.transaction_id, b.documentRef ?? null, user.userId,
    ]);
    await audit(tx, user, rid, 'CUSTOMER_VISIT_NDA_RECORDED', 'CUSTOMER_VISIT', v.transaction_id, { after: { ndaSigned: true, documentRef: b.documentRef ?? null } });
    return { id: v.transaction_id, ndaSigned: true };
  });

  app.post('/api/v1/customers/visits/:id/requirements/:requirementId/fulfil', async request =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'CUSTOMER_WRITE');
      const { id, requirementId } = request.params as { id: string; requirementId: string };
      const v = await lockVisit(tx, user, id);
      expect(v, ['PENDING', 'CONFIRMED'], 'changed');
      if (!isUuid(requirementId)) throw notFound('Requirement');
      const r = await tx.query(
        'UPDATE customer_requirements SET is_fulfilled = TRUE, fulfilled_at = now() WHERE requirement_id = $1 AND customer_visit_id = $2 AND NOT is_fulfilled RETURNING requirement_type',
        [requirementId, v.transaction_id]
      );
      if (!r.rowCount) throw notFound('Open requirement');
      await audit(tx, user, request.id, 'CUSTOMER_VISIT_REQUIREMENT_MET', 'CUSTOMER_VISIT', v.transaction_id, { after: { requirementId, type: r.rows[0].requirement_type } });
      return { id: requirementId, fulfilled: true };
    })
  );

  const gateBody = z.object({ gateId: Uuid.optional() });
  const gateCheck = async (tx: Tx, v: VisitRow, gateId: string | undefined) => {
    if (!gateId) return null;
    const g = (await tx.query<{ site_id: string }>('SELECT site_id FROM gates WHERE gate_id = $1 AND is_active', [gateId])).rows[0];
    if (!g || g.site_id !== v.site_id) throw new HttpError(400, 'VALIDATION_ERROR', 'Choose a gate at the visit’s site.');
    return gateId;
  };

  action('check-in', async (tx, user, v, body, rid) => {
    if (!can(user, 'CUSTOMER_WRITE') && !can(user, 'GATE_ACTUATE')) throw new HttpError(403, 'FORBIDDEN', 'You cannot check visitors in.');
    requireSite(user, v.site_id);
    const gateId = await gateCheck(tx, v, gateBody.parse(body).gateId);
    expect(v, ['CONFIRMED'], 'checked in (it must be approved first)');
    const reasons: string[] = [];
    if (v.metadata?.['ndaRequired'] && !v.nda_signed) reasons.push('The NDA has not been signed.');
    const open = await tx.query<{ requirement_type: string }>('SELECT requirement_type FROM customer_requirements WHERE customer_visit_id = $1 AND is_mandatory AND NOT is_fulfilled', [v.transaction_id]);
    if (open.rowCount) reasons.push(`Open requirements: ${open.rows.map(r => r.requirement_type.toLowerCase().replace(/_/g, ' ')).join(', ')}.`);
    if (reasons.length) {
      // The refusal is part of the security record: it is committed even though entry is denied.
      if (gateId) {
        await tx.query(
          `INSERT INTO gate_events (tenant_id, site_id, gate_id, source_domain, source_transaction_id, event_type, result, reason, actor_id) VALUES ($1, $2, $3, 'CUSTOMER', $4, 'ENTRY', 'DENIED', $5, $6)`,
          [user.tenantId, v.site_id, gateId, v.transaction_id, reasons.join(' '), user.userId]
        );
      }
      await audit(tx, user, rid, 'CUSTOMER_VISIT_ENTRY_DENIED', 'CUSTOMER_VISIT', v.transaction_id, { after: { gateId, reasons } });
      return { __status: 409, error: { code: 'REQUIREMENTS_NOT_MET', message: reasons.join(' '), reasons, requestId: rid } };
    }
    await move(tx, user, v, 'IN_PROGRESS', 'ON_PREMISES', { actual_entry: new Date().toISOString(), actual_arrival: new Date().toISOString() });
    await tx.query(`UPDATE customer_visit_participants SET presence_status = 'ON_SITE', actual_entry = now() WHERE customer_visit_id = $1`, [v.transaction_id]);
    if (gateId) {
      await tx.query(
        `INSERT INTO gate_events (tenant_id, site_id, gate_id, source_domain, source_transaction_id, event_type, result, actor_id) VALUES ($1, $2, $3, 'CUSTOMER', $4, 'ENTRY', 'GRANTED', $5)`,
        [user.tenantId, v.site_id, gateId, v.transaction_id, user.userId]
      );
    }
    await audit(tx, user, rid, 'CUSTOMER_VISIT_CHECKED_IN', 'CUSTOMER_VISIT', v.transaction_id, { after: { status: 'ON_PREMISES', gateId } });
    return { id: v.transaction_id, status: 'ON_PREMISES' };
  });

  action('check-out', async (tx, user, v, body, rid) => {
    if (!can(user, 'CUSTOMER_WRITE') && !can(user, 'GATE_ACTUATE')) throw new HttpError(403, 'FORBIDDEN', 'You cannot check visitors out.');
    requireSite(user, v.site_id);
    const gateId = await gateCheck(tx, v, gateBody.parse(body).gateId);
    expect(v, ['ON_PREMISES'], 'checked out');
    await move(tx, user, v, 'CHECK_OUT', 'CHECKED_OUT', { actual_exit: new Date().toISOString() });
    await tx.query(`UPDATE customer_visit_participants SET presence_status = 'DEPARTED', actual_exit = now() WHERE customer_visit_id = $1 AND actual_exit IS NULL`, [v.transaction_id]);
    if (gateId) {
      await tx.query(
        `INSERT INTO gate_events (tenant_id, site_id, gate_id, source_domain, source_transaction_id, event_type, result, actor_id) VALUES ($1, $2, $3, 'CUSTOMER', $4, 'EXIT', 'GRANTED', $5)`,
        [user.tenantId, v.site_id, gateId, v.transaction_id, user.userId]
      );
    }
    await audit(tx, user, rid, 'CUSTOMER_VISIT_CHECKED_OUT', 'CUSTOMER_VISIT', v.transaction_id, { after: { status: 'CHECKED_OUT', gateId } });
    return { id: v.transaction_id, status: 'CHECKED_OUT' };
  });

  action('close', async (tx, user, v, body, rid) => {
    authorize(user, 'CUSTOMER_WRITE');
    const b = z.object({ notes: z.string().trim().min(3).max(4000), followUpRequired: z.boolean().default(false), evidenceDocumentIds: z.array(Uuid).max(10).default([]) }).parse(body);
    expect(v, ['CHECKED_OUT'], 'closed');
    for (const d of b.evidenceDocumentIds) {
      if (!(await tx.query('SELECT 1 FROM documents WHERE id = $1', [d])).rowCount) throw new HttpError(400, 'VALIDATION_ERROR', 'Evidence document not found.');
    }
    const summary = { notes: b.notes, followUpRequired: b.followUpRequired, evidenceDocumentIds: b.evidenceDocumentIds, closedBy: user.userId, closedAt: new Date().toISOString() };
    await move(tx, user, v, 'CLOSED', 'COMPLETED', { closure_summary: JSON.stringify(summary) });
    await audit(tx, user, rid, 'CUSTOMER_VISIT_CLOSED', 'CUSTOMER_VISIT', v.transaction_id, { after: { status: 'COMPLETED', followUpRequired: b.followUpRequired } });
    return { id: v.transaction_id, status: 'COMPLETED' };
  });
}
