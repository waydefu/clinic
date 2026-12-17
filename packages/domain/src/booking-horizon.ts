import { DomainError } from './errors.js';
import { isUtcIsoTimestamp } from './timestamp.js';

/**
 * Patient booking horizon (BOOKING-HORIZON-2026-12-17: three months for a
 * customer booking online; staff roles are exempt, see booking-lead.ts).
 *
 * Calendar rule, documented here as the single source: from Taipei today,
 * the last bookable calendar date is the same day number
 * PATIENT_BOOKING_HORIZON_MONTHS later, clamped to the end of a short month;
 * the window end is exclusive, i.e. the day after that last bookable date.
 *
 * Examples: 2026-12-17 → last bookable 2027-03-17 (end 2027-03-18);
 * 2026-11-30 → last bookable 2027-02-28 (end 2027-03-01);
 * 2027-11-30 → last bookable 2028-02-29, leap year (end 2028-03-01).
 *
 * This file must not import roles.js: the patient page loads it and the
 * performance budget does not allow the role tables there.
 */
export const PATIENT_BOOKING_HORIZON_MONTHS = 3;

const TAIPEI_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function bookingHorizonEndExclusive(taipeiToday: string): string {
  // 位數格式正確時三者必為整數；只有解析失敗才會出現 NaN，
  // 所以加總一次檢查就等價於三個 isInteger。
  const match = TAIPEI_DATE_PATTERN.exec(taipeiToday) ?? [];
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (
    Number.isNaN(year + month + day) ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth(year, month)
  ) {
    throw new DomainError('INVALID_VALUE', 'must be a real calendar date.');
  }
  const monthIndex = month - 1 + PATIENT_BOOKING_HORIZON_MONTHS;
  const targetYear = year + Math.floor(monthIndex / 12);
  const targetMonth = (monthIndex % 12) + 1;
  const lastBookableDay = Math.min(day, daysInMonth(targetYear, targetMonth));
  // 「最後可訂日加一」可能跨月，交給 Date.UTC 正規化，不手寫進位分支；
  // toISOString 前十碼即 UTC 的 YYYY-MM-DD。
  return new Date(Date.UTC(targetYear, targetMonth - 1, lastBookableDay + 1))
    .toISOString()
    .slice(0, 10);
}

function utcMs(value: string): number {
  if (!isUtcIsoTimestamp(value)) {
    throw new DomainError(
      'INVALID_VALUE',
      'The appointment start must be a parseable timestamp.'
    );
  }
  return Date.parse(value);
}

export function taipeiCalendarDate(isoUtc: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Taipei',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date(utcMs(isoUtc)));
}

export function assertSlotNotInPast(
  slotStartsAt: string,
  requestedAt: string
): void {
  if (utcMs(slotStartsAt) < utcMs(requestedAt)) {
    throw new DomainError(
      'SLOT_UNAVAILABLE',
      'The slot does not exist or is already reserved.'
    );
  }
}

/** Customer rule: last bookable Taipei date is exclusive-end minus one day. */
export function assertSlotWithinBookingHorizon(
  slotStartsAt: string,
  requestedAt: string
): void {
  const slotDay = taipeiCalendarDate(slotStartsAt);
  const horizonEnd = bookingHorizonEndExclusive(
    taipeiCalendarDate(requestedAt)
  );
  if (slotDay >= horizonEnd) {
    throw new DomainError(
      'SLOT_UNAVAILABLE',
      'The slot does not exist or is already reserved.'
    );
  }
}
