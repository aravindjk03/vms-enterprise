/**
 * Notifications: a message is written to `notifications` inside the same transaction as the business change
 * that causes it (so a rolled-back change sends nothing), and an outbox event asks the worker to deliver it.
 * Delivery happens after commit, with retries; every attempt is kept in `notification_deliveries`.
 */
import type { Tx } from '../db.js';
import type { OutboxEvent } from '../jobs/outbox-worker.js';
import { channelStatus, normalizePhone, NotConfiguredError, PermanentDeliveryError, send, type Channel } from './transports.js';

export const DELIVER_EVENT = 'vms.notification.deliver.v1';
/** Attempts before a message is given up as FAILED (the outbox backs off between them). */
export const NOTIFY_MAX_ATTEMPTS = 6;

export { channelStatus, normalizePhone };

export interface Message {
  subject: string;
  body: string;
  /** Shorter text for SMS; defaults to the subject plus body. */
  sms?: string;
  kind: string;
  relatedType?: string;
  relatedId?: string;
  /** The body carries a secret (one-time link): it is removed from the record once sent. */
  sensitive?: boolean;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

async function channelId(tx: Tx, code: Channel): Promise<string> {
  const { rows } = await tx.query<{ channel_id: string }>('SELECT channel_id FROM notification_channels WHERE code = $1', [code]);
  if (!rows[0]) throw new Error(`notification channel ${code} missing (migration 014)`);
  return rows[0].channel_id;
}

/** Queues one message to one address. Returns the notification id. */
export async function queueMessage(
  tx: Tx,
  tenantId: string,
  channel: Channel,
  to: string,
  msg: Message,
  recipientUserId: string | null = null
): Promise<string> {
  const body = channel === 'SMS' ? (msg.sms ?? `${msg.subject}. ${msg.body}`).slice(0, 1500) : msg.body;
  const { rows } = await tx.query<{ notification_id: string }>(
    `INSERT INTO notifications (tenant_id, recipient_user_id, recipient_contact, channel_id, subject, body, kind, related_type, related_id, sensitive)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING notification_id`,
    [tenantId, recipientUserId, to, await channelId(tx, channel), msg.subject.slice(0, 255), body, msg.kind, msg.relatedType ?? null, msg.relatedId ?? null, !!msg.sensitive]
  );
  const id = rows[0].notification_id;
  await tx.query('INSERT INTO workflow_outbox_events (tenant_id, event_type, payload, idempotency_key) VALUES ($1, $2, $3, $4)', [
    tenantId,
    DELIVER_EVENT,
    JSON.stringify({ notificationId: id }),
    id,
  ]);
  return id;
}

/** Tells a user, by e-mail and/or SMS as they chose. Users who turned both off get nothing. */
export async function notifyUser(tx: Tx, tenantId: string, userId: string, msg: Message, opts: { force?: Channel[] } = {}): Promise<number> {
  const { rows } = await tx.query<{ email: string; phone: string | null; notify_email: boolean; notify_sms: boolean; is_active: boolean }>(
    'SELECT email, phone, notify_email, notify_sms, is_active FROM users WHERE user_id = $1',
    [userId]
  );
  const u = rows[0];
  if (!u || !u.is_active) return 0;
  let n = 0;
  const wantEmail = opts.force ? opts.force.includes('EMAIL') : u.notify_email;
  const wantSms = opts.force ? opts.force.includes('SMS') : u.notify_sms;
  if (wantEmail && EMAIL_RE.test(u.email)) {
    await queueMessage(tx, tenantId, 'EMAIL', u.email, msg, userId);
    n++;
  }
  const phone = normalizePhone(u.phone);
  if (wantSms && phone) {
    await queueMessage(tx, tenantId, 'SMS', phone, msg, userId);
    n++;
  }
  return n;
}

/** Tells a person who is not a user (a visitor, a technician) at the contacts on record. */
export async function notifyPerson(tx: Tx, tenantId: string, personId: string, msg: Message): Promise<number> {
  const { rows } = await tx.query<{ contact_type: string; contact_value: string }>(
    `SELECT DISTINCT ON (contact_type) contact_type, contact_value FROM person_contacts
      WHERE person_id = $1 AND contact_type IN ('EMAIL', 'PHONE') ORDER BY contact_type, is_primary DESC, created_at DESC`,
    [personId]
  );
  let n = 0;
  for (const c of rows) {
    if (c.contact_type === 'EMAIL' && EMAIL_RE.test(c.contact_value)) {
      await queueMessage(tx, tenantId, 'EMAIL', c.contact_value, msg);
      n++;
    }
    const phone = c.contact_type === 'PHONE' ? normalizePhone(c.contact_value) : null;
    if (phone) {
      await queueMessage(tx, tenantId, 'SMS', phone, msg);
      n++;
    }
  }
  return n;
}

interface NotificationRow {
  notification_id: string;
  tenant_id: string;
  recipient_contact: string;
  subject: string;
  body: string;
  status: string;
  attempts: number;
  sensitive: boolean;
  channel: Channel;
}

async function recordAttempt(tx: Tx, n: NotificationRow, attempt: number, status: string, response: string): Promise<void> {
  await tx.query(
    'INSERT INTO notification_deliveries (tenant_id, notification_id, attempt_number, status, provider_response) VALUES ($1, $2, $3, $4, $5)',
    [n.tenant_id, n.notification_id, attempt, status, response.slice(0, 1000)]
  );
}

/** Outbox handler: sends one queued message. Idempotent: a message already sent is never sent again. */
export async function deliverNotification(tx: Tx, event: OutboxEvent): Promise<void> {
  const id = String(event.payload['notificationId'] ?? '');
  const { rows } = await tx.query<NotificationRow>(
    `SELECT n.notification_id, n.tenant_id, n.recipient_contact, n.subject, n.body, n.status, n.attempts, n.sensitive, c.code AS channel
       FROM notifications n JOIN notification_channels c ON c.channel_id = n.channel_id
      WHERE n.notification_id = $1 FOR UPDATE OF n`,
    [id]
  );
  const n = rows[0];
  if (!n || n.status !== 'PENDING') return;
  // The outbox counts retries (a transient failure rolls this transaction back, so `attempts` would not).
  const attempt = Math.max(n.attempts, event.retryCount) + 1;
  const finish = async (status: string, error: string | null, providerId: string | null = null) => {
    await tx.query(
      `UPDATE notifications SET status = $2::text, attempts = $3::int, last_error = $4::text, provider_message_id = coalesce($5::text, provider_message_id),
              sent_at = CASE WHEN $2::text = 'SENT' THEN now() ELSE sent_at END,
              body = CASE WHEN sensitive AND $2::text IN ('SENT', 'FAILED', 'NOT_CONFIGURED') THEN '[removed: contained a one-time link]' ELSE body END
        WHERE notification_id = $1`,
      [n.notification_id, status, attempt, error, providerId]
    );
  };
  try {
    const result = await send(n.channel, { to: n.recipient_contact, subject: n.subject, body: n.body });
    await recordAttempt(tx, n, attempt, 'SENT', result.response);
    await finish('SENT', null, result.providerMessageId);
  } catch (err) {
    const message = (err as Error).message ?? String(err);
    if (err instanceof NotConfiguredError) {
      await recordAttempt(tx, n, attempt, 'NOT_CONFIGURED', message);
      await finish('NOT_CONFIGURED', message);
      return;
    }
    if (err instanceof PermanentDeliveryError || attempt >= NOTIFY_MAX_ATTEMPTS) {
      await recordAttempt(tx, n, attempt, 'FAILED', message);
      await finish('FAILED', message);
      return;
    }
    // Transient (server down, timeout): the outbox retries with back-off. The attempt count is kept on
    // the outbox row (this transaction is rolled back), and the message stays PENDING.
    throw err;
  }
}

/** Outbox handler for the service domain's "technician assigned" intent: tells the technician. */
export async function notifyTechnicianAssigned(tx: Tx, event: OutboxEvent): Promise<void> {
  const p = event.payload as { workOrderId?: string; technicianId?: string; plannedStart?: string; plannedEnd?: string };
  const { rows } = await tx.query<{ person_id: string; reference_number: string; site: string; equipment_tag: string }>(
    `SELECT t.person_id, w.reference_number, s.name AS site, w.equipment_tag
       FROM service_technicians t, service_work_orders w JOIN sites s ON s.site_id = w.site_id
      WHERE t.technician_id = $1 AND w.work_order_id = $2`,
    [p.technicianId, p.workOrderId]
  );
  const r = rows[0];
  if (!r) return;
  const when = p.plannedStart ? new Date(p.plannedStart).toUTCString().replace(':00 GMT', ' UTC') : 'the planned time';
  await notifyPerson(tx, event.tenantId, r.person_id, {
    kind: 'SERVICE_TECHNICIAN_ASSIGNED',
    relatedType: 'SERVICE_WORK_ORDER',
    relatedId: p.workOrderId,
    subject: `Work order ${r.reference_number} assigned to you`,
    body: `You are assigned to work order ${r.reference_number} (${r.equipment_tag}) at ${r.site}, from ${when}.\nPlease bring your ID; the gate checks you in against this work order.`,
    sms: `VMS: work order ${r.reference_number} at ${r.site}, ${when}. Bring your ID.`,
  });
}
