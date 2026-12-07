/**
 * Gate lookup for the simple check-in screen: one search (or none) at a chosen gate returns the people the
 * operator can act on, each with the single next step (let in / let out) or the plain reason why not.
 *
 *   GET /api/v1/gate/lookup?gateId=<uuid>[&q=<name, pass number, badge or company>]
 *
 * Without `q` it lists who is expected today and who is inside, so most check-ins need no typing at all.
 * Visitors are listed for users who may check visitors in (visitor.checkin); contractor workers for users
 * who may check contractors in (CONTRACTOR_GATE_CHECKIN). The gate's site must be one of the user's sites.
 * The lookup only reads: letting someone in or out still goes through the existing check-in endpoints,
 * which repeat every rule (contractor rules come from the same function, so the preview cannot disagree).
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { RouteContext } from '../app.js';
import { can } from '../context.js';
import { HttpError } from '../errors.js';
import { contractorEntryReasons, siteToday, type EntryWorker, type WorkOrderRow } from './contractor.js';
import { requireSite, Uuid } from './service/common.js';

/** Matches the visitor check-in rule: a visit may start being checked in up to 12 hours early. */
const EARLY_ARRIVAL_MS = 12 * 3600_000;
const LIST_LIMIT = 40;

const Query = z.object({
  gateId: Uuid,
  q: z.string().trim().max(80).optional(),
});

export interface GateLookupResult {
  kind: 'VISITOR' | 'CONTRACTOR';
  key: string;
  name: string;
  company: string | null;
  reference: string | null;
  /** Host (visitors) or work order (contractors). */
  detail: string | null;
  /** The next step at this gate, or null when there is none (e.g. a visit still waiting for approval). */
  action: 'IN' | 'OUT' | null;
  /** True when the step can be done now; otherwise `reasons` says why not, in plain words. */
  ready: boolean;
  reasons: string[];
  visitId?: string;
  workerId?: string;
  workOrderId?: string;
  attendanceId?: string;
  /** Entry time of someone inside. */
  since?: string;
  /** Start of a visit or of a contractor's booking. */
  expectedAt?: string;
}

const like = (q: string) => `%${q.replace(/[%_\\]/g, m => `\\${m}`)}%`;

export async function registerGateRoutes(app: FastifyInstance, ctx: RouteContext): Promise<void> {
  app.get('/api/v1/gate/lookup', async request =>
    ctx.asUser(request, async (tx, user) => {
      const q = Query.parse(request.query);
      const visitors = can(user, 'visitor.checkin');
      const contractors = can(user, 'CONTRACTOR_GATE_CHECKIN');
      if (!visitors && !contractors) throw new HttpError(403, 'FORBIDDEN', 'You do not have permission to perform this action.');

      const g = await tx.query<{ gateId: string; name: string; siteId: string; siteName: string }>(
        `SELECT g.gate_id AS "gateId", g.name, g.site_id AS "siteId", s.name AS "siteName"
           FROM gates g JOIN sites s ON s.site_id = g.site_id WHERE g.gate_id = $1 AND g.is_active`,
        [q.gateId]
      );
      const gate = g.rows[0];
      if (!gate) throw new HttpError(404, 'NOT_FOUND', 'Gate not found.');
      requireSite(user, gate.siteId);

      const search = q.q && q.q.length >= 2 ? q.q : null;
      const results: GateLookupResult[] = [];

      if (visitors) {
        // Inside now, plus visits around today: due, waiting for approval, refused or cancelled.
        const { rows } = await tx.query<{
          id: string;
          ref: string;
          status: string;
          name: string;
          company: string | null;
          host: string | null;
          start: Date;
          end: Date;
          entry: Date | null;
          exit: Date | null;
        }>(
          `SELECT v.transaction_id AS id, v.reference_number AS ref, v.status, p.display_name AS name,
                  v.metadata->>'companyName' AS company, h.full_name AS host,
                  v.scheduled_start AS start, v.scheduled_end AS "end", v.actual_entry AS entry, v.actual_exit AS exit
             FROM visitor_transactions v
             JOIN persons p ON p.person_id = v.person_id
             LEFT JOIN users h ON h.user_id = v.host_user_id
            WHERE v.site_id = $1
              AND (v.status = 'ON_PREMISES'
                   OR (v.status IN ('APPROVED', 'PENDING') AND v.scheduled_end >= now() - interval '1 day'
                        AND v.scheduled_start <= now() + CASE WHEN $2::text IS NULL THEN interval '1 day' ELSE interval '30 days' END)
                   OR ($2::text IS NOT NULL AND v.status IN ('REJECTED', 'CANCELLED', 'COMPLETED') AND v.updated_at >= now() - interval '1 day'))
              AND ($2::text IS NULL OR p.display_name ILIKE $2 OR v.reference_number ILIKE $2 OR v.metadata->>'companyName' ILIKE $2)
            ORDER BY (v.status = 'ON_PREMISES'), v.scheduled_start
            LIMIT ${LIST_LIMIT * 2}`,
          [gate.siteId, search ? like(search) : null]
        );
        const now = Date.now();
        for (const v of rows) {
          const base = {
            kind: 'VISITOR' as const,
            key: `v:${v.id}`,
            name: v.name,
            company: v.company,
            reference: v.ref,
            detail: v.host ? `Visiting ${v.host}` : null,
            visitId: v.id,
            expectedAt: v.start.toISOString(),
          };
          if (v.status === 'ON_PREMISES') {
            results.push({ ...base, action: 'OUT', ready: true, reasons: [], since: v.entry?.toISOString() });
          } else if (v.status === 'APPROVED') {
            if (now > v.end.getTime()) {
              // An approved visit whose window ended is only worth showing to someone looking for it.
              if (search) results.push({ ...base, action: null, ready: false, reasons: ['The visit time is over. Register a new visit.'] });
            } else if (now < v.start.getTime() - EARLY_ARRIVAL_MS) {
              results.push({ ...base, action: null, ready: false, reasons: ['Too early. This visit is for a later day.'] });
            } else {
              results.push({ ...base, action: 'IN', ready: true, reasons: [] });
            }
          } else if (v.status === 'PENDING') {
            results.push({ ...base, action: null, ready: false, reasons: [`Not approved yet. Ask ${v.host ?? 'the host'} to approve the visit.`] });
          } else if (v.status === 'COMPLETED') {
            results.push({ ...base, action: null, ready: false, reasons: ['Already left. This visit is finished.'] });
          } else {
            results.push({ ...base, action: null, ready: false, reasons: [v.status === 'REJECTED' ? 'This visit was refused.' : 'This visit was cancelled.'] });
          }
        }
      }

      if (contractors) {
        const today = await siteToday(tx, gate.siteId);
        // Workers inside at this site.
        const inside = await tx.query<{ attendanceId: string; workerId: string; name: string; badge: string; company: string; wo: string; since: Date }>(
          `SELECT t.attendance_id AS "attendanceId", w.contractor_worker_id AS "workerId", coalesce(p.display_name, w.full_name) AS name,
                  w.badge_number AS badge, c.trade_name AS company, coalesce(o.title, o.reference_number) AS wo, t.entry_time AS since
             FROM contractor_attendance t
             JOIN contractor_workers w ON w.contractor_worker_id = t.contractor_worker_id
             LEFT JOIN persons p ON p.person_id = w.person_id
             JOIN contractor_companies c ON c.company_id = w.company_id
             JOIN contractor_work_orders o ON o.work_order_id = t.work_order_id
            WHERE t.site_id = $1 AND t.exit_time IS NULL
              AND ($2::text IS NULL OR coalesce(p.display_name, w.full_name) ILIKE $2 OR w.badge_number ILIKE $2 OR c.trade_name ILIKE $2)
            ORDER BY t.entry_time DESC LIMIT ${LIST_LIMIT}`,
          [gate.siteId, search ? like(search) : null]
        );
        const insideIds = new Set(inside.rows.map(r => r.workerId));
        for (const r of inside.rows) {
          results.push({
            kind: 'CONTRACTOR',
            key: `a:${r.attendanceId}`,
            name: r.name,
            company: r.company,
            reference: r.badge,
            detail: r.wo,
            action: 'OUT',
            ready: true,
            reasons: [],
            workerId: r.workerId,
            attendanceId: r.attendanceId,
            since: r.since.toISOString(),
          });
        }

        // Workers booked to work at this site today (one row per work order), checked against every gate rule.
        const booked = await tx.query<Record<string, unknown>>(
          `SELECT DISTINCT ON (w.contractor_worker_id, o.work_order_id)
                  w.contractor_worker_id, coalesce(p.display_name, w.full_name) AS name, w.company_id, w.status,
                  w.medical_fitness_valid, w.medical_fitness_expiry::text AS medical_fitness_expiry, w.badge_number AS badge,
                  c.trade_name AS "companyName",
                  o.work_order_id, o.reference_number, o.site_id, o.company_id AS wo_company_id, o.contract_id, o.status AS wo_status,
                  o.authorized_worker_count, o.safety_permit_required, o.start_date::text AS start_date, o.end_date::text AS end_date,
                  o.created_by, coalesce(o.title, o.reference_number) AS wo_title, a.assigned_from::text AS assigned_from
             FROM contractor_assignments a
             JOIN contractor_work_orders o ON o.work_order_id = a.work_order_id
             JOIN contractor_workers w ON w.contractor_worker_id = a.contractor_worker_id
             LEFT JOIN persons p ON p.person_id = w.person_id
             JOIN contractor_companies c ON c.company_id = w.company_id
            WHERE o.site_id = $1 AND a.status = 'ACTIVE' AND a.assigned_from <= $2::date AND a.assigned_to >= $2::date
              AND o.status NOT IN ('CLOSED', 'CANCELLED', 'REJECTED', 'COMPLETED')
              AND ($3::text IS NULL OR coalesce(p.display_name, w.full_name) ILIKE $3 OR w.badge_number ILIKE $3 OR c.trade_name ILIKE $3)
            ORDER BY w.contractor_worker_id, o.work_order_id
            LIMIT ${LIST_LIMIT}`,
          [gate.siteId, today, search ? like(search) : null]
        );
        const bookedIds = new Set<string>();
        for (const r of booked.rows) {
          const workerId = r['contractor_worker_id'] as string;
          bookedIds.add(workerId);
          if (insideIds.has(workerId)) continue;
          const wo: WorkOrderRow = {
            work_order_id: r['work_order_id'] as string,
            reference_number: r['reference_number'] as string,
            site_id: r['site_id'] as string,
            company_id: r['wo_company_id'] as string,
            contract_id: r['contract_id'] as string,
            status: r['wo_status'] as string,
            authorized_worker_count: r['authorized_worker_count'] as number,
            safety_permit_required: r['safety_permit_required'] as boolean,
            start_date: r['start_date'] as string,
            end_date: r['end_date'] as string,
            created_by: r['created_by'] as string | null,
          };
          const worker: EntryWorker = {
            contractor_worker_id: workerId,
            name: r['name'] as string,
            company_id: r['company_id'] as string,
            status: r['status'] as string,
            medical_fitness_valid: r['medical_fitness_valid'] as boolean,
            medical_fitness_expiry: r['medical_fitness_expiry'] as string | null,
          };
          const reasons = await contractorEntryReasons(tx, wo, worker, today);
          results.push({
            kind: 'CONTRACTOR',
            key: `w:${workerId}:${wo.work_order_id}`,
            name: worker.name,
            company: r['companyName'] as string,
            reference: r['badge'] as string,
            detail: r['wo_title'] as string,
            action: 'IN',
            ready: reasons.length === 0,
            reasons,
            workerId,
            workOrderId: wo.work_order_id,
            expectedAt: r['assigned_from'] as string,
          });
        }

        // Someone typed a name or badge of a worker who is not booked here today: say so instead of "not found".
        if (search) {
          const others = await tx.query<{ workerId: string; name: string; badge: string; company: string }>(
            `SELECT w.contractor_worker_id AS "workerId", coalesce(p.display_name, w.full_name) AS name, w.badge_number AS badge, c.trade_name AS company
               FROM contractor_workers w
               LEFT JOIN persons p ON p.person_id = w.person_id
               JOIN contractor_companies c ON c.company_id = w.company_id
              WHERE (coalesce(p.display_name, w.full_name) ILIKE $1 OR w.badge_number ILIKE $1)
              ORDER BY name LIMIT 10`,
            [like(search)]
          );
          for (const r of others.rows) {
            if (insideIds.has(r.workerId) || bookedIds.has(r.workerId)) continue;
            results.push({
              kind: 'CONTRACTOR',
              key: `x:${r.workerId}`,
              name: r.name,
              company: r.company,
              reference: r.badge,
              detail: null,
              action: null,
              ready: false,
              reasons: ['Not booked to work at this site today. Ask the contractor supervisor.'],
              workerId: r.workerId,
            });
          }
        }
      }

      // Exact pass or badge numbers first (a scan), then people who can go through now, then the rest.
      const exact = search?.toLowerCase();
      const rank = (r: GateLookupResult) => (exact && r.reference?.toLowerCase() === exact ? 0 : r.ready ? 1 : r.action ? 2 : 3);
      results.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));

      return { gate, visitors, contractors, results };
    })
  );
}
