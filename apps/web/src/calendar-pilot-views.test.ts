import { describe, expect, it } from 'vitest';

import { PERMISSIONS } from '../public/modules/constants.js';
import { permissionsFor } from '../public/modules/permissions.js';
import { ROLES } from '../public/vendor/domain/roles.js';

import {
  MAINTAINER_HREF,
  REVIEW_HREF,
  planCalendarScreen
} from './calendar-pilot-views.js';

const REVIEW = '?calendarPilot=1';
const MAINTAINER = '?calendarPilot=1&view=maintainer';
const MAINTAINER_ONLY_PATHS = [
  '/calendar/sources',
  '/calendar/synthetic-appointments'
];

// MAINTAINER-ROLE-2026-12-15
describe('planCalendarScreen', () => {
  it.each(['manager', 'front_desk', 'system_admin'])(
    'gives %s the review view without the maintainer tools',
    (role) => {
      const plan = planCalendarScreen({ search: REVIEW, role });
      expect(plan).toMatchObject({ view: 'review', denied: false });
      expect(plan.requests).toEqual([
        '/calendar/status',
        '/calendar/candidates',
        '/calendar/availability',
        '/calendar/synthetic-patients'
      ]);
      for (const path of MAINTAINER_ONLY_PATHS)
        expect(plan.requests).not.toContain(path);
    }
  );

  // CALENDAR-UNKNOWN-STEPS-2026-12-26：能進審核頁的角色，和能建立預約的對得起來；哪天只
  // 改了其中一邊，「客人預約」那一列就會帶人去一個按不動的地方。
  it.each(ROLES)('offers 客人預約 to %s only with CREATE_BOOKING', (role) => {
    const permissions = permissionsFor({
      workspace: {
        authenticated: true,
        currentAccountId: 'account',
        accounts: [{ id: 'account', role, status: 'active' }]
      }
    });
    const { mayBook } = planCalendarScreen({ search: REVIEW, role });
    if (mayBook) expect(permissions).toContain(PERMISSIONS.CREATE_BOOKING);
    expect(mayBook).toBe(
      ['manager', 'front_desk', 'system_admin'].includes(role)
    );
  });

  it('shows the maintainer link to system_admin only', () => {
    for (const role of ['manager', 'front_desk', undefined])
      expect(
        planCalendarScreen({ search: REVIEW, role }).showMaintainerLink
      ).toBe(false);
    expect(
      planCalendarScreen({ search: REVIEW, role: 'system_admin' })
        .showMaintainerLink
    ).toBe(true);
  });

  it('gives system_admin the maintainer view and the three moved blocks data', () => {
    const plan = planCalendarScreen({
      search: MAINTAINER,
      role: 'system_admin'
    });
    expect(plan).toMatchObject({
      view: 'maintainer',
      denied: false,
      showMaintainerLink: false
    });
    expect(plan.requests).toEqual(
      expect.arrayContaining([
        '/calendar/sources',
        '/calendar/synthetic-appointments',
        '/calendar/availability',
        '/calendar/synthetic-patients'
      ])
    );
    expect(plan.requests).not.toContain('/calendar/candidates');
  });

  it.each(['manager', 'front_desk', 'patient', undefined])(
    'denies the maintainer page to %s and sends no request',
    (role) => {
      expect(planCalendarScreen({ search: MAINTAINER, role })).toEqual({
        view: 'maintainer',
        denied: true,
        showMaintainerLink: false,
        requests: []
      });
    }
  );

  it('ignores the view parameter unless it says maintainer', () => {
    expect(
      planCalendarScreen({
        search: `${REVIEW}&view=other`,
        role: 'system_admin'
      }).view
    ).toBe('review');
  });

  it('keeps the patient page free of staff and maintainer requests', () => {
    const plan = planCalendarScreen({
      search: MAINTAINER,
      role: 'system_admin',
      isPatient: true
    });
    expect(plan).toMatchObject({ view: 'review', showMaintainerLink: false });
    expect(plan.requests).toEqual(['/calendar/status']);
  });

  it('links the two views with plain query URLs, not the hash', () => {
    expect(REVIEW_HREF).toBe('/staff?calendarPilot=1');
    expect(MAINTAINER_HREF).toBe('/staff?calendarPilot=1&view=maintainer');
  });
});

// OWNER-ANSWERS-2026-12-17: read_calendar_delivery_failures is manager and
// maintainer only; the front desk never sends the request.
describe('delivery failures visibility', () => {
  it.each(ROLES)(
    'asks for the unsent list only when the role may read it: %s',
    (role) => {
      const plan = planCalendarScreen({ search: REVIEW, role });
      expect(plan.showDeliveryFailures).toBe(
        role === 'manager' || role === 'system_admin'
      );
    }
  );

  it('never asks on the patient page or the maintainer page', () => {
    expect(
      planCalendarScreen({ search: REVIEW, role: 'manager', isPatient: true })
        .showDeliveryFailures
    ).toBeFalsy();
    expect(
      planCalendarScreen({ search: MAINTAINER, role: 'system_admin' })
        .showDeliveryFailures
    ).toBeFalsy();
  });
});

// C1d: the takeover notices answer to the same roles as calendar review
// (the front desk included), and nobody else sends the request.
describe('takeover notices visibility', () => {
  it.each(ROLES)(
    'asks for the notices only when the role may review the calendar: %s',
    (role) => {
      const plan = planCalendarScreen({ search: REVIEW, role });
      expect(plan.showTakeoverNotices).toBe(
        role === 'manager' || role === 'front_desk' || role === 'system_admin'
      );
    }
  );

  it('never asks on the patient page or the maintainer page', () => {
    expect(
      planCalendarScreen({ search: REVIEW, role: 'manager', isPatient: true })
        .showTakeoverNotices
    ).toBeFalsy();
    expect(
      planCalendarScreen({ search: MAINTAINER, role: 'system_admin' })
        .showTakeoverNotices
    ).toBeFalsy();
  });
});
