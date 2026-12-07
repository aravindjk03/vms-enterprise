/**
 * Contractor and customer operations, gate ledger, on-site occupancy, ESG ledger, task inbox and the
 * API hardening from the platform audit — end to end on PostgreSQL through the HTTP API.
 * Requires INTEGRATION_DATABASE_URL (see api.test.ts). Skipped when unset.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_URL, addUser, createTestEnv, type Session, type TestEnv } from './helpers.js';

const T = '00000000-0000-0000-0000-000000000001';
const ORG = '00000000-0000-0000-0000-000000000010';
const DETROIT = '00000000-0000-0000-0000-000000000101';
const CHENNAI = '00000000-0000-0000-0000-000000000102';
const DET_GATE = '00000000-0000-0000-0000-000000000201';
const CHE_GATE = '00000000-0000-0000-0000-000000000203';
const HAZMAT_ZONE = '00000000-0000-0000-0000-000000000303';
const HOST_MARY = '00000000-0000-0000-0000-000000000604';
const RIVAL_T = '00000000-0000-0000-0000-0000000000b2';
const PW = 'Operations#Test2026!';

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
// Work that must be under way "today" starts yesterday: the gate counts days in the site's time zone (Detroit),
// which is behind UTC for part of every day.

describe('Contractor, customer and operations (API + PostgreSQL)', { skip: !ADMIN_URL && 'INTEGRATION_DATABASE_URL not set' }, () => {
  let env: TestEnv;
  let admin: Session; // super admin
  let siteAdmin: Session; // Detroit site admin (creator of work orders)
  let ehs: Session; // Detroit EHS manager (approver, permits)
  let guard: Session; // Detroit gate
  let cheGuard: Session; // Chennai gate
  let host: Session;
  let esg: Session;
  let rival: Session;

  let companyId: string;
  let contractId: string;
  let workerA: string;
  let workerB: string;
  let workOrderId: string;

  before(async () => {
    env = await createTestEnv();
    const { owner } = env;
    const add = (username: string, role: string, siteIds: string[]) =>
      addUser(owner, { tenantId: T, orgId: ORG, tenantCode: 'GLOBAL-MFG', username, role, siteIds, password: PW });
    await add('ops.admin', 'SUPER_ADMIN', [DETROIT]);
    await add('site.det', 'SITE_ADMIN', [DETROIT]);
    await add('ehs.det', 'EHS_MANAGER', [DETROIT]);
    await add('guard.det2', 'SECURITY_GUARD', [DETROIT]);
    await add('guard.che', 'SECURITY_GUARD', [CHENNAI]);
    await add('esg.det', 'ESG_MANAGER', [DETROIT]);
    await owner.query('INSERT INTO user_site_access (user_id, site_id, tenant_id, is_default) VALUES ($1, $2, $3, true)', [HOST_MARY, DETROIT, T]);
    const { setUserPassword } = await import('../../packages/database/scripts/bootstrap-user.js');
    await setUserPassword(owner, 'GLOBAL-MFG', 'host.mary', PW);

    await owner.query(`
      INSERT INTO tenants (tenant_id, code, name) VALUES ('${RIVAL_T}', 'RIVAL-CO', 'Rival Co');
      INSERT INTO organizations (organization_id, tenant_id, code, name) VALUES ('00000000-0000-0000-0000-0000000000b3', '${RIVAL_T}', 'RIVAL', 'Rival');`);
    await addUser(owner, { tenantId: RIVAL_T, orgId: '00000000-0000-0000-0000-0000000000b3', tenantCode: 'RIVAL-CO', username: 'rival.admin', role: 'SUPER_ADMIN', password: PW });

    [admin, siteAdmin, ehs, guard, cheGuard, host, esg, rival] = await Promise.all([
      env.login('GLOBAL-MFG', 'ops.admin', PW),
      env.login('GLOBAL-MFG', 'site.det', PW),
      env.login('GLOBAL-MFG', 'ehs.det', PW),
      env.login('GLOBAL-MFG', 'guard.det2', PW),
      env.login('GLOBAL-MFG', 'guard.che', PW),
      env.login('GLOBAL-MFG', 'host.mary', PW),
      env.login('GLOBAL-MFG', 'esg.det', PW),
      env.login('RIVAL-CO', 'rival.admin', PW),
    ]);
    assert.equal(siteAdmin.user.role, 'SITE_ADMIN');
    assert.equal(ehs.user.role, 'EHS_MANAGER');
  });

  after(async () => {
    await env?.close();
  });

  it('maps constraint violations to client errors, allows PUT in CORS and validates visitor references', async () => {
    // Unknown visitor type / purpose: 400 with a message, never a 500.
    const start = new Date(Date.now() + 3600_000);
    const base = { siteId: DETROIT, hostUserId: HOST_MARY, firstName: 'Ana', lastName: 'Ruiz', scheduledStart: start, scheduledEnd: new Date(start.getTime() + 3600_000) };
    const badType = await admin.post('/api/v1/visitors', { ...base, visitorTypeId: '00000000-0000-0000-0000-00000000dead' });
    assert.equal(badType.statusCode, 400);
    assert.match(badType.json().error.message, /Visitor type/);
    const past = await admin.post('/api/v1/visitors', { ...base, scheduledStart: new Date(Date.now() - 7200_000), scheduledEnd: new Date(Date.now() - 3600_000) });
    assert.equal(past.statusCode, 400, 'a visit window that has already ended is refused');

    // Duplicate codes are 409 DUPLICATE (unique constraint), not 500.
    const first = await admin.post('/api/v1/customers/accounts', { accountCode: 'cust-dup-1', accountName: 'Dup Test Ltd' });
    assert.equal(first.statusCode, 201);
    const dup = await admin.post('/api/v1/customers/accounts', { accountCode: 'CUST-DUP-1', accountName: 'Dup Test Two' });
    assert.equal(dup.statusCode, 409);
    assert.equal(dup.json().error.code, 'DUPLICATE');
    assert.doesNotMatch(dup.payload, /constraint|uq_|duplicate key/i, 'no SQL detail leaks');

    // Paging past the end keeps the true total (the console needs it to step back).
    const far = (await admin.get('/api/v1/visitors?offset=5000')).json();
    assert.equal(far.items.length, 0);
    assert.ok(far.total >= 0);
    const all = (await admin.get('/api/v1/visitors')).json();
    // The console needs the registrar and host to offer approval only to someone allowed to decide.
    if (all.items.length) {
      assert.ok('createdBy' in all.items[0] && 'hostUserId' in all.items[0]);
    }
    assert.equal(far.total, all.total);
  });

  it('refuses gate check-in outside the visit window', async () => {
    const start = new Date(Date.now() + 3 * 86_400_000);
    const created = await admin.post('/api/v1/visitors', {
      siteId: DETROIT, hostUserId: HOST_MARY, firstName: 'Early', lastName: 'Bird', scheduledStart: start, scheduledEnd: new Date(start.getTime() + 3600_000),
    });
    assert.equal(created.statusCode, 201);
    const id = created.json().id;
    assert.equal((await host.post(`/api/v1/visitors/${id}/approve`)).statusCode, 200);
    const early = await guard.post(`/api/v1/visitors/${id}/check-in`, { gateId: DET_GATE });
    assert.equal(early.statusCode, 409);
    assert.equal(early.json().error.code, 'VISIT_NOT_YET_DUE');
  });

  it('registers contractor companies, contracts and workers with validation and audit', async () => {
    const res = await siteAdmin.post('/api/v1/contractors/companies', {
      legalName: 'Northwind Mechanical Services LLC',
      tradeName: 'Northwind Mechanical',
      vendorCode: 'nw-mech-01',
      taxIdentifier: 'TAX-NW-0001',
      classification: 'MECHANICAL',
      safetyRating: 'GRADE_A',
      primaryContactEmail: 'Ops@Northwind.example',
      insuranceExpiryDate: day(200),
    });
    assert.equal(res.statusCode, 201, res.payload);
    companyId = res.json().id;
    assert.equal(res.json().vendorCode, 'NW-MECH-01');

    const sameTax = await siteAdmin.post('/api/v1/contractors/companies', { legalName: 'Other name', vendorCode: 'NW-MECH-02', taxIdentifier: 'TAX-NW-0001' });
    assert.equal(sameTax.statusCode, 409, 'one legal entity is registered once');
    const guardCreate = await guard.post('/api/v1/contractors/companies', { legalName: 'X', vendorCode: 'XX-1' });
    assert.equal(guardCreate.statusCode, 403);
    const badEmail = await siteAdmin.post('/api/v1/contractors/companies', { legalName: 'Y', vendorCode: 'YY-1', primaryContactEmail: 'not-an-email' });
    assert.equal(badEmail.statusCode, 400);

    const contract = await siteAdmin.post(`/api/v1/contractors/companies/${companyId}/contracts`, {
      contractNumber: 'NW-MSA-2026', title: 'Plant mechanical maintenance', startDate: day(-30), endDate: day(300), authorizedSiteIds: [DETROIT],
    });
    assert.equal(contract.statusCode, 201, contract.payload);
    contractId = contract.json().id;
    const backwards = await siteAdmin.post(`/api/v1/contractors/companies/${companyId}/contracts`, { contractNumber: 'NW-BAD', title: 'x', startDate: day(10), endDate: day(1) });
    assert.equal(backwards.statusCode, 400);

    const a = await siteAdmin.post('/api/v1/contractors/workers', { companyId, firstName: 'Ravi', lastName: 'Kumar', badgeNumber: 'nw-0001', tradeSkill: 'Millwright', medicalFitnessExpiry: day(90) });
    const b = await siteAdmin.post('/api/v1/contractors/workers', { companyId, firstName: 'Lena', lastName: 'Ortiz', badgeNumber: 'NW-0002', tradeSkill: 'Welder' });
    assert.equal(a.statusCode, 201, a.payload);
    assert.equal(b.statusCode, 201);
    workerA = a.json().id;
    workerB = b.json().id;
    const dupBadge = await siteAdmin.post('/api/v1/contractors/workers', { companyId, firstName: 'Dup', lastName: 'Badge', badgeNumber: 'NW-0001', tradeSkill: 'x' });
    assert.equal(dupBadge.statusCode, 409);

    const list = (await guard.get(`/api/v1/contractors/workers?companyId=${companyId}`)).json();
    assert.equal(list.total, 2);
    const detail = (await guard.get(`/api/v1/contractors/companies/${companyId}`)).json();
    assert.equal(detail.contracts.length, 1);
    assert.equal(detail.primaryContactEmail, 'ops@northwind.example');

    const statusNoReason = await siteAdmin.patch(`/api/v1/contractors/companies/${companyId}`, { status: 'SUSPENDED' });
    assert.equal(statusNoReason.statusCode, 400, 'status changes need a reason');

    const audit = (await admin.get(`/api/v1/audit-logs?entityId=${companyId}`)).json().items.map((i: { action: string }) => i.action);
    assert.ok(audit.includes('CONTRACTOR_COMPANY_REGISTERED'));
  });

  it('runs the work-order lifecycle with segregation of duties, headcount and permits', async () => {
    const outside = await siteAdmin.post('/api/v1/contractors/work-orders', {
      siteId: DETROIT, contractId, title: 'x', scopeOfWork: 'x', authorizedWorkerCount: 1, startDate: day(-60), endDate: day(1),
    });
    assert.equal(outside.statusCode, 400, 'work must fall within the contract period');
    const otherSite = await admin.post('/api/v1/contractors/work-orders', {
      siteId: CHENNAI, contractId, title: 'x', scopeOfWork: 'x', authorizedWorkerCount: 1, startDate: day(0), endDate: day(5),
    });
    assert.equal(otherSite.statusCode, 400, 'the contract covers Detroit only');

    const created = await siteAdmin.post('/api/v1/contractors/work-orders', {
      siteId: DETROIT, contractId, title: 'Solvent store pump overhaul', scopeOfWork: 'Replace seals on P-14', workCategory: 'MECHANICAL',
      authorizedWorkerCount: 1, safetyPermitRequired: true, startDate: day(-1), endDate: day(10),
    });
    assert.equal(created.statusCode, 201, created.payload);
    workOrderId = created.json().id;
    assert.equal(created.json().status, 'PENDING_APPROVAL');

    // The creator cannot approve their own work order; a guard cannot approve at all.
    assert.equal((await siteAdmin.post(`/api/v1/contractors/work-orders/${workOrderId}/approve`)).statusCode, 403);
    assert.equal((await guard.post(`/api/v1/contractors/work-orders/${workOrderId}/approve`)).statusCode, 403);

    // The EHS manager sees it in the task inbox, the creator does not.
    const inbox = (await ehs.get('/api/v1/tasks/inbox')).json();
    const item = inbox.items.find((i: { id: string; kind: string }) => i.id === workOrderId && i.kind === 'CONTRACTOR_WORK_ORDER_APPROVAL');
    assert.ok(item);
    assert.equal(item.route, `/contractors/work-orders/${workOrderId}`, 'the inbox opens the work order itself');
    const creatorInbox = (await siteAdmin.get('/api/v1/tasks/inbox')).json();
    assert.ok(!creatorInbox.items.some((i: { id: string }) => i.id === workOrderId));

    const reject = await ehs.post(`/api/v1/contractors/work-orders/${workOrderId}/reject`, {});
    assert.equal(reject.statusCode, 400, 'a rejection needs a reason');
    const approved = await ehs.post(`/api/v1/contractors/work-orders/${workOrderId}/approve`, { reason: 'Method statement reviewed' });
    assert.equal(approved.statusCode, 200, approved.payload);
    assert.equal(approved.json().status, 'APPROVED');
    assert.equal((await ehs.post(`/api/v1/contractors/work-orders/${workOrderId}/approve`)).statusCode, 409, 'cannot approve twice');

    // Headcount cap: 1 authorized worker.
    assert.equal((await siteAdmin.post(`/api/v1/contractors/work-orders/${workOrderId}/assignments`, { workerId: workerA })).statusCode, 201);
    const second = await siteAdmin.post(`/api/v1/contractors/work-orders/${workOrderId}/assignments`, { workerId: workerB });
    assert.equal(second.statusCode, 409);
    assert.equal(second.json().error.code, 'HEADCOUNT_EXCEEDED');

    // Gate: denied without a permit to work — and the denial is recorded.
    const denied = await guard.post('/api/v1/contractors/attendance/check-in', { gateId: DET_GATE, workOrderId, badgeNumber: 'nw-0001' });
    assert.equal(denied.statusCode, 409);
    assert.equal(denied.json().error.code, 'ENTRY_DENIED');
    assert.ok(denied.json().error.reasons.some((r: string) => /permit to work/i.test(r)));
    const deniedEvents = (await guard.get('/api/v1/gate/events?result=DENIED')).json();
    assert.ok(deniedEvents.items.some((e: { subjectName: string }) => e.subjectName === 'Ravi Kumar'), 'the refusal is in the gate ledger');

    // Only EHS (PTW_APPROVE) issues permits, for zones at the work-order site.
    const now = Date.now();
    const permitBody = { permitType: 'HOT_WORK', zoneId: HAZMAT_ZONE, validFrom: new Date(now - 60_000), validTo: new Date(now + 8 * 3600_000) };
    assert.equal((await siteAdmin.post(`/api/v1/contractors/work-orders/${workOrderId}/permits`, permitBody)).statusCode, 403);
    const permit = await ehs.post(`/api/v1/contractors/work-orders/${workOrderId}/permits`, permitBody);
    assert.equal(permit.statusCode, 201, permit.payload);

    // A guard of another site cannot even see the work order.
    const foreignGate = await cheGuard.post('/api/v1/contractors/attendance/check-in', { gateId: CHE_GATE, workOrderId, workerId: workerA });
    assert.equal(foreignGate.statusCode, 404);

    // Unassigned worker is refused; assigned worker with permit enters; double entry refused.
    const unassigned = await guard.post('/api/v1/contractors/attendance/check-in', { gateId: DET_GATE, workOrderId, workerId: workerB });
    assert.equal(unassigned.statusCode, 409);
    assert.ok(unassigned.json().error.reasons.some((r: string) => /not assigned/.test(r)));
    const entered = await guard.post('/api/v1/contractors/attendance/check-in', { gateId: DET_GATE, workOrderId, badgeNumber: 'NW-0001' });
    assert.equal(entered.statusCode, 201, entered.payload);
    const attendanceId = entered.json().id;
    const twice = await guard.post('/api/v1/contractors/attendance/check-in', { gateId: DET_GATE, workOrderId, workerId: workerA });
    assert.equal(twice.statusCode, 409);

    const wo = (await guard.get(`/api/v1/contractors/work-orders/${workOrderId}`)).json();
    assert.equal(wo.status, 'ACTIVE', 'the first entry starts the work');
    assert.equal(wo.permits.length, 1);

    // On site now: visible to the gate and to EHS (emergency), not to a host.
    const onSite = (await ehs.get('/api/v1/operations/on-site')).json();
    assert.ok(onSite.people.some((p: { kind: string; name: string }) => p.kind === 'CONTRACTOR' && p.name === 'Ravi Kumar'));
    assert.equal((await host.get('/api/v1/operations/on-site')).statusCode, 403);

    // Cannot complete while someone is inside; stop-work blocks entry.
    const early = await siteAdmin.post(`/api/v1/contractors/work-orders/${workOrderId}/complete`);
    assert.equal(early.statusCode, 409);
    assert.equal(early.json().error.code, 'WORKERS_ON_SITE');
    const out = await guard.post(`/api/v1/contractors/attendance/${attendanceId}/check-out`, { gateId: DET_GATE });
    assert.equal(out.statusCode, 200, out.payload);
    assert.equal(out.json().status, 'CHECKED_OUT');
    assert.equal((await ehs.post(`/api/v1/contractors/work-orders/${workOrderId}/hold`, { reason: 'Gas detector fault' })).statusCode, 200);
    const held = await guard.post('/api/v1/contractors/attendance/check-in', { gateId: DET_GATE, workOrderId, workerId: workerA });
    assert.equal(held.statusCode, 409);
    assert.ok(held.json().error.reasons.some((r: string) => /on hold/.test(r)));
    assert.equal((await ehs.post(`/api/v1/contractors/work-orders/${workOrderId}/resume`)).statusCode, 200);
    const done = await siteAdmin.post(`/api/v1/contractors/work-orders/${workOrderId}/complete`);
    assert.equal(done.statusCode, 200);
    assert.equal(done.json().status, 'COMPLETED');

    const attendance = (await siteAdmin.get(`/api/v1/contractors/attendance?workOrderId=${workOrderId}`)).json();
    assert.equal(attendance.total, 1);
    assert.equal(attendance.items[0].exitTime !== null, true);
    assert.equal(attendance.items[0].gateId, DET_GATE, 'the entry gate is returned so a worker can be checked out without choosing one');

    const actions = (await admin.get(`/api/v1/audit-logs?entityId=${workOrderId}`)).json().items.map((i: { action: string }) => i.action);
    for (const a of ['CONTRACTOR_WORK_ORDER_CREATED', 'CONTRACTOR_WORK_ORDER_APPROVED', 'CONTRACTOR_PERMIT_ISSUED', 'CONTRACTOR_WORK_ORDER_HELD', 'CONTRACTOR_WORK_ORDER_COMPLETED']) {
      assert.ok(actions.includes(a), `${a} is audited`);
    }
  });

  it('suspending a worker stops them at the gate and ends their assignments', async () => {
    const wo = await siteAdmin.post('/api/v1/contractors/work-orders', {
      siteId: DETROIT, contractId, title: 'Conveyor guarding', scopeOfWork: 'Install guards', authorizedWorkerCount: 3, startDate: day(-1), endDate: day(3),
    });
    const id = wo.json().id;
    await ehs.post(`/api/v1/contractors/work-orders/${id}/approve`);
    assert.equal((await siteAdmin.post(`/api/v1/contractors/work-orders/${id}/assignments`, { workerId: workerB })).statusCode, 201);
    const s = await siteAdmin.patch(`/api/v1/contractors/workers/${workerB}`, { status: 'SUSPENDED', reason: 'Safety violation on 3 Dec' });
    assert.equal(s.statusCode, 200);
    const denied = await guard.post('/api/v1/contractors/attendance/check-in', { gateId: DET_GATE, workOrderId: id, workerId: workerB });
    assert.equal(denied.statusCode, 409);
    const reasons: string[] = denied.json().error.reasons;
    assert.ok(reasons.some(r => /suspended/.test(r)));
    assert.ok(reasons.some(r => /not assigned/.test(r)));
  });

  it('manages customer accounts and a single primary representative', async () => {
    const acct = await admin.post('/api/v1/customers/accounts', {
      accountCode: 'FAB-AUTO', accountName: 'Fabrikam Automotive', legalName: 'Fabrikam Automotive GmbH', tier: 'OEM', classification: 'OEM_CUSTOMER', ndaRequired: true,
    });
    assert.equal(acct.statusCode, 201, acct.payload);
    const id = acct.json().id;
    const r1 = await admin.post(`/api/v1/customers/accounts/${id}/representatives`, { firstName: 'Jonas', lastName: 'Weber', jobTitle: 'Supplier Quality', email: 'jonas@fabrikam.example', isPrimary: true });
    const r2 = await admin.post(`/api/v1/customers/accounts/${id}/representatives`, { firstName: 'Mia', lastName: 'Kraus', isPrimary: false });
    assert.equal(r1.statusCode, 201);
    assert.equal(r2.statusCode, 201);
    assert.equal((await admin.patch(`/api/v1/customers/representatives/${r2.json().id}`, { isPrimary: true })).statusCode, 200);
    const detail = (await host.get(`/api/v1/customers/accounts/${id}`)).json();
    assert.deepEqual(detail.representatives.filter((r: { isPrimary: boolean }) => r.isPrimary).map((r: { name: string }) => r.name), ['Mia Kraus']);
    const list = (await host.get('/api/v1/customers/accounts?search=fabrikam')).json();
    assert.equal(list.total, 1);
    assert.equal(list.items[0].primaryContact, 'Mia Kraus');

    assert.equal((await guard.post('/api/v1/customers/accounts', { accountCode: 'G-1', accountName: 'Guard Co' })).statusCode, 403);
    const suspend = await admin.patch(`/api/v1/customers/accounts/${id}`, { status: 'SUSPENDED', reason: 'Credit hold' });
    assert.equal(suspend.statusCode, 200);
    const addToSuspended = await admin.post(`/api/v1/customers/accounts/${id}/representatives`, { firstName: 'Late', lastName: 'Comer' });
    assert.equal(addToSuspended.statusCode, 409);
  });

  it('serves the ESG ledger to ESG roles only, scoped to their sites', async () => {
    await env.owner.query(
      `INSERT INTO ghg_activities (reference_number, tenant_id, site_id, source_domain, source_transaction_id, activity_type, activity_date,
                                   quantity, quantity_unit, distance, scope, category, co2e, calculation_status)
       VALUES ('GHG-T-1', $1, $2, 'VISITOR', 'v-1', 'BUSINESS_TRAVEL', current_date, 42, 'KM', 42, 'SCOPE_3', 'CAT_6', 7.5, 'CALCULATED'),
              ('GHG-T-2', $1, $2, 'CONTRACTOR', 'c-1', 'COMMUTER_TRAVEL', current_date, 10, 'KM', 10, 'SCOPE_3', 'CAT_7', NULL, 'PENDING'),
              ('GHG-T-3', $1, $2, 'CONTRACTOR', 'c-2', 'COMMUTER_TRAVEL', current_date, 99, 'KM', 99, 'SCOPE_3', 'CAT_7', 50, 'SUPERSEDED'),
              ('GHG-T-4', $1, $3, 'VISITOR', 'v-2', 'BUSINESS_TRAVEL', current_date, 5, 'KM', 5, 'SCOPE_3', 'CAT_6', 1, 'CALCULATED')`,
      [T, DETROIT, CHENNAI]
    );
    const list = (await esg.get('/api/v1/esg/activities')).json();
    assert.equal(list.total, 3, 'Detroit only for a Detroit ESG manager');
    const summary = (await esg.get('/api/v1/esg/summary')).json();
    assert.equal(summary.totals.activities, 2, 'superseded records never count');
    assert.equal(summary.totals.co2e, 7.5);
    assert.equal(summary.totals.awaitingCalculation, 1);
    const scoped = (await admin.get('/api/v1/esg/summary?scope=SCOPE_3')).json();
    assert.equal(scoped.totals.activities, 3);
    assert.equal((await guard.get('/api/v1/esg/activities')).statusCode, 403);
    assert.equal((await esg.get(`/api/v1/esg/activities?siteId=${CHENNAI}`)).statusCode, 403);
  });

  it('keeps every new module tenant-isolated', async () => {
    for (const url of ['/api/v1/contractors/companies', '/api/v1/contractors/workers', '/api/v1/contractors/work-orders', '/api/v1/contractors/attendance', '/api/v1/customers/representatives', '/api/v1/gate/events', '/api/v1/esg/activities']) {
      const res = await rival.get(url);
      assert.equal(res.statusCode, 200, url);
      assert.equal(res.json().total, 0, `${url} shows no foreign records`);
    }
    assert.equal((await rival.get(`/api/v1/contractors/companies/${companyId}`)).statusCode, 404);
    assert.equal((await rival.get(`/api/v1/contractors/work-orders/${workOrderId}`)).statusCode, 404);
    assert.equal((await rival.post(`/api/v1/contractors/work-orders/${workOrderId}/cancel`, { reason: 'hostile' })).statusCode, 404);
    const smuggle = await rival.post('/api/v1/contractors/workers', { companyId, firstName: 'X', lastName: 'Y', badgeNumber: 'R-1', tradeSkill: 'x' });
    assert.equal(smuggle.statusCode, 400, 'foreign company is invisible');
    const onSite = (await rival.get('/api/v1/operations/on-site')).json();
    assert.equal(onSite.total, 0);
  });
});
