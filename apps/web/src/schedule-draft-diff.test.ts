import { describe, expect, it } from 'vitest';

import {
  chineseDate,
  scheduleDraftDiff
} from '../public/modules/schedule-draft-diff.js';

const base = () => ({
  weeklyAvailability: [
    {
      weekday: 3,
      intervals: [{ startLocalTime: '12:00', endLocalTime: '20:00' }]
    }
  ],
  dateExceptions: [{ date: '2027-12-31', kind: 'closed', intervals: [] }],
  closures: [],
  blockedTimes: { initial: ['10:00'], follow_up: [] }
});

describe('scheduleDraftDiff', () => {
  it('has nothing to say when the draft equals the published version', () => {
    expect(scheduleDraftDiff(base(), base())).toEqual({
      added: [],
      removed: []
    });
  });

  it('lists what the draft adds and what it takes away, in plain words', () => {
    const draft = base();
    draft.weeklyAvailability[0]!.intervals.push({
      startLocalTime: '09:00',
      endLocalTime: '11:00'
    });
    draft.dateExceptions = [
      {
        date: '2028-01-01',
        kind: 'extra_open',
        intervals: [{ startLocalTime: '18:00', endLocalTime: '20:00' }]
      }
    ];
    draft.closures = [
      {
        date: '2028-01-05',
        startLocalTime: '14:00',
        endLocalTime: '15:00',
        reason: 'meeting'
      }
    ] as never;
    draft.blockedTimes = { initial: [], follow_up: ['13:15'] };
    expect(scheduleDraftDiff(base(), draft)).toEqual({
      added: [
        '週三 09:00–11:00',
        '1月1日（六） 加開 18:00–20:00',
        '1月5日（三） 14:00–15:00 不開放（會議）',
        '回診 13:15 不開放'
      ],
      removed: ['12月31日（五） 休診', '初診 10:00 不開放']
    });
  });

  it('只改不開放的原因也列得出來', () => {
    const closed = (reason: string) => ({
      ...base(),
      closures: [
        {
          date: '2028-01-05',
          startLocalTime: '14:00',
          endLocalTime: '15:00',
          reason
        }
      ]
    });
    expect(scheduleDraftDiff(closed('meeting'), closed('leave'))).toEqual({
      added: ['1月5日（三） 14:00–15:00 不開放（休假）'],
      removed: ['1月5日（三） 14:00–15:00 不開放（會議）']
    });
  });

  it('treats a missing published version as empty', () => {
    expect(scheduleDraftDiff(undefined, base()).removed).toEqual([]);
    expect(scheduleDraftDiff(undefined, base()).added).toContain(
      '週三 12:00–20:00'
    );
  });
});

describe('chineseDate', () => {
  it('writes month, day and the weekday in brackets', () => {
    expect(chineseDate('2027-12-31')).toBe('12月31日（五）');
  });
});
