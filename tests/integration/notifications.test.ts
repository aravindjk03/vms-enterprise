/**
 * E-mail and SMS delivery, end to end: business changes queue messages in the same transaction, the outbox
 * worker delivers them to a local SMTP server and a local stand-in for Twilio's REST API, failures are
 * classified (not set up / permanent / temporary), and the forgotten-password flow works by e-mail.
 * Requires INTEGRATION_DATABASE_URL (see api.test.ts). Skipped when unset.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SMTPServer } from 'smtp-server';
import { ADMIN_URL, addUser, createTestEnv, type Session, type TestEnv } from './helpers.js';
import { OutboxWorker } from '../../apps/api/src/jobs/outbox-worker.js';
import { OUTBOX_HANDLERS } from '../../apps/api/src/jobs/handlers.js';

const T = '00000000-0000-0000-0000-000000000001';
const ORG = '00000000-0000-0000-0000-000000000010';
const DETROIT = '00000000-0000-0000-0000-000000000101';
const GATE = '00000000-0000-0000-0000-000000000201';
const HOST_MARY = '00000000-0000-0000-0000-000000000604';
const PW = 'Notify#Test2026!x';

interface Mail {
  to: string[];
  raw: string;
}

describe('Notifications and password reset (API + PostgreSQL + SMTP + SMS stand-in)', { skip: !ADMIN_URL && 'INTEGRATION_DATABASE_URL not set' }, () => {
  let env: TestEnv;
  let worker: OutboxWorker;
  let smtp: SMTPServer;
  let twilio: Server;
  const mails: Mail[] = [];
  const texts: Array<{ to: string; body: string; from: string }> = [];
  let twilioStatus = 201;
  let admin: Session;
  let reception: Session;
  let guard: Session;
  let host: Session;

  const deliver = async () => {
    // Twice: a message queued by a handler (technician) is delivered on the next pass.
    await worker.runOnce();
    await worker.runOnce();
  };
  const mailTo = (addr: string) => mails.filter(m => m.to.includes(addr));
  const status = async (kind: string) =>
    (await env.owner.query<{ status: string; channel: string }>(
      `SELECT n.status, c.code AS channel FROM notifications n JOIN notification_channels c USING (channel_id) WHERE kind = $1 ORDER BY n.created_at`,
      [kind]
    )).rows;

  before(async () => {
    smtp = new SMTPServer({
      authOptional: true,
      disabledCommands: ['STARTTLS'],
      onData(stream, session, cb) {
        let raw = '';
        stream.on('data', c => (raw += c));
        stream.on('end', () => {
          mails.push({ to: session.envelope.rcptTo.map(r => r.address), raw });
          cb();
        });
      },
      onRcptTo(address, _session, cb) {
        if (address.address.endsWith('@bounce.test')) return cb(Object.assign(new Error('No such user'), { responseCode: 550 }));
        cb();
      },
    });
    await new Promise<void>(r => smtp.listen(0, '127.0.0.1', r));
    twilio = createServer((req, res) => {
      let body = '';
      req.on('data', c => (body += c));
      req.on('end', () => {
        const form = new URLSearchParams(body);
        const auth = Buffer.from(String(req.headers.authorization ?? '').replace('Basic ', ''), 'base64').toString();
        if (auth !== 'ACtest:secret') {
          res.writeHead(401).end('{"message":"Authenticate"}');
          return;
        }
        if (twilioStatus !== 201) {
          res.writeHead(twilioStatus, { 'content-type': 'application/json' }).end(JSON.stringify({ message: 'stand-in error', code: 21211 }));
          return;
        }
        texts.push({ to: form.get('To')!, body: form.get('Body')!, from: form.get('From')! });
        res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({ sid: `SM${texts.length}` }));
      });
    });
    await new Promise<void>(r => twilio.listen(0, '127.0.0.1', r));

    Object.assign(process.env, {
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String((smtp.server.address() as AddressInfo).port),
      SMTP_SECURE: 'false',
      SMTP_FROM: 'VMS <no-reply@vms.test>',
      TWILIO_ACCOUNT_SID: 'ACtest',
      TWILIO_AUTH_TOKEN: 'secret',
      TWILIO_FROM: '+15550000000',
      TWILIO_API_BASE: `http://127.0.0.1:${(twilio.address() as AddressInfo).port}`,
      PUBLIC_BASE_URL: 'https://vms.example.test',
    });

    env = await createTestEnv();
    worker = new OutboxWorker(env.appDb, OUTBOX_HANDLERS, { baseBackoffMs: 0, maxBackoffMs: 0 });
    const add = (username: string, role: string) =>
      addUser(env.owner, { tenantId: T, orgId: ORG, tenantCode: 'GLOBAL-MFG', username, role, siteIds: [DETROIT], password: PW });
    await add('nt.admin', 'SUPER_ADMIN');
    await add('nt.reception', 'RECEPTIONIST');
    await add('nt.guard', 'SECURITY_GUARD');
    await env.owner.query('INSERT INTO user_site_access (user_id, site_id, tenant_id, is_default) VALUES ($1, $2, $3, true) ON CONFLICT DO NOTHING', [HOST_MARY, DETROIT, T]);
    const { setUserPassword } = await import('../../packages/database/scripts/bootstrap-user.js');
    await setUserPassword(env.owner, 'GLOBAL-MFG', 'host.mary', PW);
    [admin, reception, guard, host] = await Promise.all([
      env.login('GLOBAL-MFG', 'nt.admin', PW),
      env.login('GLOBAL-MFG', 'nt.reception', PW),
      env.login('GLOBAL-MFG', 'nt.guard', PW),
      env.login('GLOBAL-MFG', 'host.mary', PW),
    ]);
  });

  after(async () => {
    await env?.close();
    await new Promise<void>(r => smtp?.close(() => r()));
    await new Promise<void>(r => twilio?.close(() => r()));
  });

  it('tells the host, then the visitor (e-mail and SMS), then the host again when the visitor arrives', async () => {
    // The host also wants text messages.
    const prefs = await host.put('/api/v1/account/notifications', { phone: '+1 (313) 555-0142', notifyEmail: true, notifySms: true });
    assert.equal(prefs.statusCode, 200, prefs.body);
    assert.equal(prefs.json().phone, '+13135550142');
    assert.equal((await host.put('/api/v1/account/notifications', { phone: '555', notifyEmail: true, notifySms: true })).statusCode, 400);

    const start = new Date(Date.now() + 600_000);
    const visit = await reception.post('/api/v1/visitors', {
      siteId: DETROIT,
      hostUserId: HOST_MARY,
      firstName: 'Ada',
      lastName: 'Lovelace',
      companyName: 'Analytical Engines',
      email: 'ada@visitor.test',
      phone: '+44 20 7946 0958',
      scheduledStart: start,
      scheduledEnd: new Date(start.getTime() + 3_600_000),
    });
    assert.equal(visit.statusCode, 201, visit.body);
    const id = visit.json().id;
    assert.equal((await reception.post('/api/v1/visitors', { siteId: DETROIT, hostUserId: HOST_MARY, firstName: 'X', lastName: 'Y', phone: 'call me', scheduledStart: start, scheduledEnd: new Date(start.getTime() + 3_600_000) })).statusCode, 400);

    await deliver();
    const toHost = mailTo('mary.host@globalmfg.com');
    assert.equal(toHost.length, 1);
    assert.match(toHost[0].raw, /Visitor waiting for your approval: Ada Lovelace/);
    assert.ok(texts.some(t => t.to === '+13135550142' && /approve visitor Ada Lovelace/.test(t.body)));

    assert.equal((await host.post(`/api/v1/visitors/${id}/approve`, {})).statusCode, 200);
    await deliver();
    const toVisitor = mailTo('ada@visitor.test');
    assert.equal(toVisitor.length, 1);
    assert.match(toVisitor[0].raw, /Your visit is confirmed/);
    assert.ok(texts.some(t => t.to === '+442079460958' && /Visit confirmed/.test(t.body) && t.from === '+15550000000'));

    assert.equal((await guard.post(`/api/v1/visitors/${id}/check-in`, { gateId: GATE })).statusCode, 200);
    await deliver();
    assert.ok(mailTo('mary.host@globalmfg.com').some(m => /Your visitor has arrived: Ada Lovelace/.test(m.raw)));
    assert.ok(texts.some(t => t.to === '+13135550142' && /has arrived/.test(t.body)));
    assert.ok((await status('VISITOR_ARRIVED')).every(r => r.status === 'SENT'));
  });

  it('classifies failures: a refused address or number fails at once, a server error is retried', async () => {
    // Permanent: SMTP 550 and a Twilio 400.
    const bad = await admin.post('/api/v1/admin/notifications/test', { channel: 'EMAIL', to: 'nobody@bounce.test' });
    assert.equal(bad.statusCode, 202);
    twilioStatus = 400;
    await admin.post('/api/v1/admin/notifications/test', { channel: 'SMS', to: '+15551230000' });
    await deliver();
    const tests = await status('TEST');
    assert.deepEqual(tests.map(t => t.status), ['FAILED', 'FAILED']);

    // Temporary: Twilio 503 keeps the message waiting; it goes out once Twilio is back.
    twilioStatus = 503;
    const t = await admin.post('/api/v1/admin/notifications/test', { channel: 'SMS', to: '+15551230001' });
    await deliver();
    const pending = await env.owner.query('SELECT status FROM notifications WHERE notification_id = $1', [t.json().id]);
    assert.equal(pending.rows[0].status, 'PENDING');
    twilioStatus = 201;
    await env.owner.query(`UPDATE workflow_outbox_events SET next_attempt_at = now() WHERE payload->>'notificationId' = $1`, [t.json().id]);
    await deliver();
    const sent = await env.owner.query('SELECT status, attempts FROM notifications WHERE notification_id = $1', [t.json().id]);
    assert.equal(sent.rows[0].status, 'SENT');
    assert.ok(sent.rows[0].attempts >= 2, 'the failed attempts are counted');

    // Not set up: no SMTP server configured means "not set up", never a pretend success.
    const saved = process.env['SMTP_HOST'];
    delete process.env['SMTP_HOST'];
    const n = await admin.post('/api/v1/admin/notifications/test', { channel: 'EMAIL', to: 'someone@example.test' });
    await deliver();
    process.env['SMTP_HOST'] = saved;
    const row = await env.owner.query('SELECT status FROM notifications WHERE notification_id = $1', [n.json().id]);
    assert.equal(row.rows[0].status, 'NOT_CONFIGURED');
    // …and can be retried once it is.
    assert.equal((await admin.post(`/api/v1/admin/notifications/${n.json().id}/retry`, {})).statusCode, 200);
    await deliver();
    assert.equal((await env.owner.query('SELECT status FROM notifications WHERE notification_id = $1', [n.json().id])).rows[0].status, 'SENT');
  });

  it('shows the delivery log to administrators only', async () => {
    assert.equal((await guard.get('/api/v1/admin/notifications')).statusCode, 403);
    assert.equal((await guard.post('/api/v1/admin/notifications/test', { channel: 'EMAIL', to: 'x@example.test' })).statusCode, 403);
    const log = (await admin.get('/api/v1/admin/notifications?limit=100')).json();
    assert.equal(log.channels.email.configured, true);
    assert.equal(log.channels.sms.configured, true);
    assert.ok(log.items.length >= 8);
  });

  it('resets a forgotten password by e-mail, once, without revealing who has an account', async () => {
    const ask = (identifier: string, headers: Record<string, string> = {}) =>
      env.app.inject({ method: 'POST', url: '/api/v1/auth/password-reset', payload: { tenantCode: 'GLOBAL-MFG', identifier }, headers });
    const unknown = await ask('nobody.here');
    const known = await ask('MARY.HOST@globalmfg.com', { host: 'evil.example' });
    assert.equal(unknown.statusCode, 202);
    assert.equal(known.statusCode, 202);
    assert.equal(unknown.json().message, known.json().message);
    await deliver();
    const mail = mailTo('mary.host@globalmfg.com').find(m => /Choose a new VMS password/.test(m.raw));
    assert.ok(mail, 'reset e-mail sent');
    const unfolded = mail.raw.replace(/=\r?\n/g, '');
    // The link uses PUBLIC_BASE_URL, never the Host header the caller sent.
    const token = /https:\/\/vms\.example\.test\/#\/reset-password\/([A-Za-z0-9_-]{43})/.exec(unfolded)?.[1];
    assert.ok(token, 'link with token');
    assert.ok(!unfolded.includes('evil.example'));
    // The one-time link is not kept in the database once sent.
    const stored = await env.owner.query(`SELECT body FROM notifications WHERE kind = 'PASSWORD_RESET'`);
    assert.ok(stored.rows.every(r => !String(r.body).includes(token)));

    const confirm = (newPassword: string, t = token) => env.app.inject({ method: 'POST', url: '/api/v1/auth/password-reset/confirm', payload: { token: t, newPassword } });
    assert.equal((await confirm('short')).statusCode, 400);
    assert.equal((await confirm(PW)).json().error.code, 'PASSWORD_REUSED');
    const ok = await confirm('Brand-New#Password2026');
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal((await confirm('Another-New#Password2026')).json().error.code, 'RESET_LINK_INVALID');
    assert.equal((await confirm('Another-New#Password2026', 'A'.repeat(43))).statusCode, 400);

    // Old sessions are signed out; the new password works, the old one does not.
    assert.equal((await host.get('/api/v1/auth/me')).statusCode, 401);
    assert.equal((await env.login('GLOBAL-MFG', 'host.mary', PW)).status, 401);
    assert.equal((await env.login('GLOBAL-MFG', 'host.mary', 'Brand-New#Password2026')).status, 200);
    // At most 3 reset e-mails per account per quarter hour; the answer stays the same.
    for (let i = 0; i < 4; i++) assert.equal((await ask('host.mary')).statusCode, 202);
    await deliver();
    const resets = mailTo('mary.host@globalmfg.com').filter(m => /Choose a new VMS password/.test(m.raw));
    assert.equal(resets.length, 3);
  });
});
