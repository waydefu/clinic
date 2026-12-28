import { describe, expect, it } from 'vitest';

import type { AuditContext } from './audit.js';
import type { SlotSnapshot } from './booking-transaction.js';
import { DomainError } from './errors.js';
import { assertSlotOnPublishedSchedule } from './published-schedule.js';
import {
  assertScheduleValid,
  assertScheduleVersionMatches,
  followUpGridTimes,
  planSlots,
  scheduleImpact,
  SLOT_MINUTE_MARKS,
  TAIPEI_TIME_ZONE,
  type Schedule
} from './schedule.js';
import {
  overlappingExtraOpenDates,
  planSchedulePublication
} from './schedule-publication.js';

const NOW = '2026-07-24T09:00:00.000Z';

// 週三至週五 12:00–20:30，週六 10:00–18:00，週日至週二休診。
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

const generation = { startDate: '2030-01-01', dayCount: 21 };

const audit: AuditContext = {
  actorId: 'actor_admin_001',
  actorRole: 'test_admin',
  correlationId: 'corr_schedule_001',
  source: 'api',
  reasonCode: null,
  policyVersion: null
};

const idempotency = {
  actorId: audit.actorId,
  scope: 'schedule:publish',
  requestHash: 'a'.repeat(64),
  recordId: 'b'.repeat(64)
};

const codeOf = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    return error instanceof DomainError ? error.code : 'NOT_A_DOMAIN_ERROR';
  }
  return 'NO_ERROR';
};

const localClock = (slot: SlotSnapshot) =>
  new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: TAIPEI_TIME_ZONE
  }).format(new Date(slot.startsAt));

describe('assertScheduleValid', () => {
  it('accepts the clinic schedule', () => {
    expect(() => assertScheduleValid(schedule)).not.toThrow();
  });

  it('rejects a schedule in another time zone', () => {
    expect(
      codeOf(() => assertScheduleValid({ ...schedule, timeZone: 'UTC' }))
    ).toBe('INVALID_VALUE');
  });

  it('rejects a duplicated weekday and a duplicated date exception', () => {
    expect(
      codeOf(() =>
        assertScheduleValid({
          ...schedule,
          weeklyAvailability: [
            ...schedule.weeklyAvailability,
            {
              weekday: 3,
              intervals: [{ startLocalTime: '09:00', endLocalTime: '10:00' }]
            }
          ]
        })
      )
    ).toBe('SCHEDULE_WEEKDAY_DUPLICATED');
    expect(
      codeOf(() =>
        assertScheduleValid({
          ...schedule,
          dateExceptions: [
            { date: '2030-01-02', kind: 'closed' },
            { date: '2030-01-02', kind: 'closed' }
          ]
        })
      )
    ).toBe('SCHEDULE_EXCEPTION_DUPLICATED');
  });

  it('rejects impossible local dates in exceptions and slot generation', () => {
    expect(
      codeOf(() =>
        assertScheduleValid({
          ...schedule,
          dateExceptions: [{ date: '2030-02-30', kind: 'closed' }]
        })
      )
    ).toBe('SCHEDULE_EXCEPTION_DUPLICATED');
    expect(
      codeOf(() =>
        planSlots(schedule, [], { startDate: '2030-02-30', dayCount: 1 })
      )
    ).toBe('INVALID_VALUE');
  });

  it('rejects overlapping intervals on the same day', () => {
    expect(
      codeOf(() =>
        assertScheduleValid({
          ...schedule,
          weeklyAvailability: [
            {
              weekday: 3,
              intervals: [
                { startLocalTime: '12:00', endLocalTime: '15:00' },
                { startLocalTime: '14:00', endLocalTime: '18:00' }
              ]
            }
          ]
        })
      )
    ).toBe('SCHEDULE_INTERVALS_OVERLAP');
  });

  // 擋一個不在該網格上的時間點永遠對應不到任何一格，設定者卻會以為自己擋掉了
  // 某個時段——那是無效設定，不是「剛好擋不到」。
  it('rejects a blocked time that is not on its own grid', () => {
    expect(
      codeOf(() =>
        assertScheduleValid({
          ...schedule,
          blockedTimes: { initial: ['13:15'], follow_up: [] }
        })
      )
    ).toBe('BLOCKED_TIME_OFF_GRID');
    expect(
      codeOf(() =>
        assertScheduleValid({
          ...schedule,
          blockedTimes: { initial: [], follow_up: ['13:00'] }
        })
      )
    ).toBe('BLOCKED_TIME_OFF_GRID');
  });
});

describe('planSlots', () => {
  it('puts each booking kind on its own minute grid', () => {
    for (const slot of planSlots(schedule, [], generation)) {
      const minute = Number(localClock(slot).slice(3));
      expect(SLOT_MINUTE_MARKS[slot.kind]).toContain(minute);
    }
  });

  it('opens Wednesday to Saturday only and drops the blocked commitments', () => {
    const slots = planSlots(schedule, [], generation);
    const on = (date: string) =>
      slots.filter((slot) => slot.id.startsWith(`slot_${date}_`));

    // 2030-01-06 週日、01-07 週一、01-08 週二
    for (const closed of ['20300106', '20300107', '20300108'])
      expect(on(closed)).toHaveLength(0);
    expect(
      on('20300102').filter((slot) => slot.kind === 'initial')
    ).toHaveLength(14);
    expect(
      on('20300102').filter((slot) => slot.kind === 'follow_up')
    ).toHaveLength(13);
    expect(on('20300102').map(localClock)).not.toContain('13:00');
    expect(on('20300102').map(localClock)).not.toContain('13:15');
  });

  // 兩個網格在時鐘上重疊是刻意的：諮詢師與醫師分線並行，回診不吃掉初診的格。
  it('keeps the overlapping initial and follow-up lines side by side', () => {
    const wednesday = planSlots(schedule, [], {
      startDate: '2030-01-02',
      dayCount: 1
    });
    expect(
      wednesday.filter((slot) => localClock(slot) === '14:00')
    ).toHaveLength(1);
    expect(
      wednesday.filter((slot) => localClock(slot) === '14:15')
    ).toHaveLength(1);
  });

  // 發布排班不得把已經成立的預約從它的那一格上抹掉。
  it('carries existing reservations onto the regenerated slots', () => {
    const existing = planSlots(schedule, [], generation).map((slot, index) =>
      index === 0 ? { ...slot, reservationId: 'appointment_001' } : slot
    );
    const republished = planSlots(schedule, existing, generation);
    expect(republished[0]?.reservationId).toBe('appointment_001');
    expect(republished[1]?.reservationId).toBeUndefined();
  });

  it('honours closed and extra-open date exceptions', () => {
    const closed = planSlots(
      { ...schedule, dateExceptions: [{ date: '2030-01-02', kind: 'closed' }] },
      [],
      { startDate: '2030-01-02', dayCount: 1 }
    );
    expect(closed).toHaveLength(0);

    // 2030-01-06 是週日，平常不開；加開例外讓它產生時段。
    const extra = planSlots(
      {
        ...schedule,
        dateExceptions: [
          {
            date: '2030-01-06',
            kind: 'extra_open',
            intervals: [{ startLocalTime: '10:00', endLocalTime: '12:00' }]
          }
        ]
      },
      [],
      { startDate: '2030-01-06', dayCount: 1 }
    );
    expect(extra.map(localClock)).toContain('10:00');
  });

  // 一格必須完整落在營業時間內：20:30 收班時 20:30 那一格會被切斷。
  it('never starts a slot that would run past closing time', () => {
    const wednesday = planSlots(schedule, [], {
      startDate: '2030-01-02',
      dayCount: 1
    });
    expect(wednesday.map(localClock)).toContain('20:00');
    expect(wednesday.map(localClock)).not.toContain('20:30');
  });
});

// 週六平常 10:00–18:00；2030-04-06 是週六，在 generation 的 21 天之外。
const withExtraOpen = (
  date: string,
  startLocalTime: string,
  endLocalTime: string
): Schedule => ({
  ...schedule,
  dateExceptions: [
    { date, kind: 'extra_open', intervals: [{ startLocalTime, endLocalTime }] }
  ]
});
const clocksOn = (target: Schedule, date: string, kind: string) =>
  planSlots(target, [], { startDate: date, dayCount: 1 })
    .filter((slot) => slot.kind === kind)
    .map(localClock);

describe('extra opening that overlaps the weekly hours', () => {
  it('reads a stored overlap as one longer day instead of failing', () => {
    const stored = withExtraOpen('2030-04-06', '09:00', '11:00');
    const longer: Schedule = {
      ...schedule,
      weeklyAvailability: [
        {
          weekday: 6,
          intervals: [{ startLocalTime: '09:00', endLocalTime: '18:00' }]
        }
      ]
    };
    for (const kind of ['initial', 'follow_up'])
      expect(clocksOn(stored, '2030-04-06', kind)).toEqual(
        clocksOn(longer, '2030-04-06', kind)
      );
    expect(followUpGridTimes(stored, '2030-04-06')).toEqual(
      followUpGridTimes(longer, '2030-04-06')
    );
  });

  it('keeps a contained extra opening from shortening or doubling the day', () => {
    const inside = withExtraOpen('2030-04-06', '11:00', '12:00');
    expect(clocksOn(inside, '2030-04-06', 'initial')).toEqual(
      clocksOn(schedule, '2030-04-06', 'initial')
    );
  });

  // 09:45 的回診要到 10:15 才結束，跨過交界；合併相接的兩段會多出這一格。
  it('leaves two adjoining spans apart, so no slot crosses the seam', () => {
    const adjoining = withExtraOpen('2030-04-06', '09:00', '10:00');
    expect(clocksOn(adjoining, '2030-04-06', 'follow_up')).toEqual([
      '09:15',
      ...clocksOn(schedule, '2030-04-06', 'follow_up')
    ]);
    expect(overlappingExtraOpenDates(adjoining, '2030-01-01')).toEqual([]);
  });

  it('names every overlapping date from the given day on', () => {
    const target: Schedule = {
      ...schedule,
      dateExceptions: [
        ...withExtraOpen('2030-04-13', '17:30', '19:00').dateExceptions,
        ...withExtraOpen('2030-04-06', '09:00', '11:00').dateExceptions,
        ...withExtraOpen('2030-01-05', '09:00', '11:00').dateExceptions,
        { date: '2030-04-20', kind: 'closed' }
      ]
    };
    expect(overlappingExtraOpenDates(target, '2030-01-06')).toEqual([
      '2030-04-06',
      '2030-04-13'
    ]);
  });
});

describe('followUpGridTimes', () => {
  it('returns the bookable follow-up times for a trading day', () => {
    const wednesday = followUpGridTimes(schedule, '2030-01-02');
    expect(wednesday[0]).toBe('12:15');
    expect(wednesday).toContain('12:45');
    expect(wednesday).not.toContain('13:15');
  });

  it('returns nothing for a closed day or a malformed date', () => {
    expect(followUpGridTimes(schedule, '2030-01-06')).toEqual([]);
    expect(followUpGridTimes(schedule, 'not-a-date')).toEqual([]);
    expect(followUpGridTimes(schedule, undefined)).toEqual([]);
  });
});

describe('planSchedulePublication', () => {
  const publish = (
    overrides: {
      expectedVersion?: number;
      currentVersion?: number;
      draft?: Schedule;
      current?: Schedule;
      appointments?: { id: string; slotId: string; status: string }[];
    } = {}
  ) =>
    planSchedulePublication(
      {
        draft: overrides.draft ?? schedule,
        expectedVersion: overrides.expectedVersion ?? 1,
        slotGeneration: generation,
        audit,
        requestedAt: NOW,
        idempotency
      },
      {
        publishedVersion: overrides.currentVersion ?? 1,
        publishedAt: '2026-07-21T00:00:00.000Z',
        ...(overrides.current === undefined
          ? {}
          : { schedule: overrides.current })
      },
      [],
      overrides.appointments ?? []
    );

  // 只檢查產生的那幾天會放行更遠的重疊；日期進入範圍後整份時段才讀不到。
  it('refuses an overlapping extra opening beyond the generated window', () => {
    const run = () =>
      publish({ draft: withExtraOpen('2030-04-06', '09:00', '11:00') });
    expect(codeOf(run)).toBe('SCHEDULE_INTERVALS_OVERLAP');
    expect(run).toThrow(/2030-04-06/);
  });

  it('allows an adjoining extra opening and one already in the past', () => {
    for (const draft of [
      withExtraOpen('2030-04-06', '09:00', '10:00'),
      withExtraOpen('2026-07-18', '09:00', '11:00')
    ])
      expect(publish({ draft }).publishedVersion).toBe(2);
  });

  it('counts the times before over the same days, under the hours published then', () => {
    // An extra opening after the generated days counts in neither number.
    const before = publish({
      current: withExtraOpen('2030-04-06', '14:00', '15:00')
    });
    const same = publish().slots.length;
    expect(before.auditEvent).toMatchObject({
      before: { version: 1, slotCount: same },
      after: { version: 2, slotCount: same }
    });
    expect(
      publish({ current: { ...publish().schedule, weeklyAvailability: [] } })
        .auditEvent
    ).toMatchObject({ before: { slotCount: 0 }, after: { slotCount: same } });
  });

  it('bumps the version and records the change of scale in audit', () => {
    const plan = publish();
    expect(plan.publishedVersion).toBe(2);
    expect(plan.publishedAt).toBe(NOW);
    expect(plan.slots.length).toBeGreaterThan(0);
    expect(plan.auditEvent).toMatchObject({
      action: 'schedule_published',
      resourceType: 'schedule',
      resourceId: 'schedule',
      before: { version: 1, slotCount: 0 },
      after: { version: 2, slotCount: plan.slots.length },
      schemaVersion: 2
    });
    expect(plan.idempotencyRecord.responseReference).toEqual({
      resourceType: 'schedule',
      resourceId: 'schedule_v2'
    });
  });

  // 兩位管理者同時編輯：後發布的一方若直接覆蓋，前一位的變更會消失且雙方都
  // 不會發現。
  it('refuses to publish on top of a version somebody else already moved', () => {
    expect(
      codeOf(() => publish({ expectedVersion: 1, currentVersion: 2 }))
    ).toBe('SCHEDULE_VERSION_CONFLICT');
    expect(() =>
      publish({ expectedVersion: 2, currentVersion: 2 })
    ).not.toThrow();
  });

  // 患者手上不能留著一筆約在已經不存在的時段上的預約。
  it('refuses a publication that would orphan an open appointment', () => {
    const open = [
      {
        id: 'appointment_001',
        slotId: 'slot_20300102_1200',
        status: 'confirmed'
      }
    ];
    expect(
      codeOf(() =>
        publish({
          draft: { ...schedule, weeklyAvailability: [] },
          appointments: open
        })
      )
    ).toBe('SCHEDULE_ORPHANS_APPOINTMENTS');

    // 已結束的預約不再佔用時段，因此不擋發布。
    expect(() =>
      publish({
        draft: { ...schedule, weeklyAvailability: [] },
        appointments: [{ ...open[0]!, status: 'cancelled' }]
      })
    ).not.toThrow();
  });

  it('is a pure function of its inputs', () => {
    expect(publish()).toEqual(publish());
    expect(schedule.weeklyAvailability).toHaveLength(4);
  });
});

describe('scheduleImpact and assertScheduleVersionMatches', () => {
  it('lists only the open appointments whose slot disappeared', () => {
    const slots = planSlots(schedule, [], generation);
    const kept = slots[0]!.id;
    expect(
      scheduleImpact(
        [
          { id: 'a', slotId: kept, status: 'confirmed' },
          {
            id: 'b',
            slotId: 'slot_19990101_0900',
            status: 'confirmed',
            startsAt: '1999-01-01T01:00:00.000Z'
          },
          { id: 'c', slotId: 'slot_19990101_0900', status: 'completed' },
          {
            id: 'd',
            slotId: 'slot_19990101_0900',
            status: 'arrived',
            startsAt: '1999-01-01T01:00:00.000Z'
          }
        ],
        schedule,
        '1998-12-31T16:00:00.000Z'
      ).map((item) => item.id)
    ).toEqual(['b', 'd']);
  });

  it('uses Taipei calendar days and keeps unknown dates fail-closed', () => {
    const now = '2030-01-01T16:00:00.000Z';
    const base = { slotId: 'slot_missing', status: 'confirmed' };
    const appointments = [
      { ...base, id: 'past-confirmed', startsAt: '2030-01-01T15:59:00.000Z' },
      {
        ...base,
        id: 'past-arrived',
        status: 'arrived',
        startsAt: '2030-01-01T15:59:00.000Z'
      },
      {
        ...base,
        id: 'today-arrived',
        status: 'arrived',
        startsAt: '2030-01-01T16:00:00.000Z'
      },
      {
        ...base,
        id: 'tomorrow-confirmed',
        startsAt: '2030-01-02T16:00:00.000Z'
      },
      { ...base, id: 'missing-date' }
    ];
    expect(
      scheduleImpact(
        appointments,
        { ...schedule, weeklyAvailability: [] },
        now
      ).map((item) => item.id)
    ).toEqual(['today-arrived', 'tomorrow-confirmed', 'missing-date']);
  });

  it('checks a far-future appointment against the grid of its own day', () => {
    // 2030-06-05 is a Wednesday: open 12:00-20:30, 13:00 blocked for initial.
    const now = '2030-01-01T04:00:00.000Z';
    const far = {
      id: 'far',
      slotId: 'slot_20300605_1200',
      status: 'confirmed',
      startsAt: '2030-06-05T04:00:00.000Z'
    };
    const closedWednesday = {
      ...schedule,
      weeklyAvailability: schedule.weeklyAvailability.filter(
        (day) => day.weekday !== 3
      )
    };
    expect(scheduleImpact([far], schedule, now)).toEqual([]);
    expect(scheduleImpact([far], closedWednesday, now)).toEqual([far]);
    // Without startsAt the day comes from the slot id; an unreadable id is impacted.
    const { startsAt: _omitted, ...bare } = far;
    expect(scheduleImpact([bare], schedule, now)).toEqual([]);
    expect(scheduleImpact([bare], closedWednesday, now)).toEqual([bare]);
    expect(
      scheduleImpact([{ ...bare, slotId: 'slot_20300230_1200' }], schedule, now)
    ).toHaveLength(1);
    // A blocked time on that day is gone from the grid.
    expect(
      scheduleImpact([{ ...far, slotId: 'slot_20300605_1300' }], schedule, now)
    ).toHaveLength(1);
  });

  it('refuses to publish over a booking months ahead whose weekday closes', () => {
    const base = {
      id: 'far',
      slotId: 'slot_20300605_1200',
      status: 'confirmed',
      startsAt: '2030-06-05T04:00:00.000Z'
    };
    const now = '2030-01-01T04:00:00.000Z';
    const publishWith = (draft: Schedule) =>
      planSchedulePublication(
        {
          draft,
          expectedVersion: 1,
          slotGeneration: generation,
          audit,
          requestedAt: now,
          idempotency
        },
        { publishedVersion: 1, publishedAt: null },
        [],
        [base]
      );
    expect(() => publishWith(schedule)).not.toThrow();
    expect(
      codeOf(() =>
        publishWith({
          ...schedule,
          weeklyAvailability: schedule.weeklyAvailability.filter(
            (day) => day.weekday !== 3
          )
        })
      )
    ).toBe('SCHEDULE_ORPHANS_APPOINTMENTS');
  });

  it('accepts a matching version and rejects a stale one', () => {
    const current = { publishedVersion: 3, publishedAt: null };
    expect(() => assertScheduleVersionMatches(3, current)).not.toThrow();
    expect(codeOf(() => assertScheduleVersionMatches(2, current))).toBe(
      'SCHEDULE_VERSION_CONFLICT'
    );
  });
});

describe('assertSlotOnPublishedSchedule', () => {
  it('accepts a slot that planSlots would publish', () => {
    const [slot] = planSlots(schedule, [], {
      startDate: '2030-01-02',
      dayCount: 1
    });
    expect(slot).toBeDefined();
    expect(() => assertSlotOnPublishedSchedule(schedule, slot!)).not.toThrow();
  });

  it('rejects a closed date, a blocked time, and a weekly rest day', () => {
    const [slot] = planSlots(schedule, [], {
      startDate: '2030-01-02',
      dayCount: 1
    });
    expect(
      codeOf(() =>
        assertSlotOnPublishedSchedule(
          {
            ...schedule,
            dateExceptions: [{ date: '2030-01-02', kind: 'closed' }]
          },
          slot!
        )
      )
    ).toBe('SLOT_UNAVAILABLE');

    expect(
      codeOf(() =>
        assertSlotOnPublishedSchedule(schedule, {
          id: 'slot_20300102_1300',
          kind: 'initial',
          startsAt: '2030-01-02T05:00:00.000Z'
        })
      )
    ).toBe('SLOT_UNAVAILABLE');

    expect(
      codeOf(() =>
        assertSlotOnPublishedSchedule(schedule, {
          id: 'slot_20300106_1200',
          kind: 'initial',
          startsAt: '2030-01-06T04:00:00.000Z'
        })
      )
    ).toBe('SLOT_UNAVAILABLE');
  });
});

// SCHEDULE-CLOSURE-2026-12-17
describe('schedule closures', () => {
  const plain: Schedule = {
    timeZone: TAIPEI_TIME_ZONE,
    weeklyAvailability: [
      {
        weekday: 3,
        intervals: [{ startLocalTime: '12:00', endLocalTime: '20:30' }]
      }
    ],
    dateExceptions: []
  };
  const closure = (
    startLocalTime: string,
    endLocalTime: string,
    date = '2030-01-02'
  ) => ({ date, startLocalTime, endLocalTime, reason: 'meeting' as const });
  const withClosures = (
    ...closures: ReturnType<typeof closure>[]
  ): Schedule => ({ ...plain, closures });
  const day = { startDate: '2030-01-02', dayCount: 1 };
  const clocks = (target: Schedule, kind: 'initial' | 'follow_up') =>
    planSlots(target, [], day)
      .filter((slot) => slot.kind === kind)
      .map(localClock);

  it('drops every slot that overlaps the closure, for both grids', () => {
    const target = withClosures(closure('14:00', '15:00'));
    const initial = clocks(target, 'initial');
    const followUp = clocks(target, 'follow_up');
    expect(initial).not.toContain('14:00');
    expect(initial).not.toContain('14:30');
    expect(initial).toEqual(expect.arrayContaining(['13:30', '15:00']));
    for (const time of ['13:45', '14:15', '14:45'])
      expect(followUp).not.toContain(time);
    expect(followUp).toEqual(expect.arrayContaining(['13:15', '15:15']));
    expect(followUpGridTimes(target, '2030-01-02')).toEqual(followUp);
  });

  it('only affects its own date and restores when removed', () => {
    expect(
      clocks(withClosures(closure('14:00', '15:00', '2030-01-09')), 'initial')
    ).toEqual(clocks(plain, 'initial'));
    expect(clocks({ ...plain, closures: [] }, 'initial')).toEqual(
      clocks(plain, 'initial')
    );
  });

  it('takes the union of several and overlapping closures', () => {
    const target = withClosures(
      closure('13:00', '14:00'),
      closure('13:30', '14:30'),
      closure('18:00', '18:30')
    );
    const initial = clocks(target, 'initial');
    for (const time of ['13:00', '13:30', '14:00', '18:00'])
      expect(initial).not.toContain(time);
    expect(initial).toContain('14:30');
    expect(() => assertScheduleValid(target)).not.toThrow();
  });

  it('keeps assertSlotOnPublishedSchedule in step with the grid', () => {
    const target = withClosures(closure('14:00', '15:00'));
    const open = planSlots(plain, [], day).find(
      (slot) => localClock(slot) === '14:00' && slot.kind === 'initial'
    )!;
    expect(() => assertSlotOnPublishedSchedule(plain, open)).not.toThrow();
    expect(codeOf(() => assertSlotOnPublishedSchedule(target, open))).toBe(
      'SLOT_UNAVAILABLE'
    );
  });

  it('rejects a bad date, an empty span and an unknown reason', () => {
    for (const bad of [
      closure('14:00', '15:00', '2026-02-30'),
      closure('15:00', '15:00'),
      closure('16:00', '15:00'),
      { ...closure('14:00', '15:00'), reason: 'party' as 'meeting' }
    ])
      expect(codeOf(() => assertScheduleValid(withClosures(bad)))).toBe(
        'INVALID_VALUE'
      );
  });

  describe('publication', () => {
    const publish = (
      draft: Schedule,
      appointments: { id: string; slotId: string; status: string }[] = [],
      publishedHasClosures?: boolean
    ) =>
      planSchedulePublication(
        {
          draft,
          expectedVersion: 1,
          slotGeneration: generation,
          audit,
          requestedAt: NOW,
          idempotency
        },
        {
          publishedVersion: 1,
          publishedAt: '2026-07-21T00:00:00.000Z',
          ...(publishedHasClosures === undefined
            ? {}
            : { publishedHasClosures })
        },
        [],
        appointments
      );

    it('refuses to orphan an open appointment inside a closure', () => {
      const open = [
        {
          id: 'appointment_001',
          slotId: 'slot_20300102_1400',
          status: 'confirmed'
        }
      ];
      expect(
        codeOf(() => publish(withClosures(closure('14:00', '15:00')), open))
      ).toBe('SCHEDULE_ORPHANS_APPOINTMENTS');
      expect(() =>
        publish(withClosures(closure('16:00', '17:00')), open)
      ).not.toThrow();
    });

    it('refuses a draft that dropped closures the published schedule has', () => {
      expect(codeOf(() => publish(plain, [], true))).toBe(
        'SCHEDULE_VERSION_CONFLICT'
      );
      expect(() => publish({ ...plain, closures: [] }, [], true)).not.toThrow();
      expect(() => publish(plain, [], false)).not.toThrow();
      expect(() => publish(plain)).not.toThrow();
    });
  });
});
