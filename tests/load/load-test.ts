/**
 * Load test for a running VMS Enterprise API (not part of `npm test`).
 *
 *   LOAD_BASE_URL=http://localhost:8080 LOAD_TENANT=GLOBAL-MFG LOAD_USER=admin LOAD_PASSWORD=… \
 *     npx tsx tests/load/load-test.ts
 *
 * Phases:
 *   1. seed   — registers LOAD_SEED_VISITORS visitors through the API, so lists and dashboards have real volume and
 *               the write path is exercised under concurrency. With LOAD_APPROVER_USER (the host, who may approve:
 *               nobody approves a visit they registered themselves) half are approved, checked in and some checked out.
 *   2. read   — a mix of the screens people keep open (dashboard, visitor list, gate desk lookups, registers,
 *               task inbox, audit log) with LOAD_CONNECTIONS concurrent connections for LOAD_DURATION seconds.
 *   3. write  — concurrent visitor registrations for LOAD_DURATION / 2 seconds.
 *
 * The user must be able to read and register visitors at one site with a gate. Signed-in traffic is limited per
 * user (RATE_LIMIT_API_MAX, 600/minute by default): to measure capacity rather than the limiter, start the server
 * under test with a higher RATE_LIMIT_API_MAX. Writes LOAD_REPORT (JSON) when set. Exits 1 when any phase has
 * errors or its p99 latency exceeds LOAD_MAX_P99_MS (default 1000).
 */
import autocannon from 'autocannon';
import { writeFileSync } from 'node:fs';

const BASE = (process.env['LOAD_BASE_URL'] ?? 'http://localhost:8080').replace(/\/+$/, '');
const TENANT = process.env['LOAD_TENANT'] ?? 'GLOBAL-MFG';
const USER = process.env['LOAD_USER'];
const PASSWORD = process.env['LOAD_PASSWORD'];
const CONNECTIONS = Number(process.env['LOAD_CONNECTIONS'] ?? 50);
const DURATION = Number(process.env['LOAD_DURATION'] ?? 30);
const SEED = Number(process.env['LOAD_SEED_VISITORS'] ?? 500);
const MAX_P99 = Number(process.env['LOAD_MAX_P99_MS'] ?? 1000);
const APPROVER = process.env['LOAD_APPROVER_USER'];
const APPROVER_PASSWORD = process.env['LOAD_APPROVER_PASSWORD'] ?? PASSWORD;
if (!USER || !PASSWORD) {
  console.error('Set LOAD_USER and LOAD_PASSWORD (and LOAD_BASE_URL, LOAD_TENANT).');
  process.exit(2);
}

async function login(username = USER, password = PASSWORD): Promise<string> {
  const r = await fetch(`${BASE}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenantCode: TENANT, username, password }) });
  const j = (await r.json()) as { accessToken?: string };
  if (r.status === 429) throw new Error('Sign-in refused: too many sign-ins for this account in the last minute (RATE_LIMIT_LOGIN_MAX). Wait a minute.');
  if (!j.accessToken) throw new Error(`Sign-in failed (${r.status}). Accounts with two-step verification cannot be used here.`);
  return j.accessToken;
}

const token = await login();
const headers = () => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });
const approverToken = APPROVER ? await login(APPROVER, APPROVER_PASSWORD) : null;
async function call<T>(method: string, path: string, body?: unknown, as = token): Promise<{ status: number; json: T }> {
  const r = await fetch(BASE + path, { method, headers: { ...headers(), authorization: `Bearer ${as}` }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  return { status: r.status, json: (text ? JSON.parse(text) : null) as T };
}

const me = (await call<{ userId: string; siteIds: string[]; defaultSiteId?: string }>('GET', '/api/v1/auth/me')).json;
const hostUserId = approverToken ? (await call<{ userId: string }>('GET', '/api/v1/auth/me', undefined, approverToken)).json.userId : me.userId;
const gates = (await call<{ items: Array<{ gateId: string; siteId: string; isActive: boolean }> }>('GET', '/api/v1/gates')).json.items.filter(g => g.isActive);
const gate = gates.find(g => g.siteId === me.defaultSiteId) ?? gates.find(g => me.siteIds.includes(g.siteId)) ?? gates[0];
if (!gate) throw new Error('The load-test user needs a site with an active gate.');
const siteId = gate.siteId;
console.log(`Target ${BASE} as ${USER}; site ${siteId}, gate ${gate.gateId}; ${CONNECTIONS} connections, ${DURATION}s`);

let n = 0;
/** A visit happening now (can be checked in) or later this week. */
const visitorBody = (now = false) => {
  n += 1;
  const start = new Date(Date.now() + (now ? -3600_000 : ((n % 120) + 1) * 3600_000));
  return {
    siteId,
    hostUserId,
    firstName: `Load${n}`,
    lastName: `Visitor${Math.floor(Math.random() * 1e6)}`,
    companyName: ['Northwind Mechanical', 'Contoso Electrical', 'Tailspin Civil', 'Fabrikam Logistics'][n % 4],
    scheduledStart: start.toISOString(),
    scheduledEnd: new Date(start.getTime() + 4 * 3600_000).toISOString(),
  };
};

// --- 1. Seed through the API, 20 at a time ---------------------------------------------------------------
const seedStats = { registered: 0, approved: 0, checkedIn: 0, checkedOut: 0, errors: 0, ms: 0 };
if (SEED > 0) {
  const t0 = Date.now();
  const one = async (i: number) => {
    const v = await call<{ id?: string; transactionId?: string }>('POST', '/api/v1/visitors', visitorBody(i % 2 === 0));
    const id = v.json?.id ?? v.json?.transactionId;
    if (v.status !== 201 || !id) return void seedStats.errors++;
    seedStats.registered++;
    if (!approverToken) return;
    if ((await call('POST', `/api/v1/visitors/${id}/approve`, {}, approverToken)).status !== 200) return void seedStats.errors++;
    seedStats.approved++;
    if (i % 2) return;
    if ((await call('POST', `/api/v1/visitors/${id}/check-in`, { gateId: gate.gateId })).status !== 200) return void seedStats.errors++;
    seedStats.checkedIn++;
    if (i % 4) return;
    if ((await call('POST', `/api/v1/visitors/${id}/check-out`, { gateId: gate.gateId })).status !== 200) return void seedStats.errors++;
    seedStats.checkedOut++;
  };
  for (let i = 0; i < SEED; i += 20) {
    await Promise.all(Array.from({ length: Math.min(20, SEED - i) }, (_, k) => one(i + k)));
  }
  seedStats.ms = Date.now() - t0;
  console.log('seed', seedStats);
}

// --- 2. Read mix ---------------------------------------------------------------------------------------
// One sign-in per account per run (sign-ins are rate limited); an access token outlives a run.
const READS = [
  '/api/v1/auth/me',
  '/api/v1/dashboard/summary',
  '/api/v1/visitors?limit=25',
  '/api/v1/visitors?limit=25&search=Load1',
  `/api/v1/gate/lookup?gateId=${gate.gateId}&q=load`,
  '/api/v1/gate/events?limit=50',
  '/api/v1/tasks/inbox',
  '/api/v1/vehicles?limit=25',
  '/api/v1/material/entries?limit=25',
  '/api/v1/contractors/workers?limit=25',
  '/api/v1/lookups/list:DEPARTMENT?q=a',
  '/api/v1/audit-logs?limit=50',
];

interface PhaseResult { phase: string; requests: number; rps: number; p50: number; p90: number; p99: number; max: number; non2xx: number; errors: number; timeouts: number; statuses: Record<string, number> }

function run(phase: string, opts: Omit<autocannon.Options, 'url'>): Promise<PhaseResult> {
  const statuses: Record<string, number> = {};
  return new Promise((resolve, reject) => {
    const inst = autocannon({ connections: CONNECTIONS, timeout: 10, ...opts, url: BASE }, (err, r) => {
      if (err) return reject(err);
      resolve({
        phase,
        requests: r.requests.total,
        rps: Math.round(r.requests.average),
        p50: r.latency.p50,
        p90: r.latency.p90,
        p99: r.latency.p99,
        max: r.latency.max,
        non2xx: r.non2xx,
        errors: r.errors,
        timeouts: r.timeouts,
        statuses,
      });
    });
    inst.on('response', (_c, status) => {
      statuses[status] = (statuses[status] ?? 0) + 1;
    });
  });
}

const read = await run('read mix', {
  duration: DURATION,
  headers: headers(),
  requests: READS.map(path => ({ method: 'GET' as const, path })),
});
console.log(read);

// --- 3. Write mix ----------------------------------------------------------------------------------------
const write = await run('visitor registration', {
  duration: Math.max(5, Math.round(DURATION / 2)),
  connections: Math.min(CONNECTIONS, 20),
  headers: headers(),
  requests: [{ method: 'POST', path: '/api/v1/visitors', setupRequest: req => ({ ...req, body: JSON.stringify(visitorBody()) }) }],
});
console.log(write);

const report = { at: new Date().toISOString(), base: BASE, connections: CONNECTIONS, durationSeconds: DURATION, seed: seedStats, phases: [read, write] };
if (process.env['LOAD_REPORT']) writeFileSync(process.env['LOAD_REPORT'], JSON.stringify(report, null, 2));
const failed = [read, write].filter(p => p.non2xx || p.errors || p.timeouts || p.p99 > MAX_P99);
if (seedStats.errors || failed.length) {
  console.error(`FAILED: ${failed.map(p => p.phase).join(', ') || 'seed'} (errors, non-2xx answers or p99 above ${MAX_P99} ms)`);
  process.exit(1);
}
console.log('PASSED');
