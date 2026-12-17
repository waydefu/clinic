import { describe, expect, it } from 'vitest';

import {
  GetPublishedScheduleResponseSchema,
  ListSlotsQuerySchema,
  ListSlotsResponseSchema,
  MAX_SCHEDULE_BLOCKED_TIMES,
  MAX_SCHEDULE_CLOSURES,
  MAX_SCHEDULE_DATE_EXCEPTIONS,
  PublishScheduleRequestSchema,
  PublishScheduleResponseSchema,
  ScheduleSchema
} from './index.js';

function makeDateExceptions(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    date: new Date(Date.UTC(2028, 0, 1 + index)).toISOString().slice(0, 10),
    kind: 'closed' as const
  }));
}

function makeBlockedTimes(count: number): string[] {
  return Array.from({ length: count }, (_, index) => {
    const hour = String(Math.floor(index / 60) % 24).padStart(2, '0');
    const minute = String(index % 60).padStart(2, '0');
    return `${hour}:${minute}`;
  });
}

const schedule = {
  timeZone: 'Asia/Taipei',
  weeklyAvailability: [
    {
      weekday: 3,
      intervals: [{ startLocalTime: '12:00', endLocalTime: '20:30' }]
    }
  ],
  dateExceptions: [{ date: '2030-01-06', kind: 'closed' }],
  blockedTimes: { initial: ['13:00'], follow_up: ['13:15'] }
};

const validKey = 'schedule_publish_0001';

describe('schedule contract', () => {
  it('accepts the clinic schedule shape', () => {
    expect(ScheduleSchema.parse(schedule)).toEqual(schedule);
  });

  it('rejects an impossible date exception', () => {
    expect(
      ScheduleSchema.safeParse({
        ...schedule,
        dateExceptions: [{ date: '2030-02-30', kind: 'closed' }]
      }).success
    ).toBe(false);
  });

  // 網格以台北時間定義，domain 也只接受這一個值；契約直接釘住，而不是收下一個
  // 之後才會被 planner 拒絕的時區。
  it('pins the schedule to the clinic time zone', () => {
    expect(
      ScheduleSchema.safeParse({ ...schedule, timeZone: 'UTC' }).success
    ).toBe(false);
  });

  it.each([
    ['a weekday outside 0-6', { weekday: 7, intervals: [] }],
    ['a non-integer weekday', { weekday: 1.5, intervals: [] }]
  ])('rejects %s', (_caseName, entry) => {
    expect(
      ScheduleSchema.safeParse({ ...schedule, weeklyAvailability: [entry] })
        .success
    ).toBe(false);
  });

  it('rejects clock times that are not HH:MM and days with no interval', () => {
    expect(
      ScheduleSchema.safeParse({
        ...schedule,
        weeklyAvailability: [
          {
            weekday: 3,
            intervals: [{ startLocalTime: '9:00', endLocalTime: '20:30' }]
          }
        ]
      }).success
    ).toBe(false);
    expect(
      ScheduleSchema.safeParse({
        ...schedule,
        weeklyAvailability: [{ weekday: 3, intervals: [] }]
      }).success
    ).toBe(false);
  });

  // 排班沒有任何欄位可以放進患者資料，free text 也不例外。
  it.each([
    ['free text', { note: 'Mrs Wang cannot come on Fridays' }],
    ['client actor', { actorId: 'admin_001' }],
    ['client time', { publishedAt: '2026-07-24T09:00:00.000Z' }]
  ])('rejects %s anywhere in the schedule', (_caseName, extraField) => {
    expect(
      ScheduleSchema.safeParse({ ...schedule, ...extraField }).success
    ).toBe(false);
  });

  it('rejects reversed or zero-length intervals (B-35)', () => {
    for (const interval of [
      { startLocalTime: '12:00', endLocalTime: '12:00' },
      { startLocalTime: '14:00', endLocalTime: '12:00' }
    ]) {
      expect(
        ScheduleSchema.safeParse({
          ...schedule,
          weeklyAvailability: [{ weekday: 3, intervals: [interval] }]
        }).success
      ).toBe(false);
      expect(
        ScheduleSchema.safeParse({
          ...schedule,
          dateExceptions: [
            {
              date: '2030-01-06',
              kind: 'extra_open',
              intervals: [interval]
            }
          ]
        }).success
      ).toBe(false);
    }
  });

  it('rejects overlapping intervals and accepts adjacent intervals (B-35)', () => {
    const overlapping = [
      { startLocalTime: '09:00', endLocalTime: '12:30' },
      { startLocalTime: '12:00', endLocalTime: '17:00' }
    ];
    expect(
      ScheduleSchema.safeParse({
        ...schedule,
        weeklyAvailability: [{ weekday: 3, intervals: overlapping }]
      }).success
    ).toBe(false);
    expect(
      ScheduleSchema.safeParse({
        ...schedule,
        dateExceptions: [
          {
            date: '2030-01-06',
            kind: 'extra_open',
            intervals: overlapping
          }
        ]
      }).success
    ).toBe(false);

    const adjacent = [
      { startLocalTime: '09:00', endLocalTime: '12:00' },
      { startLocalTime: '12:00', endLocalTime: '17:00' }
    ];
    expect(
      ScheduleSchema.safeParse({
        ...schedule,
        weeklyAvailability: [{ weekday: 3, intervals: adjacent }]
      }).success
    ).toBe(true);
  });

  it('rejects duplicate weekdays in weeklyAvailability (B-35)', () => {
    expect(
      ScheduleSchema.safeParse({
        ...schedule,
        weeklyAvailability: [
          {
            weekday: 3,
            intervals: [{ startLocalTime: '09:00', endLocalTime: '12:00' }]
          },
          {
            weekday: 3,
            intervals: [{ startLocalTime: '14:00', endLocalTime: '17:00' }]
          }
        ]
      }).success
    ).toBe(false);
  });

  it('bounds dateExceptions at 366 entries (B-35)', () => {
    expect(MAX_SCHEDULE_DATE_EXCEPTIONS).toBe(366);
    expect(
      ScheduleSchema.safeParse({
        ...schedule,
        dateExceptions: makeDateExceptions(366)
      }).success
    ).toBe(true);
    const over = { ...schedule, dateExceptions: makeDateExceptions(367) };
    expect(ScheduleSchema.safeParse(over).success).toBe(false);
    expect(
      PublishScheduleRequestSchema.safeParse({
        idempotencyKey: validKey,
        expectedVersion: 1,
        schedule: over
      }).success
    ).toBe(false);
  });

  it('bounds blockedTimes at 500 entries (B-35)', () => {
    expect(MAX_SCHEDULE_BLOCKED_TIMES).toBe(500);
    for (const blockedTimes of [
      { initial: makeBlockedTimes(500), follow_up: [] },
      { initial: [], follow_up: makeBlockedTimes(500) },
      { initial: makeBlockedTimes(250), follow_up: makeBlockedTimes(250) }
    ]) {
      expect(
        ScheduleSchema.safeParse({ ...schedule, blockedTimes }).success
      ).toBe(true);
    }
    for (const blockedTimes of [
      { initial: makeBlockedTimes(501), follow_up: [] },
      { initial: [], follow_up: makeBlockedTimes(501) },
      { initial: makeBlockedTimes(250), follow_up: makeBlockedTimes(251) }
    ]) {
      expect(
        ScheduleSchema.safeParse({ ...schedule, blockedTimes }).success
      ).toBe(false);
    }
    expect(
      PublishScheduleRequestSchema.safeParse({
        idempotencyKey: validKey,
        expectedVersion: 1,
        schedule: {
          ...schedule,
          blockedTimes: {
            initial: makeBlockedTimes(250),
            follow_up: makeBlockedTimes(251)
          }
        }
      }).success
    ).toBe(false);
  });
});

describe('publish schedule command', () => {
  it('carries the key, the version being replaced and the draft', () => {
    expect(
      PublishScheduleRequestSchema.parse({
        idempotencyKey: validKey,
        expectedVersion: 3,
        schedule
      }).expectedVersion
    ).toBe(3);
  });

  // 少了 expectedVersion，兩位同時編輯的管理者中後發布的一方會靜默覆蓋前一位。
  it('refuses a publication that does not state the version it replaces', () => {
    expect(
      PublishScheduleRequestSchema.safeParse({
        idempotencyKey: validKey,
        schedule
      }).success
    ).toBe(false);
    expect(
      PublishScheduleRequestSchema.safeParse({
        idempotencyKey: validKey,
        expectedVersion: -1,
        schedule
      }).success
    ).toBe(false);
  });

  it('returns the server-resolved version, time and slot count', () => {
    expect(
      PublishScheduleResponseSchema.parse({
        publishedVersion: 4,
        publishedAt: '2026-07-24T09:00:00.000Z',
        slotCount: 312
      }).publishedVersion
    ).toBe(4);
    expect(
      PublishScheduleResponseSchema.safeParse({
        publishedVersion: 4,
        publishedAt: '2026-07-24T17:00:00+08:00',
        slotCount: 312
      }).success
    ).toBe(false);
  });
});

describe('published schedule query', () => {
  it('allows an unpublished clinic grid', () => {
    expect(
      GetPublishedScheduleResponseSchema.parse({
        publishedVersion: 0,
        publishedAt: null,
        schedule: null
      })
    ).toEqual({
      publishedVersion: 0,
      publishedAt: null,
      schedule: null
    });
  });

  it('lists occupancy without a reservation identifier', () => {
    expect(
      ListSlotsResponseSchema.parse({
        slots: [
          {
            slotId: 'slot_20300102_1200',
            kind: 'initial',
            startsAt: '2030-01-02T04:00:00.000Z',
            endsAt: '2030-01-02T04:30:00.000Z',
            available: true
          }
        ],
        months: ['2030-01'],
        lastMonth: null
      }).slots
    ).toHaveLength(1);
    expect(
      ListSlotsResponseSchema.safeParse({
        slots: [
          {
            slotId: 'slot_20300102_1200',
            kind: 'initial',
            startsAt: '2030-01-02T04:00:00.000Z',
            endsAt: '2030-01-02T04:30:00.000Z',
            available: true,
            reservationId: 'appointment_001'
          }
        ],
        months: ['2030-01'],
        lastMonth: null
      }).success
    ).toBe(false);
  });

  it('requires months and lastMonth on the response', () => {
    expect(ListSlotsResponseSchema.safeParse({ slots: [] }).success).toBe(
      false
    );
    expect(
      ListSlotsResponseSchema.safeParse({
        slots: [],
        months: ['2030-01', '2030-02'],
        lastMonth: '2030-04'
      }).success
    ).toBe(true);
    expect(
      ListSlotsResponseSchema.safeParse({
        slots: [],
        months: ['2030-13'],
        lastMonth: null
      }).success
    ).toBe(false);
  });

  it('parses the slots query: optional kind and month, nothing else', () => {
    expect(ListSlotsQuerySchema.parse({})).toEqual({});
    expect(ListSlotsQuerySchema.parse({ kind: '' })).toEqual({});
    expect(
      ListSlotsQuerySchema.parse({ kind: 'follow_up', month: '2030-12' })
    ).toEqual({ kind: 'follow_up', month: '2030-12' });
    for (const query of [
      { kind: 'other' },
      { month: '2030-13' },
      { month: '9999-12' },
      { month: '2030-1' },
      { month: '2030-01-01' },
      { month: ['2030-01', '2030-02'] },
      { role: 'manager' }
    ])
      expect(ListSlotsQuerySchema.safeParse(query).success).toBe(false);
  });
});

describe('ScheduleSchema closures', () => {
  const closure = {
    date: '2030-01-02',
    startLocalTime: '14:00',
    endLocalTime: '15:00',
    reason: 'meeting'
  };
  const parse = (closures: unknown) =>
    ScheduleSchema.safeParse({ ...schedule, closures }).success;

  it('accepts a valid closure and a schedule without the field', () => {
    expect(parse([closure])).toBe(true);
    expect(parse([])).toBe(true);
    expect(ScheduleSchema.safeParse(schedule).success).toBe(true);
  });

  it('rejects extra fields, a span that does not move forward and a free-text reason', () => {
    expect(parse([{ ...closure, note: 'x' }])).toBe(false);
    expect(parse([{ ...closure, endLocalTime: '14:00' }])).toBe(false);
    expect(parse([{ ...closure, startLocalTime: '16:00' }])).toBe(false);
    expect(parse([{ ...closure, reason: 'vacation' }])).toBe(false);
  });

  it('accepts an optional calendarBlockId and rejects an empty one', () => {
    expect(parse([{ ...closure, calendarBlockId: 'blk_1' }])).toBe(true);
    expect(parse([{ ...closure, calendarBlockId: '' }])).toBe(false);
  });

  it('rejects more than the maximum number of closures', () => {
    expect(parse(Array(MAX_SCHEDULE_CLOSURES).fill(closure))).toBe(true);
    expect(parse(Array(MAX_SCHEDULE_CLOSURES + 1).fill(closure))).toBe(false);
  });
});
