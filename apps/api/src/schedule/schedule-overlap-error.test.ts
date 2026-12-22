import { ApiErrorResponseSchema } from '@beauessence/contracts';
import { DomainError, type Schedule } from '@beauessence/domain';
import { describe, expect, it } from 'vitest';

import {
  DomainReasonError,
  mapErrorToApiResponse
} from '../platform/errors/api-error.js';
import {
  explainCalendarOverlap,
  explainScheduleOverlap
} from './schedule-overlap-error.js';

const REQUESTED_AT = '2030-12-20T06:00:00.000Z';
const refusal = new DomainError('SCHEDULE_INTERVALS_OVERLAP', 'x');

/** Open every day 10:00–18:00, with 17:00–20:00 added on the given dates. */
const request = (...dates: readonly string[]) => ({
  requestedAt: REQUESTED_AT,
  draft: {
    timeZone: 'Asia/Taipei',
    weeklyAvailability: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
      weekday,
      intervals: [{ startLocalTime: '10:00', endLocalTime: '18:00' }]
    })),
    dateExceptions: dates.map((date) => ({
      date,
      kind: 'extra_open',
      intervals: [{ startLocalTime: '17:00', endLocalTime: '20:00' }]
    }))
  } as Schedule
});

const messageFor = (...dates: readonly string[]): string => {
  const { status, body } = mapErrorToApiResponse(
    explainScheduleOverlap(refusal, request(...dates)),
    'corr_req_0001',
    { staff: true }
  );
  expect(status).toBe(400);
  expect(body.error.reason).toBe('SCHEDULE_INTERVALS_OVERLAP');
  expect(ApiErrorResponseSchema.safeParse(body).success).toBe(true);
  return body.error.message;
};

describe('an extra opening that overlaps the weekly hours', () => {
  it('names the date and its weekday', () => {
    expect(messageFor('2030-12-25')).toBe(
      '12/25（三）的加開時段和平常的營業時間重疊，請調整後再發布。'
    );
  });

  it('lists the dates in order and spells out another year', () => {
    expect(messageFor('2031-01-02', '2030-12-25')).toBe(
      '12/25（三）、2031/01/02（四）的加開時段和平常的營業時間重疊，請調整後再發布。'
    );
  });

  it('lists five dates at most and says how many there are', () => {
    expect(
      messageFor(
        '2030-12-21',
        '2030-12-22',
        '2030-12-23',
        '2030-12-24',
        '2030-12-25',
        '2030-12-26'
      )
    ).toBe(
      '12/21（六）、12/22（日）、12/23（一）、12/24（二）、12/25（三）等 6 天的加開時段和平常的營業時間重疊，請調整後再發布。'
    );
  });

  it('does not list a date that has passed', () => {
    expect(messageFor('2030-12-19', '2030-12-25')).toContain('12/25（三）的');
    expect(messageFor('2030-12-19', '2030-12-25')).not.toContain('12/19');
  });

  it('keeps the fixed message when the overlap is not on a date', () => {
    expect(explainScheduleOverlap(refusal, request())).toBe(refusal);
    expect(messageFor()).toBe('營業時間裡有同一天的時段重疊，請調整後再發布。');
  });

  it('tells the calendar page where to fix it', () => {
    expect(
      explainCalendarOverlap(
        explainScheduleOverlap(refusal, request('2030-12-25'))
      )
    ).toMatchObject({
      code: 'SCHEDULE_INTERVALS_OVERLAP',
      detail:
        '12/25（三）的加開時段和平常的營業時間重疊，先到「營業時間」調整並發布，再回來採用。'
    });
  });

  it('passes any other error through', () => {
    const other = new DomainError('INVALID_VALUE', 'nope');
    expect(explainScheduleOverlap(other, request('2030-12-25'))).toBe(other);
    expect(explainCalendarOverlap(other)).toBe(other);
    const orphans = new DomainReasonError(
      'SCHEDULE_ORPHANS_APPOINTMENTS',
      'x',
      'SCHEDULE_ORPHANS_APPOINTMENTS',
      'y'
    );
    expect(explainCalendarOverlap(orphans)).toBe(orphans);
  });
});
