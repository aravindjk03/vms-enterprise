/** Routes served by the lazily loaded live modules; kept apart so the shell can route without loading them. */
export const CONTRACTOR_LIVE_ROUTES = ['/contractors/companies', '/contractors/workers', '/contractors/work-orders', '/contractors/attendance', '/contractors/inside'];
export const CUSTOMER_LIVE_ROUTES = ['/customers/accounts', '/customers/representatives', '/customers/visits', '/customers', '/customers/new', '/customers/meetings', '/customers/audits', '/customers/inspections', '/customers/quality', '/customers/technical', '/customers/plant', '/customers/delegations', '/customers/expected', '/customers/inside', '/customers/approvals', '/customers/nda', '/customers/exceptions', '/customers/completed', '/customers/cancelled', '/customers/history'];
export const MATERIAL_LIVE_ROUTES = ['/materials', '/materials/gate', '/materials/expected', '/materials/settings'];

/** Customer-visit screens: the merged list and the old sample menu entries that now open it pre-filtered. */
export const CUSTOMER_VISIT_ROUTES = [
  '/customers/visits', '/customers', '/customers/new', '/customers/meetings', '/customers/audits', '/customers/inspections', '/customers/quality',
  '/customers/technical', '/customers/plant', '/customers/delegations', '/customers/expected', '/customers/inside', '/customers/approvals',
  '/customers/nda', '/customers/exceptions', '/customers/completed', '/customers/cancelled', '/customers/history',
];

/**
 * Former sample routes → the live screen that now covers them (as a tab or filter). A user may open the
 * alias when the live screen is in their menu; links from dashboards and old bookmarks keep working.
 */
export const LIVE_ALIASES: Record<string, string> = Object.fromEntries(CUSTOMER_VISIT_ROUTES.filter(r => r !== '/customers/visits').map(r => [r, '/customers/visits']));
