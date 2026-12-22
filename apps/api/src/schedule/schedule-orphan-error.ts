import {
  DomainError,
  scheduleImpact,
  type SchedulePublicationRequest,
  type ScheduledAppointmentSnapshot,
  type SlotSnapshot
} from '@beauessence/domain';

import { DomainReasonError } from '../platform/errors/api-error.js';

const LISTED_LIMIT = 5;
// An arrived visit cannot be moved, and cancelling it would lose the arrival.
const ARRIVED_FIRST = '已到診的請先按完成，其他請先改期或取消';

// Asia/Taipei has no daylight saving: UTC+8 all year.
const toTaipei = (isoUtc: string): string =>
  new Date(Date.parse(isoUtc) + 8 * 3_600_000).toISOString();

// Staff may book more than a year ahead: another year is spelled out.
function taipeiMonthDayTime(isoUtc: string, thisYear: string): string {
  const shifted = toTaipei(isoUtc);
  const year = shifted.slice(0, 4);
  return `${year === thisYear ? '' : `${year}/`}${shifted.slice(5, 7)}/${shifted.slice(8, 10)} ${shifted.slice(11, 16)}`;
}

/**
 * Turns the domain's bare "publishing would orphan appointments" refusal into
 * one that says how many appointments and when. Counts and times only: no
 * appointment id, patient name or phone ever reaches the message.
 */
export function explainScheduleOrphans(
  error: unknown,
  request: SchedulePublicationRequest,
  existingSlots: readonly SlotSnapshot[],
  appointments: readonly ScheduledAppointmentSnapshot[]
): unknown {
  if (
    !(error instanceof DomainError) ||
    error.code !== 'SCHEDULE_ORPHANS_APPOINTMENTS'
  )
    return error;
  const orphaned = scheduleImpact(
    appointments,
    request.draft,
    request.requestedAt
  );
  const times = orphaned
    .flatMap((appointment) =>
      appointment.startsAt === undefined ? [] : [appointment.startsAt]
    )
    .sort();
  const thisYear = toTaipei(request.requestedAt).slice(0, 4);
  const listed = times
    .slice(0, LISTED_LIMIT)
    .map((startsAt) => taipeiMonthDayTime(startsAt, thisYear));
  const when =
    listed.length === 0
      ? ''
      : `（${listed.join('、')}${times.length > LISTED_LIMIT ? ' 等' : ''}）`;
  const advice = orphaned.some(({ status }) => status === 'arrived')
    ? ARRIVED_FIRST
    : '請先改期或取消';
  return new DomainReasonError(
    error.code,
    error.message,
    'SCHEDULE_ORPHANS_APPOINTMENTS',
    `有 ${orphaned.length} 筆預約落在要關閉的時段${when}，${advice}。`
  );
}

/**
 * The calendar page's wording for the same refusal: which times are taken, and
 * what to do about it. Keeps the code and reason; any other error passes by.
 */
export function explainCalendarOrphans(error: unknown): unknown {
  if (
    !(error instanceof DomainReasonError) ||
    error.reason !== 'SCHEDULE_ORPHANS_APPOINTMENTS'
  )
    return error;
  const detail = error.detail ?? '';
  const when = /（[^）]*）/.exec(detail)?.[0] ?? '';
  const advice = detail.includes(ARRIVED_FIRST)
    ? `${ARRIVED_FIRST}，再採用`
    : '先改期再採用';
  return new DomainReasonError(
    error.code,
    error.message,
    error.reason,
    `這段已有客人${when}，${advice}。`
  );
}
