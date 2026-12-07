/**
 * Customer visits end to end against PostgreSQL: booking, approval, NDA and requirements gating the gate
 * check-in (with the refusal recorded), check-out, closure, quick views, site scope and tenant isolation
 * (including participants, which carry their own tenant now).
 * Requires INTEGRATION_DATABASE_URL. Skipped when unset.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_URL, addUser, createTestEnv, type Session, type TestEnv } from './helpers.js';

const T = '00000000-0000-0000-0000-000000000001';
const ORG = '00000000-0000-0000-0000-000000000010';
const DETROIT = '00000000-0000-0000-0000-000000000101';
const CHENNAI = '00000000-0000-0000-0000-000000000102';
const GATE = '00000000-0000-0000-0000-000000000201';
const ACCOUNT = '00000000-0000-0000-0000-000000000821';
const REP = '00000000-0000-0000-0000-000000000831';
const PW = 'CustVisit#Test2026!x';

describe('Customer visits (API + PostgreSQL)', { skip: !ADMIN_URL && 'INTEGRATION_DATABASE_URL not set' }, () => {
  let env: TestEnv;
  let admin: Session;
  let guard: Session;
  let chennaiAdmin: Session;
  let id = '';

  before(async () => {
    env = await createTestEnv();
    await addUser(env.owner, { tenantId: T, orgId: ORG, tenantCode: 'GLOBAL-MFG', username: 'cv.admin', role: 'SUPER_ADMIN', siteIds: [DETROIT], password: PW });
    await addUser(env.owner, { tenantId: T, orgId: ORG, tenantCode: 'GLOBAL-MFG', username: 'cv.guard', role: 'SECURITY_GUARD', siteIds: [DETROIT], password: PW });
    await addUser(env.owner, { tenantId: T, orgId: ORG, tenantCode: 'GLOBAL-MFG', username: 'cv.chennai', role: 'SITE_ADMIN', siteIds: [CHENNAI], password: PW });
    [admin, guard, chennaiAdmin] = await Promise.all([env.login('GLOBAL-MFG', 'cv.admin', PW), env.login('GLOBAL-MFG', 'cv.guard', PW), env.login('GLOBAL-MFG', 'cv.chennai', PW)]);
  });
  after(async () => {
    await env?.close();
  });

  const start = new Date(Date.now() - 3600_000).toISOString();
  const end = new Date(Date.now() + 4 * 3600_000).toISOString();

  it('books a visit with a representative, a named guest and a requirement', async () => {
    const bad = await admin.post('/api/v1/customers/visits', { accountId: ACCOUNT, siteId: DETROIT, typeCode: 'CUSTOMER_AUDIT', title: 'Audit', scheduledStart: end, scheduledEnd: start, participants: [{ repId: REP }] });
    assert.equal(bad.statusCode, 400, 'end before start');
    const res = await admin.post('/api/v1/customers/visits', {
      accountId: ACCOUNT, siteId: DETROIT, typeCode: 'CUSTOMER_AUDIT', title: 'Supplier quality audit', scheduledStart: start, scheduledEnd: end,
      participants: [{ repId: REP }, { fullName: 'Dana Keller', designation: 'SQA lead' }], requirements: [{ type: 'ppe', description: 'Safety shoes' }],
    });
    assert.equal(res.statusCode, 201, res.body);
    id = res.json().id;
    const d = (await admin.get(`/api/v1/customers/visits/${id}`)).json();
    assert.equal(d.participants.length, 2);
    assert.equal(d.requirements[0].type, 'PPE');
    assert.equal(d.ndaRequired, true, 'account default');
    assert.equal((await guard.post('/api/v1/customers/visits', { accountId: ACCOUNT })).statusCode, 403);
  });

  it('the gate refuses until approved, NDA signed and requirements met — and records the refusal', async () => {
    assert.equal((await guard.post(`/api/v1/customers/visits/${id}/check-in`, { gateId: GATE })).statusCode, 409);
    assert.equal((await guard.post(`/api/v1/customers/visits/${id}/approve`)).statusCode, 403, 'guards do not approve');
    assert.equal((await admin.post(`/api/v1/customers/visits/${id}/approve`)).statusCode, 200);
    const refused = await guard.post(`/api/v1/customers/visits/${id}/check-in`, { gateId: GATE });
    assert.equal(refused.statusCode, 409);
    assert.match(refused.json().error.message, /NDA.*ppe/s);
    const denied = await env.owner.query(`SELECT 1 FROM gate_events WHERE source_domain = 'CUSTOMER' AND source_transaction_id = $1 AND result = 'DENIED'`, [id]);
    assert.equal(denied.rowCount, 1);
    assert.equal((await admin.post(`/api/v1/customers/visits/${id}/nda`, {})).statusCode, 200);
    const req = (await admin.get(`/api/v1/customers/visits/${id}`)).json().requirements[0].id;
    assert.equal((await admin.post(`/api/v1/customers/visits/${id}/requirements/${req}/fulfil`, {})).statusCode, 200);
    assert.equal((await guard.post(`/api/v1/customers/visits/${id}/check-in`, { gateId: '00000000-0000-0000-0000-000000000203' })).statusCode, 400, 'gate of another site');
    assert.equal((await guard.post(`/api/v1/customers/visits/${id}/check-in`, { gateId: GATE })).statusCode, 200);
    const inside = (await guard.get('/api/v1/customers/visits?view=inside')).json();
    assert.ok(inside.items.some((v: { id: string }) => v.id === id));
  });

  it('checks out, closes with a debrief, and lists the visit under completed', async () => {
    assert.equal((await admin.post(`/api/v1/customers/visits/${id}/close`, { notes: 'Too early' })).statusCode, 409);
    assert.equal((await guard.post(`/api/v1/customers/visits/${id}/check-out`, { gateId: GATE })).statusCode, 200);
    assert.equal((await admin.post(`/api/v1/customers/visits/${id}/close`, { notes: 'Passed with two minor findings', followUpRequired: true })).statusCode, 200);
    const d = (await admin.get(`/api/v1/customers/visits/${id}`)).json();
    assert.equal(d.status, 'COMPLETED');
    assert.equal(d.closure.followUpRequired, true);
    const done = (await admin.get('/api/v1/customers/visits?view=completed&type=CUSTOMER_AUDIT')).json();
    assert.ok(done.items.some((v: { id: string }) => v.id === id));
    const actions = await env.owner.query(`SELECT action FROM audit_logs WHERE entity_id = $1 ORDER BY "timestamp"`, [id]);
    assert.deepEqual(actions.rows.map(r => r.action), [
      'CUSTOMER_VISIT_BOOKED', 'CUSTOMER_VISIT_APPROVED', 'CUSTOMER_VISIT_ENTRY_DENIED', 'CUSTOMER_VISIT_NDA_RECORDED', 'CUSTOMER_VISIT_REQUIREMENT_MET', 'CUSTOMER_VISIT_CHECKED_IN', 'CUSTOMER_VISIT_CHECKED_OUT', 'CUSTOMER_VISIT_CLOSED',
    ]);
  });

  it('keeps other sites and other tenants out, participants included', async () => {
    assert.equal((await chennaiAdmin.get(`/api/v1/customers/visits/${id}`)).statusCode, 404);
    assert.ok(!(await chennaiAdmin.get('/api/v1/customers/visits?view=all')).json().items.some((v: { id: string }) => v.id === id));
    assert.equal((await chennaiAdmin.post(`/api/v1/customers/visits/${id}/cancel`, { reason: 'Not mine' })).statusCode, 404);
    // The application role under another tenant sees no participants at all.
    const c = await env.appDb.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.current_tenant_id', '00000000-0000-0000-0000-0000000000d2', true)`);
      assert.equal((await c.query('SELECT count(*)::int AS n FROM customer_visit_participants')).rows[0].n, 0);
      await c.query('ROLLBACK');
    } finally {
      c.release();
    }
  });
});
