/**
 * Browser client for the VMS API.
 * - The access token lives only in memory (never localStorage), so XSS cannot lift a long-lived credential.
 * - The refresh token is an httpOnly SameSite=Strict cookie scoped to /api/v1/auth; on a 401 the
 *   client rotates it once and retries.
 */
import type { EnterpriseRole } from '@vms/types';

const VITE_ENV = (import.meta as { env?: Record<string, string | undefined> }).env ?? {};
const API_BASE: string = VITE_ENV['VITE_API_BASE_URL'] ?? '';
/** Absolute address of an API path (the API can live on another origin via VITE_API_BASE_URL). */
export const apiUrl = (path: string): string => `${API_BASE}${path}`;
/** Static demo builds (GitHub Pages, hosted previews) set VITE_DEMO_MODE=true and never look for an API. */
const DEMO_BUILD = VITE_ENV['VITE_DEMO_MODE'] === 'true';

export interface SessionUser {
  userId: string;
  tenantId: string;
  username: string;
  fullName: string;
  role: EnterpriseRole;
  roles: EnterpriseRole[];
  siteIds: string[];
  defaultSiteId: string | null;
  permissions: string[];
  email?: string;
  organizationName?: string;
  /** Signed in with a temporary password: only the password change screen is available. */
  mustChangePassword?: boolean;
  /** Two-step verification is on for this account. */
  mfaEnabled?: boolean;
  /** The organization requires two-step verification for this administrator and it is not set up yet. */
  mfaEnrollmentRequired?: boolean;
}

/** The password was right and the account uses two-step verification: a code is needed next. */
export interface SecondFactorChallenge {
  mfaRequired: true;
  challenge: string;
  challengeExpiresAt: string;
}

interface TokenResponse {
  accessToken: string;
  accessTokenExpiresAt: string;
  user: SessionUser;
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: Array<{ path: string; message: string }>,
    /** Why a gate or eligibility check refused (e.g. contractor entry), one plain sentence each. */
    public readonly reasons?: string[]
  ) {
    super(message);
  }
}

type DemoBackend = (method: string, path: string, body: Record<string, unknown> | undefined) => Promise<unknown>;
let demoBackend: DemoBackend | null = null;

/** Static demo build only: requests are answered in the browser from sample data and never reach a network. */
export function setDemoBackend(handler: DemoBackend | null): void {
  demoBackend = handler;
}

let accessToken: string | null = null;
let refreshInFlight: Promise<SessionUser | null> | null = null;
let onSessionLost: (() => void) | null = null;

let onAccessRequirement: ((code: 'PASSWORD_CHANGE_REQUIRED' | 'MFA_ENROLLMENT_REQUIRED') => void) | null = null;

/** Called when the server says the user must change their password or set up two-step verification first. */
export function setAccessRequirementHandler(handler: (code: 'PASSWORD_CHANGE_REQUIRED' | 'MFA_ENROLLMENT_REQUIRED') => void): void {
  onAccessRequirement = handler;
}

export function setSessionLostHandler(handler: () => void): void {
  onSessionLost = handler;
}

async function parseError(res: Response): Promise<ApiError> {
  try {
    const body = await res.json();
    return new ApiError(res.status, body?.error?.code ?? 'ERROR', body?.error?.message ?? res.statusText, body?.error?.details, Array.isArray(body?.error?.reasons) ? body.error.reasons : undefined);
  } catch {
    return new ApiError(res.status, 'ERROR', res.statusText || 'Request failed');
  }
}

/**
 * A random key for Idempotency-Key headers. `crypto.randomUUID` exists only on HTTPS and localhost,
 * so plain-HTTP intranet deployments fall back to `getRandomValues`, which is available everywhere.
 */
export function newIdempotencyKey(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Finds out whether this console has a backend:
 * - 'live': the API answered;
 * - 'absent': this is a demo build, or the host has no API at all (static hosting answers 404);
 * - 'unreachable': the API should be there but did not answer (restart, proxy error, network).
 * A production console must never fall back to sample data just because the server blinked.
 */
export async function probeApi(): Promise<'live' | 'absent' | 'unreachable'> {
  if (DEMO_BUILD) return 'absent';
  try {
    const res = await fetch(`${API_BASE}/api/health`, { credentials: 'same-origin' });
    if (res.status === 404 || res.status === 405) return 'absent';
    if (!res.ok) return 'unreachable';
    const body = await res.json().catch(() => null);
    return body?.status === 'ok' ? 'live' : 'absent';
  } catch {
    return 'unreachable';
  }
}

/** Changes the signed-in user's password; returns the refreshed user (no longer flagged for change). */
export async function changePassword(currentPassword: string, newPassword: string): Promise<SessionUser> {
  return apiRequest<SessionUser>('/api/v1/auth/change-password', { method: 'POST', body: { currentPassword, newPassword } });
}

export async function login(tenantCode: string, username: string, password: string): Promise<SessionUser | SecondFactorChallenge> {
  const res = await fetch(`${API_BASE}/api/v1/auth/login`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tenantCode, username, password }),
  });
  if (!res.ok) throw await parseError(res);
  const body = (await res.json()) as TokenResponse | SecondFactorChallenge;
  if ('mfaRequired' in body) return body;
  accessToken = body.accessToken;
  return body.user;
}

/** A request that needs no session (password reset, passkey and SSO sign-in steps). */
export async function publicPost<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await parseError(res);
  return (await res.json()) as T;
}

/** Stores the access token of a session started outside `login` (passkey, single sign-on). */
export function adoptSession(body: { accessToken: string; user: SessionUser }): SessionUser {
  accessToken = body.accessToken;
  return body.user;
}

/** Second sign-in step: a code from the authenticator app or a recovery code. */
export async function verifySecondFactor(challenge: string, code: string): Promise<SessionUser> {
  const res = await fetch(`${API_BASE}/api/v1/auth/login/verify`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ challenge, code }),
  });
  if (!res.ok) throw await parseError(res);
  const body = (await res.json()) as TokenResponse;
  accessToken = body.accessToken;
  return body.user;
}

/** The API sets a readable `vms_session` hint next to the HttpOnly refresh cookie. */
export function mightHaveSession(): boolean {
  return document.cookie.split(';').some(c => c.trim().startsWith('vms_session=1'));
}

/** Restores a session from the refresh cookie; resolves null when there is none. */
export function refreshSession(): Promise<SessionUser | null> {
  if (!refreshInFlight) {
    refreshInFlight = (async () => {
      try {
        const attempt = () =>
          fetch(`${API_BASE}/api/v1/auth/refresh`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'X-Requested-With': 'vms-web' },
          });
        let res = await attempt();
        // 409: another tab rotated the cookie at the same moment; the browser now holds the new one.
        if (res.status === 409) {
          await new Promise(resolve => setTimeout(resolve, 250));
          res = await attempt();
        }
        if (!res.ok) {
          accessToken = null;
          return null;
        }
        const body = (await res.json()) as TokenResponse;
        accessToken = body.accessToken;
        return body.user;
      } finally {
        refreshInFlight = null;
      }
    })();
  }
  return refreshInFlight;
}

export async function logout(): Promise<void> {
  accessToken = null;
  await fetch(`${API_BASE}/api/v1/auth/logout`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'X-Requested-With': 'vms-web' },
  }).catch(() => undefined);
}

export async function apiRequest<T>(
  path: string,
  init: { method?: string; body?: unknown; idempotencyKey?: string } = {}
): Promise<T> {
  if (demoBackend) return (await demoBackend(init.method ?? 'GET', path, init.body as Record<string, unknown> | undefined)) as T;
  const send = () =>
    fetch(`${API_BASE}${path}`, {
      method: init.method ?? 'GET',
      credentials: 'same-origin',
      headers: {
        ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        // Retries of the same submission reuse the key, so the server applies it once.
        ...(init.idempotencyKey ? { 'Idempotency-Key': init.idempotencyKey } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });

  let res = await send();
  if (res.status === 401) {
    const user = await refreshSession();
    if (!user) {
      onSessionLost?.();
      throw new ApiError(401, 'UNAUTHENTICATED', 'Your session has ended. Please sign in again.');
    }
    res = await send();
  }
  if (!res.ok) {
    const error = await parseError(res);
    if (res.status === 403 && (error.code === 'PASSWORD_CHANGE_REQUIRED' || error.code === 'MFA_ENROLLMENT_REQUIRED')) onAccessRequirement?.(error.code);
    throw error;
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

/** Fetches a file (PDF, image) from the API with the session's credentials. */
export async function apiBlob(path: string): Promise<Blob> {
  if (demoBackend) throw new ApiError(404, 'NOT_FOUND', 'Files are not available in the demo.');
  const send = () =>
    fetch(`${API_BASE}${path}`, { credentials: 'same-origin', headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : {} });
  let res = await send();
  if (res.status === 401) {
    const user = await refreshSession();
    if (!user) {
      onSessionLost?.();
      throw new ApiError(401, 'UNAUTHENTICATED', 'Your session has ended. Please sign in again.');
    }
    res = await send();
  }
  if (!res.ok) throw await parseError(res);
  return res.blob();
}
