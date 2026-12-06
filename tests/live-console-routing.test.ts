/**
 * The signed-in console renders the live contractor, customer, gate, muster, ESG and approvals screens
 * for roles that hold the matching permissions, and refuses them to roles that do not.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import type { EnterpriseRole } from '@vms/types';
import { permissionsOfRoles } from '@vms/permissions';
import type { SessionUser } from '../apps/web/src/api/client.js';
import { renderApp } from './render-app.js';

function sessionFor(role: EnterpriseRole) {
  const user: SessionUser = {
    userId: '00000000-0000-4000-8000-000000000001',
    tenantId: '00000000-0000-4000-8000-000000000002',
    username: 'tester',
    fullName: 'Test User',
    role,
    roles: [role],
    siteIds: [],
    defaultSiteId: null,
    permissions: permissionsOfRoles([role]),
  };
  const noop = () => undefined;
  return { user, onSignOut: noop, onChangePassword: noop, onTwoStep: noop, onDevices: noop };
}

const render = (role: EnterpriseRole, route: string) => renderApp({ initialRoute: route, session: sessionFor(role) });
const DENIED = 'This screen is not part of your role';
const SAMPLE = 'not yet connected to live data';

describe('Live console routing and permission gating', () => {
  it('serves the live contractor screens to a site administrator', async () => {
    for (const [route, title] of [
      ['/contractors/companies', 'Contractor companies'],
      ['/contractors/workers', 'Contractor workers'],
      ['/contractors/work-orders', 'Contractor work orders'],
      ['/contractors/attendance', 'Contractor gate attendance'],
      ['/contractors/inside', 'Contractors on site'],
    ]) {
      const html = await render('SITE_ADMIN', route);
      assert.ok(html.includes(title), `${route} should render "${title}"`);
      assert.ok(!html.includes(SAMPLE), `${route} should not be a sample screen`);
    }
  });

  it('lets a gate operator open contractor check-in', async () => {
    const html = await render('GATE_OPERATOR', '/contractors/attendance');
    assert.ok(html.includes('Contractor gate attendance'));
    assert.ok(!html.includes(SAMPLE));
  });

  it('serves the live customer screens', async () => {
    assert.ok((await render('SITE_ADMIN', '/customers/accounts')).includes('Customer accounts'));
    assert.ok((await render('SITE_ADMIN', '/customers/representatives')).includes('Customer representatives'));
  });

  it('serves the gate desk, gate log and muster list to security', async () => {
    assert.ok((await render('SECURITY_MANAGER', '/gate')).includes('Gate desk'));
    assert.ok((await render('SECURITY_MANAGER', '/gate/activity')).includes('Gate activity'));
    assert.ok((await render('SECURITY_MANAGER', '/emergency')).includes('Muster &amp; occupancy'));
  });

  it('serves the GHG ledger only to roles that read ESG activity', async () => {
    assert.ok((await render('ESG_MANAGER', '/esg')).includes('GHG activity ledger'));
    assert.ok((await render('SECURITY_GUARD', '/esg')).includes(DENIED));
  });

  it('serves the approvals inbox to approvers', async () => {
    const html = await render('SITE_ADMIN', '/tasks');
    assert.ok(html.includes('My approvals'));
    assert.ok(!html.includes(SAMPLE));
  });

  it('refuses contractor management to a role without contractor access', async () => {
    assert.ok((await render('RECEPTIONIST', '/contractors/work-orders')).includes(DENIED));
    assert.ok((await render('HOST', '/gate')).includes(DENIED));
  });
});
