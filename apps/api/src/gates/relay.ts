/**
 * Gate barrier relay: sends signed commands to barrier controllers over HTTP(S).
 *
 * Request (POST to the device's endpoint URL, JSON body):
 *   { "version": 1, "commandId", "action": "OPEN" | "PING", "direction": "ENTRY" | "EXIT" | null,
 *     "trigger": "MANUAL" | "AUTOMATIC" | "TEST", "gate": { "id", "code", "name" }, "device": { "code" },
 *     "reason", "issuedAt", "expiresAt" }
 * Headers:
 *   X-VMS-Timestamp: <unix seconds>
 *   X-VMS-Signature: v1=<hex HMAC-SHA256(device secret, "<timestamp>.<raw body>")>
 *   Idempotency-Key: <commandId>
 * The controller must check the signature (constant-time), refuse timestamps more than 30 s away from
 * its clock, refuse anything past expiresAt, and act on each commandId once. Any 2xx answer is success.
 *
 * Commands are never retried after they expire (default 15 s): a barrier opening late is unsafe.
 * Redirects are not followed. Every command is recorded in gate_commands, and the device's last
 * status is kept for the Gates screen.
 */
import { createHmac } from 'node:crypto';
import pg from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import type { ApiConfig } from '../config.js';
import { withTenant, type Db } from '../db.js';
import { decryptSecret, deriveMfaKey } from '../security/totp.js';

export const COMMAND_TTL_SECONDS = 15;
const RELAY_CONCURRENCY = 4;
const RELAY_BACKLOG = 500;
export const GRANTED_CHANNEL = 'vms_gate_granted';

export function signGateCommand(secret: string, timestamp: string, body: string): string {
  return `v1=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

export interface OpenRequest {
  tenantId: string;
  gateId: string;
  direction: 'ENTRY' | 'EXIT' | null;
  trigger: 'MANUAL' | 'AUTOMATIC' | 'TEST';
  action?: 'OPEN' | 'PING';
  reason?: string | null;
  userId?: string | null;
  userName?: string | null;
  sourceDomain?: string | null;
  sourceTransactionId?: string | null;
  sourceEventId?: string | null;
}

export interface CommandResult {
  commandId: string;
  status: 'DONE' | 'FAILED' | 'EXPIRED';
  responseCode?: number;
  error?: string;
  durationMs?: number;
}

type DeviceRow = {
  device_id: string;
  device_code: string;
  endpoint_url: string | null;
  secret_encrypted: string | null;
  timeout_ms: number;
  auto_open_on_entry: boolean;
  auto_open_on_exit: boolean;
  gate_code: string;
  gate_name: string;
};

export class GateRelay {
  private readonly key: Buffer;
  private listener: pg.Client | null = null;
  private stopped = false;
  /**
   * Granted events waiting to be looked at. A burst (a bulk import, a crowd at shift change) must not take every
   * database connection: at most RELAY_CONCURRENCY run at once, and past RELAY_BACKLOG the oldest are dropped —
   * by then they are older than a barrier command may be (COMMAND_TTL_SECONDS) and would be skipped anyway.
   */
  private readonly queue: Array<{ t: string; e: string }> = [];
  private running = 0;
  private dropped = 0;

  constructor(
    private readonly db: Db,
    readonly config: ApiConfig,
    private readonly log?: FastifyBaseLogger
  ) {
    this.key = deriveMfaKey(config.mfaEncryptionKey ?? config.jwtSecret);
  }

  /** The active controller of a gate, if it can be reached. */
  private async device(tenantId: string, gateId: string): Promise<DeviceRow | null> {
    return withTenant(this.db, tenantId, async tx => {
      const { rows } = await tx.query<DeviceRow>(
        `SELECT d.device_id, d.device_code, d.endpoint_url, d.secret_encrypted, d.timeout_ms, d.auto_open_on_entry, d.auto_open_on_exit,
                g.code AS gate_code, g.name AS gate_name
           FROM gate_devices d JOIN gates g ON g.gate_id = d.gate_id
          WHERE d.gate_id = $1 AND d.is_active AND d.endpoint_url IS NOT NULL AND d.secret_encrypted IS NOT NULL`,
        [gateId]
      );
      return rows[0] ?? null;
    });
  }

  /** Records a command and sends it. Null when the gate has no controller (or the event was already handled). */
  async command(req: OpenRequest): Promise<CommandResult | null> {
    const dev = await this.device(req.tenantId, req.gateId);
    if (!dev) return null;
    const action = req.action ?? 'OPEN';
    const created = await withTenant(this.db, req.tenantId, async tx => {
      const { rows } = await tx.query<{ command_id: string; created_at: Date; expires_at: Date }>(
        `INSERT INTO gate_commands (tenant_id, gate_id, device_id, action, direction, trigger, reason, source_domain, source_transaction_id, source_event_id,
                                    requested_by, requested_by_name, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now() + make_interval(secs => $13))
         ON CONFLICT (source_event_id) DO NOTHING
         RETURNING command_id, created_at, expires_at`,
        [
          req.tenantId, req.gateId, dev.device_id, action, req.direction, req.trigger, req.reason ?? null, req.sourceDomain ?? null,
          req.sourceTransactionId ?? null, req.sourceEventId ?? null, req.userId ?? null, req.userName ?? null, COMMAND_TTL_SECONDS,
        ]
      );
      return rows[0] ?? null;
    });
    if (!created) return null;

    const body = JSON.stringify({
      version: 1,
      commandId: created.command_id,
      action,
      direction: req.direction,
      trigger: req.trigger,
      gate: { id: req.gateId, code: dev.gate_code, name: dev.gate_name },
      device: { code: dev.device_code },
      reason: req.reason ?? null,
      issuedAt: created.created_at.toISOString(),
      expiresAt: created.expires_at.toISOString(),
    });
    const started = Date.now();
    let result: CommandResult;
    if (Date.now() >= created.expires_at.getTime()) {
      result = { commandId: created.command_id, status: 'EXPIRED' };
    } else {
      try {
        const secret = decryptSecret(dev.secret_encrypted!, this.key);
        const ts = String(Math.floor(Date.now() / 1000));
        const timeout = Math.min(dev.timeout_ms, created.expires_at.getTime() - Date.now());
        const res = await fetch(dev.endpoint_url!, {
          method: 'POST',
          redirect: 'manual',
          signal: AbortSignal.timeout(Math.max(200, timeout)),
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'VMS-Gate-Relay/1',
            'X-VMS-Timestamp': ts,
            'X-VMS-Signature': signGateCommand(secret, ts, body),
            'Idempotency-Key': created.command_id,
          },
          body,
        });
        await res.arrayBuffer().catch(() => undefined);
        result =
          res.status >= 200 && res.status < 300
            ? { commandId: created.command_id, status: 'DONE', responseCode: res.status }
            : { commandId: created.command_id, status: 'FAILED', responseCode: res.status, error: `controller answered ${res.status}` };
      } catch (err) {
        const e = err as Error;
        const message = e.name === 'TimeoutError' || e.name === 'AbortError' ? 'controller did not answer in time' : `could not reach the controller (${e.message.slice(0, 120)})`;
        result = { commandId: created.command_id, status: 'FAILED', error: message };
      }
    }
    result.durationMs = Date.now() - started;
    await withTenant(this.db, req.tenantId, async tx => {
      await tx.query(
        `UPDATE gate_commands SET status = $2, response_code = $3, error = $4, duration_ms = $5, completed_at = now() WHERE command_id = $1`,
        [result.commandId, result.status, result.responseCode ?? null, result.error ?? null, result.durationMs]
      );
      await tx.query(
        `UPDATE gate_devices SET last_status = $2::varchar, last_error = $3, last_seen_at = CASE WHEN $2::varchar = 'DONE' THEN now() ELSE last_seen_at END, updated_at = now()
          WHERE device_id = $1`,
        [dev.device_id, result.status === 'DONE' ? 'DONE' : 'FAILED', result.error ?? null]
      );
    }).catch(err => this.log?.error({ err }, 'gate command result could not be recorded'));
    if (result.status !== 'DONE') this.log?.warn({ gate: req.gateId, command: result.commandId, error: result.error }, 'gate command failed');
    return result;
  }

  /** A gate event was granted (visitor, contractor or delivery let through): open the barrier if the gate does that automatically. */
  async onGranted(tenantId: string, eventId: string): Promise<CommandResult | null> {
    const ev = await withTenant(this.db, tenantId, async tx => {
      const { rows } = await tx.query<{ gate_id: string; event_type: string; source_domain: string; source_transaction_id: string; event_timestamp: Date }>(
        `SELECT gate_id, event_type, source_domain, source_transaction_id, event_timestamp FROM gate_events WHERE event_id = $1 AND result = 'GRANTED'`,
        [eventId]
      );
      return rows[0] ?? null;
    });
    if (!ev?.gate_id) return null;
    if (Date.now() - ev.event_timestamp.getTime() > COMMAND_TTL_SECONDS * 1000) return null;
    const direction = /EXIT/.test(ev.event_type) ? 'EXIT' : 'ENTRY';
    const dev = await this.device(tenantId, ev.gate_id);
    if (!dev || !(direction === 'ENTRY' ? dev.auto_open_on_entry : dev.auto_open_on_exit)) return null;
    return this.command({
      tenantId,
      gateId: ev.gate_id,
      direction,
      trigger: 'AUTOMATIC',
      reason: `${ev.source_domain.toLowerCase()} ${direction.toLowerCase()} recorded`,
      sourceDomain: ev.source_domain,
      sourceTransactionId: ev.source_transaction_id,
      sourceEventId: eventId,
    });
  }

  private enqueue(t: string, e: string): void {
    this.queue.push({ t, e });
    if (this.queue.length > RELAY_BACKLOG) {
      this.queue.shift();
      if (this.dropped++ === 0) this.log?.warn('gate relay is behind: older granted events were skipped (too old to open a barrier)');
    }
    this.drain();
  }

  private drain(): void {
    while (this.running < RELAY_CONCURRENCY && this.queue.length && !this.stopped) {
      const next = this.queue.shift()!;
      this.running++;
      void this.onGranted(next.t, next.e)
        .catch(err => this.log?.error({ err }, 'automatic gate opening failed'))
        .finally(() => {
          this.running--;
          if (!this.queue.length) this.dropped = 0;
          this.drain();
        });
    }
  }

  /** Listens for granted gate events (sent by the database after commit). Reconnects on failure. */
  async listen(): Promise<void> {
    if (this.stopped) return;
    const client = new pg.Client({ connectionString: this.config.databaseUrl, ssl: this.config.databaseSsl ? { rejectUnauthorized: true } : undefined, application_name: 'vms-gate-relay' });
    const retry = () => {
      if (this.stopped) return;
      this.listener = null;
      setTimeout(() => void this.listen().catch(() => undefined), 5000).unref();
    };
    client.on('error', err => {
      this.log?.warn({ err: err.message }, 'gate relay listener lost its connection; reconnecting');
      client.end().catch(() => undefined);
      retry();
    });
    client.on('notification', msg => {
      if (msg.channel !== GRANTED_CHANNEL || !msg.payload) return;
      let p: { t?: string; e?: string };
      try {
        p = JSON.parse(msg.payload);
      } catch {
        return;
      }
      if (typeof p.t === 'string' && typeof p.e === 'string') this.enqueue(p.t, p.e);
    });
    try {
      await client.connect();
      await client.query(`LISTEN ${GRANTED_CHANNEL}`);
      this.listener = client;
    } catch (err) {
      this.log?.warn({ err: (err as Error).message }, 'gate relay listener could not connect; retrying');
      client.end().catch(() => undefined);
      retry();
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.queue.length = 0;
    await this.listener?.end().catch(() => undefined);
    this.listener = null;
  }
}
