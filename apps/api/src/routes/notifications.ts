/**
 * Notification settings and delivery log.
 *   GET/PUT /api/v1/account/notifications     — the signed-in user's phone and e-mail/SMS choices
 *   GET     /api/v1/admin/notifications        — USER_MANAGE: channel set-up and recent messages
 *   POST    /api/v1/admin/notifications/test   — USER_MANAGE: send a test message
 *   POST    /api/v1/admin/notifications/:id/retry — USER_MANAGE: retry a failed (non-sensitive) message
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { RouteContext } from '../app.js';
import { writeAudit } from '../audit.js';
import { authorize } from '../context.js';
import { isUuid } from '../db.js';
import { HttpError, notFound } from '../errors.js';
import { channelStatus, DELIVER_EVENT, normalizePhone, queueMessage } from '../notifications/index.js';

const Prefs = z.object({
  phone: z.string().trim().max(32).nullable().optional(),
  notifyEmail: z.boolean(),
  notifySms: z.boolean(),
});
const TestBody = z.object({ channel: z.enum(['EMAIL', 'SMS']), to: z.string().trim().min(3).max(255) });
const ListQuery = z.object({
  status: z.enum(['PENDING', 'SENT', 'FAILED', 'NOT_CONFIGURED']).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});

export async function registerNotificationRoutes(app: FastifyInstance, ctx: RouteContext): Promise<void> {
  const channels = () => {
    const s = channelStatus();
    return { email: s.EMAIL, sms: s.SMS };
  };

  app.get('/api/v1/account/notifications', async request =>
    ctx.asUser(request, async (tx, user) => {
      const { rows } = await tx.query<{ email: string; phone: string | null; notify_email: boolean; notify_sms: boolean }>(
        'SELECT email, phone, notify_email, notify_sms FROM users WHERE user_id = $1',
        [user.userId]
      );
      const u = rows[0];
      return { email: u.email, phone: u.phone, notifyEmail: u.notify_email, notifySms: u.notify_sms, channels: channels() };
    })
  );

  app.put('/api/v1/account/notifications', async request =>
    ctx.asUser(request, async (tx, user) => {
      const body = Prefs.parse(request.body);
      const phone = body.phone ? normalizePhone(body.phone) : null;
      if (body.phone && !phone) throw new HttpError(400, 'VALIDATION_ERROR', 'Enter the phone number with the country code, for example +1 313 555 0100.');
      if (body.notifySms && !phone) throw new HttpError(400, 'VALIDATION_ERROR', 'Add a mobile number to get text messages.');
      await tx.query('UPDATE users SET phone = $2, notify_email = $3, notify_sms = $4, updated_at = now() WHERE user_id = $1', [
        user.userId,
        phone,
        body.notifyEmail,
        body.notifySms,
      ]);
      await writeAudit(tx, {
        tenantId: user.tenantId, actorId: user.userId, actorRole: user.role, action: 'NOTIFICATION_PREFERENCES_CHANGED',
        entityType: 'USER', entityId: user.userId, requestId: request.id,
        after: { phone: phone ? `…${phone.slice(-4)}` : null, notifyEmail: body.notifyEmail, notifySms: body.notifySms },
      });
      return { phone, notifyEmail: body.notifyEmail, notifySms: body.notifySms };
    })
  );

  app.get('/api/v1/admin/notifications', async request =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'USER_MANAGE');
      const q = ListQuery.parse(request.query);
      const { rows } = await tx.query(
        `SELECT n.notification_id AS id, c.code AS channel, n.recipient_contact AS "to", n.subject, n.kind, n.status,
                n.attempts, n.last_error AS "lastError", n.created_at AS "createdAt", n.sent_at AS "sentAt",
                n.related_type AS "relatedType", n.related_id AS "relatedId", u.full_name AS "recipientName",
                count(*) OVER()::int AS total
           FROM notifications n JOIN notification_channels c ON c.channel_id = n.channel_id
           LEFT JOIN users u ON u.user_id = n.recipient_user_id
          WHERE ($1::text IS NULL OR n.status = $1)
          ORDER BY n.created_at DESC LIMIT $2 OFFSET $3`,
        [q.status ?? null, q.limit, q.offset]
      );
      const counts = await tx.query<{ status: string; n: number }>(
        `SELECT status, count(*)::int AS n FROM notifications WHERE created_at > now() - interval '7 days' GROUP BY status`
      );
      return {
        channels: channels(),
        lastWeek: Object.fromEntries(counts.rows.map(r => [r.status, r.n])),
        total: (rows[0] as { total?: number } | undefined)?.total ?? 0,
        items: rows.map(({ total: _t, ...r }) => r),
      };
    })
  );

  app.post('/api/v1/admin/notifications/test', async (request, reply) =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'USER_MANAGE');
      if (!ctx.rateLimiter.checkRateLimit(`notify-test:${user.userId}`, 'LOGIN').allowed) {
        throw new HttpError(429, 'RATE_LIMITED', 'Too many test messages. Please wait a minute.');
      }
      const body = TestBody.parse(request.body);
      let to = body.to;
      if (body.channel === 'SMS') {
        const phone = normalizePhone(body.to);
        if (!phone) throw new HttpError(400, 'VALIDATION_ERROR', 'Enter the phone number with the country code, for example +1 313 555 0100.');
        to = phone;
      } else if (!z.string().email().safeParse(body.to).success) {
        throw new HttpError(400, 'VALIDATION_ERROR', 'Enter a valid e-mail address.');
      }
      const id = await queueMessage(tx, user.tenantId, body.channel, to, {
        kind: 'TEST',
        subject: 'VMS test message',
        body: `This is a test message from VMS Enterprise, sent by ${user.fullName || user.username}. If you received it, ${body.channel === 'EMAIL' ? 'e-mail' : 'SMS'} delivery works.`,
        sms: 'VMS test message: SMS delivery works.',
      });
      await writeAudit(tx, {
        tenantId: user.tenantId, actorId: user.userId, actorRole: user.role, action: 'NOTIFICATION_TEST_SENT',
        entityType: 'NOTIFICATION', entityId: id, requestId: request.id, after: { channel: body.channel },
      });
      reply.code(202);
      return { id, status: 'PENDING' };
    })
  );

  app.post('/api/v1/admin/notifications/:id/retry', async request =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'USER_MANAGE');
      const id = (request.params as { id: string }).id;
      if (!isUuid(id)) throw notFound('Message');
      const { rows } = await tx.query<{ status: string; sensitive: boolean }>('SELECT status, sensitive FROM notifications WHERE notification_id = $1 FOR UPDATE', [id]);
      const n = rows[0];
      if (!n) throw notFound('Message');
      if (n.sensitive) throw new HttpError(409, 'CANNOT_RETRY', 'This message contained a one-time link and cannot be sent again. Ask the person to request a new one.');
      if (!['FAILED', 'NOT_CONFIGURED'].includes(n.status)) throw new HttpError(409, 'CANNOT_RETRY', 'Only failed messages can be retried.');
      await tx.query(`UPDATE notifications SET status = 'PENDING', attempts = 0, last_error = NULL WHERE notification_id = $1`, [id]);
      await tx.query('INSERT INTO workflow_outbox_events (tenant_id, event_type, payload) VALUES ($1, $2, $3)', [
        user.tenantId,
        DELIVER_EVENT,
        JSON.stringify({ notificationId: id }),
      ]);
      await writeAudit(tx, {
        tenantId: user.tenantId, actorId: user.userId, actorRole: user.role, action: 'NOTIFICATION_RETRIED',
        entityType: 'NOTIFICATION', entityId: id, requestId: request.id,
      });
      return { id, status: 'PENDING' };
    })
  );
}
