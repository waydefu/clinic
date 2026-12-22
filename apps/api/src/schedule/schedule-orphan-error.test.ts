import {
  DomainError,
  type AppointmentStatusValue,
  type SchedulePublicationRequest
} from '@beauessence/domain';
import { describe, expect, it } from 'vitest';

import { DomainReasonError } from '../platform/errors/api-error.js';
import {
  explainCalendarOrphans,
  explainScheduleOrphans
} from './schedule-orphan-error.js';

const NOW = '2030-01-02T06:00:00.000Z'; // Wednesday, 14:00 in Taipei

/** Every slot of the day is closed, so each open booking is affected. */
function refusalFor(...statuses: readonly AppointmentStatusValue[]): unknown {
  return explainScheduleOrphans(
    new DomainError('SCHEDULE_ORPHANS_APPOINTMENTS', 'x'),
    {
      draft: {
        timeZone: 'Asia/Taipei',
        weeklyAvailability: [],
        dateExceptions: []
      },
      requestedAt: NOW
    } as unknown as SchedulePublicationRequest,
    [],
    statuses.map((status, index) => ({
      id: `appointment_00${index}`,
      slotId: `slot_20300102_1${index + 4}00`,
      status,
      startsAt: `2030-01-02T0${index + 6}:00:00.000Z`
    }))
  );
}

describe('a closed time that holds an arrived visit', () => {
  it('says to complete the arrived one first instead of moving or cancelling it', () => {
    const refusal = refusalFor('arrived', 'confirmed');
    expect(refusal).toMatchObject({
      detail:
        '有 2 筆預約落在要關閉的時段（01/02 14:00、01/02 15:00），已到診的請先按完成，其他請先改期或取消。'
    });
    expect(explainCalendarOrphans(refusal)).toMatchObject({
      detail:
        '這段已有客人（01/02 14:00、01/02 15:00），已到診的請先按完成，其他請先改期或取消，再採用。'
    });
  });

  it('keeps the shorter advice when nobody has arrived', () => {
    expect(refusalFor('confirmed')).toMatchObject({
      detail: '有 1 筆預約落在要關閉的時段（01/02 14:00），請先改期或取消。'
    });
  });
});

describe('explainCalendarOrphans', () => {
  it('rewords the refusal for the calendar page and keeps the times', () => {
    const original = new DomainReasonError(
      'SCHEDULE_ORPHANS_APPOINTMENTS',
      'x',
      'SCHEDULE_ORPHANS_APPOINTMENTS',
      '有 2 筆預約落在要關閉的時段（01/05 10:00、01/05 10:30），請先改期或取消。'
    );
    const reworded = explainCalendarOrphans(original);
    expect(reworded).toBeInstanceOf(DomainReasonError);
    expect(reworded).toMatchObject({
      code: 'SCHEDULE_ORPHANS_APPOINTMENTS',
      reason: 'SCHEDULE_ORPHANS_APPOINTMENTS',
      detail: '這段已有客人（01/05 10:00、01/05 10:30），先改期再採用。'
    });
  });

  it('passes any other error through', () => {
    const other = new DomainError('INVALID_VALUE', 'nope');
    expect(explainCalendarOrphans(other)).toBe(other);
  });
});
