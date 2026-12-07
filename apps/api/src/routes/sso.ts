/**
 * Single sign-on with OpenID Connect (Microsoft Entra ID, Google Workspace, Okta, Keycloak, Auth0, ...).
 *
 * Sign-in (public):
 *   GET /api/v1/auth/sso/providers?tenant=CODE   — the organization's sign-in buttons (names only)
 *   GET /api/v1/auth/sso/:providerId/start         — redirects to the identity provider
 *   GET /api/v1/auth/sso/callback                  — the provider sends the person back here
 * Administration (USER_MANAGE; changes by organization-wide administrators):
 *   GET/POST /api/v1/admin/sso-providers, PUT/DELETE /api/v1/admin/sso-providers/:id
 *
 * Security:
 *   - Authorization code flow with PKCE, state and nonce. They travel in a signed, HttpOnly,
 *     SameSite=Lax cookie scoped to the SSO path, and the state is accepted once.
 *   - Accounts are never created here. A person signs in only if their provider identity is already
 *     linked to a user, or (when the provider allows it) the provider vouches for an e-mail address
 *     (email_verified) that belongs to exactly one active user, inside the allowed domains.
 *   - Locked or disabled accounts are refused as with passwords. The organization's two-step
 *     policy still applies to the session (the provider's own MFA is not visible to us).
 *   - Production accepts https issuers only; client secrets are encrypted at rest.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import * as oidc from 'openid-client';
import { z } from 'zod';
import { TENANT_WIDE_ROLES } from '@vms/permissions';
import type { RouteContext } from '../app.js';
import { writeAudit } from '../audit.js';
import { authorize, type AuthenticatedUser } from '../context.js';
import { isUuid, withTenant, type Tx } from '../db.js';
import { HttpError, notFound } from '../errors.js';
import { decryptSecret, deriveMfaKey, encryptSecret } from '../security/totp.js';
import { issuePurposeToken, purposeTokenHash, verifyPurposeToken } from '../security/tokens.js';
import { publicBaseUrl } from '../util/publicUrl.js';

const STATE_COOKIE = 'vms_sso';
const STATE_PATH = '/api/v1/auth/sso';
const STATE_TTL_SECONDS = 600;
const CALLBACK_PATH = '/api/v1/auth/sso/callback';
const DISCOVERY_CACHE_MS = 10 * 60 * 1000;

const domainRe = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const ProviderBody = z.object({
  name: z.string().trim().min(2).max(100),
  issuerUrl: z.string().trim().url().max(500),
  clientId: z.string().trim().min(1).max(500),
  /** Omit (or null) on update to keep the stored secret; empty string clears it (public client). */
  clientSecret: z.string().max(2000).nullable().optional(),
  scopes: z.string().trim().max(500).default('openid email profile'),
  allowedDomains: z.array(z.string().trim().toLowerCase().regex(domainRe, 'Enter domains like example.com')).max(20).default([]),
  linkByEmail: z.boolean().default(true),
  enabled: z.boolean().default(true),
});

export interface SsoDeps {
  completeLogin(userId: string, tenantId: string, request: FastifyRequest, reply: FastifyReply, how: string | null): Promise<unknown>;
}

/** Issuers must be https in production; http is accepted for local test providers in development. */
export function issuerAllowed(issuer: string, env: string): boolean {
  let url: URL;
  try {
    url = new URL(issuer);
  } catch {
    return false;
  }
  if (url.username || url.password || url.hash) return false;
  if (url.protocol === 'https:') return true;
  return env !== 'production' && url.protocol === 'http:';
}

export async function registerSsoRoutes(app: FastifyInstance, ctx: RouteContext, deps: SsoDeps): Promise<void> {
  const { config, db } = ctx;
  const secureCookies = config.secureCookies ?? config.env === 'production';
  const key = deriveMfaKey(config.mfaEncryptionKey ?? config.jwtSecret);
  const discovered = new Map<string, { at: number; stamp: string; config: oidc.Configuration }>();

  type ProviderRow = {
    provider_id: string;
    tenant_id: string;
    name: string;
    issuer_url: string;
    client_id: string;
    client_secret_encrypted: string | null;
    scopes: string;
    allowed_domains: string[];
    link_by_email: boolean;
    enabled: boolean;
    updated_at: Date;
  };

  async function clientFor(p: ProviderRow): Promise<oidc.Configuration> {
    const stamp = p.updated_at.toISOString();
    const hit = discovered.get(p.provider_id);
    if (hit && hit.stamp === stamp && Date.now() - hit.at < DISCOVERY_CACHE_MS) return hit.config;
    if (!issuerAllowed(p.issuer_url, config.env)) throw new Error('issuer must use https');
    const secret = p.client_secret_encrypted ? decryptSecret(p.client_secret_encrypted, key) : undefined;
    const insecure = new URL(p.issuer_url).protocol === 'http:';
    const c = await oidc.discovery(new URL(p.issuer_url), p.client_id, undefined, secret ? oidc.ClientSecretPost(secret) : oidc.None(), {
      execute: insecure ? [oidc.allowInsecureRequests] : [],
      timeout: 10,
    });
    discovered.set(p.provider_id, { at: Date.now(), stamp, config: c });
    return c;
  }

  const callbackUrl = (request: FastifyRequest): string | null => {
    const base = publicBaseUrl(request, config.env);
    return base ? `${base}${CALLBACK_PATH}` : null;
  };

  const stateCookie = (reply: FastifyReply, value: string, maxAge: number) =>
    reply.header(
      'Set-Cookie',
      [`${STATE_COOKIE}=${value}`, `Path=${STATE_PATH}`, 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAge}`, ...(secureCookies ? ['Secure'] : [])].join('; ')
    );

  const readCookie = (request: FastifyRequest, name: string): string | null => {
    const header = request.headers.cookie ?? '';
    for (const part of header.split(';')) {
      const [k, ...v] = part.trim().split('=');
      if (k === name) return v.join('=');
    }
    return null;
  };

  /** Back to the console's sign-in page with a reason it can explain. */
  const fail = (request: FastifyRequest, reply: FastifyReply, code: string) => {
    const base = publicBaseUrl(request, config.env) ?? '';
    stateCookie(reply, '', 0);
    return reply.redirect(`${base}/#/sso-error/${code}`, 302);
  };

  // ---------------------------------------------------------------------------- public: sign-in

  app.get('/api/v1/auth/sso/providers', async request => {
    const tenant = String((request.query as { tenant?: string }).tenant ?? '').trim();
    if (tenant.length < 2 || tenant.length > 50) return { items: [] };
    if (!ctx.rateLimiter.checkRateLimit(request.ip, 'DEFAULT').allowed) throw new HttpError(429, 'RATE_LIMITED', 'Too many requests.');
    const { rows } = await db.query<{ provider_id: string; name: string }>('SELECT * FROM auth_list_sso_providers($1)', [tenant]);
    return { items: rows.map(r => ({ id: r.provider_id, name: r.name })) };
  });

  app.get('/api/v1/auth/sso/:providerId/start', async (request, reply) => {
    const providerId = (request.params as { providerId: string }).providerId;
    if (!ctx.rateLimiter.checkRateLimit(request.ip, 'LOGIN_IP').allowed) return fail(request, reply, 'RATE_LIMITED');
    if (!isUuid(providerId)) return fail(request, reply, 'UNKNOWN_PROVIDER');
    const redirectUri = callbackUrl(request);
    if (!redirectUri) {
      request.log.error('single sign-on needs PUBLIC_BASE_URL in production');
      return reply.code(503).send({ error: { code: 'SSO_NOT_CONFIGURED', message: 'Single sign-on is not set up on this server yet.' } });
    }
    const found = (await db.query<{ provider_id: string; tenant_id: string }>('SELECT * FROM auth_lookup_sso_provider($1)', [providerId])).rows[0];
    if (!found) return fail(request, reply, 'UNKNOWN_PROVIDER');
    const provider = await withTenant(db, found.tenant_id, async tx =>
      (await tx.query<ProviderRow>('SELECT * FROM tenant_sso_providers WHERE provider_id = $1 AND enabled', [providerId])).rows[0]
    );
    if (!provider) return fail(request, reply, 'UNKNOWN_PROVIDER');
    let client: oidc.Configuration;
    try {
      client = await clientFor(provider);
    } catch (err) {
      request.log.warn({ err: (err as Error).message, provider: providerId }, 'SSO discovery failed');
      return fail(request, reply, 'PROVIDER_UNREACHABLE');
    }
    const verifier = oidc.randomPKCECodeVerifier();
    const state = oidc.randomState();
    const nonce = oidc.randomNonce();
    const url = oidc.buildAuthorizationUrl(client, {
      redirect_uri: redirectUri,
      scope: provider.scopes.includes('openid') ? provider.scopes : `openid ${provider.scopes}`,
      code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
      code_challenge_method: 'S256',
      state,
      nonce,
    });
    const { token } = issuePurposeToken('sso-state', { pid: providerId, tid: found.tenant_id, v: verifier, s: state, n: nonce }, config.jwtSecret, STATE_TTL_SECONDS);
    stateCookie(reply, token, STATE_TTL_SECONDS);
    return reply.redirect(url.href, 302);
  });

  app.get(CALLBACK_PATH, async (request, reply) => {
    if (!ctx.rateLimiter.checkRateLimit(request.ip, 'LOGIN_IP').allowed) return fail(request, reply, 'RATE_LIMITED');
    const claims = verifyPurposeToken('sso-state', readCookie(request, STATE_COOKIE), config.jwtSecret);
    if (!claims) return fail(request, reply, 'EXPIRED');
    const consumed = await db.query<{ ok: boolean }>('SELECT auth_consume_challenge($1, $2) AS ok', [purposeTokenHash(claims), new Date(claims.exp * 1000)]);
    if (!consumed.rows[0]?.ok) return fail(request, reply, 'EXPIRED');
    const q = request.query as Record<string, string | undefined>;
    if (q['error']) {
      request.log.info({ error: String(q['error']).slice(0, 100) }, 'SSO provider returned an error');
      return fail(request, reply, q['error'] === 'access_denied' ? 'CANCELLED' : 'PROVIDER_ERROR');
    }
    const providerId = String(claims['pid']);
    const tenantId = String(claims['tid']);
    const redirectUri = callbackUrl(request);
    if (!redirectUri) return fail(request, reply, 'NOT_CONFIGURED');

    const provider = await withTenant(db, tenantId, async tx =>
      (await tx.query<ProviderRow>('SELECT * FROM tenant_sso_providers WHERE provider_id = $1 AND enabled', [providerId])).rows[0]
    );
    if (!provider) return fail(request, reply, 'UNKNOWN_PROVIDER');

    let subject: string;
    let email: string | null;
    let emailVerified: boolean;
    try {
      const client = await clientFor(provider);
      // The provider's response is checked against our own registered callback address, never the Host header.
      const current = new URL(redirectUri);
      for (const [k, v] of Object.entries(q)) if (typeof v === 'string') current.searchParams.set(k, v);
      const tokens = await oidc.authorizationCodeGrant(client, current, {
        pkceCodeVerifier: String(claims['v']),
        expectedState: String(claims['s']),
        expectedNonce: String(claims['n']),
        idTokenExpected: true,
      });
      const idClaims = tokens.claims();
      if (!idClaims?.sub) throw new Error('no subject in ID token');
      subject = String(idClaims.sub);
      email = typeof idClaims['email'] === 'string' ? idClaims['email'].toLowerCase() : null;
      emailVerified = idClaims['email_verified'] === true || idClaims['email_verified'] === 'true';
    } catch (err) {
      request.log.warn({ err: (err as Error).message, provider: providerId }, 'SSO code exchange failed');
      return fail(request, reply, 'PROVIDER_ERROR');
    }

    const domainOk = (e: string | null) => !provider.allowed_domains.length || (!!e && provider.allowed_domains.includes(e.split('@')[1] ?? ''));
    const outcome = await withTenant(db, tenantId, async tx => {
      const linked = await tx.query<{ user_id: string }>('SELECT user_id FROM user_identities WHERE provider_id = $1 AND subject = $2', [providerId, subject]);
      let userId = linked.rows[0]?.user_id ?? null;
      if (!userId) {
        if (!provider.link_by_email || !email || !emailVerified) return { error: 'NOT_LINKED' as const };
        if (!domainOk(email)) return { error: 'DOMAIN_NOT_ALLOWED' as const };
        const match = await tx.query<{ user_id: string }>('SELECT user_id FROM users WHERE lower(email::text) = $1 LIMIT 2', [email]);
        if (match.rows.length !== 1) return { error: 'NOT_LINKED' as const };
        userId = match.rows[0].user_id;
        await tx.query(
          `INSERT INTO user_identities (tenant_id, user_id, provider_id, subject, email) VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (provider_id, subject) DO NOTHING`,
          [tenantId, userId, providerId, subject, email]
        );
        await writeAudit(tx, {
          tenantId, actorId: userId, actorRole: 'UNAUTHENTICATED', action: 'SSO_IDENTITY_LINKED', entityType: 'USER', entityId: userId,
          requestId: request.id, after: { provider: provider.name, email },
        });
      } else if (!domainOk(email) && provider.allowed_domains.length && email) {
        return { error: 'DOMAIN_NOT_ALLOWED' as const };
      }
      const acct = (
        await tx.query<{ is_active: boolean; status: string; locked_until: Date | null }>(
          'SELECT u.is_active, u.status, c.locked_until FROM users u LEFT JOIN user_credentials c ON c.user_id = u.user_id WHERE u.user_id = $1',
          [userId]
        )
      ).rows[0];
      if (!acct || !acct.is_active || acct.status !== 'ACTIVE') return { error: 'ACCOUNT_DISABLED' as const, userId };
      if (acct.locked_until && acct.locked_until.getTime() > Date.now()) return { error: 'ACCOUNT_LOCKED' as const, userId };
      await tx.query('UPDATE user_identities SET last_login_at = now(), email = COALESCE($3, email) WHERE provider_id = $1 AND subject = $2', [providerId, subject, email]);
      return { userId };
    });

    if ('error' in outcome) {
      if (outcome.userId) {
        await withTenant(db, tenantId, tx =>
          writeAudit(tx, {
            tenantId, actorId: outcome.userId!, actorRole: 'UNAUTHENTICATED', action: 'LOGIN_FAILED', entityType: 'USER',
            entityId: outcome.userId!, requestId: request.id, reason: `single sign-on: ${outcome.error}`,
          })
        );
      }
      request.log.warn({ provider: providerId, reason: outcome.error }, 'SSO sign-in refused');
      return fail(request, reply, String(outcome.error));
    }
    try {
      await deps.completeLogin(outcome.userId!, tenantId, request, reply, `single sign-on (${provider.name})`);
    } catch {
      return fail(request, reply, 'ACCOUNT_DISABLED');
    }
    // completeLogin set the session cookies; clear the state cookie alongside them and go to the console.
    const existing = reply.getHeader('Set-Cookie');
    const list = Array.isArray(existing) ? existing.map(String) : existing ? [String(existing)] : [];
    reply.header('Set-Cookie', [...list, [`${STATE_COOKIE}=`, `Path=${STATE_PATH}`, 'HttpOnly', 'SameSite=Lax', 'Max-Age=0', ...(secureCookies ? ['Secure'] : [])].join('; ')]);
    return reply.redirect(`${publicBaseUrl(request, config.env) ?? ''}/#/`, 302);
  });

  // ---------------------------------------------------------------------------- administration

  const tenantWide = (user: AuthenticatedUser) => [user.role, ...(user.roles ?? [])].some(r => TENANT_WIDE_ROLES.includes(r));
  const requireTenantWide = (user: AuthenticatedUser) => {
    authorize(user, 'USER_MANAGE');
    if (!tenantWide(user)) throw new HttpError(403, 'FORBIDDEN', 'Only organization-wide administrators change single sign-on.');
  };
  const view = (r: ProviderRow & { linked?: number }) => ({
    id: r.provider_id,
    name: r.name,
    issuerUrl: r.issuer_url,
    clientId: r.client_id,
    hasClientSecret: !!r.client_secret_encrypted,
    scopes: r.scopes,
    allowedDomains: r.allowed_domains,
    linkByEmail: r.link_by_email,
    enabled: r.enabled,
    linkedUsers: r.linked ?? 0,
    updatedAt: r.updated_at,
  });
  const audit = (tx: Tx, user: AuthenticatedUser, request: FastifyRequest, action: string, id: string, after?: Record<string, unknown>) =>
    writeAudit(tx, { tenantId: user.tenantId, actorId: user.userId, actorRole: user.role, action, entityType: 'SSO_PROVIDER', entityId: id, requestId: request.id, after });
  const checkIssuer = (issuer: string) => {
    if (!issuerAllowed(issuer, config.env)) throw new HttpError(400, 'VALIDATION_ERROR', 'The issuer address must start with https://.');
  };

  app.get('/api/v1/admin/sso-providers', async request =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'USER_MANAGE');
      const { rows } = await tx.query<ProviderRow & { linked: number }>(
        `SELECT p.*, (SELECT count(*)::int FROM user_identities i WHERE i.provider_id = p.provider_id) AS linked
           FROM tenant_sso_providers p ORDER BY p.name`
      );
      return { items: rows.map(view), callbackUrl: callbackUrl(request), canEdit: tenantWide(user) };
    })
  );

  app.post('/api/v1/admin/sso-providers', async (request, reply) =>
    ctx.asUser(request, async (tx, user) => {
      requireTenantWide(user);
      const body = ProviderBody.parse(request.body);
      checkIssuer(body.issuerUrl);
      const dup = await tx.query('SELECT 1 FROM tenant_sso_providers WHERE lower(name) = lower($1)', [body.name]);
      if (dup.rowCount) throw new HttpError(409, 'DUPLICATE', 'A provider with this name already exists.');
      const { rows } = await tx.query<ProviderRow>(
        `INSERT INTO tenant_sso_providers (tenant_id, name, issuer_url, client_id, client_secret_encrypted, scopes, allowed_domains, link_by_email, enabled, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
        [
          user.tenantId, body.name, body.issuerUrl.replace(/\/+$/, ''), body.clientId,
          body.clientSecret ? encryptSecret(body.clientSecret, key) : null,
          body.scopes, body.allowedDomains, body.linkByEmail, body.enabled, user.userId,
        ]
      );
      await audit(tx, user, request, 'SSO_PROVIDER_CREATED', rows[0].provider_id, { name: body.name, issuer: body.issuerUrl });
      reply.code(201);
      return view(rows[0]);
    })
  );

  app.put('/api/v1/admin/sso-providers/:id', async request =>
    ctx.asUser(request, async (tx, user) => {
      requireTenantWide(user);
      const id = (request.params as { id: string }).id;
      if (!isUuid(id)) throw notFound('Provider');
      const body = ProviderBody.parse(request.body);
      checkIssuer(body.issuerUrl);
      const secretSql = body.clientSecret === undefined || body.clientSecret === null ? 'client_secret_encrypted' : '$9';
      const { rows } = await tx.query<ProviderRow>(
        `UPDATE tenant_sso_providers SET name = $2, issuer_url = $3, client_id = $4, scopes = $5, allowed_domains = $6, link_by_email = $7, enabled = $8,
                client_secret_encrypted = ${secretSql}, updated_at = now()
          WHERE provider_id = $1 RETURNING *`,
        [
          id, body.name, body.issuerUrl.replace(/\/+$/, ''), body.clientId, body.scopes, body.allowedDomains, body.linkByEmail, body.enabled,
          ...(secretSql === '$9' ? [body.clientSecret ? encryptSecret(body.clientSecret, key) : null] : []),
        ]
      );
      if (!rows[0]) throw notFound('Provider');
      discovered.delete(id);
      await audit(tx, user, request, 'SSO_PROVIDER_UPDATED', id, { name: body.name, issuer: body.issuerUrl, enabled: body.enabled, secretChanged: secretSql === '$9' });
      return view(rows[0]);
    })
  );

  app.delete('/api/v1/admin/sso-providers/:id', async request =>
    ctx.asUser(request, async (tx, user) => {
      requireTenantWide(user);
      const id = (request.params as { id: string }).id;
      if (!isUuid(id)) throw notFound('Provider');
      const { rows } = await tx.query<{ name: string }>('DELETE FROM tenant_sso_providers WHERE provider_id = $1 RETURNING name', [id]);
      if (!rows[0]) throw notFound('Provider');
      discovered.delete(id);
      await audit(tx, user, request, 'SSO_PROVIDER_DELETED', id, { name: rows[0].name });
      return { id };
    })
  );
}
