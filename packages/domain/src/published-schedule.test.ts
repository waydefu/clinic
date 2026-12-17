import { describe, expect, it } from 'vitest';

import { DomainError } from './errors.js';
import {
  internalTestSlotGeneration,
  listPublishedGrid,
  parsePublishedScheduleSnapshot,
  resolvePublishedSlot,
  slotListingWindow
} from './published-schedule.js';
import { TAIPEI_TIME_ZONE, type Schedule } from './schedule.js';

const NOW = '2026-07-24T09:00:00.000Z';

const schedule: Schedule = {
  timeZone: TAIPEI_TIME_ZONE,
  weeklyAvailability: [
    {
      weekday: 3,
      intervals: [{ startLocalTime: '12:00', endLocalTime: '20:30' }]
    },
    {
      weekday: 4,
      intervals: [{ startLocalTime: '12:00', endLocalTime: '20:30' }]
    },
    {
      weekday: 5,
      intervals: [{ startLocalTime: '12:00', endLocalTime: '20:30' }]
    },
    {
      weekday: 6,
      intervals: [{ startLocalTime: '10:00', endLocalTime: '18:00' }]
    }
  ],
  dateExceptions: [],
  blockedTimes: {
    initial: ['13:00', '15:00', '17:00'],
    follow_up: ['13:15', '15:15', '17:15']
  }
};

const codeOf = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    return error instanceof DomainError ? error.code : 'NOT_A_DOMAIN_ERROR';
  }
  return 'NO_ERROR';
};

describe('internalTestSlotGeneration', () => {
  it('uses the Taipei calendar date, not the UTC date prefix', () => {
    expect(internalTestSlotGeneration('2029-12-15T16:30:00.000Z')).toEqual({
      startDate: '2029-12-16',
      dayCount: 91
    });
  });

  it('counts inclusive days to the last bookable date', () => {
    // 2026-09-06 .. 2026-12-06
    expect(
      internalTestSlotGeneration('2026-09-05T16:00:00.000Z').dayCount
    ).toBe(92);
    // 2031-01-31 .. 2031-04-30
    expect(
      internalTestSlotGeneration('2031-01-30T16:00:00.000Z').dayCount
    ).toBe(90);
  });
});

describe('slotListingWindow', () => {
  // 09:00 Taipei on 2026-12-17: a customer may book through 2027-03-17.
  const NOW_TPE = '2026-12-17T01:00:00.000Z';
  const listing = (options: { month?: string; actorRole?: string }) =>
    slotListingWindow(NOW_TPE, options);

  it('lists everything a customer may book, or two months for staff', () => {
    expect(listing({ actorRole: 'patient' })).toEqual({
      startDate: '2026-12-17',
      dayCount: 91,
      months: ['2026-12', '2027-01', '2027-02', '2027-03'],
      lastMonth: '2027-03'
    });
    expect(listing({ actorRole: 'front_desk' })).toEqual({
      startDate: '2026-12-17',
      dayCount: 46,
      months: ['2026-12', '2027-01'],
      lastMonth: null
    });
  });

  it('lists one month from today on, and stops a customer at the horizon', () => {
    expect(listing({ month: '2026-12', actorRole: 'patient' })).toMatchObject({
      startDate: '2026-12-17',
      dayCount: 15,
      months: ['2026-12']
    });
    expect(listing({ month: '2027-02', actorRole: 'patient' })).toMatchObject({
      startDate: '2027-02-01',
      dayCount: 28
    });
    // The horizon month: a customer gets 03-01 .. 03-17, staff the whole month.
    expect(listing({ month: '2027-03', actorRole: 'patient' })).toMatchObject({
      startDate: '2027-03-01',
      dayCount: 17,
      lastMonth: '2027-03'
    });
    expect(listing({ month: '2027-03', actorRole: 'manager' })).toMatchObject({
      dayCount: 31,
      lastMonth: null
    });
  });

  it('gives nothing for a past month or a month beyond the customer limit', () => {
    expect(listing({ month: '2026-11', actorRole: 'patient' })).toMatchObject({
      dayCount: 0,
      months: ['2026-11']
    });
    expect(
      listing({ month: '2026-11', actorRole: 'system_admin' }).dayCount
    ).toBe(0);
    expect(listing({ month: '2027-04', actorRole: 'patient' })).toMatchObject({
      dayCount: 0,
      months: ['2027-04']
    });
    expect(listing({ month: '2027-04', actorRole: undefined }).dayCount).toBe(
      0
    );
    expect(
      listing({ month: '2027-04', actorRole: 'front_desk' }).dayCount
    ).toBe(30);
    expect(
      listing({ month: '2031-01', actorRole: 'front_desk' }).dayCount
    ).toBe(31);
  });

  it('crosses a year end on the Taipei date', () => {
    const newYear = slotListingWindow('2026-12-31T16:30:00.000Z', {
      actorRole: 'patient'
    });
    expect(newYear).toEqual({
      startDate: '2027-01-01',
      dayCount: 91,
      months: ['2027-01', '2027-02', '2027-03', '2027-04'],
      lastMonth: '2027-04'
    });
    expect(
      slotListingWindow('2026-11-30T01:00:00.000Z', {
        month: '2027-02',
        actorRole: 'patient'
      })
    ).toMatchObject({ dayCount: 28, lastMonth: '2027-02' });
  });

  it('refuses a malformed month', () => {
    for (const month of ['2026-13', '2026-00', '2026-1', 'abc', '']) {
      expect(codeOf(() => listing({ month }))).toBe('INVALID_VALUE');
    }
  });
});

describe('parsePublishedScheduleSnapshot', () => {
  it('reads a published grid and refuses a missing body', () => {
    expect(
      parsePublishedScheduleSnapshot({
        schemaVersion: 1,
        publishedVersion: 2,
        publishedAt: NOW,
        schedule
      })
    ).toEqual({
      publishedVersion: 2,
      publishedAt: NOW,
      schedule
    });
    expect(parsePublishedScheduleSnapshot({ publishedVersion: 0 })).toEqual({
      publishedVersion: 0,
      publishedAt: null,
      schedule: null
    });
    expect(
      codeOf(() =>
        parsePublishedScheduleSnapshot({
          publishedVersion: 1,
          publishedAt: NOW
        })
      )
    ).toBe('INVALID_VALUE');
  });
});

describe('resolvePublishedSlot and listPublishedGrid', () => {
  it('materialises an unoccupied grid slot and keeps a reservation overlay', () => {
    const resolved = resolvePublishedSlot(
      schedule,
      'slot_20300102_1200',
      undefined
    );
    expect(resolved).toMatchObject({
      id: 'slot_20300102_1200',
      kind: 'initial',
      startsAt: '2030-01-02T04:00:00.000Z'
    });
    expect(
      resolvePublishedSlot(schedule, 'slot_20300102_1200', {
        ...resolved,
        reservationId: 'appointment_001'
      }).reservationId
    ).toBe('appointment_001');
  });

  it('resolves a slot of any day and refuses ids that are off the grid', () => {
    expect(
      resolvePublishedSlot(schedule, 'slot_20310102_1200', undefined).startsAt
    ).toBe('2031-01-02T04:00:00.000Z');
    for (const id of [
      'slot_20300106_1200', // Sunday: closed
      'slot_20300230_1200', // not a real date
      'slot_2030_1200',
      'not-a-slot'
    ]) {
      expect(codeOf(() => resolvePublishedSlot(schedule, id, undefined))).toBe(
        'SLOT_UNAVAILABLE'
      );
    }
  });

  const window = { startDate: '2030-01-02', dayCount: 1 };

  it('hides free slots inside the two-hour lead and keeps occupied ones', () => {
    const listed = listPublishedGrid(
      schedule,
      [
        {
          id: 'slot_20300102_1230',
          kind: 'initial',
          startsAt: '2030-01-02T04:30:00.000Z',
          reservationId: 'appointment_001'
        }
      ],
      '2030-01-02T03:00:00.000Z',
      window,
      'initial'
    );
    expect(listed.some((slot) => slot.id === 'slot_20300102_1200')).toBe(false);
    expect(listed.some((slot) => slot.id === 'slot_20300102_1230')).toBe(true);
  });

  it('shows staff the free slots inside the lead but still not past ones', () => {
    const now = '2030-01-02T03:00:00.000Z';
    const staff = listPublishedGrid(
      schedule,
      [],
      now,
      window,
      'initial',
      'front_desk'
    );
    expect(staff.some((slot) => slot.id === 'slot_20300102_1200')).toBe(true);
    expect(staff.every((slot) => slot.startsAt >= now)).toBe(true);
    const patient = listPublishedGrid(
      schedule,
      [],
      now,
      window,
      'initial',
      'patient'
    );
    expect(patient.some((slot) => slot.id === 'slot_20300102_1200')).toBe(
      false
    );
  });

  it('applies the customer horizon, not the staff one, inside a listed window', () => {
    // 2029-12-15 Taipei: last bookable day 2030-03-15 (a Friday).
    const now = '2029-12-15T01:00:00.000Z';
    const farWindow = { startDate: '2030-03-14', dayCount: 5 };
    const days = (role: string) => [
      ...new Set(
        listPublishedGrid(schedule, [], now, farWindow, 'initial', role).map(
          (slot) => slot.startsAt.slice(0, 10)
        )
      )
    ];
    expect(days('patient')).toEqual(['2030-03-14', '2030-03-15']);
    expect(days('manager')).toEqual(['2030-03-14', '2030-03-15', '2030-03-16']);
  });
});
