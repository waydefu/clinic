import { describe, expect, it } from 'vitest';

import {
  closuresForCalendarBlock,
  withCalendarClosures
} from './schedule-calendar-closures.js';
import { assertScheduleValid, type Schedule } from './schedule.js';

const base: Schedule = {
  timeZone: 'Asia/Taipei',
  weeklyAvailability: [],
  dateExceptions: []
};
const busy = (startsAt: string, endsAt: string) =>
  closuresForCalendarBlock({
    calendarBlockId: 'blk_1',
    startsAt,
    endsAt,
    reason: 'meeting'
  });

describe('closuresForCalendarBlock', () => {
  it('writes one closure in Taipei time', () => {
    expect(
      busy('2030-01-01T02:00:00.000Z', '2030-01-01T04:30:00.000Z')
    ).toEqual([
      {
        date: '2030-01-01',
        startLocalTime: '10:00',
        endLocalTime: '12:30',
        reason: 'meeting',
        calendarBlockId: 'blk_1'
      }
    ]);
  });

  it('splits across midnight and writes a midnight end as 23:59', () => {
    const parts = busy('2030-01-01T14:00:00.000Z', '2030-01-02T16:00:00.000Z');
    expect(
      parts.map((p) => [p.date, p.startLocalTime, p.endLocalTime])
    ).toEqual([
      ['2030-01-01', '22:00', '23:59'],
      ['2030-01-02', '00:00', '23:59']
    ]);
  });

  it('turns an all-day event into one whole-day closure per date', () => {
    const parts = busy('2029-12-31T16:00:00.000Z', '2030-01-02T16:00:00.000Z');
    expect(
      parts.map((p) => [p.date, p.startLocalTime, p.endLocalTime])
    ).toEqual([
      ['2030-01-01', '00:00', '23:59'],
      ['2030-01-02', '00:00', '23:59']
    ]);
  });

  it('rounds seconds outward and keeps the result valid', () => {
    const parts = busy('2030-01-01T02:00:20.000Z', '2030-01-01T02:30:20.000Z');
    expect([parts[0]?.startLocalTime, parts[0]?.endLocalTime]).toEqual([
      '10:00',
      '10:31'
    ]);
    assertScheduleValid({ ...base, closures: parts });
  });

  it('drops a part that is only the last minute of the day', () => {
    expect(
      busy('2030-01-01T15:59:00.000Z', '2030-01-01T16:00:00.000Z')
    ).toEqual([]);
  });
});

describe('withCalendarClosures', () => {
  const manual = {
    date: '2030-01-05',
    startLocalTime: '09:00',
    endLocalTime: '10:00',
    reason: 'other' as const
  };
  const mine = busy('2030-01-01T02:00:00.000Z', '2030-01-01T03:00:00.000Z');

  it('adds closures and keeps manual ones', () => {
    const next = withCalendarClosures(
      { ...base, closures: [manual] },
      'blk_1',
      mine,
      '2030-01-01'
    );
    expect(next.closures).toEqual([manual, ...mine]);
  });

  it('replaces closures of the same event instead of adding', () => {
    const first = withCalendarClosures(base, 'blk_1', mine, '2030-01-01');
    const moved = busy('2030-01-01T05:00:00.000Z', '2030-01-01T06:00:00.000Z');
    const next = withCalendarClosures(first, 'blk_1', moved, '2030-01-01');
    expect(next.closures).toEqual(moved);
  });

  it('removes the closures of a deleted event', () => {
    const first = withCalendarClosures(
      { ...base, closures: [manual] },
      'blk_1',
      mine,
      '2030-01-01'
    );
    expect(
      withCalendarClosures(first, 'blk_1', [], '2030-01-01').closures
    ).toEqual([manual]);
  });

  it('prunes past calendar closures only', () => {
    const past = { ...manual, date: '2029-12-01' };
    const pastCalendar = { ...past, calendarBlockId: 'old' };
    const next = withCalendarClosures(
      { ...base, closures: [past, pastCalendar] },
      'blk_1',
      mine,
      '2030-01-01'
    );
    expect(next.closures).toEqual([past, ...mine]);
  });

  it('returns the same object when nothing changes', () => {
    expect(withCalendarClosures(base, 'blk_1', [], '2030-01-01')).toBe(base);
    const same = withCalendarClosures(base, 'blk_1', mine, '2030-01-01');
    expect(withCalendarClosures(same, 'blk_1', mine, '2030-01-01')).toBe(same);
  });
});
