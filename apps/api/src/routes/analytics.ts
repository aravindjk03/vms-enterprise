/**
 * Dashboard analytics (live, PostgreSQL): daily activity for the current and the previous period,
 * the visit funnel, visit types, busiest hours, per-site figures and who is on site now.
 *
 * Every section follows the same rules as the screens behind it: tenant isolation by RLS, the
 * user's site scope (and, for visits, the visits they host), and a permission check per section.
 * A section the role may not read is returned as null, so the dashboard never shows totals the
 * user could not list themselves.
 *
 * Days and hours are counted in the caller's time zone (`tz`, an IANA name; UTC when unknown).
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { RouteContext } from '../app.js';
import { can, type AuthenticatedUser } from '../context.js';
import type { Tx } from '../db.js';
import { requireSite, siteScope, Uuid } from './service/common.js';

/** Period lengths offered by the dashboard (7 days, 30 days, 90 days, 52 weeks). */
export const ANALYTICS_PERIODS = [7, 30, 90, 364] as const;

const Query = z.object({
  days: z.coerce
    .number()
    .int()
    .refine(n => (ANALYTICS_PERIODS as readonly number[]).includes(n), 'must be 7, 30, 90 or 364')
    .default(30),
  siteId: Uuid.optional(),
  tz: z
    .string()
    .trim()
    .max(64)
    .regex(/^[A-Za-z0-9_+\-/]+$/, 'must be an IANA time zone name')
    .default('UTC'),
});

interface Window {
  tz: string;
  /** First local day of the previous period (YYYY-MM-DD). */
  start: string;
  /** Today, local (YYYY-MM-DD). */
  today: string;
  /** Number of daily buckets: previous period + current period. */
  length: number;
}

export interface AnalyticsSite {
  siteId: string;
  name: string;
  /** Visits per day over both periods, oldest first. */
  visits: number[];
  /** Visitor and contractor entries in the current period. */
  entries: number;
  onSite: number;
  /** Average time on site of visits that checked out in the current period. */
  avgMinutes: number | null;
}

/** Daily counts over the window: `tsExpr` is bucketed by local day; rows outside the window are ignored. */
async function daily(tx: Tx, w: Window, sql: { from: string; tsExpr: string; where: string; params: unknown[] }): Promise<number[]> {
  const offset = 3; // $1 tz, $2 start, $3 end (exclusive); caller params follow
  const { rows } = await tx.query<{ i: number; n: number }>(
    `SELECT ((${sql.tsExpr} AT TIME ZONE $1)::date - $2::date) AS i, count(*)::int AS n
       FROM ${sql.from}
      WHERE ${sql.tsExpr} >= ($2::date::timestamp AT TIME ZONE $1)
        AND ${sql.tsExpr} < ($3::date::timestamp AT TIME ZONE $1)
        AND ${sql.where.replace(/\$(\d+)/g, (_, d) => `$${Number(d) + offset}`)}
      GROUP BY 1`,
    [w.tz, w.start, nextDay(w.today), ...sql.params]
  );
  const out = new Array<number>(w.length).fill(0);
  for (const r of rows) if (r.i >= 0 && r.i < w.length) out[r.i] = r.n;
  return out;
}

function nextDay(isoDate: string): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/** Visits a user may see: their sites (all, for tenant-wide roles) plus the visits they host. */
const VISIT_SCOPE = `($1::uuid IS NULL OR v.site_id = $1) AND ($2::uuid[] IS NULL OR v.site_id = ANY($2) OR v.host_user_id = $3)`;

export async function registerAnalyticsRoutes(app: FastifyInstance, ctx: RouteContext): Promise<void> {
  app.get('/api/v1/dashboard/analytics', async request =>
    ctx.asUser(request, async (tx, user) => {
      const q = Query.parse(request.query);
      if (q.siteId) requireSite(user, q.siteId);

      const { rows: clock } = await tx.query<{ tz: string; today: string }>(
        `WITH zone AS (
           SELECT CASE WHEN EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = $1) THEN $1 ELSE 'UTC' END AS tz)
         SELECT tz, to_char((now() AT TIME ZONE tz)::date, 'YYYY-MM-DD') AS today FROM zone`,
        [q.tz]
      );
      const { tz, today } = clock[0];
      const length = q.days * 2;
      const startDate = new Date(`${today}T00:00:00Z`);
      startDate.setUTCDate(startDate.getUTCDate() - (length - 1));
      const w: Window = { tz, today, start: startDate.toISOString().slice(0, 10), length };
      const currentFrom = (() => {
        const d = new Date(`${today}T00:00:00Z`);
        d.setUTCDate(d.getUTCDate() - (q.days - 1));
        return d.toISOString().slice(0, 10);
      })();

      const scope = siteScope(user);
      const site = q.siteId ?? null;
      const readVisits = can(user, 'VISITOR_READ');
      const readContractors = can(user, 'CONTRACTOR_READ');
      const readGate = can(user, 'GATE_VIEW');
      const visitParams = [site, scope, user.userId];
      const siteOnly = `($1::uuid IS NULL OR t.site_id = $1) AND ($2::uuid[] IS NULL OR t.site_id = ANY($2))`;

      const series: Record<string, number[]> = {};
      if (readVisits) {
        series.visits = await daily(tx, w, { from: 'visitor_transactions v', tsExpr: 'v.scheduled_start', where: VISIT_SCOPE, params: visitParams });
        series.visitorEntries = await daily(tx, w, { from: 'visitor_transactions v', tsExpr: 'v.actual_entry', where: VISIT_SCOPE, params: visitParams });
      }
      if (readContractors) {
        series.contractorEntries = await daily(tx, w, { from: 'contractor_attendance t', tsExpr: 't.entry_time', where: siteOnly, params: [site, scope] });
      }
      if (readGate) {
        series.gateEvents = await daily(tx, w, { from: 'gate_events t', tsExpr: 't.event_timestamp', where: siteOnly, params: [site, scope] });
        series.refusals = await daily(tx, w, { from: 'gate_events t', tsExpr: 't.event_timestamp', where: `${siteOnly} AND t.result = 'DENIED'`, params: [site, scope] });
      }

      const end = nextDay(today);
      /** `col` within [from, to) local days; the three are SQL parameter positions such as '$4'. */
      const inPeriod = (col: string, from: string, to: string, zone: string) =>
        `${col} >= (${from}::date::timestamp AT TIME ZONE ${zone}) AND ${col} < (${to}::date::timestamp AT TIME ZONE ${zone})`;

      let funnel: { registered: number; approved: number; checkedIn: number; checkedOut: number } | null = null;
      let showUp: { current: number | null; previous: number | null } | null = null;
      let visitTypes: Array<{ label: string; count: number }> | null = null;
      if (readVisits) {
        const current = [...visitParams, currentFrom, end, tz]; // $4 from, $5 to, $6 tz
        const { rows: f } = await tx.query(
          `SELECT count(*)::int AS registered,
                  count(*) FILTER (WHERE v.status IN ('APPROVED','ON_PREMISES','COMPLETED') OR v.actual_entry IS NOT NULL)::int AS approved,
                  count(*) FILTER (WHERE v.actual_entry IS NOT NULL)::int AS "checkedIn",
                  count(*) FILTER (WHERE v.actual_exit IS NOT NULL)::int AS "checkedOut"
             FROM visitor_transactions v
            WHERE ${VISIT_SCOPE} AND ${inPeriod('v.scheduled_start', '$4', '$5', '$6')}`,
          current
        );
        funnel = f[0] as typeof funnel;

        // Of approved visits whose start has passed, the share that actually came in, per period.
        const { rows: s } = await tx.query<{ period: string; due: number; came: number }>(
          `SELECT CASE WHEN v.scheduled_start >= ($4::date::timestamp AT TIME ZONE $7) THEN 'current' ELSE 'previous' END AS period,
                  count(*)::int AS due, count(*) FILTER (WHERE v.actual_entry IS NOT NULL)::int AS came
             FROM visitor_transactions v
            WHERE ${VISIT_SCOPE} AND ${inPeriod('v.scheduled_start', '$5', '$6', '$7')} AND v.scheduled_start <= now()
              AND (v.status IN ('APPROVED','ON_PREMISES','COMPLETED') OR v.actual_entry IS NOT NULL)
            GROUP BY 1`,
          [...visitParams, currentFrom, w.start, end, tz]
        );
        const rate = (p: string) => {
          const r = s.find(x => x.period === p);
          return r && r.due > 0 ? Math.round((r.came / r.due) * 1000) / 10 : null;
        };
        showUp = { current: rate('current'), previous: rate('previous') };

        const { rows: types } = await tx.query<{ label: string; count: number }>(
          `SELECT coalesce(vt.name, 'Not specified') AS label, count(*)::int AS count
             FROM visitor_transactions v LEFT JOIN visitor_types vt ON vt.type_id = v.visitor_type_id
            WHERE ${VISIT_SCOPE} AND ${inPeriod('v.scheduled_start', '$4', '$5', '$6')}
            GROUP BY 1 ORDER BY 2 DESC, 1`,
          current
        );
        visitTypes = types;
      }

      // Entries by weekday (Monday first) and local hour, current period.
      let hourly: number[][] | null = null;
      if (readVisits || readContractors) {
        const parts: string[] = [];
        if (readVisits) parts.push(`SELECT v.actual_entry AS ts FROM visitor_transactions v WHERE ${VISIT_SCOPE} AND v.actual_entry IS NOT NULL`);
        if (readContractors) parts.push(`SELECT t.entry_time AS ts FROM contractor_attendance t WHERE ${siteOnly} AND t.entry_time IS NOT NULL`);
        const { rows: h } = await tx.query<{ dow: number; hour: number; n: number }>(
          // `host` types $3 for the case where only the contractor part (which does not use it) is present.
          `WITH host AS (SELECT $3::uuid AS id)
           SELECT extract(isodow FROM e.ts AT TIME ZONE $6)::int - 1 AS dow, extract(hour FROM e.ts AT TIME ZONE $6)::int AS hour, count(*)::int AS n
             FROM (${parts.join(' UNION ALL ')}) e
            WHERE ${inPeriod('e.ts', '$4', '$5', '$6')}
            GROUP BY 1, 2`,
          [...visitParams, currentFrom, end, tz]
        );
        hourly = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
        for (const r of h) hourly[r.dow][r.hour] = r.n;
      }

      const onSite = {
        visitors: readVisits
          ? (await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM visitor_transactions v WHERE ${VISIT_SCOPE} AND v.status = 'ON_PREMISES'`, visitParams)).rows[0].n
          : null,
        contractors: readContractors
          ? (await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM contractor_attendance t WHERE ${siteOnly} AND t.entry_time IS NOT NULL AND t.exit_time IS NULL`, [site, scope])).rows[0].n
          : null,
      };

      const sites = readVisits ? await siteBreakdown(tx, w, user, scope, currentFrom, readContractors) : null;

      return { days: q.days, timeZone: tz, today, siteId: site, series, funnel, showUp, visitTypes, hourly, onSite, sites };
    })
  );
}

/** Per-site figures for the sites table; visits are the visits the user may see at each site. */
async function siteBreakdown(
  tx: Tx,
  w: Window,
  user: AuthenticatedUser,
  scope: string[] | null,
  currentFrom: string,
  readContractors: boolean
): Promise<AnalyticsSite[]> {
  const { rows: list } = await tx.query<{ siteId: string; name: string }>(
    `SELECT s.site_id AS "siteId", s.name FROM sites s WHERE ($1::uuid[] IS NULL OR s.site_id = ANY($1)) ORDER BY s.name`,
    [scope]
  );
  if (list.length === 0) return [];
  const { rows: perDay } = await tx.query<{ siteId: string; i: number; n: number }>(
    `SELECT v.site_id AS "siteId", ((v.scheduled_start AT TIME ZONE $4)::date - $5::date) AS i, count(*)::int AS n
       FROM visitor_transactions v
      WHERE ($1::uuid[] IS NULL OR v.site_id = ANY($1) OR v.host_user_id = $2)
        AND v.scheduled_start >= ($5::date::timestamp AT TIME ZONE $4) AND v.scheduled_start < ($3::date::timestamp AT TIME ZONE $4)
      GROUP BY 1, 2`,
    [scope, user.userId, nextDay(w.today), w.tz, w.start]
  );
  const { rows: stats } = await tx.query<{ siteId: string; entries: number; onSite: number; avgMinutes: number | null }>(
    `SELECT s.site_id AS "siteId",
            (SELECT count(*) FROM visitor_transactions v
              WHERE v.site_id = s.site_id AND ($1::uuid[] IS NULL OR v.site_id = ANY($1) OR v.host_user_id = $2)
                AND v.actual_entry >= ($3::date::timestamp AT TIME ZONE $5) AND v.actual_entry < ($4::date::timestamp AT TIME ZONE $5))::int
            + CASE WHEN $6 THEN (SELECT count(*) FROM contractor_attendance t
              WHERE t.site_id = s.site_id AND t.entry_time >= ($3::date::timestamp AT TIME ZONE $5) AND t.entry_time < ($4::date::timestamp AT TIME ZONE $5))::int ELSE 0 END AS entries,
            (SELECT count(*) FROM visitor_transactions v
              WHERE v.site_id = s.site_id AND v.status = 'ON_PREMISES' AND ($1::uuid[] IS NULL OR v.site_id = ANY($1) OR v.host_user_id = $2))::int
            + CASE WHEN $6 THEN (SELECT count(*) FROM contractor_attendance t WHERE t.site_id = s.site_id AND t.entry_time IS NOT NULL AND t.exit_time IS NULL)::int ELSE 0 END AS "onSite",
            (SELECT round(avg(extract(epoch FROM v.actual_exit - v.actual_entry)) / 60)::int FROM visitor_transactions v
              WHERE v.site_id = s.site_id AND ($1::uuid[] IS NULL OR v.site_id = ANY($1) OR v.host_user_id = $2)
                AND v.actual_entry IS NOT NULL AND v.actual_exit >= ($3::date::timestamp AT TIME ZONE $5) AND v.actual_exit < ($4::date::timestamp AT TIME ZONE $5)) AS "avgMinutes"
       FROM sites s WHERE s.site_id = ANY($7::uuid[])`,
    [scope, user.userId, currentFrom, nextDay(w.today), w.tz, readContractors, list.map(s => s.siteId)]
  );
  return list.map(s => {
    const visits = new Array<number>(w.length).fill(0);
    for (const r of perDay) if (r.siteId === s.siteId && r.i >= 0 && r.i < w.length) visits[r.i] = r.n;
    const st = stats.find(x => x.siteId === s.siteId);
    return { siteId: s.siteId, name: s.name, visits, entries: st?.entries ?? 0, onSite: st?.onSite ?? 0, avgMinutes: st?.avgMinutes ?? null };
  });
}
