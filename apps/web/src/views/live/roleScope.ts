/**
 * What each kind of user is shown, beyond what their permissions allow.
 *
 * Permissions decide what a user MAY do (the API enforces them). This module narrows what the console
 * SHOWS, so people see the screens of their job and nothing else:
 *
 * - Front-line staff (security guards, gate operators, receptionists) get a short menu built around the
 *   gate: check in / out, the gate desk and log, the muster list, visitor lists, contractor attendance and
 *   the service work orders where they record a technician's arrival. Their roles can read more (for
 *   example customer accounts or service schedules) but those screens are not part of their work.
 *   This applies only when every role the user holds is front-line: a guard who is also a site
 *   administrator gets the administrator's menu.
 * - Preview screens (modules not built yet, sample data) are shown only to tenant-wide administrators,
 *   who evaluate what is coming. Everyone else sees working screens only.
 */
import type { SessionUser } from '../../api/client.js';

export const FRONT_LINE_ROLES = ['SECURITY_GUARD', 'GATE_OPERATOR', 'RECEPTIONIST'];

/** The screens a front-line user sees (each still needs the permission its menu entry names). */
export const FRONT_LINE_ROUTES = new Set([
  '/dashboard',
  '/gate/check-in',
  '/materials/gate',
  '/materials',
  '/gate',
  '/gate/activity',
  '/access',
  '/emergency',
  '/visitors',
  '/visitors/new',
  '/visitors/expected',
  '/visitors/inside',
  '/visitors/completed',
  '/visitors/cancelled',
  '/contractors/attendance',
  '/contractors/inside',
  '/services/work-orders',
  '/tasks',
]);

const TENANT_ADMIN_ROLES = ['SUPER_ADMIN', 'ORGANIZATION_ADMIN'];

type RoleHolder = Pick<SessionUser, 'role' | 'roles'>;

const held = (user: RoleHolder) => [user.role, ...(user.roles ?? [])];

/** True when every role the user holds is a front-line role. */
export function isFrontLineOnly(user: RoleHolder): boolean {
  return held(user).every(r => FRONT_LINE_ROLES.includes(r));
}

/** Whether a screen belongs in this user's menu, given that their permissions already allow it. */
export function screenInScope(user: RoleHolder, route: string): boolean {
  return !isFrontLineOnly(user) || FRONT_LINE_ROUTES.has(route);
}

/** Preview (sample-data) screens are for tenant-wide administrators only. */
export function seesPreviewScreens(user: RoleHolder): boolean {
  return held(user).some(r => TENANT_ADMIN_ROLES.includes(r));
}
