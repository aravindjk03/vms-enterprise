/**
 * Simple check-in at the gate (GET /api/v1/gate/lookup + the check-in endpoints it leads to), reception desk
 * check-in, and privacy masking of contact details for ESG roles — end to end on PostgreSQL.
 * Requires INTEGRATION_DATABASE_URL (see api.test.ts). Skipped when unset.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_URL, addUser, createTestEnv, type Session, type TestEnv } from './helpers.js';

const T = '00000000-0000-0000-0000-000000000001';
const ORG = '00000000-0000-0000-0000-000000000010';
const DETROIT = '00000000-0000-0000-0000-000000000101';
const DET_GATE = '00000000-0000-0000-0000-000000000201';
const CHE_GATE = '00000000-0000-0000-0000-000000000203';
const HOST_MARY = '00000000-0000-0000-0000-000000000604';
const PW = 'GateCheckin#Test2026!';

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

interface Result {
  kind: string;
  name: string;
  reference: string | null;
  action: 'IN' | 'OUT' | null;
  ready: boolean;
  reasons: string[];
  visitId?: string;
  workerId?: string;
  workOrderId?: string;
  attendanceId?: string;
}

describe('Gate check-in screen (API + PostgreSQL)', { skip: !ADMIN_URL && 'INTEGRATION_DATABASE_URL not set' }, () => {
  let env: TestEnv;
  let admin: Session;
  let siteAdmin: Session;
  let ehs: Session;
  let guard: Session;
  let reception: Session;
  let host: Session;
  let esg: Session;
  let visitId: string;
  let pendingId: string;
  let workOrderId: string;
  let workerA: string;

  const lookup = async (s: Session, q?: string, gate = DET_GATE) => {
    const res = await s.get(`/api/v1/gate/lookup?gateId=${gate}${q ? `&q=${encodeURIComponent(q)}` : ''}`);
    return { status: res.statusCode, body: res.json() as { visitors: boolean; contractors: boolean; results: Result[] } };
  };
  const find = (results: Result[], name: string) => results.find(r => r.name === name);

  before(async () => {
    env = await createTestEnv();
    const { owner } = env;
    const add = (username: string, role: string) =>
      addUser(owner, { tenantId: T, orgId: ORG, tenantCode: 'GLOBAL-MFG', username, role, siteIds: [DETROIT], password: PW });
    await add('gc.admin', 'SUPER_ADMIN');
    await add('gc.site', 'SITE_ADMIN');
    await add('gc.ehs', 'EHS_MANAGER');
    await add('gc.guard', 'SECURITY_GUARD');
    await add('gc.reception', 'RECEPTIONIST');
    await add('gc.esg', 'ESG_MANAGER');
    await owner.query('INSERT INTO user_site_access (user_id, site_id, tenant_id, is_default) VALUES ($1, $2, $3, true)', [HOST_MARY, DETROIT, T]);
    const { setUserPassword } = await import('../../packages/database/scripts/bootstrap-user.js');
    await setUserPassword(owner, 'GLOBAL-MFG', 'host.mary', PW);
    [admin, siteAdmin, ehs, guard, reception, host, esg] = await Promise.all([
      env.login('GLOBAL-MFG', 'gc.admin', PW),
      env.login('GLOBAL-MFG', 'gc.site', PW),
      env.login('GLOBAL-MFG', 'gc.ehs', PW),
      env.login('GLOBAL-MFG', 'gc.guard', PW),
      env.login('GLOBAL-MFG', 'gc.reception', PW),
      env.login('GLOBAL-MFG', 'host.mary', PW),
      env.login('GLOBAL-MFG', 'gc.esg', PW),
    ]);

    // Two visits today: one approved, one still waiting for the host.
    const start = new Date(Date.now() + 1800_000);
    const visit = { siteId: DETROIT, hostUserId: HOST_MARY, scheduledStart: start, scheduledEnd: new Date(start.getTime() + 4 * 3600_000) };
    const v1 = await reception.post('/api/v1/visitors', { ...visit, firstName: 'Nora', lastName: 'Quist', companyName: 'Quist Audit' });
    assert.equal(v1.statusCode, 201, v1.payload);
    visitId = v1.json().id;
    assert.equal((await host.post(`/api/v1/visitors/${visitId}/approve`)).statusCode, 200);
    const v2 = await reception.post('/api/v1/visitors', { ...visit, firstName: 'Paul', lastName: 'Waiting' });
    pendingId = v2.json().id;

    // A contractor work order with two workers booked today; one of them is not medically fit.
    const company = await siteAdmin.post('/api/v1/contractors/companies', { legalName: 'Gate Test Mechanical LLC', tradeName: 'Gate Test Mech', vendorCode: 'GTM-01', insuranceExpiryDate: day(200) });
    const companyId = company.json().id;
    const contract = await siteAdmin.post(`/api/v1/contractors/companies/${companyId}/contracts`, { contractNumber: 'GTM-1', title: 'Maintenance', startDate: day(-10), endDate: day(100), authorizedSiteIds: [DETROIT] });
    const a = await siteAdmin.post('/api/v1/contractors/workers', { companyId, firstName: 'Ada', lastName: 'Fit', badgeNumber: 'GTM-001', tradeSkill: 'Fitter', medicalFitnessExpiry: day(90) });
    const b = await siteAdmin.post('/api/v1/contractors/workers', { companyId, firstName: 'Ben', lastName: 'Unfit', badgeNumber: 'GTM-002', tradeSkill: 'Fitter' });
    const c = await siteAdmin.post('/api/v1/contractors/workers', { companyId, firstName: 'Cal', lastName: 'Notbooked', badgeNumber: 'GTM-003', tradeSkill: 'Fitter', medicalFitnessExpiry: day(90) });
    assert.equal(c.statusCode, 201);
    workerA = a.json().id;
    const wo = await siteAdmin.post('/api/v1/contractors/work-orders', {
      siteId: DETROIT, contractId: contract.json().id, title: 'Conveyor bearing swap', scopeOfWork: 'Swap bearings', authorizedWorkerCount: 3, safetyPermitRequired: false,
      // Started yesterday: the gate counts days in the site's time zone, which can be behind UTC.
      startDate: day(-1), endDate: day(5),
    });
    assert.equal(wo.statusCode, 201, wo.payload);
    workOrderId = wo.json().id;
    assert.equal((await ehs.post(`/api/v1/contractors/work-orders/${workOrderId}/approve`, { reason: 'ok' })).statusCode, 200);
    assert.equal((await siteAdmin.post(`/api/v1/contractors/work-orders/${workOrderId}/assignments`, { workerId: workerA })).statusCode, 201);
    assert.equal((await siteAdmin.post(`/api/v1/contractors/work-orders/${workOrderId}/assignments`, { workerId: b.json().id })).statusCode, 201);
    await env.owner.query('UPDATE contractor_workers SET medical_fitness_valid = false WHERE contractor_worker_id = $1', [b.json().id]);
  });

  after(async () => {
    await env?.close();
  });

  it('lists who is expected with one next step each, without typing', async () => {
    const { status, body } = await lookup(guard);
    assert.equal(status, 200);
    assert.equal(body.visitors, true);
    assert.equal(body.contractors, true);
    const nora = find(body.results, 'Nora Quist');
    assert.equal(nora?.action, 'IN');
    assert.equal(nora?.ready, true);
    const paul = find(body.results, 'Paul Waiting');
    assert.equal(paul?.action, null, 'a visit waiting for approval cannot be checked in');
    assert.match(paul!.reasons[0], /Not approved yet/);
    const ada = find(body.results, 'Ada Fit');
    assert.equal(ada?.action, 'IN');
    assert.equal(ada?.ready, true);
    assert.equal(ada?.workOrderId, workOrderId, 'the work order is found for the guard');
    assert.equal(find(body.results, 'Cal Notbooked'), undefined, 'workers not booked today are not listed unless searched for');
  });

  it('shows the same refusal reasons the check-in gives, and records the refusal when pressed', async () => {
    const ben = find((await lookup(guard, 'GTM-002')).body.results, 'Ben Unfit')!;
    assert.equal(ben.ready, false);
    assert.ok(ben.reasons.some(r => /Medical fitness/.test(r)));
    const res = await guard.post('/api/v1/contractors/attendance/check-in', { gateId: DET_GATE, workOrderId: ben.workOrderId, workerId: ben.workerId });
    assert.equal(res.statusCode, 409);
    assert.deepEqual(res.json().error.reasons, ben.reasons, 'preview and check-in use the same rules');
    const denied = (await guard.get('/api/v1/gate/events?result=DENIED')).json();
    assert.ok(denied.items.some((e: { subjectName: string }) => e.subjectName === 'Ben Unfit'));

    const cal = find((await lookup(guard, 'notbooked')).body.results, 'Cal Notbooked')!;
    assert.equal(cal.action, null);
    assert.match(cal.reasons[0], /Not booked to work at this site today/);
  });

  it('puts an exact pass or badge number first, so a scan opens the right person', async () => {
    const { body } = await lookup(guard, 'GTM-001');
    assert.equal(body.results[0].name, 'Ada Fit');
  });

  it('checks people in and out from the lookup, and the list follows', async () => {
    const ada = find((await lookup(guard)).body.results, 'Ada Fit')!;
    const inRes = await guard.post('/api/v1/contractors/attendance/check-in', { gateId: DET_GATE, workOrderId: ada.workOrderId, workerId: ada.workerId });
    assert.equal(inRes.statusCode, 201, inRes.payload);
    const inside = find((await lookup(guard)).body.results, 'Ada Fit')!;
    assert.equal(inside.action, 'OUT');
    assert.ok(inside.attendanceId);
    const out = await guard.post(`/api/v1/contractors/attendance/${inside.attendanceId}/check-out`, { gateId: DET_GATE });
    assert.equal(out.statusCode, 200);
    assert.equal(find((await lookup(guard)).body.results, 'Ada Fit')?.action, 'IN', 'booked for today, so the worker may come back in');
  });

  it('lets the reception desk check visitors in and out, but not contractors', async () => {
    const { body } = await lookup(reception);
    assert.equal(body.visitors, true);
    assert.equal(body.contractors, false);
    assert.ok(!body.results.some(r => r.kind === 'CONTRACTOR'));
    assert.equal((await reception.post(`/api/v1/visitors/${visitId}/check-in`, { gateId: DET_GATE })).statusCode, 200);
    assert.equal(find((await lookup(reception)).body.results, 'Nora Quist')?.action, 'OUT');
    assert.equal((await reception.post(`/api/v1/visitors/${visitId}/check-out`, { gateId: DET_GATE })).statusCode, 200);
    const done = find((await lookup(reception, 'quist')).body.results, 'Nora Quist')!;
    assert.equal(done.action, null);
    assert.match(done.reasons[0], /Already left/);
    // Reception cannot approve, and cannot check a pending visit in.
    assert.equal((await reception.post(`/api/v1/visitors/${pendingId}/approve`)).statusCode, 403);
    assert.equal((await reception.post(`/api/v1/visitors/${pendingId}/check-in`, { gateId: DET_GATE })).statusCode, 409);
  });

  it('refuses roles without check-in rights, gates of other sites and unknown gates', async () => {
    assert.equal((await lookup(host)).status, 403);
    assert.equal((await lookup(esg)).status, 403);
    assert.equal((await host.post(`/api/v1/visitors/${pendingId}/check-in`, { gateId: DET_GATE })).statusCode, 403);
    assert.equal((await lookup(guard, undefined, CHE_GATE)).status, 403, 'a Detroit guard cannot work a Chennai gate');
    assert.equal((await lookup(guard, undefined, '00000000-0000-0000-0000-00000000beef')).status, 404);
    assert.equal((await guard.get('/api/v1/gate/lookup?gateId=not-a-gate')).statusCode, 400);
  });

  it('masks contact details for ESG roles, as the privacy policy requires', async () => {
    const acct = await admin.post('/api/v1/customers/accounts', { accountCode: 'GC-CUST', accountName: 'Contoso Mobility' });
    const id = acct.json().id;
    await admin.post(`/api/v1/customers/accounts/${id}/representatives`, { firstName: 'Ivy', lastName: 'Chan', email: 'ivy@contoso.example', phone: '+1 313 555 0100', isPrimary: true });
    const forAdmin = (await admin.get(`/api/v1/customers/representatives?accountId=${id}`)).json().items[0];
    assert.equal(forAdmin.email, 'ivy@contoso.example');
    const forEsg = (await esg.get(`/api/v1/customers/representatives?accountId=${id}`)).json().items[0];
    assert.equal(forEsg.name, 'Ivy Chan');
    assert.equal(forEsg.email, null);
    assert.equal(forEsg.phone, null);
    const detail = (await esg.get(`/api/v1/customers/accounts/${id}`)).json();
    assert.equal(detail.representatives[0].email, null);
  });
});
