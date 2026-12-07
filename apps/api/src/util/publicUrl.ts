import type { FastifyRequest } from 'fastify';

/**
 * The console's public address, for links that leave the server (reset e-mails, QR codes, SSO callbacks).
 * PUBLIC_BASE_URL is authoritative. Without it, development falls back to the address the request came in on;
 * production refuses (returns null), because the Host header is chosen by the caller and a link built from it
 * could point at someone else's site.
 */
export function publicBaseUrl(request: FastifyRequest, env: string): string | null {
  const configured = process.env['PUBLIC_BASE_URL'];
  if (configured) return configured.replace(/\/+$/, '');
  if (env === 'production') return null;
  return `${request.protocol}://${request.host}`;
}
