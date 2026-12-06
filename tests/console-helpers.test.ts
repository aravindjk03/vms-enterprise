/** Console helpers: deep-link routes, readable labels and day-relative times. */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { splitRecordRoute } from '../apps/web/src/App.js';
import { humanize } from '../apps/web/src/views/live/common/forms.js';
import { fmt } from '../apps/web/src/views/live/LiveViews.js';
import { roleName } from '../apps/web/src/views/live/activity.js';

describe('Console helpers', () => {
  it('splits a record id off a menu route', () => {
    const id = '0f8b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d';
    assert.deepEqual(splitRecordRoute(`/contractors/work-orders/${id}`), { route: '/contractors/work-orders', recordId: id });
    assert.deepEqual(splitRecordRoute('/contractors/work-orders'), { route: '/contractors/work-orders', recordId: null });
    assert.deepEqual(splitRecordRoute('/admin/users/not-an-id'), { route: '/admin/users/not-an-id', recordId: null });
  });

  it('keeps acronyms in labels and role names', () => {
    assert.equal(humanize('OEM_CUSTOMER'), 'OEM customer');
    assert.equal(humanize('TIER_1_STRATEGIC'), 'Tier 1 strategic');
    assert.equal(humanize('FACILITY_MANAGEMENT'), 'Facility management');
    assert.equal(roleName('EHS_MANAGER'), 'EHS manager');
    assert.equal(roleName('IT_ADMIN'), 'IT admin');
    assert.equal(roleName('SECURITY_GUARD'), 'Security guard');
  });

  it('shows nearby times as Today / Yesterday / Tomorrow and others with the date', () => {
    const at = (days: number) => {
      const d = new Date();
      d.setDate(d.getDate() + days);
      d.setHours(14, 30, 0, 0);
      return d.toISOString();
    };
    assert.match(fmt(at(0)), /^Today, /);
    assert.match(fmt(at(-1)), /^Yesterday, /);
    assert.match(fmt(at(1)), /^Tomorrow, /);
    assert.doesNotMatch(fmt(at(5)), /^(Today|Yesterday|Tomorrow)/);
    assert.equal(fmt('2026-03-04'), new Date(2026, 2, 4).toLocaleDateString(undefined, { dateStyle: 'medium' }), 'plain dates stay dates');
    assert.equal(fmt(null), '—');
  });
});
