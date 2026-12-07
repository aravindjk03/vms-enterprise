/**
 * Gate barrier relay, end to end: a stand-in barrier controller checks every command's HMAC signature
 * and timestamp; manual opens, automatic opens after a granted check-in (pg_notify after commit),
 * de-duplication across instances, failures, time-outs, and who may configure or open what.
 * Requires INTEGRATION_DATABASE_URL. Skipped when unset.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ADMIN_URL, addUser, createTestEnv, type Session, type TestEnv } from './helpers.js';
import { GateRelay } from '../../apps/api/src/gates/relay.js';

const T = '00000000-0000-0000-0000-000000000001';
const ORG = '00000000-0000-0000-0000-000000000010';
const DETROIT = '00000000-0000-0000-0000-000000000101';
const DETROIT_GATE = '00000000-0000-0000-0000-000000000201';
const CHENNAI_GATE = '00000000-0000-0000-0000-000000000203';
const PW = 'GateRelay#Test2026!x';

interface Received {
  body: Record<string, unknown>;
  signatureOk: boolean;
  fresh: boolean;
  idempotencyKey: string;
}

describe('Gate barrier relay (API + PostgreSQL + stand-in controller)', { skip: !ADMIN_URL && 'INTEGRATION_DATABASE_URL not set' }, () => {
  let env: TestEnv;
  let admin: Session;
  let guard: Session;
  let controller: Server;
  let url = '';
  let secret = '';
  let deviceId = '';
  const received: Received[] = [];
  let mode: 'ok' | 'error' | 'slow' = 'ok';

  const waitFor = async (pred: () => boolean, ms = 3000) => {
    const end = Date.now() + ms;
    while (!pred() && Date.now() < end) await new Promise(r => setTimeout(r, 50));
    return pred();
  };

  before(async () => {
    controller = createServer((req, res) => {
      let raw = '';
      req.on('data', c => (raw += c));
      req.on('end', () => {
        const ts = String(req.headers['x-vms-timestamp'] ?? '');
        const sig = Buffer.from(String(req.headers['x-vms-signature'] ?? ''));
        const expected = Buffer.from(`v1=${createHmac('sha256', secret).update(`${ts}.${raw}`).digest('hex')}`);
        received.push({
          body: JSON.parse(raw),
          signatureOk: sig.length === expected.length && timingSafeEqual(sig, expected),
          fresh: Math.abs(Date.now() / 1000 - Number(ts)) <= 30,
          idempotencyKey: String(req.headers['idempotency-key'] ?? ''),
        });
        if (mode === 'slow') return void setTimeout(() => res.writeHead(200).end('{}'), 3000);
        res.writeHead(mode === 'error' ? 500 : 200, { 'content-type': 'application/json' }).end('{}');
      });
    });
    await new Promise<void>(r => controller.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(controller.address() as AddressInfo).port}/barrier`;
    env = await createTestEnv();
    await addUser(env.owner, { tenantId: T, orgId: ORG, tenantCode: 'GLOBAL-MFG', username: 'gr.admin', role: 'SUPER_ADMIN', siteIds: [DETROIT], password: PW });
    await addUser(env.owner, { tenantId: T, orgId: ORG, tenantCode: 'GLOBAL-MFG', username: 'gr.guard', role: 'SECURITY_GUARD', siteIds: [DETROIT], password: PW });
    [admin, guard] = await Promise.all([env.login('GLOBAL-MFG', 'gr.admin', PW), env.login('GLOBAL-MFG', 'gr.guard', PW)]);
  });
  after(async () => {
    await env?.close();
    controller?.closeAllConnections();
    controller?.close();
  });

  it('only administrators add controllers; addresses are checked; the secret is shown once and stored encrypted', async () => {
    const body = { gateId: DETROIT_GATE, deviceCode: 'DET-G1-BARRIER', name: 'Gate 1 boom', endpointUrl: url, timeoutMs: 1000 };
    assert.equal((await guard.post('/api/v1/gate-devices', body)).statusCode, 403);
    assert.equal((await admin.post('/api/v1/gate-devices', { ...body, endpointUrl: 'ftp://10.0.0.5/x' })).statusCode, 400);
    assert.equal((await admin.post('/api/v1/gate-devices', { ...body, endpointUrl: 'http://user:pw@10.0.0.5/x' })).statusCode, 400);
    assert.equal((await admin.post('/api/v1/gate-devices', { ...body, endpointUrl: 'http://169.254.169.254/latest/meta-data' })).statusCode, 400, 'cloud metadata is never a controller');
    const res = await admin.post('/api/v1/gate-devices', body);
    assert.equal(res.statusCode, 201, res.body);
    secret = res.json().secret;
    deviceId = res.json().id;
    assert.ok(secret.length >= 40);
    assert.equal((await admin.post('/api/v1/gate-devices', { ...body, deviceCode: 'OTHER' })).statusCode, 409, 'one controller per gate');
    const stored = await env.owner.query('SELECT secret_encrypted FROM gate_devices WHERE device_id = $1', [deviceId]);
    assert.ok(!String(stored.rows[0].secret_encrypted).includes(secret));
    const list = await guard.get('/api/v1/gate-barriers');
    assert.ok(!list.body.includes(secret));
    const g = list.json().items.find((i: { id: string }) => i.id === DETROIT_GATE);
    assert.equal(g.deviceCode, 'DET-G1-BARRIER');
    assert.equal(g.endpointUrl, undefined, 'guards do not see controller addresses');
    assert.ok(!list.json().items.some((i: { id: string }) => i.id === CHENNAI_GATE), 'only the guard’s own site');
  });

  it('a test PING and a manual open reach the controller signed, fresh and idempotent', async () => {
    const ping = await admin.post(`/api/v1/gate-devices/${deviceId}/test`);
    assert.equal(ping.json().status, 'DONE', ping.body);
    assert.equal(received.at(-1)!.body['action'], 'PING');
    assert.equal((await guard.post(`/api/v1/gates/${DETROIT_GATE}/open`, { reason: 'x' })).statusCode, 400, 'a reason is required');
    const open = await guard.post(`/api/v1/gates/${DETROIT_GATE}/open`, { direction: 'ENTRY', reason: 'Fire brigade arriving' });
    assert.equal(open.statusCode, 200, open.body);
    const last = received.at(-1)!;
    assert.ok(last.signatureOk, 'signature verifies with the device secret');
    assert.ok(last.fresh);
    assert.equal(last.body['action'], 'OPEN');
    assert.equal(last.body['trigger'], 'MANUAL');
    assert.equal(last.idempotencyKey, last.body['commandId']);
    assert.ok(Date.parse(String(last.body['expiresAt'])) - Date.parse(String(last.body['issuedAt'])) <= 15_000);
    const ev = await env.owner.query(`SELECT result, reason FROM gate_events WHERE event_type = 'MANUAL_OPEN' ORDER BY event_timestamp DESC LIMIT 1`);
    assert.deepEqual(ev.rows[0], { result: 'OVERRIDE', reason: 'Fire brigade arriving' });
    const audit = await env.owner.query(`SELECT 1 FROM audit_logs WHERE action = 'GATE_OPENED_MANUALLY'`);
    assert.equal(audit.rowCount, 1);
    assert.equal((await guard.post(`/api/v1/gates/${CHENNAI_GATE}/open`, { reason: 'Not my site' })).statusCode, 404);
  });

  it('reports controller errors and time-outs instead of pretending the barrier opened', async () => {
    mode = 'error';
    const err = await guard.post(`/api/v1/gates/${DETROIT_GATE}/open`, { reason: 'Controller broken' });
    assert.equal(err.statusCode, 502);
    mode = 'slow';
    const slow = await guard.post(`/api/v1/gates/${DETROIT_GATE}/open`, { reason: 'Controller slow' });
    assert.equal(slow.statusCode, 502);
    assert.match(slow.json().error.message, /did not answer in time/);
    mode = 'ok';
    const cmds = (await guard.get(`/api/v1/gates/${DETROIT_GATE}/commands`)).json().items;
    assert.deepEqual(cmds.slice(0, 2).map((c: { status: string }) => c.status), ['FAILED', 'FAILED']);
    const gates = (await admin.get('/api/v1/gate-barriers')).json().items;
    assert.equal(gates.find((g: { id: string }) => g.id === DETROIT_GATE).lastStatus, 'FAILED');
  });

  it('opens automatically after a granted entry (after commit), once, and never for old events', async () => {
    const put = await admin.put(`/api/v1/gate-devices/${deviceId}`, { gateId: DETROIT_GATE, deviceCode: 'DET-G1-BARRIER', endpointUrl: url, timeoutMs: 1000, autoOpenOnEntry: true });
    assert.equal(put.statusCode, 200, put.body);
    const relayA = env.app.gateRelay;
    const relayB = new GateRelay(env.appDb, env.app.gateRelay.config);
    await relayA.listen();
    await relayB.listen();
    try {
      const before = received.length;
      // A denied event never opens anything.
      await env.owner.query(
        `INSERT INTO gate_events (tenant_id, site_id, gate_id, source_domain, source_transaction_id, event_type, result, actor_id) VALUES ($1, $2, $3, 'VISITOR', 'V-1', 'ENTRY', 'DENIED', 'x')`,
        [T, DETROIT, DETROIT_GATE]
      );
      const { rows } = await env.owner.query<{ event_id: string }>(
        `INSERT INTO gate_events (tenant_id, site_id, gate_id, source_domain, source_transaction_id, event_type, result, actor_id) VALUES ($1, $2, $3, 'VISITOR', 'V-2', 'ENTRY', 'GRANTED', 'x') RETURNING event_id`,
        [T, DETROIT, DETROIT_GATE]
      );
      assert.ok(await waitFor(() => received.length > before), 'barrier command sent');
      await new Promise(r => setTimeout(r, 400));
      const auto = received.slice(before);
      assert.equal(auto.length, 1, 'two listening instances, one command');
      assert.equal(auto[0].body['trigger'], 'AUTOMATIC');
      assert.ok(auto[0].signatureOk);
      assert.equal(await relayB.onGranted(T, rows[0].event_id), null, 'already handled');
      // Exits do not open (only entry is automatic here), and old events are ignored.
      await env.owner.query(
        `INSERT INTO gate_events (tenant_id, site_id, gate_id, source_domain, source_transaction_id, event_type, result, actor_id) VALUES ($1, $2, $3, 'VISITOR', 'V-3', 'EXIT', 'GRANTED', 'x')`,
        [T, DETROIT, DETROIT_GATE]
      );
      const old = await env.owner.query<{ event_id: string }>(
        `INSERT INTO gate_events (tenant_id, site_id, gate_id, source_domain, source_transaction_id, event_type, result, actor_id, event_timestamp)
         VALUES ($1, $2, $3, 'VISITOR', 'V-4', 'ENTRY', 'GRANTED', 'x', now() - interval '5 minutes') RETURNING event_id`,
        [T, DETROIT, DETROIT_GATE]
      );
      await new Promise(r => setTimeout(r, 500));
      assert.equal(received.length, before + 1);
      assert.equal(await relayA.onGranted(T, old.rows[0].event_id), null);
    } finally {
      await relayB.stop();
    }
  });

  it('a burst of granted events (bulk import, shift change) does not take every database connection', async () => {
    await env.app.gateRelay.listen();
    const pool = env.appDb as unknown as { waitingCount: number; totalCount: number };
    // 3,000 granted events in one statement: 3,000 notifications at once. They are old, so none opens a barrier.
    await env.owner.query(
      `INSERT INTO gate_events (tenant_id, site_id, gate_id, source_domain, source_transaction_id, event_type, result, actor_id, event_timestamp)
       SELECT $1, $2, $3, 'VISITOR', 'BULK-' || g, 'ENTRY', 'GRANTED', 'x', now() - interval '1 hour' FROM generate_series(1, 3000) g`,
      [T, DETROIT, DETROIT_GATE]
    );
    let worstWaiting = 0;
    const end = Date.now() + 1500;
    const started = Date.now();
    const me = admin.get('/api/v1/auth/me');
    while (Date.now() < end) {
      worstWaiting = Math.max(worstWaiting, pool.waitingCount);
      await new Promise(r => setTimeout(r, 10));
    }
    assert.equal((await me).statusCode, 200);
    assert.ok(Date.now() - started < 5000);
    assert.ok(worstWaiting < 20, `requests waiting for a database connection: ${worstWaiting}`);
  });

  it('rotating the secret takes effect at once; deactivated controllers are not used', async () => {
    const rotated = await admin.put(`/api/v1/gate-devices/${deviceId}`, { gateId: DETROIT_GATE, deviceCode: 'DET-G1-BARRIER', endpointUrl: url, rotateSecret: true });
    const oldSecret = secret;
    secret = rotated.json().secret;
    assert.notEqual(secret, oldSecret);
    await admin.post(`/api/v1/gate-devices/${deviceId}/test`);
    assert.ok(received.at(-1)!.signatureOk);
    assert.equal((await admin.post(`/api/v1/gate-devices/${deviceId}/deactivate`)).statusCode, 200);
    assert.equal((await guard.post(`/api/v1/gates/${DETROIT_GATE}/open`, { reason: 'No controller now' })).statusCode, 409);
  });
});
