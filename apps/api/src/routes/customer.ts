/**
 * Customer accounts and authorized representatives (live, PostgreSQL).
 *
 * An account is a customer relationship on a canonical external organization (one per legal entity);
 * representatives are canonical persons attached to the account, at most one of them primary.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { RouteContext } from '../app.js';
import { authorize, maskContacts } from '../context.js';
import { isUuid } from '../db.js';
import { HttpError, notFound } from '../errors.js';
import { audit, likePattern, Paging, Reason, Uuid, withTotal } from './service/common.js';

const ACCOUNT_STATUSES = ['ACTIVE', 'INACTIVE', 'SUSPENDED', 'ARCHIVED'] as const;
const TIERS = ['STANDARD', 'TIER_1_STRATEGIC', 'OEM', 'KEY_ACCOUNT'] as const;
const CLASSIFICATIONS = [
  'EXISTING_CUSTOMER',
  'PROSPECTIVE_CUSTOMER',
  'STRATEGIC_CUSTOMER',
  'OEM_CUSTOMER',
  'QUALITY_CUSTOMER',
  'TECHNICAL_CUSTOMER',
  'OTHER',
] as const;
const PHOTO = ['PROHIBITED', 'RESTRICTED', 'ALLOWED_WITH_ESCORT', 'ALLOWED'] as const;

const Code = z
  .string()
  .trim()
  .min(2)
  .max(64)
  .regex(/^[A-Za-z0-9._-]+$/, 'letters, digits, ".", "_" or "-" only')
  .transform(v => v.toUpperCase());
const Text = (max: number) => z.string().trim().min(1).max(max);
const Email = z.string().trim().toLowerCase().email().max(255);
const Phone = z.string().trim().min(5).max(64).regex(/^[+0-9 ()-]+$/, 'digits, spaces, "+", "(", ")" or "-" only');

const AccountInput = z.object({
  accountCode: Code,
  accountName: Text(255),
  legalName: Text(255).optional(),
  taxIdentifier: z.string().trim().min(3).max(64).optional(),
  tier: z.enum(TIERS).default('STANDARD'),
  classification: z.enum(CLASSIFICATIONS).default('EXISTING_CUSTOMER'),
  ndaRequired: z.boolean().default(true),
  escortRequired: z.boolean().default(true),
  photographyPolicy: z.enum(PHOTO).default('RESTRICTED'),
  notes: z.string().trim().max(2000).optional(),
});

const AccountPatch = z
  .object({
    accountName: Text(255).optional(),
    tier: z.enum(TIERS).optional(),
    classification: z.enum(CLASSIFICATIONS).optional(),
    ndaRequired: z.boolean().optional(),
    escortRequired: z.boolean().optional(),
    photographyPolicy: z.enum(PHOTO).optional(),
    notes: z.string().trim().max(2000).optional(),
    status: z.enum(ACCOUNT_STATUSES).optional(),
    reason: Reason.optional(),
  })
  .refine(v => Object.keys(v).some(k => k !== 'reason'), { message: 'Nothing to change.' });

const RepInput = z.object({
  firstName: Text(128),
  lastName: Text(128),
  jobTitle: z.string().trim().max(128).optional(),
  department: z.string().trim().max(128).optional(),
  email: Email.optional(),
  phone: Phone.optional(),
  isPrimary: z.boolean().default(false),
});

const RepPatch = z
  .object({
    jobTitle: z.string().trim().max(128).optional(),
    department: z.string().trim().max(128).optional(),
    email: Email.optional(),
    phone: Phone.optional(),
    isPrimary: z.boolean().optional(),
    status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
  })
  .refine(v => Object.keys(v).length > 0, { message: 'Nothing to change.' });

export async function registerCustomerRoutes(app: FastifyInstance, ctx: RouteContext): Promise<void> {
  app.get('/api/v1/customers/accounts', async request =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'CUSTOMER_READ');
      const q = Paging.extend({ search: z.string().trim().max(100).optional(), status: z.enum(ACCOUNT_STATUSES).optional() }).parse(request.query);
      const where = `($1::text IS NULL OR a.status = $1)
        AND ($2::text IS NULL OR a.account_name ILIKE '%' || $2 || '%' OR a.account_code ILIKE '%' || $2 || '%')`;
      const params = [q.status ?? null, likePattern(q.search)];
      const { rows } = await tx.query(
        `SELECT a.customer_account_id AS "id", a.account_code AS "accountCode", a.account_name AS "name", a.tier,
                a.classification, a.status, a.default_nda_required AS "ndaRequired", a.default_escort_required AS "escortRequired",
                (SELECT count(*) FROM customer_representatives r WHERE r.customer_account_id = a.customer_account_id AND r.profile_status = 'ACTIVE')::int AS "representatives",
                (SELECT p.display_name FROM customer_representatives r JOIN persons p ON p.person_id = r.person_id
                  WHERE r.customer_account_id = a.customer_account_id AND r.is_primary AND r.profile_status = 'ACTIVE' LIMIT 1) AS "primaryContact",
                count(*) OVER()::int AS "total"
           FROM customer_accounts a
          WHERE ${where}
          ORDER BY a.account_name LIMIT $3 OFFSET $4`,
        [...params, q.limit, q.offset]
      );
      return withTotal(rows, q, () => tx.query(`SELECT count(*)::int AS n FROM customer_accounts a WHERE ${where}`, params));
    })
  );

  app.get('/api/v1/customers/accounts/:id', async request =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'CUSTOMER_READ');
      const { id } = request.params as { id: string };
      if (!isUuid(id)) throw notFound('Customer account');
      const { rows } = await tx.query(
        `SELECT a.customer_account_id AS "id", a.account_code AS "accountCode", a.account_name AS "name", o.legal_name AS "legalName",
                o.tax_identifier AS "taxIdentifier", a.tier, a.classification, a.status, a.status_reason AS "statusReason",
                a.default_nda_required AS "ndaRequired", a.default_escort_required AS "escortRequired",
                a.default_photography_policy AS "photographyPolicy", a.notes, u.full_name AS "commercialOwner",
                a.created_at AS "createdAt", a.updated_at AS "updatedAt"
           FROM customer_accounts a
           JOIN external_organizations o ON o.org_id = a.external_org_id
           LEFT JOIN users u ON u.user_id = a.commercial_owner_user_id
          WHERE a.customer_account_id = $1`,
        [id]
      );
      if (!rows[0]) throw notFound('Customer account');
      const reps = await tx.query(
        `SELECT r.rep_id AS "id", p.display_name AS "name", r.job_title AS "jobTitle", r.department, r.contact_email AS "email",
                r.contact_phone AS "phone", r.is_primary AS "isPrimary", r.profile_status AS "status"
           FROM customer_representatives r JOIN persons p ON p.person_id = r.person_id
          WHERE r.customer_account_id = $1 ORDER BY r.is_primary DESC, p.display_name`,
        [id]
      );
      return { ...rows[0], representatives: maskContacts(user, reps.rows) };
    })
  );

  app.post('/api/v1/customers/accounts', async (request, reply) =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'CUSTOMER_WRITE');
      const b = AccountInput.parse(request.body);
      let orgId: string | undefined;
      if (b.taxIdentifier) {
        orgId = (await tx.query<{ org_id: string }>('SELECT org_id FROM external_organizations WHERE tax_identifier = $1 LIMIT 1', [b.taxIdentifier])).rows[0]?.org_id;
        if (orgId && (await tx.query('SELECT 1 FROM customer_accounts WHERE external_org_id = $1', [orgId])).rowCount) {
          throw new HttpError(409, 'DUPLICATE', 'This organization (same tax identifier) already has a customer account.');
        }
      }
      if (!orgId) {
        orgId = (
          await tx.query<{ org_id: string }>(
            'INSERT INTO external_organizations (tenant_id, code, legal_name, trade_name, tax_identifier) VALUES ($1, $2, $3, $4, $5) RETURNING org_id',
            [user.tenantId, `CUS-${b.accountCode}`, b.legalName ?? b.accountName, b.accountName, b.taxIdentifier ?? null]
          )
        ).rows[0].org_id;
      }
      const { rows } = await tx.query<{ customer_account_id: string }>(
        `INSERT INTO customer_accounts
           (tenant_id, external_org_id, account_code, account_name, tier, classification, status, default_nda_required,
            default_escort_required, default_photography_policy, notes, commercial_owner_user_id)
         VALUES ($1, $2, $3, $4, $5, $6, 'ACTIVE', $7, $8, $9, $10, $11) RETURNING customer_account_id`,
        [user.tenantId, orgId, b.accountCode, b.accountName, b.tier, b.classification, b.ndaRequired, b.escortRequired, b.photographyPolicy, b.notes ?? null, user.userId]
      );
      const id = rows[0].customer_account_id;
      await audit(tx, user, request.id, 'CUSTOMER_ACCOUNT_CREATED', 'CUSTOMER_ACCOUNT', id, {
        after: { accountCode: b.accountCode, accountName: b.accountName, tier: b.tier, ndaRequired: b.ndaRequired },
      });
      reply.code(201);
      return { id, accountCode: b.accountCode, status: 'ACTIVE' };
    })
  );

  app.patch('/api/v1/customers/accounts/:id', async request =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'CUSTOMER_WRITE');
      const { id } = request.params as { id: string };
      if (!isUuid(id)) throw notFound('Customer account');
      const b = AccountPatch.parse(request.body);
      const before = (await tx.query('SELECT * FROM customer_accounts WHERE customer_account_id = $1 FOR UPDATE', [id])).rows[0];
      if (!before) throw notFound('Customer account');
      const statusChange = b.status && b.status !== before.status;
      if (statusChange && !b.reason) throw new HttpError(400, 'VALIDATION_ERROR', 'Give a reason for changing the status.');
      const cols: Record<string, unknown> = {
        account_name: b.accountName,
        tier: b.tier,
        classification: b.classification,
        default_nda_required: b.ndaRequired,
        default_escort_required: b.escortRequired,
        default_photography_policy: b.photographyPolicy,
        notes: b.notes,
        status: b.status,
        status_reason: statusChange ? b.reason : undefined,
      };
      const set = Object.entries(cols).filter(([, v]) => v !== undefined);
      await tx.query(
        `UPDATE customer_accounts SET ${set.map(([k], i) => `${k} = $${i + 2}`).join(', ')}, updated_at = now() WHERE customer_account_id = $1`,
        [id, ...set.map(([, v]) => v)]
      );
      await audit(tx, user, request.id, statusChange ? 'CUSTOMER_ACCOUNT_STATUS_CHANGED' : 'CUSTOMER_ACCOUNT_UPDATED', 'CUSTOMER_ACCOUNT', id, {
        before: Object.fromEntries(set.map(([k]) => [k, before[k] ?? null])),
        after: Object.fromEntries(set),
        reason: b.reason ?? null,
      });
      return { id, status: b.status ?? before.status };
    })
  );

  app.get('/api/v1/customers/representatives', async request =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'CUSTOMER_READ');
      const q = Paging.extend({ accountId: Uuid.optional(), search: z.string().trim().max(100).optional() }).parse(request.query);
      const where = `($1::uuid IS NULL OR r.customer_account_id = $1)
        AND ($2::text IS NULL OR p.display_name ILIKE '%' || $2 || '%' OR a.account_name ILIKE '%' || $2 || '%')`;
      const params = [q.accountId ?? null, likePattern(q.search)];
      const { rows } = await tx.query(
        `SELECT r.rep_id AS "id", p.display_name AS "name", r.job_title AS "jobTitle", r.department,
                r.customer_account_id AS "accountId", a.account_name AS "accountName", r.contact_email AS "email", r.contact_phone AS "phone",
                r.is_primary AS "isPrimary", r.profile_status AS "status", count(*) OVER()::int AS "total"
           FROM customer_representatives r
           JOIN persons p ON p.person_id = r.person_id
           JOIN customer_accounts a ON a.customer_account_id = r.customer_account_id
          WHERE ${where}
          ORDER BY a.account_name, r.is_primary DESC, p.display_name LIMIT $3 OFFSET $4`,
        [...params, q.limit, q.offset]
      );
      return withTotal(maskContacts(user, rows), q, () =>
        tx.query(
          `SELECT count(*)::int AS n FROM customer_representatives r JOIN persons p ON p.person_id = r.person_id
             JOIN customer_accounts a ON a.customer_account_id = r.customer_account_id WHERE ${where}`,
          params
        )
      );
    })
  );

  app.post('/api/v1/customers/accounts/:id/representatives', async (request, reply) =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'CUSTOMER_WRITE');
      const { id } = request.params as { id: string };
      if (!isUuid(id)) throw notFound('Customer account');
      const b = RepInput.parse(request.body);
      const acct = (await tx.query<{ status: string }>('SELECT status FROM customer_accounts WHERE customer_account_id = $1 FOR UPDATE', [id])).rows[0];
      if (!acct) throw notFound('Customer account');
      if (acct.status !== 'ACTIVE') throw new HttpError(409, 'INVALID_STATE', 'Representatives can be added to active accounts only.');
      const person = await tx.query<{ person_id: string }>(
        `INSERT INTO persons (tenant_id, first_name, last_name, display_name, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $5) RETURNING person_id`,
        [user.tenantId, b.firstName, b.lastName, `${b.firstName} ${b.lastName}`, user.userId]
      );
      if (b.isPrimary) {
        await tx.query('UPDATE customer_representatives SET is_primary = FALSE, updated_at = now() WHERE customer_account_id = $1 AND is_primary', [id]);
      }
      const { rows } = await tx.query<{ rep_id: string }>(
        `INSERT INTO customer_representatives
           (tenant_id, customer_account_id, person_id, job_title, department, is_primary, contact_email, contact_phone, profile_status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'ACTIVE') RETURNING rep_id`,
        [user.tenantId, id, person.rows[0].person_id, b.jobTitle ?? null, b.department ?? null, b.isPrimary, b.email ?? null, b.phone ?? null]
      );
      if (b.isPrimary) {
        await tx.query('UPDATE customer_accounts SET primary_contact_person_id = $2, updated_at = now() WHERE customer_account_id = $1', [id, person.rows[0].person_id]);
      }
      await audit(tx, user, request.id, 'CUSTOMER_REPRESENTATIVE_ADDED', 'CUSTOMER_ACCOUNT', id, {
        after: { representativeId: rows[0].rep_id, name: `${b.firstName} ${b.lastName}`, isPrimary: b.isPrimary },
      });
      reply.code(201);
      return { id: rows[0].rep_id, status: 'ACTIVE' };
    })
  );

  app.patch('/api/v1/customers/representatives/:id', async request =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'CUSTOMER_WRITE');
      const { id } = request.params as { id: string };
      if (!isUuid(id)) throw notFound('Representative');
      const b = RepPatch.parse(request.body);
      const before = (await tx.query('SELECT * FROM customer_representatives WHERE rep_id = $1 FOR UPDATE', [id])).rows[0];
      if (!before) throw notFound('Representative');
      if (b.isPrimary && b.status === 'INACTIVE') throw new HttpError(400, 'VALIDATION_ERROR', 'An inactive representative cannot be the primary contact.');
      if (b.isPrimary) {
        await tx.query('UPDATE customer_representatives SET is_primary = FALSE, updated_at = now() WHERE customer_account_id = $1 AND is_primary AND rep_id <> $2', [
          before.customer_account_id,
          id,
        ]);
        await tx.query('UPDATE customer_accounts SET primary_contact_person_id = $2, updated_at = now() WHERE customer_account_id = $1', [
          before.customer_account_id,
          before.person_id,
        ]);
      }
      const cols: Record<string, unknown> = {
        job_title: b.jobTitle,
        department: b.department,
        contact_email: b.email,
        contact_phone: b.phone,
        is_primary: b.status === 'INACTIVE' ? false : b.isPrimary,
        profile_status: b.status,
      };
      const set = Object.entries(cols).filter(([, v]) => v !== undefined);
      await tx.query(
        `UPDATE customer_representatives SET ${set.map(([k], i) => `${k} = $${i + 2}`).join(', ')}, updated_at = now() WHERE rep_id = $1`,
        [id, ...set.map(([, v]) => v)]
      );
      await audit(tx, user, request.id, 'CUSTOMER_REPRESENTATIVE_UPDATED', 'CUSTOMER_ACCOUNT', before.customer_account_id, {
        before: { representativeId: id, ...Object.fromEntries(set.map(([k]) => [k, before[k] ?? null])) },
        after: { representativeId: id, ...Object.fromEntries(set) },
      });
      return { id, status: b.status ?? before.profile_status };
    })
  );
}
