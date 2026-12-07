/**
 * Gate check-in for the static demo build: sample gates, today's visitors and contractor workers at each
 * sample site, and the check-in / check-out actions of the simple Check in / out screen. It follows the
 * server's rules (visitors need visitor.checkin / visitor.checkout, workers need CONTRACTOR_GATE_CHECKIN, the
 * gate must be at one of the user's sites) and keeps changes for the browser tab only.
 */
import { ApiError } from '../api/client.js';

export interface DemoGatePerson {
  key: string;
  kind: 'VISITOR' | 'CONTRACTOR';
  name: string;
  company: string;
  reference: string;
  detail: string;
  /** Inside since (ISO), or null when outside. */
  inside: string | null;
  /** Visits: when expected. */
  expectedAt?: string;
  /** Why the person may not go in (empty when they may). */
  blocks: string[];
  /** Left already today: nothing more to do. */
  done?: boolean;
}

export interface DemoGateEvent {
  id: string;
  timestamp: string;
  eventType: string;
  result: 'ALLOWED' | 'DENIED';
  reason: string | null;
  domain: string;
  gateName: string;
  siteName: string;
  subjectName: string | null;
  subjectRef: string | null;
  siteId: string;
}

export interface DemoGateState {
  people: Record<string, DemoGatePerson[]>;
  events: DemoGateEvent[];
  seq: number;
}

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

function peopleFor(siteId: string): DemoGatePerson[] {
  const v = (n: number, name: string, company: string, host: string, inside: number | null, expectedIn: number, blocks: string[] = [], done = false): DemoGatePerson => ({
    key: `${siteId}-v${n}`,
    kind: 'VISITOR',
    name,
    company,
    reference: `VIS-2026-04${10 + n}`,
    detail: `Visiting ${host}`,
    inside: inside === null ? null : ago(inside),
    expectedAt: ago(-expectedIn),
    blocks,
    done,
  });
  const c = (n: number, name: string, company: string, badge: string, wo: string, inside: number | null, blocks: string[] = []): DemoGatePerson => ({
    key: `${siteId}-c${n}`,
    kind: 'CONTRACTOR',
    name,
    company,
    reference: badge,
    detail: wo,
    inside: inside === null ? null : ago(inside),
    blocks,
  });
  return [
    v(1, 'Daniel Osei', 'Kestrel Logistics', 'Arun Pillai', null, 10),
    v(2, 'Meera Iyer', 'Brightwater Foods', 'Priya Raman', null, 45),
    v(3, 'Hannah Weiss', 'Lumen Audit Partners', 'Leena Joshi', null, 30, ['Not approved yet. Ask Leena Joshi to approve the visit.']),
    v(4, 'Anika Sharma', 'Brannick Mobility', 'Priya Raman', 25, -40),
    v(5, 'Rahul Menon', 'Apex Calibration', 'Arun Pillai', 70, -80),
    v(6, 'Sara Lindqvist', 'Nordic Rubber AB', 'Priya Raman', null, -240, [], true),
    c(1, 'Carlos Ruiz', 'Voltline Electrical', 'CW-1042', 'Replace MCC panel breakers, Line 3', null),
    c(2, 'Lena Ortiz', 'Voltline Electrical', 'CW-1043', 'Replace MCC panel breakers, Line 3', null, ['No valid permit to work has been issued.']),
    c(3, 'Joseph Mwangi', 'Apex Scaffolding', 'CW-2201', 'Boiler house scaffold, east wall', 190),
    c(4, 'Tomás Silva', 'Apex Scaffolding', 'CW-2205', 'Boiler house scaffold, east wall', null, ['Medical fitness is not valid.']),
  ];
}

export function seedGateState(sites: Array<{ siteId: string; name: string }>): DemoGateState {
  const people: Record<string, DemoGatePerson[]> = {};
  for (const s of sites) people[s.siteId] = peopleFor(s.siteId);
  const events: DemoGateEvent[] = [];
  const site = sites[0];
  if (site) {
    const ev = (minutes: number, type: string, result: 'ALLOWED' | 'DENIED', name: string, ref: string, domain: string, reason: string | null = null) =>
      events.push({ id: `ge-${minutes}`, timestamp: ago(minutes), eventType: type, result, reason, domain, gateName: 'Main gate', siteName: site.name, subjectName: name, subjectRef: ref, siteId: site.siteId });
    ev(25, 'VISITOR_CHECK_IN', 'ALLOWED', 'Anika Sharma', 'VIS-2026-0414', 'VISITOR');
    ev(70, 'VISITOR_CHECK_IN', 'ALLOWED', 'Rahul Menon', 'VIS-2026-0415', 'VISITOR');
    ev(95, 'CONTRACTOR_CHECK_IN', 'DENIED', 'Lena Ortiz', 'CW-1043', 'CONTRACTOR', 'No valid permit to work has been issued.');
    ev(190, 'CONTRACTOR_CHECK_IN', 'ALLOWED', 'Joseph Mwangi', 'CW-2201', 'CONTRACTOR');
    ev(240, 'VISITOR_CHECK_OUT', 'ALLOWED', 'Sara Lindqvist', 'VIS-2026-0416', 'VISITOR');
  }
  return { people, events, seq: 1 };
}

export const demoGates = (sites: Array<{ siteId: string; name: string }>) =>
  sites.flatMap(s => [
    { gateId: `g-${s.siteId}-main`, siteId: s.siteId, name: 'Main gate', isActive: true, siteName: s.name },
    { gateId: `g-${s.siteId}-works`, siteId: s.siteId, name: 'Contractor gate', isActive: true, siteName: s.name },
  ]);

type Body = Record<string, unknown> | undefined;

/**
 * Answers the gate requests, or returns undefined when the path is not a gate request.
 * `state` is changed in place; the caller saves it.
 */
export function handleGate(
  method: string,
  path: string,
  params: URLSearchParams,
  body: Body,
  ctx: {
    gate: DemoGateState;
    sites: Array<{ siteId: string; name: string }>;
    can: (p: string) => boolean;
    actorName: string;
  }
): unknown {
  const { gate: st, sites, can } = ctx;
  const gates = demoGates(sites);
  const forbidden = () => new ApiError(403, 'FORBIDDEN', 'You do not have permission to perform this action.');
  const gateById = (id: unknown) => {
    const g = gates.find(x => x.gateId === id);
    if (!g) throw new ApiError(404, 'NOT_FOUND', 'Gate not found.');
    return g;
  };
  const findPerson = (pred: (p: DemoGatePerson) => boolean) => {
    for (const s of sites) {
      const p = (st.people[s.siteId] ?? []).find(pred);
      if (p) return { p, site: s };
    }
    throw new ApiError(404, 'NOT_FOUND', 'Not found.');
  };
  const record = (g: ReturnType<typeof gateById>, p: DemoGatePerson, type: string, result: 'ALLOWED' | 'DENIED', reason: string | null = null) =>
    st.events.unshift({
      id: `ge-x${st.seq++}`,
      timestamp: new Date().toISOString(),
      eventType: type,
      result,
      reason,
      domain: p.kind,
      gateName: g.name,
      siteName: g.siteName,
      subjectName: p.name,
      subjectRef: p.reference,
      siteId: g.siteId,
    });

  if (method === 'GET' && path === '/api/v1/gates') {
    if (!can('GATE_VIEW') && !can('visitor.checkin') && !can('CONTRACTOR_GATE_CHECKIN') && !can('material.gate_entry')) throw forbidden();
    return { items: gates.map(({ siteName: _s, ...g }) => g) };
  }

  if (method === 'GET' && path === '/api/v1/gate/events') {
    if (!can('GATE_VIEW')) throw forbidden();
    const siteId = params.get('siteId');
    const limit = Math.min(Number(params.get('limit') ?? 50) || 50, 200);
    const allowed = new Set(sites.map(s => s.siteId));
    const rows = st.events.filter(e => allowed.has(e.siteId) && (!siteId || e.siteId === siteId));
    return { items: rows.slice(0, limit).map(({ siteId: _s, ...e }) => e), total: rows.length, limit, offset: 0 };
  }

  if (method === 'GET' && path === '/api/v1/gate/lookup') {
    const visitors = can('visitor.checkin');
    const contractors = can('CONTRACTOR_GATE_CHECKIN');
    if (!visitors && !contractors) throw forbidden();
    const g = gateById(params.get('gateId'));
    const q = (params.get('q') ?? '').trim().toLowerCase();
    const people = (st.people[g.siteId] ?? []).filter(
      p => (p.kind === 'VISITOR' ? visitors : contractors) && (!q || [p.name, p.company, p.reference].some(x => x.toLowerCase().includes(q)))
    );
    const results = people
      .filter(p => q || !p.done)
      .map(p => {
        const base = {
          kind: p.kind,
          key: p.key,
          name: p.name,
          company: p.company,
          reference: p.reference,
          detail: p.detail,
          visitId: p.kind === 'VISITOR' ? p.key : undefined,
          workerId: p.kind === 'CONTRACTOR' ? p.key : undefined,
          workOrderId: p.kind === 'CONTRACTOR' ? `wo-${p.key}` : undefined,
          attendanceId: p.kind === 'CONTRACTOR' && p.inside ? `att-${p.key}` : undefined,
          expectedAt: p.expectedAt,
        };
        if (p.done) return { ...base, action: null, ready: false, reasons: ['Already left. This visit is finished.'] };
        if (p.inside) return { ...base, action: 'OUT' as const, ready: true, reasons: [], since: p.inside };
        return { ...base, action: 'IN' as const, ready: p.blocks.length === 0, reasons: p.blocks };
      })
      .sort((a, b) => {
        const rank = (r: { reference: string; ready: boolean; action: string | null }) => (q && r.reference.toLowerCase() === q ? 0 : r.ready ? 1 : r.action ? 2 : 3);
        return rank(a) - rank(b);
      });
    return { gate: { gateId: g.gateId, name: g.name, siteId: g.siteId, siteName: g.siteName }, visitors, contractors, results };
  }

  const visit = path.match(/^\/api\/v1\/visitors\/([^/]+)\/(check-in|check-out)$/);
  if (method === 'POST' && visit) {
    const goingIn = visit[2] === 'check-in';
    if (!can(goingIn ? 'visitor.checkin' : 'visitor.checkout')) throw forbidden();
    const g = gateById(body?.['gateId']);
    const { p } = findPerson(x => x.key === visit[1] && x.kind === 'VISITOR');
    if (goingIn) {
      if (p.inside || p.done) throw new ApiError(409, 'CONFLICT', 'This visitor is not waiting to come in.');
      if (p.blocks.length) {
        record(g, p, 'VISITOR_CHECK_IN', 'DENIED', p.blocks[0]);
        throw new ApiError(409, 'NOT_ALLOWED', p.blocks[0]);
      }
      p.inside = new Date().toISOString();
      record(g, p, 'VISITOR_CHECK_IN', 'ALLOWED');
    } else {
      if (!p.inside) throw new ApiError(409, 'CONFLICT', 'This visitor is not inside.');
      p.inside = null;
      p.done = true;
      record(g, p, 'VISITOR_CHECK_OUT', 'ALLOWED');
    }
    return { ok: true };
  }

  if (method === 'POST' && path === '/api/v1/contractors/attendance/check-in') {
    if (!can('CONTRACTOR_GATE_CHECKIN')) throw forbidden();
    const g = gateById(body?.['gateId']);
    const { p } = findPerson(x => x.key === body?.['workerId'] && x.kind === 'CONTRACTOR');
    if (p.inside) throw new ApiError(409, 'CONFLICT', 'The worker is already recorded as on site.');
    if (p.blocks.length) {
      record(g, p, 'CONTRACTOR_CHECK_IN', 'DENIED', p.blocks[0]);
      throw new ApiError(422, 'ENTRY_REFUSED', p.blocks.join(' '));
    }
    p.inside = new Date().toISOString();
    record(g, p, 'CONTRACTOR_CHECK_IN', 'ALLOWED');
    return { attendanceId: `att-${p.key}` };
  }

  const att = path.match(/^\/api\/v1\/contractors\/attendance\/att-(.+)\/check-out$/);
  if (method === 'POST' && att) {
    if (!can('CONTRACTOR_GATE_CHECKIN')) throw forbidden();
    const g = gateById(body?.['gateId']);
    const { p } = findPerson(x => x.key === att[1] && x.kind === 'CONTRACTOR');
    if (!p.inside) throw new ApiError(409, 'CONFLICT', 'The worker is not on site.');
    const hoursWorked = Math.round(((Date.now() - Date.parse(p.inside)) / 3_600_000) * 10) / 10;
    p.inside = null;
    record(g, p, 'CONTRACTOR_CHECK_OUT', 'ALLOWED');
    return { hoursWorked };
  }

  return undefined;
}

/** Plausible site-activity figures for the dashboard charts, shaped like GET /api/v1/dashboard/analytics. */
export function demoAnalytics(params: URLSearchParams, sites: Array<{ siteId: string; name: string }>, can: (p: string) => boolean) {
  const days = Number(params.get('days') ?? 30) || 30;
  const focus = params.get('siteId');
  const readVisits = can('VISITOR_READ');
  const readContractors = can('CONTRACTOR_READ');
  const readGate = can('GATE_VIEW');
  if (!readVisits && !readContractors && !readGate) throw new ApiError(403, 'FORBIDDEN', 'You do not have permission to perform this action.');
  const shown = focus ? sites.filter(s => s.siteId === focus) : sites;
  const scale = Math.max(shown.length, 1) / Math.max(sites.length, 1);
  // Deterministic "random" so the charts do not jump on every refresh.
  const wave = (i: number, base: number, seed: number) => {
    const weekday = (i + 3) % 7 < 5 ? 1 : 0.35;
    const noise = Math.sin(i * 1.7 + seed) * 0.18 + Math.sin(i * 0.31 + seed * 2) * 0.12;
    return Math.max(0, Math.round(base * scale * weekday * (1 + noise) * (1 + i / (days * 12))));
  };
  const series = (base: number, seed: number) => Array.from({ length: days * 2 }, (_, i) => wave(i, base, seed));
  const out: Record<string, number[]> = {};
  if (readVisits) {
    out.visits = series(38, 1);
    out.visitorEntries = series(33, 2);
  }
  if (readContractors) out.contractorEntries = series(54, 3);
  if (readGate) {
    out.gateEvents = series(140, 4);
    out.refusals = series(3, 5);
  }
  const hourly = readVisits || readContractors
    ? Array.from({ length: 7 }, (_, d) => Array.from({ length: 24 }, (_, h) => (d < 5 && h >= 7 && h <= 18 ? Math.round((h === 8 || h === 9 ? 46 : h === 13 ? 28 : 16) * scale * (1 - d * 0.04)) : d < 5 && (h === 6 || h === 19) ? Math.round(5 * scale) : 0)))
    : null;
  return {
    days,
    timeZone: params.get('tz') ?? 'UTC',
    today: new Date().toISOString().slice(0, 10),
    siteId: focus,
    series: out,
    funnel: readVisits ? { registered: Math.round(1180 * scale), approved: Math.round(1046 * scale), checkedIn: Math.round(968 * scale), checkedOut: Math.round(941 * scale) } : null,
    showUp: readVisits ? { current: 92.5, previous: 89.1 } : null,
    visitTypes: readVisits
      ? [
          { label: 'Business meeting', count: Math.round(412 * scale) },
          { label: 'Vendor / supplier', count: Math.round(286 * scale) },
          { label: 'Audit / inspection', count: Math.round(121 * scale) },
          { label: 'Interview', count: Math.round(74 * scale) },
          { label: 'Delivery', count: Math.round(52 * scale) },
        ]
      : null,
    hourly,
    onSite: { visitors: readVisits ? Math.round(42 * scale) : null, contractors: readContractors ? Math.round(31 * scale) : null },
    sites: readVisits
      ? shown.map((s, i) => ({
          siteId: s.siteId,
          name: s.name,
          visits: Array.from({ length: days }, (_, d) => wave(d + days, 38 / Math.max(sites.length, 1) * (1.3 - i * 0.15) / scale, i + 7)),
          entries: Math.round((900 - i * 140) / Math.max(sites.length, 1) * 2),
          onSite: Math.max(2, 18 - i * 4),
          avgMinutes: 95 - i * 11,
        }))
      : null,
  };
}
