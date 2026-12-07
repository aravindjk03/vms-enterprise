/**
 * Sweeps every route the API registers (so a new route is covered the day it is added):
 *   - without a session, every route answers 401 unless it is on the reviewed PUBLIC list below;
 *   - with a session, hostile input (injection strings, wrong types, unknown ids, a non-JSON body) never
 *     produces a 5xx, and error bodies never carry stack traces or SQL.
 * Requires INTEGRATION_DATABASE_URL. Skipped when unset.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_URL, addUser, createTestEnv, type Session, type TestEnv } from './helpers.js';

const T = '00000000-0000-0000-0000-000000000001';
const ORG = '00000000-0000-0000-0000-000000000010';
const DETROIT = '00000000-0000-0000-0000-000000000101';
const PW = 'RouteSweep#Test2026!x';

/**
 * Routes that answer without a session, each for a reason: sign-in and recovery, the public material record
 * check (QR code on a stamped document), single sign-on round trips, health probes, and the web console.
 */
const PUBLIC = new Set([
  'GET /api/health',
  'GET /api/ready',
  'POST /api/v1/auth/login',
  'POST /api/v1/auth/login/verify',
  'POST /api/v1/auth/refresh',
  'POST /api/v1/auth/logout',
  'POST /api/v1/auth/password-reset',
  'POST /api/v1/auth/password-reset/confirm',
  'POST /api/v1/auth/passkeys/login/options',
  'POST /api/v1/auth/passkeys/login/verify',
  'GET /api/v1/auth/sso/providers',
  'GET /api/v1/auth/sso/:providerId/start',
  'GET /api/v1/auth/sso/callback',
  'GET /api/v1/public/material/verify/:code',
  'GET /api/v1/public/material/document/:sha256',
  'GET /api/v1/public/material/signing-key',
]);

interface Route {
  method: string;
  path: string;
}

/** Turns Fastify's printRoutes() tree into METHOD + full path pairs. */
function parseRoutes(tree: string): Route[] {
  const out: Route[] = [];
  const stack: string[] = [];
  for (const line of tree.split('\n')) {
    const m = /^([│ ]*)[├└]── (.+?)(?: \(([A-Z, ]+)\))?$/.exec(line.replace(/\s+$/, ''));
    if (!m) continue;
    const depth = m[1].length / 4;
    stack.length = depth;
    stack.push(m[2]);
    if (!m[3]) continue;
    const path = stack.join('');
    for (const method of m[3].split(', ')) if (method !== 'HEAD' && method !== 'OPTIONS') out.push({ method, path });
  }
  return out;
}

const ID = '7f3d2c1b-0a9e-4d8c-8b7a-6f5e4d3c2b1a';
const fill = (path: string) => path.replace(/:[A-Za-z]+/g, ID).replace(/\*$/, 'x');
const HOSTILE = { q: "' OR 1=1 --", search: "'; DROP TABLE users; --", limit: -5, offset: 'abc', id: '../../etc/passwd', name: '<script>alert(1)</script>', siteId: 'not-a-uuid', amount: 1e309, nested: { $gt: '' } };
const LEAKS = /\bat \/|node_modules|\.ts:\d+|SELECT |INSERT |syntax error|violates|relation "|stack/i;

describe('Route sweep: authentication and hostile input on every route', { skip: !ADMIN_URL && 'INTEGRATION_DATABASE_URL not set' }, () => {
  let env: TestEnv;
  let admin: Session;
  let routes: Route[];

  before(async () => {
    env = await createTestEnv();
    await addUser(env.owner, { tenantId: T, orgId: ORG, tenantCode: 'GLOBAL-MFG', username: 'sweep.admin', role: 'SUPER_ADMIN', siteIds: [DETROIT], password: PW });
    admin = await env.login('GLOBAL-MFG', 'sweep.admin', PW);
    routes = parseRoutes(env.app.printRoutes({ commonPrefix: false }));
  });
  after(async () => {
    await env?.close();
  });

  it('finds the registered routes', () => {
    assert.ok(routes.length > 150, `parsed ${routes.length} routes`);
    assert.ok(routes.some(r => r.method === 'GET' && r.path === '/api/v1/visitors'));
  });

  it('every entry of the public list is a real route (the list stays reviewed, not stale)', () => {
    const known = new Set(routes.map(r => `${r.method} ${r.path}`));
    assert.deepEqual([...PUBLIC].filter(k => !known.has(k)), []);
  });

  it('every route outside the reviewed public list refuses anonymous callers with 401', async () => {
    const open: string[] = [];
    for (const r of routes) {
      const key = `${r.method} ${r.path}`;
      if (PUBLIC.has(key) || !r.path.startsWith('/api/')) continue;
      const res = await env.app.inject({ method: r.method as 'GET', url: fill(r.path), payload: r.method === 'GET' || r.method === 'DELETE' ? undefined : {} });
      if (res.statusCode !== 401) open.push(`${key} -> ${res.statusCode}`);
    }
    assert.deepEqual(open, [], `routes answering without a session:\n${open.join('\n')}`);
  });

  it('hostile input never causes a server error or leaks internals', async () => {
    const failures: string[] = [];
    // Routes that end this test's own session are left out.
    const skip = new Set(['POST /api/v1/auth/logout', 'POST /api/v1/auth/sessions/revoke-others', 'DELETE /api/v1/auth/sessions']);
    for (const r of routes) {
      const key = `${r.method} ${r.path}`;
      if (skip.has(key) || !r.path.startsWith('/api/')) continue;
      const url = `${fill(r.path)}?${new URLSearchParams({ q: HOSTILE.q, search: HOSTILE.search, limit: '-5', offset: 'abc', siteId: 'x' })}`;
      const attempts = r.method === 'GET' || r.method === 'DELETE'
        ? [{ url, payload: undefined, headers: admin.auth }]
        : [
            { url: fill(r.path), payload: HOSTILE, headers: admin.auth },
            { url: fill(r.path), payload: '{"broken": ', headers: { ...admin.auth, 'content-type': 'application/json' } },
            { url: fill(r.path), payload: 'plain text', headers: { ...admin.auth, 'content-type': 'text/plain' } },
          ];
      for (const a of attempts) {
        const res = await env.app.inject({ method: r.method as 'GET', url: a.url, payload: a.payload as never, headers: a.headers });
        if (res.statusCode >= 500) failures.push(`${key} -> ${res.statusCode} ${res.body.slice(0, 160)}`);
        else if (res.statusCode >= 400 && LEAKS.test(res.body)) failures.push(`${key} leaks: ${res.body.slice(0, 160)}`);
      }
    }
    assert.deepEqual(failures, [], failures.join('\n'));
  });
});
