/**
 * Black-box security probe of a running VMS Enterprise deployment (not part of `npm test`).
 *
 *   PROBE_BASE_URL=https://vms.example.com PROBE_TENANT=GLOBAL-MFG PROBE_USER=… PROBE_PASSWORD=… \
 *     npx tsx tests/security/probe.ts
 *
 * Uses one ordinary signed-in account and its own throwaway visitor records. It checks transport headers,
 * token tampering, injection and script payloads, request limits, CORS, cookie flags, account enumeration and
 * the rate limiters. The sign-in limiter check uses a made-up user name, so no real account is locked; the
 * API limiter check spends this account's request budget for a minute. Writes PROBE_REPORT (JSON) when set and
 * exits 1 on any failed check.
 */
import { createHmac } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const BASE = (process.env['PROBE_BASE_URL'] ?? 'http://localhost:8080').replace(/\/+$/, '');
const TENANT = process.env['PROBE_TENANT'] ?? 'GLOBAL-MFG';
const USER = process.env['PROBE_USER'];
const PASSWORD = process.env['PROBE_PASSWORD'];
const SKIP_LIMITS = process.env['PROBE_SKIP_RATE_LIMITS'] === 'true';
if (!USER || !PASSWORD) {
  console.error('Set PROBE_USER and PROBE_PASSWORD (and PROBE_BASE_URL, PROBE_TENANT).');
  process.exit(2);
}

interface Check { name: string; ok: boolean; detail?: string }
const results: Check[] = [];
const check = (name: string, ok: boolean, detail?: string) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail && !ok ? `  — ${detail}` : ''}`);
};

async function req(method: string, path: string, opts: { token?: string; body?: unknown; raw?: string; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.token) headers['authorization'] = `Bearer ${opts.token}`;
  let body: string | undefined;
  if (opts.raw !== undefined) body = opts.raw;
  else if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    headers['content-type'] ??= 'application/json';
  }
  const r = await fetch(BASE + path, { method, headers, body, redirect: 'manual' });
  const text = await r.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: r.status, headers: r.headers, text, json };
}

const LEAKS = /\bat \/|node_modules|\.ts:\d+|SELECT |INSERT |syntax error|violates|relation "|stack/i;

// --- Sign-in ------------------------------------------------------------------------------------------------
const login = await req('POST', '/api/v1/auth/login', { body: { tenantCode: TENANT, username: USER, password: PASSWORD } });
if (!login.json?.accessToken) {
  console.error(`Sign-in failed (${login.status}); use an account without two-step verification.`);
  process.exit(2);
}
const token: string = login.json.accessToken;
const setCookie = login.headers.get('set-cookie') ?? '';
check('refresh cookie is HttpOnly and SameSite', /httponly/i.test(setCookie) && /samesite=(strict|lax)/i.test(setCookie), setCookie);
check('refresh cookie is Secure on HTTPS deployments', !BASE.startsWith('https') || /;\s*secure/i.test(setCookie), setCookie);
check('access token is not put in a cookie', !setCookie.includes(token.slice(0, 20)));

// --- Headers ------------------------------------------------------------------------------------------------
const page = await req('GET', '/');
const api = await req('GET', '/api/v1/auth/me', { token });
for (const [name, res] of [['console page', page], ['API', api]] as const) {
  const h = res.headers;
  check(`${name}: Content-Security-Policy set`, !!h.get('content-security-policy'));
  check(`${name}: X-Content-Type-Options nosniff`, h.get('x-content-type-options') === 'nosniff');
  check(`${name}: framing refused`, /deny|sameorigin/i.test(h.get('x-frame-options') ?? '') || /frame-ancestors/.test(h.get('content-security-policy') ?? ''));
  check(`${name}: no X-Powered-By / server version`, !h.get('x-powered-by') && !/\d/.test(h.get('server') ?? ''));
  if (BASE.startsWith('https')) check(`${name}: HSTS`, /max-age=\d{6,}/.test(h.get('strict-transport-security') ?? ''));
}
check('API responses are not cached', /no-store/.test(api.headers.get('cache-control') ?? ''));
check("web CSP has no 'unsafe-eval'", !/unsafe-eval/.test(page.headers.get('content-security-policy') ?? ''));

// --- Tokens -------------------------------------------------------------------------------------------------
const [h64, p64] = token.split('.');
const payload = JSON.parse(Buffer.from(p64, 'base64url').toString());
const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const forged = {
  'no token': undefined,
  'garbage token': 'not.a.token',
  'alg "none"': `${enc({ alg: 'none', typ: 'JWT' })}.${enc(payload)}.`,
  'payload changed (role SUPER_ADMIN, other tenant)': `${h64}.${enc({ ...payload, role: 'SUPER_ADMIN', tid: '00000000-0000-0000-0000-0000000000ff', tenantId: '00000000-0000-0000-0000-0000000000ff' })}.${token.split('.')[2]}`,
  'signed with a guessed secret': (() => {
    const head = enc({ alg: 'HS256', typ: 'JWT' });
    const body = enc(payload);
    return `${head}.${body}.${createHmac('sha256', 'secret').update(`${head}.${body}`).digest('base64url')}`;
  })(),
  expired: `${h64}.${enc({ ...payload, exp: Math.floor(Date.now() / 1000) - 60 })}.${token.split('.')[2]}`,
};
for (const [name, t] of Object.entries(forged)) {
  const r = await req('GET', '/api/v1/auth/me', { token: t });
  check(`token: ${name} is refused`, r.status === 401, `got ${r.status}`);
}

// --- Injection & script payloads ------------------------------------------------------------------------------
const INJECT = ["' OR '1'='1", "'; DROP TABLE users; --", '1) UNION SELECT password_hash FROM users --', '%', '\\', '"><img src=x onerror=alert(1)>', '{"$gt":""}'];
let injectOk = true;
let injectDetail = '';
for (const s of INJECT) {
  for (const path of ['/api/v1/visitors', '/api/v1/audit-logs', '/api/v1/vehicles', '/api/v1/contractors/workers', '/api/v1/lookups/list:DEPARTMENT']) {
    const r = await req('GET', `${path}?search=${encodeURIComponent(s)}&q=${encodeURIComponent(s)}`, { token });
    if (r.status >= 500 || (r.status >= 400 && LEAKS.test(r.text)) || /password_hash|\$2[aby]\$|pbkdf2:/.test(r.text)) {
      injectOk = false;
      injectDetail = `${path} ${r.status} ${r.text.slice(0, 120)}`;
    }
  }
}
check('injection strings in search never error, leak SQL or return password hashes', injectOk, injectDetail);

const me = api.json as { userId: string; siteIds: string[]; defaultSiteId?: string };
const siteId = me.defaultSiteId ?? me.siteIds?.[0];
if (siteId) {
  const xss = '<script>alert(document.cookie)</script>';
  const start = new Date(Date.now() + 86400_000);
  const v = await req('POST', '/api/v1/visitors', { token, body: { siteId, hostUserId: me.userId, firstName: xss, lastName: 'Probe', companyName: '<img src=x onerror=alert(1)>', scheduledStart: start, scheduledEnd: new Date(start.getTime() + 3600_000) } });
  if (v.status === 201) {
    const back = await req('GET', `/api/v1/visitors?search=${encodeURIComponent('<script>')}&limit=50`, { token });
    const item = back.json?.items?.find((x: { id: string }) => x.id === v.json.id);
    const asJson = /application\/json/.test(back.headers.get('content-type') ?? '');
    check('stored script text is returned verbatim as JSON data (the console escapes it; never served as HTML)', back.status === 200 && asJson && item?.visitorName?.startsWith(xss), `got ${back.status} ${back.headers.get('content-type')} ${item?.visitorName}`);
    await req('POST', `/api/v1/visitors/${v.json.id}/cancel`, { token, body: { reason: 'Security probe record' } });
  } else check('visitor registration for the script-payload check', v.status === 403, `got ${v.status} ${v.text.slice(0, 100)}`);
}

// --- Mass assignment / tenant & site tampering ------------------------------------------------------------------
const foreignSite = '00000000-0000-0000-0000-0000000000ff';
const t1 = await req('POST', '/api/v1/visitors', { token, body: { siteId: foreignSite, tenantId: foreignSite, hostUserId: me.userId, firstName: 'A', lastName: 'B', scheduledStart: new Date(Date.now() + 3600_000), scheduledEnd: new Date(Date.now() + 7200_000) } });
check('records cannot be created at a site outside the user’s scope', [400, 403, 404].includes(t1.status), `got ${t1.status}`);
const idor = await req('GET', '/api/v1/visitors/00000000-0000-0000-0000-00000000dead', { token });
check('unknown or foreign record ids answer 404 without detail', idor.status === 404 && !LEAKS.test(idor.text), `got ${idor.status}`);

// --- Request limits & malformed input ---------------------------------------------------------------------------
const big = await req('POST', '/api/v1/visitors', { token, raw: JSON.stringify({ notes: 'x'.repeat(2 * 1024 * 1024) }), headers: { 'content-type': 'application/json' } });
check('oversized bodies are refused (413)', big.status === 413, `got ${big.status}`);
const broken = await req('POST', '/api/v1/visitors', { token, raw: '{"a":', headers: { 'content-type': 'application/json' } });
check('malformed JSON answers 400 without internals', broken.status === 400 && !LEAKS.test(broken.text), `got ${broken.status} ${broken.text.slice(0, 80)}`);
const proto = await req('POST', '/api/v1/visitors', { token, raw: '{"__proto__":{"isAdmin":true},"constructor":{"prototype":{"x":1}}}', headers: { 'content-type': 'application/json' } });
check('prototype-pollution payloads are refused', proto.status === 400, `got ${proto.status}`);
const trav = await fetch(`${BASE}/assets/..%2f..%2fpackage.json`);
const travText = await trav.text();
check('path traversal does not reach files outside the web folder', !/"dependencies"/.test(travText));
const method = await req('PATCH', '/api/v1/auth/me', { token, headers: { 'x-http-method-override': 'DELETE' }, body: {} });
check('method override headers are ignored (no 5xx)', method.status < 500, `got ${method.status}`);

// --- CORS ---------------------------------------------------------------------------------------------------------
const cors = await req('OPTIONS', '/api/v1/auth/me', { headers: { origin: 'https://evil.example', 'access-control-request-method': 'GET' } });
check('foreign origins are not allowed by CORS', cors.headers.get('access-control-allow-origin') !== 'https://evil.example' && cors.headers.get('access-control-allow-origin') !== '*');

// --- Account enumeration -------------------------------------------------------------------------------------------
const unknown = await req('POST', '/api/v1/auth/login', { body: { tenantCode: TENANT, username: `nobody-${Date.now()}`, password: 'Wrong-Password-123!' } });
const wrongTenant = await req('POST', '/api/v1/auth/login', { body: { tenantCode: 'NO-SUCH-TENANT', username: USER, password: 'Wrong-Password-123!' } });
check('unknown users and tenants get the same answer as a wrong password', unknown.status === 401 && wrongTenant.status === 401 && unknown.json?.error?.message === wrongTenant.json?.error?.message, `${unknown.status}/${wrongTenant.status}`);
const reset1 = await req('POST', '/api/v1/auth/password-reset', { body: { tenantCode: TENANT, identifier: `nobody-${Date.now()}@example.com` } });
const reset2 = await req('POST', '/api/v1/auth/password-reset', { body: { tenantCode: TENANT, identifier: USER } });
const sameAnswer = (a: string) => a.replace(/"requestId":"[^"]*"/, '');
check('password reset does not reveal whether an account exists', reset1.status === reset2.status && sameAnswer(reset1.text) === sameAnswer(reset2.text), `${reset1.status}/${reset2.status}`);

// --- Rate limits ---------------------------------------------------------------------------------------------------
if (!SKIP_LIMITS) {
  const ghost = `ghost-${Date.now()}`;
  let firstLimited = 0;
  for (let i = 1; i <= 15 && !firstLimited; i++) {
    const r = await req('POST', '/api/v1/auth/login', { body: { tenantCode: TENANT, username: ghost, password: 'Wrong-Password-123!' } });
    if (r.status === 429) firstLimited = i;
  }
  check('repeated sign-ins to one account are slowed down (429)', firstLimited > 0 && firstLimited <= 12, `first 429 at attempt ${firstLimited || 'never'}`);

  let limited = 0;
  const burst = await Promise.all(Array.from({ length: 700 }, () => req('GET', '/api/v1/auth/me', { token })));
  limited = burst.filter(r => r.status === 429).length;
  check('one user cannot exceed the API request budget (429 past the limit)', limited > 0, `${limited} of 700 refused`);
}

const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (process.env['PROBE_REPORT']) writeFileSync(process.env['PROBE_REPORT'], JSON.stringify({ at: new Date().toISOString(), base: BASE, results }, null, 2));
process.exit(failed.length ? 1 : 0);
