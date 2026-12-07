/**
 * Passkeys (WebAuthn) and single sign-on (OpenID Connect), end to end against PostgreSQL.
 *   - Passkeys: a small software authenticator (P-256 key, "none" attestation) registers and signs in;
 *     replayed responses, wrong origins and counters that go backwards are refused.
 *   - SSO: a local stand-in identity provider (discovery, authorize, token, JWKS; RS256 ID tokens signed
 *     with jose) drives the full authorization-code + PKCE flow, including the refusals.
 * Requires INTEGRATION_DATABASE_URL. Skipped when unset.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign as edSign, type KeyObject } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { encodeCBOR, type CBORType } from '@levischuck/tiny-cbor';
import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';
import { ADMIN_URL, addUser, createTestEnv, type Session, type TestEnv } from './helpers.js';

const T = '00000000-0000-0000-0000-000000000001';
const ORG = '00000000-0000-0000-0000-000000000010';
const DETROIT = '00000000-0000-0000-0000-000000000101';
const PW = 'SignIn#Methods2026!x';
const BASE = 'https://vms.example.test';
const RP_ID = 'vms.example.test';

const b64u = (b: Uint8Array | Buffer) => Buffer.from(b).toString('base64url');
const sha256 = (b: Uint8Array | Buffer | string) => createHash('sha256').update(b).digest();

/** A software passkey authenticator: enough of CTAP2 for "none" attestation and ES256 assertions. */
class SoftAuthenticator {
  readonly credId = randomBytes(32);
  private readonly key: { privateKey: KeyObject; publicKey: KeyObject } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  counter = 0;
  userHandle = '';

  private cose(): Uint8Array {
    const jwk = this.key.publicKey.export({ format: 'jwk' }) as { x: string; y: string };
    return encodeCBOR(
      new Map<number, number | Uint8Array>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, Buffer.from(jwk.x, 'base64url')],
        [-3, Buffer.from(jwk.y, 'base64url')],
      ])
    );
  }

  register(options: { challenge: string; user: { id: string } }, origin = BASE, rpId = RP_ID) {
    this.userHandle = options.user.id;
    const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge: options.challenge, origin, crossOrigin: false }));
    const count = Buffer.alloc(4);
    const len = Buffer.alloc(2);
    len.writeUInt16BE(this.credId.length);
    const authData = Buffer.concat([sha256(rpId), Buffer.from([0x45]), count, Buffer.alloc(16), len, this.credId, Buffer.from(this.cose())]);
    const att = encodeCBOR(new Map<string, CBORType>([['fmt', 'none'], ['attStmt', new Map<string, CBORType>()], ['authData', authData]]));
    return {
      id: b64u(this.credId),
      rawId: b64u(this.credId),
      type: 'public-key',
      response: { clientDataJSON: b64u(clientData), attestationObject: b64u(att), transports: ['internal'] },
      clientExtensionResults: {},
    };
  }

  assert(challenge: string, opts: { origin?: string; counter?: number; flags?: number } = {}) {
    this.counter = opts.counter ?? this.counter + 1;
    const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin: opts.origin ?? BASE, crossOrigin: false }));
    const count = Buffer.alloc(4);
    count.writeUInt32BE(this.counter);
    const authData = Buffer.concat([sha256(RP_ID), Buffer.from([opts.flags ?? 0x05]), count]);
    const signature = edSign('sha256', Buffer.concat([authData, sha256(clientData)]), this.key.privateKey);
    return {
      id: b64u(this.credId),
      rawId: b64u(this.credId),
      type: 'public-key',
      response: { clientDataJSON: b64u(clientData), authenticatorData: b64u(authData), signature: b64u(signature), userHandle: this.userHandle },
      clientExtensionResults: {},
    };
  }
}

/** Local stand-in OpenID provider. People "sign in" by being queued in `nextUser`. */
async function startIdp() {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk: JWK = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  const codes = new Map<string, { clientId: string; nonce: string; challenge: string; redirect: string; user: Record<string, unknown> }>();
  const state = { nextUser: {} as Record<string, unknown>, tamperNonce: false };
  let issuer = '';
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', issuer);
    const json = (code: number, body: unknown) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (url.pathname === '/.well-known/openid-configuration') {
      return json(200, {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_post', 'none'],
      });
    }
    if (url.pathname === '/jwks') return json(200, { keys: [jwk] });
    if (url.pathname === '/authorize') {
      const p = url.searchParams;
      assert.equal(p.get('code_challenge_method'), 'S256');
      assert.ok(p.get('state') && p.get('nonce') && p.get('code_challenge'));
      const code = randomBytes(12).toString('hex');
      codes.set(code, { clientId: p.get('client_id')!, nonce: p.get('nonce')!, challenge: p.get('code_challenge')!, redirect: p.get('redirect_uri')!, user: state.nextUser });
      const back = new URL(p.get('redirect_uri')!);
      back.searchParams.set('code', code);
      back.searchParams.set('state', p.get('state')!);
      res.writeHead(302, { location: back.href }).end();
      return;
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      let body = '';
      req.on('data', c => (body += c));
      req.on('end', async () => {
        const form = new URLSearchParams(body);
        const entry = codes.get(form.get('code') ?? '');
        codes.delete(form.get('code') ?? '');
        if (!entry) return json(400, { error: 'invalid_grant' });
        if (form.get('client_secret') !== 'idp-secret' || form.get('client_id') !== entry.clientId) return json(401, { error: 'invalid_client' });
        if (b64u(sha256(form.get('code_verifier') ?? '')) !== entry.challenge) return json(400, { error: 'invalid_grant', error_description: 'PKCE' });
        if (form.get('redirect_uri') !== entry.redirect) return json(400, { error: 'invalid_grant', error_description: 'redirect_uri' });
        const idToken = await new SignJWT({ ...entry.user, nonce: state.tamperNonce ? 'wrong' : entry.nonce })
          .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
          .setIssuer(issuer)
          .setAudience(entry.clientId)
          .setIssuedAt()
          .setExpirationTime('5m')
          .sign(privateKey);
        json(200, { access_token: randomBytes(16).toString('hex'), token_type: 'Bearer', expires_in: 300, id_token: idToken });
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { server, issuer, state };
}

describe('Passkeys and single sign-on (API + PostgreSQL)', { skip: !ADMIN_URL && 'INTEGRATION_DATABASE_URL not set' }, () => {
  let env: TestEnv;
  let admin: Session;
  let user: Session;
  let userId: string;
  let idp: Awaited<ReturnType<typeof startIdp>>;

  before(async () => {
    process.env['PUBLIC_BASE_URL'] = BASE;
    env = await createTestEnv();
    idp = await startIdp();
    const add = (username: string, role: string) =>
      addUser(env.owner, { tenantId: T, orgId: ORG, tenantCode: 'GLOBAL-MFG', username, role, siteIds: [DETROIT], password: PW });
    await add('si.admin', 'SUPER_ADMIN');
    userId = await add('si.user', 'RECEPTIONIST');
    await add('si.locked', 'RECEPTIONIST');
    [admin, user] = await Promise.all([env.login('GLOBAL-MFG', 'si.admin', PW), env.login('GLOBAL-MFG', 'si.user', PW)]);
  });
  after(async () => {
    await env?.close();
    idp?.server.close();
  });

  const pub = (url: string, payload: unknown, headers: Record<string, string> = {}) => env.app.inject({ method: 'POST', url, payload: payload as object, headers });

  describe('passkeys', () => {
    const device = new SoftAuthenticator();

    it('adding a passkey needs the current password and a valid device response', async () => {
      const wrong = await user.post('/api/v1/auth/passkeys/register/options', { currentPassword: 'not-it' });
      assert.equal(wrong.statusCode, 400);
      const start = await user.post('/api/v1/auth/passkeys/register/options', { currentPassword: PW });
      assert.equal(start.statusCode, 200, start.body);
      const { options, token } = start.json();
      assert.equal(options.rp.id, RP_ID);
      assert.equal(options.authenticatorSelection.userVerification, 'required');

      // A response made for another site is refused.
      const evil = await user.post('/api/v1/auth/passkeys/register/verify', { token, name: 'Evil', response: new SoftAuthenticator().register(options, 'https://evil.test') });
      assert.equal(evil.statusCode, 400);

      const start2 = (await user.post('/api/v1/auth/passkeys/register/options', { currentPassword: PW })).json();
      const ok = await user.post('/api/v1/auth/passkeys/register/verify', { token: start2.token, name: 'Test phone', response: device.register(start2.options) });
      assert.equal(ok.statusCode, 201, ok.body);
      // The same challenge cannot be used twice.
      const again = await user.post('/api/v1/auth/passkeys/register/verify', { token: start2.token, name: 'Again', response: new SoftAuthenticator().register(start2.options) });
      assert.equal(again.statusCode, 400);

      const list = (await user.get('/api/v1/auth/passkeys')).json();
      assert.equal(list.items.length, 1);
      assert.equal(list.items[0].name, 'Test phone');
      // Another user's registration token is useless to this user.
      const other = (await admin.post('/api/v1/auth/passkeys/register/options', { currentPassword: PW })).json();
      const cross = await user.post('/api/v1/auth/passkeys/register/verify', { token: other.token, name: 'x', response: new SoftAuthenticator().register(other.options) });
      assert.equal(cross.statusCode, 400);
    });

    it('signs in with the passkey; replays, wrong origins and missing user verification are refused', async () => {
      const start = (await pub('/api/v1/auth/passkeys/login/options', {})).json();
      assert.equal(start.options.userVerification, 'required');
      assert.equal(start.options.allowCredentials, undefined, 'no account list is revealed');
      const response = device.assert(start.options.challenge);
      const res = await pub('/api/v1/auth/passkeys/login/verify', { token: start.token, response });
      assert.equal(res.statusCode, 200, res.body);
      const s = env.session(res);
      assert.equal(s.user.userId, userId);
      assert.match(String(res.headers['set-cookie']), /vms_rt=/);

      const replay = await pub('/api/v1/auth/passkeys/login/verify', { token: start.token, response });
      assert.equal(replay.statusCode, 400, 'a used challenge is refused');

      const s2 = (await pub('/api/v1/auth/passkeys/login/options', {})).json();
      const wrongOrigin = await pub('/api/v1/auth/passkeys/login/verify', { token: s2.token, response: device.assert(s2.options.challenge, { origin: 'https://evil.test' }) });
      assert.equal(wrongOrigin.statusCode, 401);

      const s3 = (await pub('/api/v1/auth/passkeys/login/options', {})).json();
      const noUv = await pub('/api/v1/auth/passkeys/login/verify', { token: s3.token, response: device.assert(s3.options.challenge, { flags: 0x01 }) });
      assert.equal(noUv.statusCode, 401, 'screen lock (user verification) is required');

      const s4 = (await pub('/api/v1/auth/passkeys/login/options', {})).json();
      const backwards = await pub('/api/v1/auth/passkeys/login/verify', { token: s4.token, response: device.assert(s4.options.challenge, { counter: 1 }) });
      assert.equal(backwards.statusCode, 401, 'a counter that goes backwards suggests a cloned key');

      const s5 = (await pub('/api/v1/auth/passkeys/login/options', {})).json();
      const unknown = await pub('/api/v1/auth/passkeys/login/verify', { token: s5.token, response: new SoftAuthenticator().assert(s5.options.challenge) });
      assert.equal(unknown.statusCode, 401);

      const forged = await pub('/api/v1/auth/passkeys/login/verify', { token: s5.token.slice(0, -4) + 'AAAA', response: device.assert(s5.options.challenge) });
      assert.equal(forged.statusCode, 400);

      const audit = await env.owner.query(`SELECT reason FROM audit_logs WHERE entity_id = $1 AND action = 'LOGIN_SUCCESS' ORDER BY "timestamp" DESC LIMIT 1`, [userId]);
      assert.equal(audit.rows[0].reason, 'passkey');
    });

    it('a passkey satisfies the two-step policy; removing needs the password; disabled accounts cannot use it', async () => {
      const me = (await user.get('/api/v1/auth/me')).json();
      assert.equal(me.mfaEnrollmentRequired, false);
      const id = (await user.get('/api/v1/auth/passkeys')).json().items[0].id;
      assert.equal((await user.post(`/api/v1/auth/passkeys/${id}/remove`, { currentPassword: 'nope' })).statusCode, 400);
      assert.equal((await admin.post(`/api/v1/auth/passkeys/${id}/remove`, { currentPassword: PW })).statusCode, 404, 'not someone else’s');

      await env.owner.query(`UPDATE users SET status = 'SUSPENDED' WHERE user_id = $1`, [userId]);
      const s = (await pub('/api/v1/auth/passkeys/login/options', {})).json();
      const res = await pub('/api/v1/auth/passkeys/login/verify', { token: s.token, response: device.assert(s.options.challenge) });
      assert.equal(res.statusCode, 401);
      await env.owner.query(`UPDATE users SET status = 'ACTIVE' WHERE user_id = $1`, [userId]);

      assert.equal((await user.post(`/api/v1/auth/passkeys/${id}/remove`, { currentPassword: PW })).statusCode, 200);
      assert.equal((await user.get('/api/v1/auth/passkeys')).json().items.length, 0);
    });
  });

  describe('single sign-on', () => {
    let providerId: string;

    /** Runs start → provider → callback. Returns where the browser ends up and the cookies it got. */
    const flow = async (who: Record<string, unknown>, opts: { dropCookie?: boolean } = {}) => {
      idp.state.nextUser = who;
      const start = await env.app.inject({ method: 'GET', url: `/api/v1/auth/sso/${providerId}/start` });
      assert.equal(start.statusCode, 302, start.body);
      const cookie = String(start.headers['set-cookie']).split(';')[0];
      assert.match(String(start.headers['set-cookie']), /HttpOnly; SameSite=Lax/);
      const atIdp = await fetch(String(start.headers.location), { redirect: 'manual' });
      const back = new URL(String(atIdp.headers.get('location')));
      assert.equal(back.origin + back.pathname, `${BASE}/api/v1/auth/sso/callback`);
      const cb = await env.app.inject({ method: 'GET', url: back.pathname + back.search, headers: opts.dropCookie ? {} : { cookie } });
      return { cb, cookie, callbackPath: back.pathname + back.search };
    };

    it('organization-wide admins configure providers; secrets are never returned', async () => {
      const bad = await admin.post('/api/v1/admin/sso-providers', { name: 'Bad', issuerUrl: 'ftp://x.test', clientId: 'a' });
      assert.equal(bad.statusCode, 400);
      const res = await admin.post('/api/v1/admin/sso-providers', {
        name: 'Test IdP', issuerUrl: idp.issuer, clientId: 'vms-client', clientSecret: 'idp-secret', allowedDomains: ['example.test'],
      });
      assert.equal(res.statusCode, 201, res.body);
      providerId = res.json().id;
      const list = await admin.get('/api/v1/admin/sso-providers');
      assert.equal(list.json().callbackUrl, `${BASE}/api/v1/auth/sso/callback`);
      assert.ok(!list.body.includes('idp-secret'));
      const stored = await env.owner.query('SELECT client_secret_encrypted FROM tenant_sso_providers WHERE provider_id = $1', [providerId]);
      assert.ok(!String(stored.rows[0].client_secret_encrypted).includes('idp-secret'), 'secret encrypted at rest');
      assert.equal((await user.post('/api/v1/admin/sso-providers', { name: 'X', issuerUrl: idp.issuer, clientId: 'x' })).statusCode, 403);
      const buttons = await env.app.inject({ method: 'GET', url: '/api/v1/auth/sso/providers?tenant=GLOBAL-MFG' });
      assert.deepEqual(buttons.json().items, [{ id: providerId, name: 'Test IdP' }]);
    });

    it('signs a matching user in by verified e-mail, then by the linked identity', async () => {
      const { cb } = await flow({ sub: 'idp-user-1', email: 'si.user@example.test', email_verified: true });
      assert.equal(cb.statusCode, 302, cb.body);
      assert.equal(cb.headers.location, `${BASE}/#/`);
      const cookies = ([] as string[]).concat(cb.headers['set-cookie'] as string[]);
      const rt = cookies.find(c => c.startsWith('vms_rt='))!;
      assert.ok(rt, 'session cookie set');
      assert.ok(cookies.some(c => c.startsWith('vms_sso=;') && c.includes('Max-Age=0')), 'state cookie cleared');
      const refresh = await env.app.inject({ method: 'POST', url: '/api/v1/auth/refresh', headers: { cookie: rt.split(';')[0], 'x-requested-with': 'vms-web' } });
      assert.equal(refresh.statusCode, 200, refresh.body);
      assert.equal(refresh.json().user.userId, userId);
      const linked = await env.owner.query('SELECT user_id FROM user_identities WHERE provider_id = $1 AND subject = $2', [providerId, 'idp-user-1']);
      assert.equal(linked.rows[0].user_id, userId);
      // Next time the e-mail does not matter: the identity is linked.
      const second = await flow({ sub: 'idp-user-1', email: 'si.user@example.test', email_verified: false });
      assert.equal(second.cb.headers.location, `${BASE}/#/`);
    });

    it('refuses unknown people, unverified or foreign e-mail, replays, missing state, a wrong nonce and locked accounts', async () => {
      const where = async (who: Record<string, unknown>, o?: { dropCookie?: boolean }) => String((await flow(who, o)).cb.headers.location);
      assert.equal(await where({ sub: 'x1', email: 'nobody@example.test', email_verified: true }), `${BASE}/#/sso-error/NOT_LINKED`);
      assert.equal(await where({ sub: 'x2', email: 'si.admin@example.test', email_verified: false }), `${BASE}/#/sso-error/NOT_LINKED`);
      await env.owner.query(`UPDATE users SET email = 'si.locked@other.test' WHERE username = 'si.locked'`);
      assert.equal(await where({ sub: 'x3', email: 'si.locked@other.test', email_verified: true }), `${BASE}/#/sso-error/DOMAIN_NOT_ALLOWED`);
      assert.equal(await where({ sub: 'idp-user-1', email: 'si.user@example.test' }, { dropCookie: true }), `${BASE}/#/sso-error/EXPIRED`);

      const { cookie, callbackPath } = await flow({ sub: 'idp-user-1', email: 'si.user@example.test' });
      const replay = await env.app.inject({ method: 'GET', url: callbackPath, headers: { cookie } });
      assert.equal(replay.headers.location, `${BASE}/#/sso-error/EXPIRED`, 'state is single use');

      idp.state.tamperNonce = true;
      assert.equal(await where({ sub: 'idp-user-1', email: 'si.user@example.test' }), `${BASE}/#/sso-error/PROVIDER_ERROR`);
      idp.state.tamperNonce = false;

      await env.owner.query(`UPDATE user_credentials SET locked_until = now() + interval '10 minutes' WHERE user_id = $1`, [userId]);
      assert.equal(await where({ sub: 'idp-user-1', email: 'si.user@example.test' }), `${BASE}/#/sso-error/ACCOUNT_LOCKED`);
      await env.owner.query(`UPDATE user_credentials SET locked_until = NULL WHERE user_id = $1`, [userId]);

      // A forged state cookie is refused.
      const fake = await env.app.inject({ method: 'GET', url: '/api/v1/auth/sso/callback?code=x&state=y', headers: { cookie: 'vms_sso=eyJhbGciOiJIUzI1NiJ9.e30.AAAA' } });
      assert.equal(fake.headers.location, `${BASE}/#/sso-error/EXPIRED`);
      // Disabled providers vanish from the sign-in page and cannot be started.
      await admin.put(`/api/v1/admin/sso-providers/${providerId}`, { name: 'Test IdP', issuerUrl: idp.issuer, clientId: 'vms-client', enabled: false });
      const buttons = await env.app.inject({ method: 'GET', url: '/api/v1/auth/sso/providers?tenant=GLOBAL-MFG' });
      assert.deepEqual(buttons.json().items, []);
      const start = await env.app.inject({ method: 'GET', url: `/api/v1/auth/sso/${providerId}/start` });
      assert.equal(start.headers.location, `${BASE}/#/sso-error/UNKNOWN_PROVIDER`);
    });
  });
});
