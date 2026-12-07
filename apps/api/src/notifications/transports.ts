/**
 * Message delivery: e-mail through any SMTP server (nodemailer) and SMS through Twilio's REST API.
 *
 * Configuration (environment):
 *   SMTP_URL               smtp://user:pass@host:587 or smtps://user:pass@host:465   (or the parts below)
 *   SMTP_HOST, SMTP_PORT, SMTP_SECURE (true for 465), SMTP_USER, SMTP_PASSWORD
 *   SMTP_FROM              "VMS Enterprise <no-reply@example.com>"  (required for e-mail)
 *   TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_FROM (a number) or TWILIO_MESSAGING_SERVICE_SID
 *   TWILIO_API_BASE        defaults to https://api.twilio.com (tests point it at a local stand-in)
 *
 * A channel that is not configured is reported as such; nothing pretends to have been sent.
 */
import nodemailer, { type Transporter } from 'nodemailer';

export type Channel = 'EMAIL' | 'SMS';

export interface OutgoingMessage {
  to: string;
  subject: string;
  body: string;
}

export interface SendResult {
  providerMessageId: string | null;
  response: string;
}

export class NotConfiguredError extends Error {
  constructor(channel: Channel) {
    super(channel === 'EMAIL' ? 'E-mail is not set up (SMTP_URL or SMTP_HOST, and SMTP_FROM).' : 'SMS is not set up (TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM).');
  }
}

/** A permanent failure (bad address, rejected by the provider): retrying will not help. */
export class PermanentDeliveryError extends Error {}

let mailer: Transporter | null = null;
let mailerKey = '';

function smtpOptions(): string | Record<string, unknown> | null {
  const url = process.env['SMTP_URL'];
  if (url) return url;
  const host = process.env['SMTP_HOST'];
  if (!host) return null;
  const port = Number(process.env['SMTP_PORT'] || 587);
  const user = process.env['SMTP_USER'];
  return {
    host,
    port,
    secure: process.env['SMTP_SECURE'] ? process.env['SMTP_SECURE'] === 'true' : port === 465,
    auth: user ? { user, pass: process.env['SMTP_PASSWORD'] ?? '' } : undefined,
    // Refuse to send credentials over an unencrypted connection unless explicitly allowed (local relays).
    requireTLS: process.env['SMTP_REQUIRE_TLS'] !== 'false' && port !== 465 && !!user,
  };
}

export function channelStatus(): Record<Channel, { configured: boolean; detail: string }> {
  const smtp = smtpOptions();
  const from = process.env['SMTP_FROM'];
  const sid = process.env['TWILIO_ACCOUNT_SID'];
  const token = process.env['TWILIO_AUTH_TOKEN'];
  const sender = process.env['TWILIO_FROM'] || process.env['TWILIO_MESSAGING_SERVICE_SID'];
  return {
    EMAIL: {
      configured: !!smtp && !!from,
      detail: smtp && from ? `Sends from ${from}` : 'Set SMTP_URL (or SMTP_HOST) and SMTP_FROM on the server.',
    },
    SMS: {
      configured: !!sid && !!token && !!sender,
      detail: sid && token && sender ? `Sends through Twilio from ${process.env['TWILIO_FROM'] ?? 'a messaging service'}` : 'Set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_FROM on the server.',
    },
  };
}

async function sendEmail(msg: OutgoingMessage): Promise<SendResult> {
  const options = smtpOptions();
  const from = process.env['SMTP_FROM'];
  if (!options || !from) throw new NotConfiguredError('EMAIL');
  const key = JSON.stringify(options);
  if (!mailer || key !== mailerKey) {
    mailer = nodemailer.createTransport(options as Parameters<typeof nodemailer.createTransport>[0]);
    mailerKey = key;
  }
  try {
    const info = await mailer.sendMail({ from, to: msg.to, subject: msg.subject, text: msg.body });
    if (info.rejected?.length) throw new PermanentDeliveryError(`Address rejected: ${info.rejected.join(', ')}`);
    return { providerMessageId: info.messageId ?? null, response: String(info.response ?? '').slice(0, 500) };
  } catch (err) {
    const code = (err as { responseCode?: number }).responseCode;
    if (code && code >= 500 && code < 600 && code !== 554) throw new PermanentDeliveryError(String((err as Error).message).slice(0, 500));
    throw err;
  }
}

async function sendSms(msg: OutgoingMessage): Promise<SendResult> {
  const sid = process.env['TWILIO_ACCOUNT_SID'];
  const token = process.env['TWILIO_AUTH_TOKEN'];
  const from = process.env['TWILIO_FROM'];
  const service = process.env['TWILIO_MESSAGING_SERVICE_SID'];
  if (!sid || !token || (!from && !service)) throw new NotConfiguredError('SMS');
  const base = (process.env['TWILIO_API_BASE'] || 'https://api.twilio.com').replace(/\/+$/, '');
  const form = new URLSearchParams({ To: msg.to, Body: msg.body.slice(0, 1500) });
  if (service) form.set('MessagingServiceSid', service);
  else form.set('From', from!);
  const res = await fetch(`${base}/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
    method: 'POST',
    headers: {
      authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: form,
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  let body: { sid?: string; message?: string; code?: number } = {};
  try {
    body = JSON.parse(text);
  } catch {
    /* non-JSON error page */
  }
  if (!res.ok) {
    const reason = `Twilio ${res.status}: ${body.message ?? text.slice(0, 200)}`;
    // 4xx other than rate limiting means the request itself is wrong (bad number, unverified sender).
    if (res.status >= 400 && res.status < 500 && res.status !== 429) throw new PermanentDeliveryError(reason);
    throw new Error(reason);
  }
  return { providerMessageId: body.sid ?? null, response: `Twilio ${res.status}` };
}

export function send(channel: Channel, msg: OutgoingMessage): Promise<SendResult> {
  return channel === 'EMAIL' ? sendEmail(msg) : sendSms(msg);
}

/** E.164 phone check (what Twilio accepts): + and 8–15 digits. */
export function normalizePhone(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const compact = raw.replace(/[\s().-]/g, '');
  return /^\+[1-9]\d{7,14}$/.test(compact) ? compact : null;
}
