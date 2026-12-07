/**
 * Passkeys (WebAuthn). A passkey is a key pair kept by the phone, laptop or security key; the server
 * stores only the public key. Signing in with one needs the device and its screen lock (user
 * verification is required), so it counts as two-step sign-in on its own.
 *
 *   GET  /api/v1/auth/passkeys                     — the signed-in user's passkeys
 *   POST /api/v1/auth/passkeys/register/options    — start adding one (current password required)
 *   POST /api/v1/auth/passkeys/register/verify     — finish adding it
 *   POST /api/v1/auth/passkeys/:id/remove          — remove one (current password required)
 *   POST /api/v1/auth/passkeys/login/options       — public: start a passkey sign-in
 *   POST /api/v1/auth/passkeys/login/verify        — public: finish it; returns a session like /login
 *
 * Challenges are signed tokens (no server session) and each is accepted once (auth_consume_challenge).
 * The relying party (the site the passkey belongs to) is WEBAUTHN_RP_ID / WEBAUTHN_ORIGIN, else the
 * host of PUBLIC_BASE_URL. Production refuses to guess it from the request.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import type { RouteContext } from '../app.js';
import { writeAudit } from '../audit.js';
import type { AuthenticatedUser } from '../context.js';
import { isUuid, withTenant, type Tx } from '../db.js';
import { HttpError, notFound } from '../errors.js';
import { issuePurposeToken, purposeTokenHash, verifyPurposeToken, type SignedPurposeClaims } from '../security/tokens.js';

const CHALLENGE_TTL_SECONDS = 300;
const MAX_PASSKEYS = 10;
const RP_NAME = 'VMS Enterprise';
const FAILED = 'That passkey could not be used to sign in. Try again, or sign in with your password.';

export interface RelyingParty {
  rpID: string;
  origins: string[];
}

/** Works out which site passkeys belong to. Null when it cannot be known safely (production without settings). */
export function relyingParty(request: FastifyRequest, env: string): RelyingParty | null {
  const rpId = process.env['WEBAUTHN_RP_ID']?.trim();
  const originList = (process.env['WEBAUTHN_ORIGIN'] ?? '')
    .split(',')
    .map(s => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  const base = process.env['PUBLIC_BASE_URL']?.trim().replace(/\/+$/, '');
  if (rpId || originList.length || base) {
    const origins = originList.length ? originList : base ? [new URL(base).origin] : [];
    const id = rpId || (origins[0] ? new URL(origins[0]).hostname : '');
    return id && origins.length ? { rpID: id, origins } : null;
  }
  if (env === 'production') return null;
  // Development: the page's own origin (the Vite dev server proxies to the API on another port).
  const header = typeof request.headers.origin === 'string' ? request.headers.origin : `${request.protocol}://${request.host}`;
  try {
    const origin = new URL(header).origin;
    return { rpID: new URL(origin).hostname, origins: [origin] };
  } catch {
    return null;
  }
}

const RegisterOptionsBody = z.object({ currentPassword: z.string().min(1).max(256) });
const RegisterVerifyBody = z.object({
  token: z.string().min(10).max(4096),
  name: z.string().trim().min(1).max(100),
  response: z.record(z.string(), z.unknown()),
});
const RemoveBody = z.object({ currentPassword: z.string().min(1).max(256) });
const LoginVerifyBody = z.object({ token: z.string().min(10).max(4096), response: z.record(z.string(), z.unknown()) });

export interface PasskeyDeps {
  requireCurrentPassword(tx: Tx, user: AuthenticatedUser, password: string, request: FastifyRequest): Promise<void>;
  completeLogin(userId: string, tenantId: string, request: FastifyRequest, reply: FastifyReply, how: string | null): Promise<unknown>;
}

export async function registerPasskeyRoutes(app: FastifyInstance, ctx: RouteContext, deps: PasskeyDeps): Promise<void> {
  const { config, db } = ctx;
  const secret = config.jwtSecret;

  const rpOrFail = (request: FastifyRequest): RelyingParty => {
    const rp = relyingParty(request, config.env);
    if (!rp) {
      request.log.error('passkeys need PUBLIC_BASE_URL (or WEBAUTHN_RP_ID and WEBAUTHN_ORIGIN) in production');
      throw new HttpError(503, 'PASSKEYS_NOT_CONFIGURED', 'Passkeys are not set up on this server yet. Sign in with your password.');
    }
    return rp;
  };

  /** Accepts a challenge token once. */
  const consume = async (claims: SignedPurposeClaims): Promise<boolean> => {
    const { rows } = await db.query<{ ok: boolean }>('SELECT auth_consume_challenge($1, $2) AS ok', [
      purposeTokenHash(claims),
      new Date(claims.exp * 1000),
    ]);
    return rows[0]?.ok === true;
  };

  const audit = (tx: Tx, user: AuthenticatedUser, request: FastifyRequest, action: string, entityId: string, after?: Record<string, unknown>) =>
    writeAudit(tx, { tenantId: user.tenantId, actorId: user.userId, actorRole: user.role, action, entityType: 'USER', entityId, requestId: request.id, after });

  app.get('/api/v1/auth/passkeys', async request =>
    ctx.asUser(request, async (tx, user) => {
      const { rows } = await tx.query(
        `SELECT passkey_id AS id, name, device_type AS "deviceType", backed_up AS "backedUp", created_at AS "createdAt", last_used_at AS "lastUsedAt"
           FROM user_passkeys WHERE user_id = $1 ORDER BY created_at`,
        [user.userId]
      );
      return { items: rows, available: relyingParty(request, config.env) !== null };
    })
  );

  app.post('/api/v1/auth/passkeys/register/options', async request => {
    const rp = rpOrFail(request);
    return ctx.asUser(request, async (tx, user) => {
      const body = RegisterOptionsBody.parse(request.body);
      await deps.requireCurrentPassword(tx, user, body.currentPassword, request);
      const existing = await tx.query<{ credential_id: string; transports: string[] }>(
        'SELECT credential_id, transports FROM user_passkeys WHERE user_id = $1',
        [user.userId]
      );
      if (existing.rows.length >= MAX_PASSKEYS) {
        throw new HttpError(409, 'TOO_MANY_PASSKEYS', `You can have up to ${MAX_PASSKEYS} passkeys. Remove one you no longer use first.`);
      }
      const options = await generateRegistrationOptions({
        rpName: RP_NAME,
        rpID: rp.rpID,
        userName: user.username,
        userDisplayName: user.fullName || user.username,
        userID: new Uint8Array(Buffer.from(user.userId.replace(/-/g, ''), 'hex')),
        attestationType: 'none',
        excludeCredentials: existing.rows.map(r => ({ id: r.credential_id, transports: r.transports })),
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
        timeout: CHALLENGE_TTL_SECONDS * 1000,
      });
      const { token } = issuePurposeToken('passkey-register', { ch: options.challenge, uid: user.userId, tid: user.tenantId, rp: rp.rpID }, secret, CHALLENGE_TTL_SECONDS);
      return { options, token };
    });
  });

  app.post('/api/v1/auth/passkeys/register/verify', async (request, reply) => {
    const rp = rpOrFail(request);
    return ctx.asUser(request, async (tx, user) => {
      const body = RegisterVerifyBody.parse(request.body);
      const claims = verifyPurposeToken('passkey-register', body.token, secret);
      if (!claims || claims['uid'] !== user.userId || claims['rp'] !== rp.rpID) {
        throw new HttpError(400, 'PASSKEY_CHALLENGE_INVALID', 'This request has expired. Start adding the passkey again.');
      }
      let result;
      try {
        result = await verifyRegistrationResponse({
          response: body.response as unknown as RegistrationResponseJSON,
          expectedChallenge: String(claims['ch']),
          expectedOrigin: rp.origins,
          expectedRPID: rp.rpID,
          requireUserVerification: true,
        });
      } catch (err) {
        request.log.warn({ err: (err as Error).message }, 'passkey registration rejected');
        throw new HttpError(400, 'PASSKEY_REJECTED', 'The passkey could not be added. Try again.');
      }
      if (!result.verified) throw new HttpError(400, 'PASSKEY_REJECTED', 'The passkey could not be added. Try again.');
      if (!(await consume(claims))) throw new HttpError(400, 'PASSKEY_CHALLENGE_INVALID', 'This request was already used. Start adding the passkey again.');
      const info = result.registrationInfo;
      const inserted = await tx.query<{ passkey_id: string }>(
        `INSERT INTO user_passkeys (tenant_id, user_id, credential_id, public_key, sign_count, transports, device_type, backed_up, name)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (credential_id) DO NOTHING RETURNING passkey_id`,
        [
          user.tenantId,
          user.userId,
          info.credential.id,
          Buffer.from(info.credential.publicKey),
          info.credential.counter,
          (info.credential.transports ?? []).slice(0, 8),
          info.credentialDeviceType,
          info.credentialBackedUp,
          body.name,
        ]
      );
      if (!inserted.rows[0]) throw new HttpError(409, 'PASSKEY_EXISTS', 'This passkey is already registered.');
      await audit(tx, user, request, 'PASSKEY_ADDED', user.userId, { passkeyId: inserted.rows[0].passkey_id, name: body.name });
      reply.code(201);
      return { id: inserted.rows[0].passkey_id, name: body.name };
    });
  });

  app.post('/api/v1/auth/passkeys/:id/remove', async request =>
    ctx.asUser(request, async (tx, user) => {
      const id = (request.params as { id: string }).id;
      if (!isUuid(id)) throw notFound('Passkey');
      const body = RemoveBody.parse(request.body);
      await deps.requireCurrentPassword(tx, user, body.currentPassword, request);
      const removed = await tx.query<{ name: string }>('DELETE FROM user_passkeys WHERE passkey_id = $1 AND user_id = $2 RETURNING name', [id, user.userId]);
      if (!removed.rows[0]) throw notFound('Passkey');
      await audit(tx, user, request, 'PASSKEY_REMOVED', user.userId, { passkeyId: id, name: removed.rows[0].name });
      return { id };
    })
  );

  app.post('/api/v1/auth/passkeys/login/options', async request => {
    if (!ctx.rateLimiter.checkRateLimit(request.ip, 'LOGIN_IP').allowed) {
      throw new HttpError(429, 'RATE_LIMITED', 'Too many sign-in attempts. Please wait a minute and try again.');
    }
    const rp = rpOrFail(request);
    // No allowCredentials: the device offers the passkeys it holds for this site (no username needed,
    // and the response does not reveal which accounts exist).
    const options = await generateAuthenticationOptions({ rpID: rp.rpID, userVerification: 'required', timeout: CHALLENGE_TTL_SECONDS * 1000 });
    const { token } = issuePurposeToken('passkey-login', { ch: options.challenge, rp: rp.rpID }, secret, CHALLENGE_TTL_SECONDS);
    return { options, token };
  });

  app.post('/api/v1/auth/passkeys/login/verify', async (request, reply) => {
    if (!ctx.rateLimiter.checkRateLimit(request.ip, 'LOGIN_IP').allowed) {
      throw new HttpError(429, 'RATE_LIMITED', 'Too many sign-in attempts. Please wait a minute and try again.');
    }
    const rp = rpOrFail(request);
    const body = LoginVerifyBody.parse(request.body);
    const claims = verifyPurposeToken('passkey-login', body.token, secret);
    if (!claims || claims['rp'] !== rp.rpID) throw new HttpError(400, 'PASSKEY_CHALLENGE_INVALID', 'This sign-in has expired. Try again.');
    // Each challenge is spent on first use, whatever the outcome, so a captured response cannot be replayed.
    if (!(await consume(claims))) throw new HttpError(400, 'PASSKEY_CHALLENGE_INVALID', 'This sign-in was already used. Try again.');
    const response = body.response as unknown as AuthenticationResponseJSON;
    const credentialId = typeof response.id === 'string' ? response.id : '';
    if (!/^[A-Za-z0-9_-]{16,1400}$/.test(credentialId)) throw new HttpError(401, 'INVALID_CREDENTIALS', FAILED);

    const { rows } = await db.query<{ passkey_id: string; tenant_id: string; user_id: string; usable: boolean; locked_until: Date | null }>(
      'SELECT * FROM auth_lookup_passkey($1)',
      [credentialId]
    );
    const found = rows[0];
    if (!found) {
      request.log.warn('passkey sign-in with an unknown credential');
      throw new HttpError(401, 'INVALID_CREDENTIALS', FAILED);
    }
    if (!ctx.rateLimiter.checkRateLimit(`passkey:${found.user_id}`, 'LOGIN').allowed) {
      throw new HttpError(429, 'RATE_LIMITED', 'Too many sign-in attempts. Please wait a minute and try again.');
    }
    const locked = !!found.locked_until && found.locked_until.getTime() > Date.now();

    const outcome = await withTenant(db, found.tenant_id, async tx => {
      const pk = (
        await tx.query<{ public_key: Buffer; sign_count: string; transports: string[] }>(
          'SELECT public_key, sign_count, transports FROM user_passkeys WHERE passkey_id = $1 FOR UPDATE',
          [found.passkey_id]
        )
      ).rows[0];
      if (!pk) return { ok: false as const, reason: 'passkey removed' };
      if (!found.usable) return { ok: false as const, reason: 'account disabled' };
      if (locked) return { ok: false as const, reason: 'account locked' };
      let verified;
      try {
        verified = await verifyAuthenticationResponse({
          response,
          expectedChallenge: String(claims['ch']),
          expectedOrigin: rp.origins,
          expectedRPID: rp.rpID,
          requireUserVerification: true,
          credential: { id: credentialId, publicKey: new Uint8Array(pk.public_key), counter: Number(pk.sign_count), transports: pk.transports as never },
        });
      } catch (err) {
        request.log.warn({ err: (err as Error).message }, 'passkey assertion rejected');
        return { ok: false as const, reason: 'passkey check failed', countsAsFailure: true };
      }
      if (!verified.verified) return { ok: false as const, reason: 'passkey check failed', countsAsFailure: true };
      const stored = Number(pk.sign_count);
      const next = verified.authenticationInfo.newCounter;
      // A counter that goes backwards means the key may have been copied; refuse and leave it to an administrator.
      if (stored > 0 && next <= stored) return { ok: false as const, reason: 'passkey counter went backwards (possible clone)' };
      await tx.query('UPDATE user_passkeys SET sign_count = $2, last_used_at = now() WHERE passkey_id = $1', [found.passkey_id, next]);
      return { ok: true as const };
    });

    if (!outcome.ok) {
      if ('countsAsFailure' in outcome && outcome.countsAsFailure && !locked) {
        await db.query('SELECT auth_record_login_attempt($1, false, $2, $3)', [found.user_id, config.maxFailedLogins, config.lockoutMinutes]);
      }
      await withTenant(db, found.tenant_id, tx =>
        writeAudit(tx, {
          tenantId: found.tenant_id, actorId: found.user_id, actorRole: 'UNAUTHENTICATED', action: 'LOGIN_FAILED',
          entityType: 'USER', entityId: found.user_id, requestId: request.id, reason: `passkey: ${outcome.reason}`,
        })
      );
      throw new HttpError(401, 'INVALID_CREDENTIALS', FAILED);
    }
    return deps.completeLogin(found.user_id, found.tenant_id, request, reply, 'passkey');
  });
}
