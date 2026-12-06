/**
 * Dashboard analytics (GET /api/v1/dashboard/analytics) — end to end on PostgreSQL through the HTTP API:
 * response shape, permission-gated sections, site scoping, input validation and tenant isolation.
 * Requires INTEGRATION_DATABASE_URL (see api.test.ts). Skipped when unset.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_URL, addUser, createTestEnv, type Session, type TestEnv } from './helpers.js';

const T = '00000000-0000-0000-0000-000000000001';
const ORG = '00000000-0000-0000-0000-000000000010';
const DETROIT = '00000000-0000-0000-0000-000000000101';
const CHENNAI = '00000000-0000-0000-0000-000000000102';
const RIVAL_T = '00000000-0000-0000-0000-0000000000c2';
const PW = 'Analytics#Test2026!';
const URL_ = '/api/v1/dashboard/analytics';

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

describe('Dashboard analytics (API + PostgreSQL)', { skip: !ADMIN_URL && 'INTEGRATION_DATABASE_URL not set' }, () => {
  let env: TestEnv;
  let admin: Session;
  let guard: Session;
  let esg: Session;
  let rival: Session;

  before(async () => {
    env = await createTestEnv();
    const { owner } = env;
    const add = (username: string, role: string, siteIds: string[]) =>
      addUser(owner, { tenantId: T, orgId: ORG, tenantCode: 'GLOBAL-MFG', username, role, siteIds, password: PW });
    await add('ana.admin', 'SUPER_ADMIN', [DETROIT, CHENNAI]);
    await add('ana.guard', 'SECURITY_GUARD', [DETROIT]);
    await add('ana.esg', 'ESG_MANAGER', [DETROIT]);
    await owner.query(`
      INSERT INTO tenants (tenant_id, code, name) VALUES ('${RIVAL_T}', 'RIVAL-ANA', 'Rival Analytics');
      INSERT INTO organizations (organization_id, tenant_id, code, name) VALUES ('00000000-0000-0000-0000-0000000000c3', '${RIVAL_T}', 'RIVAL', 'Rival');`);
    await addUser(owner, { tenantId: RIVAL_T, orgId: '00000000-0000-0000-0000-0000000000c3', tenantCode: 'RIVAL-ANA', username: 'rival.ana', role: 'SUPER_ADMIN', password: PW });

    [admin, guard, esg, rival] = await Promise.all([
      env.login('GLOBAL-MFG', 'ana.admin', PW),
      env.login('GLOBAL-MFG', 'ana.guard', PW),
      env.login('GLOBAL-MFG', 'ana.esg', PW),
      env.login('RIVAL-ANA', 'rival.ana', PW),
    ]);
  });

  after(async () => {
    await env?.close();
  });

  it('returns a current and a previous period for every section the role may read', async () => {
    const res = await admin.get(`${URL_}?days=7&tz=America%2FDetroit`);
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json();
    assert.equal(body.days, 7);
    assert.equal(body.timeZone, 'America/Detroit');
    assert.match(body.today, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(body.siteId, null);
    for (const key of ['visits', 'visitorEntries', 'contractorEntries', 'gateEvents', 'refusals']) {
      assert.ok(Array.isArray(body.series[key]), key);
      assert.equal(body.series[key].length, 14, `${key}: two periods of 7 days`);
    }
    assert.ok(body.funnel && typeof body.funnel.registered === 'number');
    assert.ok(body.showUp && 'current' in body.showUp && 'previous' in body.showUp);
    assert.ok(Array.isArray(body.visitTypes));
    assert.equal(body.hourly.length, 7, 'one row per weekday');
    assert.ok(body.hourly.every((row: number[]) => row.length === 24));
    assert.equal(typeof body.onSite.visitors, 'number');
    assert.equal(typeof body.onSite.contractors, 'number');
    assert.deepEqual(body.sites.map((s: { siteId: string }) => s.siteId).sort(), [DETROIT, CHENNAI].sort());
    for (const s of body.sites) assert.equal(s.visits.length, 14);
  });

  it('defaults to 30 days and falls back to UTC for an unknown time zone', async () => {
    const body = (await admin.get(`${URL_}?tz=Mars%2FOlympus`)).json();
    assert.equal(body.days, 30);
    assert.equal(body.timeZone, 'UTC');
    assert.equal(body.series.visits.length, 60);
  });

  it('leaves out the sections a role may not read', async () => {
    const res = await esg.get(URL_);
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json();
    assert.equal(body.series.gateEvents, undefined, 'ESG managers have no gate access');
    assert.equal(body.series.refusals, undefined);
  });

  it('keeps a user to their own sites', async () => {
    assert.equal((await guard.get(`${URL_}?siteId=${CHENNAI}`)).statusCode, 403);
    const own = (await guard.get(`${URL_}?siteId=${DETROIT}`)).json();
    const all = (await guard.get(URL_)).json();
    assert.deepEqual(own.series, all.series, 'a single-site user sees the same figures either way');
    assert.deepEqual(all.sites?.map((s: { siteId: string }) => s.siteId) ?? [], all.sites ? [DETROIT] : []);
    const everything = (await admin.get(URL_)).json();
    assert.ok(sum(everything.series.gateEvents) >= sum(all.series.gateEvents));
  });

  it('rejects unsupported ranges and malformed input', async () => {
    assert.equal((await admin.get(`${URL_}?days=5`)).statusCode, 400);
    assert.equal((await admin.get(`${URL_}?siteId=not-a-uuid`)).statusCode, 400);
    assert.equal((await admin.get(`${URL_}?tz=${encodeURIComponent("UTC'; DROP TABLE users;--")}`)).statusCode, 400);
    assert.equal((await env.app.inject({ method: 'GET', url: URL_ })).statusCode, 401);
  });

  it('shows another tenant nothing', async () => {
    const body = (await rival.get(URL_)).json();
    for (const [key, values] of Object.entries(body.series as Record<string, number[]>)) assert.equal(sum(values), 0, key);
    assert.deepEqual(body.sites, []);
    assert.equal(body.onSite.visitors, 0);
  });
});
