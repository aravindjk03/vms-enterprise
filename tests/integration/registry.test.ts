/**
 * Registers that replaced the sample screens: sites & gates, value lists (and the "list:" lookups that feed
 * forms), vehicles, contractor certificates and safety incidents — permissions, site scope, tenant isolation.
 * Requires INTEGRATION_DATABASE_URL. Skipped when unset.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_URL, addUser, createTestEnv, type Session, type TestEnv } from './helpers.js';

const T = '00000000-0000-0000-0000-000000000001';
const ORG = '00000000-0000-0000-0000-000000000010';
const DETROIT = '00000000-0000-0000-0000-000000000101';
const CHENNAI = '00000000-0000-0000-0000-000000000102';
const RIVAL_T = '00000000-0000-0000-0000-0000000000e2';
const PW = 'Registry#Test2026!x';

describe('Registers (API + PostgreSQL)', { skip: !ADMIN_URL && 'INTEGRATION_DATABASE_URL not set' }, () => {
  let env: TestEnv;
  let admin: Session;
  let siteAdmin: Session;
  let ehs: Session;
  let host: Session;
  let rival: Session;

  before(async () => {
    env = await createTestEnv();
    await env.owner.query(`
      INSERT INTO tenants (tenant_id, code, name) VALUES ('${RIVAL_T}', 'RIVAL-REG', 'Rival Registry');
      INSERT INTO organizations (organization_id, tenant_id, code, name) VALUES ('00000000-0000-0000-0000-0000000000e3', '${RIVAL_T}', 'RIVAL', 'Rival');`);
    await addUser(env.owner, { tenantId: T, orgId: ORG, tenantCode: 'GLOBAL-MFG', username: 'reg.admin', role: 'SUPER_ADMIN', password: PW });
    await addUser(env.owner, { tenantId: T, orgId: ORG, tenantCode: 'GLOBAL-MFG', username: 'reg.site', role: 'SITE_ADMIN', siteIds: [CHENNAI], password: PW });
    await addUser(env.owner, { tenantId: T, orgId: ORG, tenantCode: 'GLOBAL-MFG', username: 'reg.ehs', role: 'EHS_MANAGER', siteIds: [DETROIT], password: PW });
    await addUser(env.owner, { tenantId: T, orgId: ORG, tenantCode: 'GLOBAL-MFG', username: 'reg.host', role: 'HOST', siteIds: [DETROIT], password: PW });
    await addUser(env.owner, { tenantId: RIVAL_T, orgId: '00000000-0000-0000-0000-0000000000e3', tenantCode: 'RIVAL-REG', username: 'rival.reg', role: 'SUPER_ADMIN', password: PW });
    [admin, siteAdmin, ehs, host, rival] = await Promise.all([
      env.login('GLOBAL-MFG', 'reg.admin', PW),
      env.login('GLOBAL-MFG', 'reg.site', PW),
      env.login('GLOBAL-MFG', 'reg.ehs', PW),
      env.login('GLOBAL-MFG', 'reg.host', PW),
      env.login('RIVAL-REG', 'rival.reg', PW),
    ]);
  });
  after(async () => {
    await env?.close();
  });

  it('sites and gates: administrators manage, site scope applies, duplicates and bad time zones are refused', async () => {
    const site = await admin.post('/api/v1/admin/sites', { code: 'pune plant', name: 'Pune Plant', timeZone: 'Asia/Kolkata', organizationId: ORG });
    assert.equal(site.statusCode, 201, site.body);
    assert.equal((await admin.post('/api/v1/admin/sites', { code: 'PUNE-PLANT', name: 'Again', timeZone: 'Asia/Kolkata', organizationId: ORG })).statusCode, 409);
    assert.equal((await admin.post('/api/v1/admin/sites', { code: 'X1', name: 'Nowhere', timeZone: 'Mars/Olympus', organizationId: ORG })).statusCode, 400);
    const gate = await admin.post('/api/v1/admin/gates', { siteId: site.json().siteId, code: 'g1', name: 'Pune Main Gate', gateType: 'pedestrian' });
    assert.equal(gate.statusCode, 201, gate.body);
    assert.equal((await admin.patch(`/api/v1/admin/gates/${gate.json().gateId}`, { isActive: false })).statusCode, 200);
    // Site administrators have no SYSTEM_ADMIN_MANAGE: read-only, and only their own sites.
    const mine = (await siteAdmin.get('/api/v1/admin/sites')).json();
    assert.deepEqual(mine.items.map((s: { siteId: string }) => s.siteId), [CHENNAI]);
    assert.equal(mine.canManage, false);
    assert.equal((await siteAdmin.post('/api/v1/admin/gates', { siteId: CHENNAI, code: 'X', name: 'Side gate', gateType: 'PEDESTRIAN' })).statusCode, 403);
    // The other tenant sees none of it.
    assert.ok(!(await rival.get('/api/v1/admin/sites')).json().items.some((s: { code: string }) => s.code === 'PUNE-PLANT'));
    assert.equal((await rival.patch(`/api/v1/admin/gates/${gate.json().gateId}`, { name: 'Taken over' })).statusCode, 404);
  });

  it('value lists: built-in suggestions until the organization saves its own, then only its active values', async () => {
    const before = (await host.get('/api/v1/lookups/list:DEPARTMENT?q=qual')).json();
    assert.deepEqual(before.items.map((i: { value: string }) => i.value), ['Quality']);
    assert.equal((await host.post('/api/v1/admin/value-lists/DEPARTMENT', { name: 'Tooling' })).statusCode, 403);
    assert.equal((await admin.post('/api/v1/admin/value-lists/DEPARTMENT', { name: 'Tooling' })).statusCode, 201);
    assert.equal((await admin.post('/api/v1/admin/value-lists/DEPARTMENT', { name: 'Tooling' })).statusCode, 409);
    const own = (await host.get('/api/v1/lookups/list:DEPARTMENT')).json();
    assert.deepEqual(own.items.map((i: { value: string }) => i.value), ['Tooling'], 'own values replace the built-in list');
    const id = (await admin.get('/api/v1/admin/value-lists/DEPARTMENT')).json().items[0].id;
    assert.equal((await admin.patch(`/api/v1/admin/value-lists/DEPARTMENT/${id}`, { status: 'INACTIVE' })).statusCode, 200);
    assert.equal((await host.get('/api/v1/lookups/list:DEPARTMENT')).json().items.length, 0, 'hidden values are not offered');
    // Another tenant still gets the built-in list, not ours.
    assert.ok((await rival.get('/api/v1/lookups/list:DEPARTMENT')).json().items.some((i: { value: string }) => i.value === 'Quality'));
    assert.equal((await host.get('/api/v1/lookups/list:bad%20name')).statusCode, 404);
  });

  it('vehicles: register, refuse duplicates, block with a reason and keep the history', async () => {
    const v = await admin.post('/api/v1/vehicles', { registrationPlate: 'ka 01 xy 9999', typeCode: 'SUV', fuelCode: 'DIESEL', make: 'Tata' });
    assert.equal(v.statusCode, 201, v.body);
    assert.equal((await admin.post('/api/v1/vehicles', { registrationPlate: 'KA 01 XY 9999' })).statusCode, 409);
    assert.equal((await admin.post('/api/v1/vehicles', { registrationPlate: 'KA 02', typeCode: 'SPACESHIP' })).statusCode, 400);
    assert.equal((await host.post('/api/v1/vehicles', { registrationPlate: 'KA 03 AA 1' })).statusCode, 403);
    const id = v.json().id;
    assert.equal((await admin.post(`/api/v1/vehicles/${id}/block`, { reason: 'x' })).statusCode, 400, 'a reason is required');
    assert.equal((await admin.post(`/api/v1/vehicles/${id}/block`, { reason: 'Fitness certificate expired' })).statusCode, 200);
    assert.equal((await admin.post(`/api/v1/vehicles/${id}/block`, { reason: 'Again please' })).statusCode, 409);
    const d = (await admin.get(`/api/v1/vehicles/${id}`)).json();
    assert.equal(d.status, 'BLOCKED');
    assert.deepEqual(d.history.map((h: { status: string }) => h.status), ['BLOCKED', 'ACTIVE']);
    assert.ok((await admin.get('/api/v1/vehicles?view=blocked')).json().items.some((r: { id: string }) => r.id === id));
    assert.equal((await rival.get(`/api/v1/vehicles/${id}`)).statusCode, 404);
  });

  it('contractor certificates: expiring view, revoke, and only compliance staff may change them', async () => {
    const worker = (await admin.get('/api/v1/contractors/workers?limit=1')).json().items[0].id;
    const soon = new Date(Date.now() + 10 * 86400_000).toISOString().slice(0, 10);
    const c = await ehs.post('/api/v1/contractors/certificates', { kind: 'TRAINING', workerId: worker, name: 'Fire safety', issuedOn: '2025-01-10', expiresOn: soon });
    assert.equal(c.statusCode, 201, c.body);
    assert.equal((await ehs.post('/api/v1/contractors/certificates', { kind: 'TRAINING', workerId: worker, name: 'No expiry', issuedOn: '2025-01-10' })).statusCode, 400);
    const expiring = (await ehs.get('/api/v1/contractors/certificates?view=expiring')).json();
    assert.ok(expiring.items.some((r: { id: string; daysLeft: number }) => r.id === c.json().id && r.daysLeft === 10));
    assert.equal((await host.get('/api/v1/contractors/certificates')).statusCode, 403);
    assert.equal((await ehs.post(`/api/v1/contractors/certificates/${c.json().id}/revoke`, { reason: 'Certificate forged' })).statusCode, 200);
    assert.ok((await ehs.get('/api/v1/contractors/certificates?view=expired')).json().items.some((r: { id: string }) => r.id === c.json().id));
    assert.equal((await rival.post(`/api/v1/contractors/certificates/${c.json().id}/revoke`, { reason: 'Not ours' })).statusCode, 404);
  });

  it('incidents: report, move through the allowed states only, and stay within site scope', async () => {
    const r = await ehs.post('/api/v1/safety/incidents', { siteId: DETROIT, type: 'Near miss', severity: 'HIGH', description: 'Forklift close to walkway' });
    assert.equal(r.statusCode, 201, r.body);
    assert.equal((await ehs.post('/api/v1/safety/incidents', { siteId: CHENNAI, type: 'Spill', description: 'Not my site at all' })).statusCode, 403);
    const id = r.json().id;
    assert.equal((await ehs.post(`/api/v1/safety/incidents/${id}/status`, { status: 'INVESTIGATING', note: 'Reviewing CCTV' })).statusCode, 200);
    assert.equal((await ehs.post(`/api/v1/safety/incidents/${id}/status`, { status: 'OPEN', note: 'Back again' })).statusCode, 409);
    assert.equal((await ehs.post(`/api/v1/safety/incidents/${id}/status`, { status: 'CLOSED', note: 'Walkway barrier installed' })).statusCode, 200);
    const d = (await ehs.get(`/api/v1/safety/incidents/${id}`)).json();
    assert.deepEqual(d.log.map((l: { action: string }) => l.action), ['INCIDENT_REPORTED', 'INCIDENT_INVESTIGATING', 'INCIDENT_CLOSED']);
    assert.equal((await siteAdmin.get(`/api/v1/safety/incidents/${id}`)).statusCode, 404, 'Chennai administrator does not see Detroit incidents');
    assert.equal((await host.get('/api/v1/safety/incidents')).statusCode, 403);
    assert.equal((await rival.get(`/api/v1/safety/incidents/${id}`)).statusCode, 404);
  });
});
