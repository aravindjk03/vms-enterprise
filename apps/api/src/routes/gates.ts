/**
 * Gates and barrier controllers.
 *   GET  /api/v1/gate-barriers                    — gates the user can see, with their controller's state (GATE_VIEW)
 *   GET  /api/v1/gates/:id/commands          — recent barrier commands (GATE_VIEW)
 *   POST /api/v1/gates/:id/open              — open the barrier now, with a reason (GATE_ACTUATE)
 *   POST /api/v1/gate-devices                — add a controller (SYSTEM_ADMIN_MANAGE); the secret is shown once
 *   PUT  /api/v1/gate-devices/:id            — change it (optionally rotate the secret)
 *   POST /api/v1/gate-devices/:id/test       — send a signed PING
 *   POST /api/v1/gate-devices/:id/deactivate — stop using it
 */
import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { RouteContext } from '../app.js';
import { writeAudit } from '../audit.js';
import { authorize, can, type AuthenticatedUser } from '../context.js';
import { isUuid, type Tx } from '../db.js';
import { HttpError, notFound } from '../errors.js';
import { GateRelay } from '../gates/relay.js';
import { deriveMfaKey, encryptSecret } from '../security/totp.js';
import { requireSite, siteScope } from './service/common.js';

declare module 'fastify' {
  interface FastifyInstance {
    gateRelay: GateRelay;
  }
}

const Uuid = z.string().refine(isUuid, 'Invalid id');
const DeviceBody = z.object({
  gateId: Uuid,
  deviceCode: z.string().trim().min(2).max(64).regex(/^[A-Za-z0-9._-]+$/, 'Letters, digits, dot, dash and underscore only'),
  name: z.string().trim().max(100).optional(),
  endpointUrl: z.string().trim().url().max(500),
  autoOpenOnEntry: z.boolean().default(false),
  autoOpenOnExit: z.boolean().default(false),
  timeoutMs: z.number().int().min(500).max(15000).default(3000),
  rotateSecret: z.boolean().optional(),
});
const OpenBody = z.object({ direction: z.enum(['ENTRY', 'EXIT']).default('ENTRY'), reason: z.string().trim().min(3).max(300) });

export function endpointAllowed(url: string, env: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.username || u.password || u.hash) return false;
  // Plant controllers sit on private networks, so private addresses are fine; cloud metadata services are not.
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (/^169\.254\./.test(host) || /^fe80:/.test(host) || host === 'metadata.google.internal' || host === 'metadata' || host === 'fd00:ec2::254') return false;
  if (u.protocol === 'https:') return true;
  // Controllers on a plant network often speak plain HTTP; commands are signed either way, but production
  // must opt in explicitly.
  return u.protocol === 'http:' && (env !== 'production' || process.env['GATE_RELAY_ALLOW_HTTP'] === 'true');
}

export async function registerGateDeviceRoutes(app: FastifyInstance, ctx: RouteContext): Promise<void> {
  const relay = new GateRelay(ctx.db, ctx.config, app.log);
  app.decorate('gateRelay', relay);
  app.addHook('onClose', async () => relay.stop());
  const key = deriveMfaKey(ctx.config.mfaEncryptionKey ?? ctx.config.jwtSecret);

  const audit = (tx: Tx, user: AuthenticatedUser, request: FastifyRequest, action: string, entityType: string, id: string, after?: Record<string, unknown>) =>
    writeAudit(tx, { tenantId: user.tenantId, actorId: user.userId, actorRole: user.role, action, entityType, entityId: id, requestId: request.id, after });

  const loadGate = async (tx: Tx, user: AuthenticatedUser, id: string) => {
    if (!isUuid(id)) throw notFound('Gate');
    const { rows } = await tx.query<{ gate_id: string; site_id: string; name: string; is_active: boolean }>(
      'SELECT gate_id, site_id, name, is_active FROM gates WHERE gate_id = $1',
      [id]
    );
    const g = rows[0];
    if (!g) throw notFound('Gate');
    const scope = siteScope(user);
    if (scope && !scope.includes(g.site_id)) throw notFound('Gate');
    return g;
  };
  const viewGates = (user: AuthenticatedUser) => {
    if (!can(user, 'GATE_VIEW') && !can(user, 'GATE_ACTUATE') && !can(user, 'SYSTEM_ADMIN_MANAGE')) throw new HttpError(403, 'FORBIDDEN', 'You do not have permission to see gates.');
  };
  const checkEndpoint = (url: string) => {
    if (!endpointAllowed(url, ctx.config.env)) {
      throw new HttpError(400, 'VALIDATION_ERROR', ctx.config.env === 'production' ? 'Use an https:// address (or set GATE_RELAY_ALLOW_HTTP=true for plant-network controllers).' : 'Use an http:// or https:// address.');
    }
  };

  app.get('/api/v1/gate-barriers', async request =>
    ctx.asUser(request, async (tx, user) => {
      viewGates(user);
      const { rows } = await tx.query(
        `SELECT g.gate_id AS id, g.code, g.name, g.gate_type AS "gateType", g.is_active AS "active", s.site_id AS "siteId", s.name AS "siteName",
                d.device_id AS "deviceId", d.device_code AS "deviceCode", d.name AS "deviceName", d.endpoint_url AS "endpointUrl",
                d.auto_open_on_entry AS "autoOpenOnEntry", d.auto_open_on_exit AS "autoOpenOnExit", d.timeout_ms AS "timeoutMs",
                d.last_status AS "lastStatus", d.last_seen_at AS "lastSeenAt", d.last_error AS "lastError",
                (SELECT count(*)::int FROM gate_events e WHERE e.gate_id = g.gate_id AND e.event_timestamp >= date_trunc('day', now())) AS "eventsToday",
                (SELECT max(e.event_timestamp) FROM gate_events e WHERE e.gate_id = g.gate_id) AS "lastEventAt"
           FROM gates g JOIN sites s ON s.site_id = g.site_id
           LEFT JOIN gate_devices d ON d.gate_id = g.gate_id AND d.is_active
          WHERE ($1::uuid[] IS NULL OR g.site_id = ANY($1))
          ORDER BY s.name, g.name`,
        [siteScope(user)]
      );
      const admin = can(user, 'SYSTEM_ADMIN_MANAGE');
      return {
        items: rows.map(r => (admin ? r : { ...r, endpointUrl: undefined, timeoutMs: undefined })),
        can: { open: can(user, 'GATE_ACTUATE'), configure: admin },
      };
    })
  );

  app.get('/api/v1/gates/:id/commands', async request =>
    ctx.asUser(request, async (tx, user) => {
      viewGates(user);
      const g = await loadGate(tx, user, (request.params as { id: string }).id);
      const { rows } = await tx.query(
        `SELECT command_id AS id, action, direction, trigger, reason, source_domain AS "sourceDomain", requested_by_name AS "requestedBy",
                created_at AS "createdAt", status, response_code AS "responseCode", error, duration_ms AS "durationMs"
           FROM gate_commands WHERE gate_id = $1 ORDER BY created_at DESC LIMIT 30`,
        [g.gate_id]
      );
      return { items: rows };
    })
  );

  app.post('/api/v1/gates/:id/open', async request => {
    const { user, gate, body } = await ctx.asUser(request, async (tx, user) => {
      authorize(user, 'GATE_ACTUATE');
      const body = OpenBody.parse(request.body);
      if (!ctx.rateLimiter.checkRateLimit(`gate-open:${user.userId}`, 'DEFAULT').allowed) throw new HttpError(429, 'RATE_LIMITED', 'Too many barrier commands. Please wait a minute.');
      const gate = await loadGate(tx, user, (request.params as { id: string }).id);
      requireSite(user, gate.site_id);
      if (!gate.is_active) throw new HttpError(409, 'GATE_INACTIVE', 'This gate is not in use.');
      return { user, gate, body };
    });
    const result = await relay.command({
      tenantId: user.tenantId, gateId: gate.gate_id, direction: body.direction, trigger: 'MANUAL', reason: body.reason,
      userId: user.userId, userName: user.fullName || user.username,
    });
    if (!result) throw new HttpError(409, 'NO_CONTROLLER', 'This gate has no barrier controller set up.');
    // Recorded after the attempt so the log says what really happened.
    await ctx.asUser(request, async (tx, u) => {
      await tx.query(
        `INSERT INTO gate_events (tenant_id, site_id, gate_id, source_domain, source_transaction_id, event_type, result, reason, actor_id)
         VALUES ($1, $2, $3, 'GATE', $4, 'MANUAL_OPEN', $5, $6, $7)`,
        [u.tenantId, gate.site_id, gate.gate_id, result.commandId, result.status === 'DONE' ? 'OVERRIDE' : 'FAILED', body.reason, u.userId]
      );
      await audit(tx, u, request, 'GATE_OPENED_MANUALLY', 'GATE', gate.gate_id, { direction: body.direction, reason: body.reason, result: result.status, commandId: result.commandId });
    });
    if (result.status !== 'DONE') throw new HttpError(502, 'BARRIER_NOT_OPENED', `The barrier did not confirm: ${result.error ?? 'no answer'}. Open it by hand and tell the supervisor.`);
    return result;
  });

  const deviceAdmin = (user: AuthenticatedUser) => authorize(user, 'SYSTEM_ADMIN_MANAGE');

  app.post('/api/v1/gate-devices', async (request, reply) =>
    ctx.asUser(request, async (tx, user) => {
      deviceAdmin(user);
      const body = DeviceBody.parse(request.body);
      checkEndpoint(body.endpointUrl);
      const gate = await loadGate(tx, user, body.gateId);
      const existing = await tx.query('SELECT 1 FROM gate_devices WHERE gate_id = $1 AND is_active', [gate.gate_id]);
      if (existing.rowCount) throw new HttpError(409, 'DEVICE_EXISTS', 'This gate already has a controller. Change that one, or stop using it first.');
      const dup = await tx.query('SELECT 1 FROM gate_devices WHERE device_code = $1', [body.deviceCode]);
      if (dup.rowCount) throw new HttpError(409, 'DUPLICATE', 'Another controller already has this code.');
      const secret = randomBytes(32).toString('base64url');
      const { rows } = await tx.query<{ device_id: string }>(
        `INSERT INTO gate_devices (tenant_id, site_id, gate_id, device_code, device_type, status, is_active, name, endpoint_url, secret_encrypted,
                                   auto_open_on_entry, auto_open_on_exit, timeout_ms, created_by)
         VALUES ($1, $2, $3, $4, 'BARRIER_RELAY', 'ACTIVE', TRUE, $5, $6, $7, $8, $9, $10, $11) RETURNING device_id`,
        [user.tenantId, gate.site_id, gate.gate_id, body.deviceCode, body.name ?? null, body.endpointUrl, encryptSecret(secret, key), body.autoOpenOnEntry, body.autoOpenOnExit, body.timeoutMs, user.userId]
      );
      await audit(tx, user, request, 'GATE_DEVICE_ADDED', 'GATE_DEVICE', rows[0].device_id, { gate: gate.name, deviceCode: body.deviceCode, endpointUrl: body.endpointUrl, autoOpenOnEntry: body.autoOpenOnEntry, autoOpenOnExit: body.autoOpenOnExit });
      reply.code(201);
      return { id: rows[0].device_id, secret, note: 'Enter this secret in the controller now. It is not shown again.' };
    })
  );

  app.put('/api/v1/gate-devices/:id', async request =>
    ctx.asUser(request, async (tx, user) => {
      deviceAdmin(user);
      const id = (request.params as { id: string }).id;
      if (!isUuid(id)) throw notFound('Controller');
      const body = DeviceBody.parse(request.body);
      checkEndpoint(body.endpointUrl);
      const current = (await tx.query<{ gate_id: string }>('SELECT gate_id FROM gate_devices WHERE device_id = $1 AND is_active', [id])).rows[0];
      if (!current) throw notFound('Controller');
      await loadGate(tx, user, current.gate_id);
      if (body.gateId !== current.gate_id) throw new HttpError(400, 'VALIDATION_ERROR', 'A controller cannot move to another gate; add a new one there.');
      const secret = body.rotateSecret ? randomBytes(32).toString('base64url') : null;
      await tx.query(
        `UPDATE gate_devices SET device_code = $2, name = $3, endpoint_url = $4, auto_open_on_entry = $5, auto_open_on_exit = $6, timeout_ms = $7,
                secret_encrypted = COALESCE($8, secret_encrypted), updated_at = now() WHERE device_id = $1`,
        [id, body.deviceCode, body.name ?? null, body.endpointUrl, body.autoOpenOnEntry, body.autoOpenOnExit, body.timeoutMs, secret ? encryptSecret(secret, key) : null]
      );
      await audit(tx, user, request, 'GATE_DEVICE_CHANGED', 'GATE_DEVICE', id, { endpointUrl: body.endpointUrl, autoOpenOnEntry: body.autoOpenOnEntry, autoOpenOnExit: body.autoOpenOnExit, secretRotated: !!secret });
      return secret ? { id, secret, note: 'Enter the new secret in the controller now. It is not shown again.' } : { id };
    })
  );

  app.post('/api/v1/gate-devices/:id/deactivate', async request =>
    ctx.asUser(request, async (tx, user) => {
      deviceAdmin(user);
      const id = (request.params as { id: string }).id;
      if (!isUuid(id)) throw notFound('Controller');
      const current = (await tx.query<{ gate_id: string }>('SELECT gate_id FROM gate_devices WHERE device_id = $1 AND is_active', [id])).rows[0];
      if (!current) throw notFound('Controller');
      await loadGate(tx, user, current.gate_id);
      await tx.query(`UPDATE gate_devices SET is_active = FALSE, status = 'INACTIVE', updated_at = now() WHERE device_id = $1`, [id]);
      await audit(tx, user, request, 'GATE_DEVICE_DEACTIVATED', 'GATE_DEVICE', id);
      return { id };
    })
  );

  app.post('/api/v1/gate-devices/:id/test', async request => {
    const { user, gateId } = await ctx.asUser(request, async (tx, user) => {
      deviceAdmin(user);
      const id = (request.params as { id: string }).id;
      if (!isUuid(id)) throw notFound('Controller');
      const d = (await tx.query<{ gate_id: string }>('SELECT gate_id FROM gate_devices WHERE device_id = $1 AND is_active', [id])).rows[0];
      if (!d) throw notFound('Controller');
      await loadGate(tx, user, d.gate_id);
      return { user, gateId: d.gate_id };
    });
    const result = await relay.command({ tenantId: user.tenantId, gateId, direction: null, trigger: 'TEST', action: 'PING', reason: 'connection test', userId: user.userId, userName: user.fullName });
    if (!result) throw new HttpError(409, 'NO_CONTROLLER', 'This controller is not complete.');
    return result;
  });
}
