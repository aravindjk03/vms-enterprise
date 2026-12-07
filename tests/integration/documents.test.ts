/**
 * Document repository and type-or-pick lookups, end to end against PostgreSQL: encrypted storage,
 * file-type checks, sensitive documents, versions, verification, links, tenant isolation, tamper
 * detection, and the permission on each suggestion list.
 * Requires INTEGRATION_DATABASE_URL. Skipped when unset.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_URL, addUser, createTestEnv, type Session, type TestEnv } from './helpers.js';

const T = '00000000-0000-0000-0000-000000000001';
const ORG = '00000000-0000-0000-0000-000000000010';
const DETROIT = '00000000-0000-0000-0000-000000000101';
const RIVAL_T = '00000000-0000-0000-0000-0000000000d2';
const PW = 'Documents#Test2026!x';
const INSURANCE = '00000000-0000-0000-0000-000000000484';
const GOVT_ID = '00000000-0000-0000-0000-000000000481';

const pdf = (text: string) => Buffer.from(`%PDF-1.4\n% ${text}\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n`).toString('base64');
const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4b00000000049454e44ae426082', 'hex').toString('base64');

describe('Documents and lookups (API + PostgreSQL)', { skip: !ADMIN_URL && 'INTEGRATION_DATABASE_URL not set' }, () => {
  let env: TestEnv;
  let admin: Session;
  let guard: Session;
  let legalUser: Session;
  let rival: Session;
  let docId: string;
  let vehicleId: string;

  before(async () => {
    env = await createTestEnv();
    const add = (username: string, role: string) => addUser(env.owner, { tenantId: T, orgId: ORG, tenantCode: 'GLOBAL-MFG', username, role, siteIds: [DETROIT], password: PW });
    await add('dc.admin', 'SUPER_ADMIN');
    await add('dc.guard', 'SECURITY_GUARD');
    await add('dc.legaluser', 'LEGAL_USER');
    await env.owner.query(`
      INSERT INTO tenants (tenant_id, code, name) VALUES ('${RIVAL_T}', 'RIVAL-DOC', 'Rival Docs');
      INSERT INTO organizations (organization_id, tenant_id, code, name) VALUES ('00000000-0000-0000-0000-0000000000d3', '${RIVAL_T}', 'RIVAL', 'Rival');`);
    await addUser(env.owner, { tenantId: RIVAL_T, orgId: '00000000-0000-0000-0000-0000000000d3', tenantCode: 'RIVAL-DOC', username: 'rival.doc', role: 'SUPER_ADMIN', password: PW });
    vehicleId = (await env.owner.query<{ vehicle_id: string }>(`INSERT INTO vehicles (tenant_id, registration_plate, make, model) VALUES ($1, 'MI-DOC-7781', 'Volvo', 'FH') RETURNING vehicle_id`, [T])).rows[0].vehicle_id;
    [admin, guard, legalUser, rival] = await Promise.all([
      env.login('GLOBAL-MFG', 'dc.admin', PW),
      env.login('GLOBAL-MFG', 'dc.guard', PW),
      env.login('GLOBAL-MFG', 'dc.legaluser', PW),
      env.login('RIVAL-DOC', 'rival.doc', PW),
    ]);
  });
  after(async () => {
    await env?.close();
  });

  it('uploads an encrypted PDF linked to a vehicle; checks the real file type and size', async () => {
    const fake = await admin.post('/api/v1/documents', { typeId: INSURANCE, title: 'Fake', fileName: 'x.pdf', contentBase64: Buffer.from('<html><script>alert(1)</script></html>').toString('base64') });
    assert.equal(fake.statusCode, 415);
    const badLink = await admin.post('/api/v1/documents', {
      typeId: INSURANCE, title: 'Bad link', fileName: 'x.pdf', contentBase64: pdf('a'), links: [{ entityType: 'VEHICLE', entityId: '00000000-0000-0000-0000-00000000dead' }],
    });
    assert.equal(badLink.statusCode, 400);
    const big = await admin.post('/api/v1/documents', { typeId: INSURANCE, title: 'Big', fileName: 'x.pdf', contentBase64: Buffer.alloc(11 * 1024 * 1024, 65).toString('base64') });
    assert.ok([400, 413].includes(big.statusCode), `big file refused (${big.statusCode})`);
    assert.equal((await guard.post('/api/v1/documents', { typeId: INSURANCE, title: 'Guard', fileName: 'x.pdf', contentBase64: pdf('g') })).statusCode, 403);

    const res = await admin.post('/api/v1/documents', {
      typeId: INSURANCE, title: 'Truck insurance', fileName: '../../etc/passwd<script>.pdf', contentBase64: pdf('insurance'), validUntil: '2027-03-31',
      links: [{ entityType: 'VEHICLE', entityId: vehicleId, relationship: 'INSURANCE' }],
    });
    assert.equal(res.statusCode, 201, res.body);
    docId = res.json().id;
    assert.equal(res.json().fileName, '.._.._etc_passwdscript.pdf');
    const blob = await env.owner.query<{ ciphertext: Buffer }>('SELECT b.ciphertext FROM document_blobs b JOIN documents d ON d.file_storage_key = b.storage_key WHERE d.id = $1', [docId]);
    assert.ok(!blob.rows[0].ciphertext.includes(Buffer.from('%PDF')), 'stored encrypted');
    assert.ok(!blob.rows[0].ciphertext.includes(Buffer.from('insurance')));
  });

  it('downloads the original bytes with safe headers, and audits the download', async () => {
    const file = await admin.get(`/api/v1/documents/${docId}/file`);
    assert.equal(file.statusCode, 200);
    assert.equal(file.headers['content-type'], 'application/pdf');
    assert.match(String(file.headers['content-disposition']), /^attachment; filename="/);
    assert.equal(file.headers['x-content-type-options'], 'nosniff');
    assert.equal(file.headers['cache-control'], 'no-store');
    assert.equal(file.rawPayload.toString('base64'), pdf('insurance'));
    const audit = await env.owner.query(`SELECT 1 FROM audit_logs WHERE action = 'DOCUMENT_DOWNLOADED' AND entity_id = $1`, [docId]);
    assert.equal(audit.rowCount, 1);
    // Readers without upload rights can still read standard documents.
    assert.equal((await legalUser.get(`/api/v1/documents/${docId}/file`)).statusCode, 200);
  });

  it('keeps versions, records verification, and finds documents by what they are attached to', async () => {
    const v2 = await admin.post(`/api/v1/documents/${docId}/versions`, { fileName: 'renewed.png', contentBase64: png });
    assert.equal(v2.statusCode, 201, v2.body);
    const detail = (await admin.get(`/api/v1/documents/${docId}`)).json();
    assert.equal(detail.version, 2);
    assert.equal(detail.mimeType, 'image/png');
    assert.equal(detail.versions.length, 2);
    assert.equal((await admin.get(`/api/v1/documents/${docId}/file?version=1`)).rawPayload.toString('base64'), pdf('insurance'));
    assert.equal((await admin.post(`/api/v1/documents/${docId}/verify`, { status: 'REJECTED' })).statusCode, 400, 'a rejection needs a reason');
    assert.equal((await legalUser.post(`/api/v1/documents/${docId}/verify`, { status: 'VERIFIED' })).statusCode, 403);
    assert.equal((await admin.post(`/api/v1/documents/${docId}/verify`, { status: 'VERIFIED', notes: 'Checked with insurer' })).statusCode, 200);
    const byVehicle = (await admin.get(`/api/v1/documents?entityType=VEHICLE&entityId=${vehicleId}`)).json();
    assert.equal(byVehicle.total, 1);
    assert.equal(byVehicle.items[0].verification, 'VERIFIED');
    // The database refuses to rewrite history even if the API had a bug.
    await assert.rejects(env.appDb.query('DELETE FROM document_versions'), /permission denied/);
  });

  it('hides sensitive documents from roles without sensitive access', async () => {
    const id = (await admin.post('/api/v1/documents', { typeId: GOVT_ID, title: 'Passport scan', fileName: 'passport.png', contentBase64: png })).json().id;
    assert.ok(id);
    assert.equal((await legalUser.get(`/api/v1/documents/${id}`)).statusCode, 404);
    assert.equal((await legalUser.get(`/api/v1/documents/${id}/file`)).statusCode, 404);
    const list = (await legalUser.get('/api/v1/documents')).json();
    assert.ok(!list.items.some((d: { id: string }) => d.id === id));
    const types = (await legalUser.get('/api/v1/document-types')).json().items;
    assert.ok(!types.some((t: { id: string }) => t.id === GOVT_ID));
  });

  it('isolates tenants and detects a stored file moved to another record', async () => {
    assert.equal((await rival.get(`/api/v1/documents/${docId}`)).statusCode, 404);
    assert.equal((await rival.get(`/api/v1/documents/${docId}/file`)).statusCode, 404);
    assert.equal((await rival.get('/api/v1/documents')).json().total, 0);
    // Point the current version at another document's encrypted file: decryption must fail, not serve it.
    const other = (await admin.post('/api/v1/documents', { typeId: INSURANCE, title: 'Other', fileName: 'o.pdf', contentBase64: pdf('other secret') })).json().id;
    await env.owner.query(
      `UPDATE document_blobs SET ciphertext = (SELECT b.ciphertext FROM document_blobs b JOIN documents d ON d.file_storage_key = b.storage_key WHERE d.id = $1)
        WHERE storage_key = (SELECT file_storage_key FROM documents WHERE id = $2)`,
      [other, docId]
    );  // the database owner can still tamper; the API must notice
    const tampered = await admin.get(`/api/v1/documents/${docId}/file`);
    assert.equal(tampered.statusCode, 500);
    assert.ok(!tampered.body.includes('other secret'));
  });

  it('archives with a reason and never erases', async () => {
    assert.equal((await admin.post(`/api/v1/documents/${docId}/archive`, { reason: 'x' })).statusCode, 400);
    assert.equal((await admin.post(`/api/v1/documents/${docId}/archive`, { reason: 'Policy replaced' })).statusCode, 200);
    assert.equal((await admin.post(`/api/v1/documents/${docId}/versions`, { fileName: 'a.pdf', contentBase64: pdf('z') })).statusCode, 409);
    const archived = (await admin.get('/api/v1/documents?status=ARCHIVED')).json();
    assert.ok(archived.items.some((d: { id: string }) => d.id === docId));
  });

  it('suggestion lists match typed text literally and respect permissions', async () => {
    const v = (await admin.get('/api/v1/lookups/vehicle-records?q=doc-77')).json().items;
    assert.deepEqual(v.map((i: { value: string }) => i.value), ['MI-DOC-7781']);
    assert.equal(v[0].id, vehicleId);
    assert.equal((await admin.get('/api/v1/lookups/vehicle-records?q=%25')).json().items.length, 0, '% is not a wildcard');
    assert.equal((await admin.get('/api/v1/lookups/sites?q=')).statusCode, 200);
    assert.equal((await admin.get('/api/v1/lookups/nope')).statusCode, 404);
    assert.equal((await legalUser.get('/api/v1/lookups/suppliers')).statusCode, 403);
    assert.equal((await rival.get('/api/v1/lookups/vehicle-records?q=doc')).json().items.length, 0, 'other tenants see nothing');
    for (const kind of ['suppliers', 'po-numbers', 'vehicles', 'drivers', 'hosts', 'visitor-companies', 'persons', 'visits', 'companies', 'workers', 'customers', 'customer-visits', 'material-entries', 'service-requests', 'gates']) {
      const r = await admin.get(`/api/v1/lookups/${kind}?q=a`);
      assert.equal(r.statusCode, 200, `${kind}: ${r.body}`);
    }
  });
});
