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
export const LIVE_ALIASES: Record<string, string> = {
  ...Object.fromEntries(CUSTOMER_VISIT_ROUTES.filter(r => r !== '/customers/visits').map(r => [r, '/customers/visits'])),
  // Dashboards and analytics: the overview carries the KPIs, trends and site comparison.
  '/dashboard/operations': '/dashboard',
  '/analytics': '/dashboard',
  '/visitors/dashboard': '/dashboard',
  '/dashboard/security': '/gate/activity',
  // Task centre: one inbox.
  '/tasks/delegated': '/tasks',
  '/tasks/overdue': '/tasks',
  '/tasks/history': '/tasks',
  // Visitors.
  '/visitors/walk-in': '/visitors/new',
  '/visitors/repeated': '/visitors',
  '/visitors/group': '/visitors',
  '/visitors/vip': '/visitors',
  '/visitors/overstays': '/visitors/inside',
  '/visitors/history': '/visitors/completed',
  '/visitors/traceability': '/esg',
  // Contractors.
  '/contractors': '/contractors/companies',
  '/contractors/contracts': '/contractors/companies',
  '/contractors/returning': '/contractors/workers',
  '/contractors/restricted': '/contractors/workers',
  '/contractors/assignments': '/contractors/work-orders',
  '/contractors/permits': '/contractors/work-orders',
  '/contractors/expected': '/contractors/work-orders',
  '/contractors/approvals': '/tasks',
  '/contractors/history': '/contractors/attendance',
  '/contractors/exceptions': '/gate/activity',
  '/contractors/traceability': '/esg',
  '/contractors/compliance': '/contractors/certificates',
  '/contractors/training': '/contractors/certificates',
  '/contractors/inductions': '/contractors/certificates',
  '/contractors/qualifications': '/contractors/certificates',
  '/contractors/medical': '/contractors/certificates',
  '/contractors/expiring': '/contractors/certificates',
  // Gate, transport.
  '/gate/passes': '/gate/activity',
  '/transport': '/esg',
};

/** Screens whose tab depends on the route they were opened from (aliases pass through unchanged). */
export const KEEPS_ALIAS_ROUTE = new Set(['/contractors/certificates', '/customers/visits']);
