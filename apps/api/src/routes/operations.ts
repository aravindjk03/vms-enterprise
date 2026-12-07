/**
 * Cross-domain operational read models (live, PostgreSQL):
 *   - gate event ledger (every entry/exit/denial across visitors and contractors)
 *   - who is on site right now (visitors + contractor workers), for gate supervision and emergency muster
 *   - ESG / GHG activity ledger and totals (activities captured by the operational workflows)
 *   - task inbox: every decision waiting for the signed-in user, across domains
 * Everything is tenant-isolated by RLS, site-scoped to the user and permission-checked per section.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { RouteContext } from '../app.js';
import { authorize, can, permissionOnlyFrom, type AuthenticatedUser } from '../context.js';
import { HttpError } from '../errors.js';
import { DateOnly, pageWithCappedTotal, Paging, requireSite, siteScope, Uuid, withTotal } from './service/common.js';

/** Gate supervisors and emergency coordinators may see who is inside. */
function canSeePresence(user: AuthenticatedUser): boolean {
  return can(user, 'GATE_VIEW') || can(user, 'emergency.read');
}

export async function registerOperationsRoutes(app: FastifyInstance, ctx: RouteContext): Promise<void> {
  // ---------------------------------------------------------------------------
  // Gate event ledger
  // ---------------------------------------------------------------------------
  app.get('/api/v1/gate/events', async request =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'GATE_VIEW');
      const q = Paging.extend({
        siteId: Uuid.optional(),
        gateId: Uuid.optional(),
        result: z.enum(['GRANTED', 'DENIED', 'HELD']).optional(),
        domain: z.enum(['VISITOR', 'CONTRACTOR', 'SERVICE', 'MATERIAL', 'VEHICLE']).optional(),
        from: z.string().datetime({ offset: true }).optional(),
      }).parse(request.query);
      if (q.siteId) requireSite(user, q.siteId);
      const where = `($1::uuid IS NULL OR e.site_id = $1) AND ($2::uuid[] IS NULL OR e.site_id = ANY($2))
        AND ($3::uuid IS NULL OR e.gate_id = $3) AND ($4::text IS NULL OR e.result = $4)
        AND ($5::text IS NULL OR e.source_domain = $5) AND ($6::timestamptz IS NULL OR e.event_timestamp >= $6)`;
      const params = [q.siteId ?? null, siteScope(user), q.gateId ?? null, q.result ?? null, q.domain ?? null, q.from ?? null];
      const { rows } = await tx.query(
        `WITH page AS (
           SELECT e.* FROM gate_events e
            WHERE ${where} ORDER BY e.event_timestamp DESC LIMIT $7 OFFSET $8)
         SELECT page.event_id AS "id", page.event_timestamp AS "timestamp", page.event_type AS "eventType", page.result,
                page.reason, page.source_domain AS "domain", page.source_transaction_id AS "sourceId",
                g.name AS "gateName", s.name AS "siteName", u.full_name AS "operatorName",
                coalesce(vp.display_name, wp.display_name, me.supplier_name) AS "subjectName",
                coalesce(v.reference_number, cw.badge_number, me.reference_number) AS "subjectRef"
           FROM page
           JOIN gates g ON g.gate_id = page.gate_id
           JOIN sites s ON s.site_id = page.site_id
           LEFT JOIN users u ON u.user_id::text = page.actor_id
           LEFT JOIN visitor_transactions v ON page.source_domain = 'VISITOR' AND v.transaction_id::text = page.source_transaction_id
           LEFT JOIN persons vp ON vp.person_id = v.person_id
           LEFT JOIN contractor_workers cw ON page.source_domain = 'CONTRACTOR' AND cw.contractor_worker_id::text = page.source_transaction_id
           LEFT JOIN persons wp ON wp.person_id = cw.person_id
           LEFT JOIN material_gate_entries me ON page.source_domain = 'MATERIAL' AND me.entry_id::text = page.source_transaction_id
          ORDER BY page.event_timestamp DESC`,
        [...params, q.limit, q.offset]
      );
      return pageWithCappedTotal(rows, q, cap => tx.query(`SELECT count(*)::int AS n FROM (SELECT 1 FROM gate_events e WHERE ${where} LIMIT $7) x`, [...params, cap])
      );
    })
  );

  // ---------------------------------------------------------------------------
  // On site now (occupancy / muster list)
  // ---------------------------------------------------------------------------
  app.get('/api/v1/operations/on-site', async request =>
    ctx.asUser(request, async (tx, user) => {
      if (!canSeePresence(user)) throw new HttpError(403, 'FORBIDDEN', 'You do not have permission to perform this action.');
      const q = z.object({ siteId: Uuid.optional() }).parse(request.query);
      if (q.siteId) requireSite(user, q.siteId);
      const params = [q.siteId ?? null, siteScope(user)];
      const people = await tx.query(
        `SELECT 'VISITOR' AS "kind", v.transaction_id AS "id", p.display_name AS "name", v.metadata->>'companyName' AS "company",
                v.reference_number AS "reference", h.full_name AS "responsible", v.actual_entry AS "since",
                v.site_id AS "siteId", s.name AS "siteName", (v.scheduled_end < now()) AS "overstay"
           FROM visitor_transactions v
           JOIN persons p ON p.person_id = v.person_id
           JOIN sites s ON s.site_id = v.site_id
           LEFT JOIN users h ON h.user_id = v.host_user_id
          WHERE v.status = 'ON_PREMISES' AND ($1::uuid IS NULL OR v.site_id = $1) AND ($2::uuid[] IS NULL OR v.site_id = ANY($2))
         UNION ALL
         SELECT 'CONTRACTOR', a.attendance_id, p.display_name, coalesce(c.trade_name, o.trade_name, o.legal_name),
                wo.reference_number, cw.badge_number, a.entry_time, a.site_id, s.name, (wo.end_date < current_date)
           FROM contractor_attendance a
           JOIN contractor_workers cw ON cw.contractor_worker_id = a.contractor_worker_id
           JOIN persons p ON p.person_id = cw.person_id
           JOIN contractor_companies c ON c.company_id = cw.company_id
           JOIN external_organizations o ON o.org_id = c.external_org_id
           JOIN contractor_work_orders wo ON wo.work_order_id = a.work_order_id
           JOIN sites s ON s.site_id = a.site_id
          WHERE a.exit_time IS NULL AND ($1::uuid IS NULL OR a.site_id = $1) AND ($2::uuid[] IS NULL OR a.site_id = ANY($2))
          ORDER BY 9, 1, 3
          LIMIT 5000`,
        params
      );
      const bySite = new Map<string, { siteId: string; siteName: string; visitors: number; contractors: number; total: number }>();
      for (const r of people.rows as Array<{ kind: string; siteId: string; siteName: string }>) {
        const s = bySite.get(r.siteId) ?? { siteId: r.siteId, siteName: r.siteName, visitors: 0, contractors: 0, total: 0 };
        if (r.kind === 'VISITOR') s.visitors++;
        else s.contractors++;
        s.total++;
        bySite.set(r.siteId, s);
      }
      return { generatedAt: new Date().toISOString(), total: people.rows.length, sites: [...bySite.values()], people: people.rows };
    })
  );

  // ---------------------------------------------------------------------------
  // ESG / GHG activity ledger
  // ---------------------------------------------------------------------------
  const EsgFilter = z
    .object({
      siteId: Uuid.optional(),
      scope: z.enum(['SCOPE_1', 'SCOPE_2', 'SCOPE_3']).optional(),
      domain: z.string().trim().regex(/^[A-Z_]{2,32}$/).optional(),
      status: z.enum(['PENDING', 'CALCULATED', 'FAILED', 'SUPERSEDED']).optional(),
      from: DateOnly.optional(),
      to: DateOnly.optional(),
    })
    .refine(v => !v.from || !v.to || v.to >= v.from, { message: 'to must not be before from', path: ['to'] });
  const esgWhere = `($1::uuid IS NULL OR g.site_id = $1) AND ($2::uuid[] IS NULL OR g.site_id = ANY($2))
    AND ($3::text IS NULL OR replace(upper(coalesce(g.scope, '')), ' ', '_') = $3) AND ($4::text IS NULL OR g.source_domain = $4)
    AND ($5::text IS NULL OR g.calculation_status = $5) AND ($6::date IS NULL OR g.activity_date >= $6) AND ($7::date IS NULL OR g.activity_date <= $7)`;

  app.get('/api/v1/esg/activities', async request =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'ESG_ACTIVITY_READ');
      const f = EsgFilter.parse(request.query);
      const q = Paging.parse(request.query);
      if (f.siteId) requireSite(user, f.siteId);
      const params = [f.siteId ?? null, siteScope(user), f.scope ?? null, f.domain ?? null, f.status ?? null, f.from ?? null, f.to ?? null];
      const { rows } = await tx.query(
        `SELECT g.id, g.reference_number AS "referenceNumber", g.activity_date AS "activityDate", g.source_domain AS "domain",
                g.source_transaction_id AS "sourceId", g.activity_type AS "activityType", g.quantity::float8 AS "quantity",
                g.quantity_unit AS "unit", g.distance::float8 AS "distance", g.occupancy, g.origin, g.destination,
                m.name AS "transportMode", g.scope, g.category, g.co2e::float8 AS "co2e", g.data_quality AS "dataQuality",
                g.calculation_status AS "calculationStatus", g.verification_status AS "verificationStatus", s.name AS "siteName",
                count(*) OVER()::int AS "total"
           FROM ghg_activities g
           JOIN sites s ON s.site_id = g.site_id
           LEFT JOIN transport_modes m ON m.mode_id = g.transport_mode_id
          WHERE ${esgWhere}
          ORDER BY g.activity_date DESC, g.created_at DESC LIMIT $8 OFFSET $9`,
        [...params, q.limit, q.offset]
      );
      return withTotal(rows, q, () => tx.query(`SELECT count(*)::int AS n FROM ghg_activities g WHERE ${esgWhere}`, params));
    })
  );

  app.get('/api/v1/esg/summary', async request =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'ESG_ACTIVITY_READ');
      const f = EsgFilter.parse(request.query);
      if (f.siteId) requireSite(user, f.siteId);
      const params = [f.siteId ?? null, siteScope(user), f.scope ?? null, f.domain ?? null, f.status ?? null, f.from ?? null, f.to ?? null];
      // Superseded records were replaced by a correction and never count towards totals.
      const byCategory = await tx.query(
        `SELECT g.source_domain AS "domain", coalesce(g.scope, 'UNMAPPED') AS "scope", coalesce(g.category, 'UNMAPPED') AS "category",
                count(*)::int AS "activities", coalesce(sum(g.distance), 0)::float8 AS "distanceKm",
                coalesce(sum(g.co2e), 0)::float8 AS "co2e", count(g.co2e)::int AS "calculated"
           FROM ghg_activities g
          WHERE ${esgWhere} AND g.calculation_status <> 'SUPERSEDED'
          GROUP BY 1, 2, 3 ORDER BY 6 DESC, 4 DESC`,
        params
      );
      const byStatus = await tx.query(
        `SELECT g.calculation_status AS "status", count(*)::int AS "activities" FROM ghg_activities g WHERE ${esgWhere} GROUP BY 1 ORDER BY 1`,
        params
      );
      const rows = byCategory.rows as Array<{ activities: number; co2e: number; distanceKm: number; calculated: number }>;
      return {
        totals: {
          activities: rows.reduce((n, r) => n + r.activities, 0),
          distanceKm: Math.round(rows.reduce((n, r) => n + r.distanceKm, 0) * 100) / 100,
          co2e: Math.round(rows.reduce((n, r) => n + r.co2e, 0) * 10000) / 10000,
          awaitingCalculation: rows.reduce((n, r) => n + (r.activities - r.calculated), 0),
        },
        byCategory: byCategory.rows,
        byStatus: byStatus.rows,
      };
    })
  );

  // ---------------------------------------------------------------------------
  // Task inbox: decisions waiting for this user
  // ---------------------------------------------------------------------------
  app.get('/api/v1/tasks/inbox', async request =>
    ctx.asUser(request, async (tx, user) => {
      const scope = siteScope(user);
      const parts: string[] = [];
      const params: unknown[] = [scope, user.userId];
      // Each section only appears for users who hold the deciding permission; items the user created are
      // left out (segregation of duties: they could not decide them anyway).
      if (can(user, 'VISITOR_APPROVE')) {
        const hostOnly = permissionOnlyFrom(user, 'VISITOR_APPROVE', 'HOST');
        parts.push(`SELECT 'VISITOR_APPROVAL' AS kind, v.transaction_id::text AS id, v.reference_number AS reference,
                           'Visit by ' || p.display_name AS title, s.name AS "siteName", v.created_at AS "submittedAt",
                           v.scheduled_start AS "dueAt", '/visitors/approvals' AS route
                      FROM visitor_transactions v JOIN persons p ON p.person_id = v.person_id JOIN sites s ON s.site_id = v.site_id
                     WHERE v.status = 'PENDING' AND v.created_by::text <> $2::uuid::text
                       AND ${hostOnly ? 'v.host_user_id = $2::uuid' : '(($1::uuid[] IS NULL OR v.site_id = ANY($1)) OR v.host_user_id = $2::uuid)'}`);
      }
      if (can(user, 'CONTRACTOR_APPROVE')) {
        parts.push(`SELECT 'CONTRACTOR_WORK_ORDER_APPROVAL' AS kind, w.work_order_id::text AS id, w.reference_number AS reference, coalesce(w.title, w.scope_of_work) AS title, s.name AS "siteName", w.created_at AS "submittedAt", w.start_date::timestamptz AS "dueAt", '/contractors/work-orders/' || w.work_order_id::text AS route
                      FROM contractor_work_orders w JOIN sites s ON s.site_id = w.site_id
                     WHERE w.status = 'PENDING_APPROVAL' AND w.created_by IS DISTINCT FROM $2::uuid
                       AND ($1::uuid[] IS NULL OR w.site_id = ANY($1))`);
      }
      if (can(user, 'SERVICE_APPROVE')) {
        parts.push(`SELECT 'SERVICE_REQUEST_APPROVAL' AS kind, r.request_id::text AS id, r.reference_number AS reference, r.title AS title, s.name AS "siteName", r.created_at AS "submittedAt", r.preferred_start AS "dueAt", '/services/approvals' AS route
                      FROM service_requests r JOIN sites s ON s.site_id = r.site_id
                     WHERE r.status = 'SUBMITTED' AND r.requested_by_user_id IS DISTINCT FROM $2::uuid
                       AND ($1::uuid[] IS NULL OR r.site_id = ANY($1))`);
        parts.push(`SELECT 'SERVICE_WORK_ORDER_APPROVAL' AS kind, w.work_order_id::text AS id, w.reference_number AS reference, coalesce(w.title, 'Service work order') AS title, s.name AS "siteName", w.created_at AS "submittedAt", w.scheduled_start AS "dueAt", '/services/approvals' AS route
                      FROM service_work_orders w JOIN sites s ON s.site_id = w.site_id
                     WHERE w.status = 'PENDING_APPROVAL' AND coalesce(w.created_by, '') <> $2::uuid::text
                       AND ($1::uuid[] IS NULL OR w.site_id = ANY($1))`);
      }
      if (can(user, 'SERVICE_ACCEPT')) {
        parts.push(`SELECT 'SERVICE_COMPLETION_ACCEPTANCE' AS kind, w.work_order_id::text AS id, w.reference_number AS reference, coalesce(w.title, 'Service work order') AS title, s.name AS "siteName", w.updated_at AS "submittedAt", w.scheduled_end AS "dueAt", '/services/work-orders' AS route
                      FROM service_work_orders w JOIN sites s ON s.site_id = w.site_id
                     WHERE w.status = 'COMPLETION_SUBMITTED' AND ($1::uuid[] IS NULL OR w.site_id = ANY($1))`);
      }
      if (!parts.length) return { total: 0, counts: {}, items: [] };
      const { rows } = await tx.query<{ kind: string }>(
        // The outer filter pins both parameter types, whichever sections the user's permissions include.
        `SELECT * FROM (${parts.join(' UNION ALL ')}) t
          WHERE ($1::uuid[] IS NULL OR cardinality($1::uuid[]) >= 0) AND $2::uuid IS NOT NULL
          ORDER BY "submittedAt" ASC LIMIT 200`,
        params
      );
      const counts: Record<string, number> = {};
      for (const r of rows) counts[r.kind] = (counts[r.kind] ?? 0) + 1;
      return { total: rows.length, counts, items: rows };
    })
  );
}
