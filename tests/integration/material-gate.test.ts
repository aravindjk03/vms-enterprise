/**
 * Material gate entry, end to end on PostgreSQL: PO / invoice checks, the administrator's checklist (gate
 * staff answer it, never change it), APPROVED / WAITLIST / REJECTED decisions, the stamped PDF and the
 * tamper evidence (append-only rows, hash chain, signature, public verification by code and by file).
 * Requires INTEGRATION_DATABASE_URL (see api.test.ts). Skipped when unset.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { ADMIN_URL, addUser, createTestEnv, type Session, type TestEnv } from './helpers.js';

const T = '00000000-0000-0000-0000-000000000001';
const ORG = '00000000-0000-0000-0000-000000000010';
const DETROIT = '00000000-0000-0000-0000-000000000101';
const DOCK = '00000000-0000-0000-0000-000000000202';
const PW = 'MaterialGate#Test2026!';
const PO = 'PO-IT-0001';

interface Setup {
  checklist: { id: string; version: number; items: Array<{ id: string; text: string; required: boolean }>; changedBy: string };
  can: { configure: boolean; enter: boolean };
}

describe('Material gate entry (API + PostgreSQL)', { skip: !ADMIN_URL && 'INTEGRATION_DATABASE_URL not set' }, () => {
  let env: TestEnv;
  let admin: Session;
  let guard: Session;
  let reception: Session;
  let setup: Setup;
  let allYes: Record<string, string>;
  let approvedId: string;
  let approvedCode: string;
  let waitId: string;

  const entry = (over: Record<string, unknown> = {}) => ({
    siteId: DETROIT,
    gateId: DOCK,
    direction: 'INWARD',
    supplierName: 'Steel Dynamics Inc.',
    poNumber: PO,
    invoiceNumber: `INV-${Math.random().toString(36).slice(2, 8)}`,
    invoiceAmount: 1000,
    vehicleRegistration: 'MI-4821-TR',
    itemsDescription: '20 coils cold-rolled steel',
    checklistId: setup.checklist.id,
    answers: allYes,
    decision: 'APPROVED',
    ...over,
  });

  before(async () => {
    process.env['MATERIAL_SIGNING_SECRET'] ??= 'integration-material-signing-secret-0123456789';
    env = await createTestEnv();
    const { owner } = env;
    const add = (username: string, role: string) =>
      addUser(owner, { tenantId: T, orgId: ORG, tenantCode: 'GLOBAL-MFG', username, role, siteIds: [DETROIT], password: PW });
    await add('mg.admin', 'SUPER_ADMIN');
    await add('mg.guard', 'SECURITY_GUARD');
    await add('mg.reception', 'RECEPTIONIST');
    const sup = await owner.query<{ org_id: string }>(
      `INSERT INTO external_organizations (tenant_id, code, legal_name, trade_name) VALUES ($1, 'STEELDYN', 'Steel Dynamics Inc.', 'Steel Dynamics') RETURNING org_id`,
      [T]
    );
    await owner.query(`INSERT INTO purchase_orders (tenant_id, po_number, supplier_org_id, issue_date, total_amount) VALUES ($1, $2, $3, CURRENT_DATE, 5000)`, [T, PO, sup.rows[0].org_id]);
    [admin, guard, reception] = await Promise.all([
      env.login('GLOBAL-MFG', 'mg.admin', PW),
      env.login('GLOBAL-MFG', 'mg.guard', PW),
      env.login('GLOBAL-MFG', 'mg.reception', PW),
    ]);
    const res = await guard.get(`/api/v1/material/setup?siteId=${DETROIT}`);
    assert.equal(res.statusCode, 200, res.body);
    setup = res.json();
    allYes = Object.fromEntries(setup.checklist.items.map(i => [i.id, 'YES']));
  });

  after(async () => {
    await env?.close();
  });

  it('starts with the built-in checklist, which the guard can answer but not change', async () => {
    assert.equal(setup.checklist.version, 1);
    assert.match(setup.checklist.changedBy, /System/);
    assert.equal(setup.can.enter, true);
    assert.equal(setup.can.configure, false);
    const items = [...setup.checklist.items, { id: 'extra', text: 'Guard-added line', required: false }];
    assert.equal((await guard.post('/api/v1/material/checklist', { siteId: DETROIT, items })).statusCode, 403);
    // Reception does not work the material gate.
    assert.equal((await reception.post('/api/v1/material/entries', entry())).statusCode, 403);
  });

  it('checks the PO and invoice, and approves only a clean truck', async () => {
    const check = (await guard.get(`/api/v1/material/check-papers?direction=INWARD&supplierName=Steel%20Dynamics&poNumber=${PO}&invoiceNumber=INV-X&invoiceAmount=9000`)).json();
    assert.ok(check.problems.some((p: string) => /more than is left/.test(p)), JSON.stringify(check));
    assert.equal((await guard.post('/api/v1/material/entries', entry({ invoiceAmount: 9000 }))).statusCode, 422);

    const ok = await guard.post('/api/v1/material/entries', entry({ invoiceNumber: 'INV-0001' }));
    assert.equal(ok.statusCode, 201, ok.body);
    approvedId = ok.json().id;
    approvedCode = ok.json().verificationCode;
    assert.equal(ok.json().decision, 'APPROVED');
    assert.equal(ok.json().decidedByName, 'mg.guard');

    // The same invoice cannot be let in twice.
    assert.equal((await guard.post('/api/v1/material/entries', entry({ invoiceNumber: 'INV-0001' }))).statusCode, 422);
    // A required checklist line answered No blocks approval; a reason is needed for anything else.
    const sealNo = { ...allYes, [setup.checklist.items[0].id]: 'NO' };
    assert.equal((await guard.post('/api/v1/material/entries', entry({ answers: sealNo }))).statusCode, 422);
    assert.equal((await guard.post('/api/v1/material/entries', entry({ answers: sealNo, decision: 'WAITLIST' }))).statusCode, 400);
  });

  it('holds a truck on the waitlist and decides it once, by a new record', async () => {
    const sealNo = { ...allYes, [setup.checklist.items[0].id]: 'NO' };
    const w = await guard.post('/api/v1/material/entries', entry({ answers: sealNo, decision: 'WAITLIST', reason: 'Challan missing' }));
    assert.equal(w.statusCode, 201, w.body);
    waitId = w.json().id;
    const waiting = (await guard.get(`/api/v1/material/entries?view=waitlist&siteId=${DETROIT}`)).json();
    assert.ok(waiting.items.some((e: { id: string }) => e.id === waitId));

    assert.equal((await guard.post(`/api/v1/material/entries/${waitId}/decide`, { decision: 'APPROVED' })).statusCode, 422);
    const d = await guard.post(`/api/v1/material/entries/${waitId}/decide`, { decision: 'APPROVED', answers: { [setup.checklist.items[0].id]: 'YES' } });
    assert.equal(d.statusCode, 201, d.body);
    assert.equal(d.json().supersedes, waitId);
    assert.equal((await guard.post(`/api/v1/material/entries/${waitId}/decide`, { decision: 'REJECTED', reason: 'Again' })).statusCode, 409);
    const after = (await guard.get(`/api/v1/material/entries?view=waitlist&siteId=${DETROIT}`)).json();
    assert.ok(!after.items.some((e: { id: string }) => e.id === waitId));
  });

  it('makes the guard re-answer when the administrator changes the checklist', async () => {
    const items = [...setup.checklist.items, { id: 'weigh', text: 'Weighbridge slip attached', required: true }];
    const res = await admin.post('/api/v1/material/checklist', { siteId: DETROIT, items, changeNote: 'Add weighbridge' });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().version, 1); // the site's own first version, over the organization's
    const stale = await guard.post('/api/v1/material/entries', entry());
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.json().error.code, 'CHECKLIST_CHANGED');
  });

  it('issues a stamped, signed copy that can be checked by anyone, and detects tampering', async () => {
    const detail = (await guard.get(`/api/v1/material/entries/${approvedId}`)).json();
    assert.deepEqual(detail.integrity, { hashOk: true, signature: 'valid', linkOk: true });

    const pdf = await guard.get(`/api/v1/material/entries/${approvedId}/document`);
    assert.equal(pdf.statusCode, 200);
    assert.equal(pdf.headers['content-type'], 'application/pdf');
    const bytes = pdf.rawPayload;
    assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
    const sha = createHash('sha256').update(bytes).digest('hex');
    assert.equal(sha, detail.documentSha256);

    const pub = await env.app.inject({ method: 'GET', url: `/api/v1/public/material/verify/${approvedCode}` });
    assert.equal(pub.statusCode, 200);
    assert.equal(pub.json().genuine, true);
    assert.equal(pub.json().decision, 'APPROVED');
    assert.equal((await env.app.inject({ method: 'GET', url: `/api/v1/public/material/document/${sha}` })).json().matches, true);
    const altered = Buffer.from(bytes);
    altered[altered.length - 40] ^= 1;
    const altSha = createHash('sha256').update(altered).digest('hex');
    assert.equal((await env.app.inject({ method: 'GET', url: `/api/v1/public/material/document/${altSha}` })).json().matches, false);

    // The application's database role cannot change or delete a decision.
    const client = await env.appDb.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [T]);
      await assert.rejects(client.query(`UPDATE material_gate_entries SET decision = 'APPROVED' WHERE entry_id = $1`, [waitId]));
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }

    // Even the database owner editing a row behind the application's back is caught.
    let chain = (await admin.get('/api/v1/material/chain/verify')).json();
    assert.equal(chain.intact, true, JSON.stringify(chain));
    await env.owner.query(`ALTER TABLE material_gate_entries DISABLE TRIGGER USER`);
    await env.owner.query(`UPDATE material_gate_entries SET supplier_name = 'Someone Else' WHERE entry_id = $1`, [approvedId]);
    await env.owner.query(`ALTER TABLE material_gate_entries ENABLE TRIGGER USER`);
    chain = (await admin.get('/api/v1/material/chain/verify')).json();
    assert.equal(chain.intact, false);
    const tampered = (await guard.get(`/api/v1/material/entries/${approvedId}`)).json();
    assert.equal(tampered.integrity.hashOk, false);
    assert.equal((await env.app.inject({ method: 'GET', url: `/api/v1/public/material/verify/${approvedCode}` })).json().genuine, false);
  });
});
