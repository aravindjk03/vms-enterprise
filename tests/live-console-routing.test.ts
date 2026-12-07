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

  it('starts front-line staff on the check-in screen and keeps an explicit route', async () => {
    for (const role of ['SECURITY_GUARD', 'GATE_OPERATOR', 'RECEPTIONIST'] as EnterpriseRole[]) {
      const html = await renderApp({ session: sessionFor(role) });
      assert.ok(html.includes('Where are you working?'), `${role} should land on check-in`);
    }
    assert.ok(!(await renderApp({ session: sessionFor('SITE_ADMIN') })).includes('Where are you working?'), 'administrators land on the overview');
    assert.ok((await render('SECURITY_GUARD', '/gate')).includes('Gate desk'), 'an explicit route wins');
  });

  it('shows front-line staff only the screens of their job', async () => {
    // Their roles may read these, but customer accounts and service planning are not gate work.
    assert.ok((await render('SECURITY_GUARD', '/customers/accounts')).includes(DENIED));
    assert.ok((await render('SECURITY_GUARD', '/contractors/companies')).includes(DENIED));
    assert.ok((await render('RECEPTIONIST', '/services/providers')).includes('does not have access'));
    assert.ok((await render('GATE_OPERATOR', '/services/schedules')).includes('does not have access'));
    assert.ok((await render('SECURITY_GUARD', '/contractors/attendance')).includes('Contractor gate attendance'));
    // A guard who is also a site administrator keeps the administrator's screens.
    const both = sessionFor('SITE_ADMIN');
    both.user = { ...both.user, roles: ['SECURITY_GUARD'], permissions: permissionsOfRoles(['SITE_ADMIN', 'SECURITY_GUARD']) };
    assert.ok((await renderApp({ initialRoute: '/contractors/companies', session: both })).includes('Contractor companies'));
  });

  it('never shows sample data to signed-in users: former sample pages open their live screen', async () => {
    // Vehicles, safety, sites and master data are live now.
    const vehicles = await render('SUPER_ADMIN', '/vehicles');
    assert.ok(!vehicles.includes(SAMPLE) && vehicles.includes('Vehicle register'));
    assert.ok((await render('HOST', '/vehicles')).includes(DENIED));
    assert.ok((await render('SECURITY_GUARD', '/vehicles')).includes(DENIED), 'not part of the front-line menu');
    assert.ok(!(await render('SUPER_ADMIN', '/safety')).includes(SAMPLE));
    assert.ok(!(await render('SUPER_ADMIN', '/admin/master-data')).includes(SAMPLE));
    // Customer visits are live: a host (who books them) gets the live screen, also through an old sample link.
    assert.ok(!(await render('HOST', '/customers/visits')).includes(SAMPLE));
    assert.ok(!(await render('HOST', '/customers/inside')).includes(DENIED));
    // Old links land on the screen that replaced them, when the user has that screen.
    assert.ok(!(await render('SUPER_ADMIN', '/contractors/training')).includes(DENIED));
    assert.ok(!(await render('SUPER_ADMIN', '/analytics')).includes(DENIED));
    assert.ok((await render('HOST', '/contractors/training')).includes(DENIED));
    // The material register is live, so it is never a preview.
    assert.ok(!(await render('SUPER_ADMIN', '/materials')).includes(SAMPLE));
    // Screens that were sample-only and have no live replacement are gone from the console.
    assert.ok((await render('SUPER_ADMIN', '/admin/workflows')).includes(DENIED));
  });
});
