import { isSlotOccupied } from './appointment-rules.js';
import {
  assertSlotNotInPast,
  bookingHorizonEndExclusive,
  taipeiCalendarDate
} from './booking-horizon.js';
import {
  assertSlotMeetsLeadFor,
  assertSlotWithinHorizonFor,
  isBookingHorizonExempt
} from './booking-lead.js';
import type { BookingKind, SlotSnapshot } from './booking-transaction.js';
import { DomainError } from './errors.js';
import {
  assertScheduleValid,
  planSlots,
  slotIdDate,
  type Schedule,
  type SlotGenerationOptions
} from './schedule.js';
import { assertUtcTimestamp } from './timestamp.js';

/** Inclusive days from Taipei today through the last bookable date. */
function bookingHorizonDayCount(taipeiToday: string): number {
  const startMs = Date.parse(`${taipeiToday}T00:00:00+08:00`);
  const endMs = Date.parse(
    `${bookingHorizonEndExclusive(taipeiToday)}T00:00:00+08:00`
  );
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
    throw new DomainError('INVALID_VALUE', 'must be a real calendar date.');
  }
  return Math.round((endMs - startMs) / 86_400_000);
}

/**
 * The window a schedule publication generates slots for. It only feeds the
 * audit's `slotCount` (Taipei today through the customer horizon); no booking
 * rule reads it. Orphan checks use `scheduleImpact`, which is not windowed.
 */
export function internalTestSlotGeneration(
  requestedAt: string
): SlotGenerationOptions {
  const startDate = taipeiCalendarDate(requestedAt);
  return { startDate, dayCount: bookingHorizonDayCount(startDate) };
}

/**
 * Persisted published grid. Version 0 means nothing has been published yet;
 * the schedule body is then absent rather than invented.
 */
export interface PublishedScheduleSnapshot {
  readonly publishedVersion: number;
  readonly publishedAt: string | null;
  readonly schedule: Schedule | null;
}

export const UNPUBLISHED_SCHEDULE: PublishedScheduleSnapshot = {
  publishedVersion: 0,
  publishedAt: null,
  schedule: null
};

export function parsePublishedScheduleSnapshot(
  data: unknown
): PublishedScheduleSnapshot {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new DomainError(
      'INVALID_VALUE',
      'The published schedule is unreadable.'
    );
  }
  const record = data as Record<string, unknown>;
  if (
    Object.prototype.hasOwnProperty.call(record, 'schemaVersion') &&
    record['schemaVersion'] !== 1
  ) {
    throw new DomainError(
      'INVALID_VALUE',
      'The published schedule is unreadable.'
    );
  }
  const publishedVersion = record['publishedVersion'];
  if (
    typeof publishedVersion !== 'number' ||
    !Number.isInteger(publishedVersion) ||
    publishedVersion < 0
  ) {
    throw new DomainError(
      'INVALID_VALUE',
      'The published schedule is unreadable.'
    );
  }
  if (publishedVersion === 0) {
    return UNPUBLISHED_SCHEDULE;
  }
  const publishedAt = record['publishedAt'];
  if (typeof publishedAt !== 'string') {
    throw new DomainError(
      'INVALID_VALUE',
      'The published schedule is unreadable.'
    );
  }
  assertUtcTimestamp(publishedAt, 'publishedAt');
  assertScheduleValid(record['schedule'] as Schedule | undefined);
  return {
    publishedVersion,
    publishedAt,
    schedule: record['schedule'] as Schedule
  };
}

/**
 * Occupancy from an existing slot document overlays the published grid.
 * A fabricated id that is not on the grid is unavailable. Only the day the id
 * names is generated; the booking horizon is a write rule, not a grid rule.
 */
export function resolvePublishedSlot(
  schedule: Schedule,
  slotId: string,
  existing: SlotSnapshot | undefined
): SlotSnapshot {
  const startDate = slotIdDate(slotId);
  const onGrid =
    startDate === undefined
      ? undefined
      : planSlots(schedule, existing === undefined ? [] : [existing], {
          startDate,
          dayCount: 1
        }).find((slot) => slot.id === slotId);
  if (onGrid === undefined) {
    throw new DomainError(
      'SLOT_UNAVAILABLE',
      'The slot does not exist or is already reserved.'
    );
  }
  return onGrid;
}

const MONTH_PATTERN = /^(20\d{2})-(0[1-9]|1[0-2])$/;
const DAY_MS = 86_400_000;

function monthText(year: number, monthIndex: number): string {
  const date = new Date(Date.UTC(year, monthIndex, 1));
  return date.toISOString().slice(0, 7);
}

function dayDiff(from: string, to: string): number {
  return Math.round(
    (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS
  );
}

export interface SlotListingWindow extends SlotGenerationOptions {
  readonly months: string[];
  readonly lastMonth: string | null;
}

/**
 * Which Taipei days one slot listing covers. Without `month`: today through the
 * booking horizon for a customer, or the end of next calendar month for staff.
 * With `month` (YYYY-MM): that month from today on. A customer never goes past
 * the booking horizon; `lastMonth` tells
 * the browser where to stop (null for roles without a horizon). A month that
 * is wholly past or beyond the horizon gives dayCount 0.
 */
export function slotListingWindow(
  requestedAt: string,
  options: { month?: string; actorRole?: string }
): SlotListingWindow {
  const today = taipeiCalendarDate(requestedAt);
  const exempt = isBookingHorizonExempt(options.actorRole);
  const horizonEnd = bookingHorizonEndExclusive(today);
  let lastMonth: string | null = null;
  if (!exempt) {
    const lastDate = new Date(Date.parse(`${horizonEnd}T00:00:00Z`) - DAY_MS);
    lastMonth = lastDate.toISOString().slice(0, 7);
  }
  const thisMonth = today.slice(0, 7);
  let months: string[];
  let end: string;
  if (options.month === undefined) {
    // A customer gets everything they may book in one answer (three months);
    // staff have no last month, so they start with two and ask for the rest.
    const year = Number(today.slice(0, 4));
    const monthIndex = Number(today.slice(5, 7)) - 1;
    const last = lastMonth ?? monthText(year, monthIndex + 1);
    let index = monthIndex;
    months = [];
    for (; monthText(year, index) <= last; index += 1)
      months.push(monthText(year, index));
    end = `${monthText(year, index)}-01`;
  } else {
    const match = MONTH_PATTERN.exec(options.month);
    if (match === null) {
      throw new DomainError('INVALID_VALUE', 'month must be YYYY-MM.');
    }
    months = [options.month];
    end = `${monthText(Number(match[1]), Number(match[2]))}-01`;
  }
  if (!exempt && horizonEnd < end) end = horizonEnd;
  const first = options.month === undefined ? thisMonth : options.month;
  const monthStart = `${first}-01`;
  const startDate = monthStart > today ? monthStart : today;
  return {
    startDate,
    dayCount: Math.max(0, dayDiff(startDate, end)),
    months,
    lastMonth
  };
}

/**
 * Bookable grid for one listing window: earliest-lead and horizon for free
 * slots; occupied slots stay visible so the workbench can show taken times.
 */
export function listPublishedGrid(
  schedule: Schedule,
  existingSlots: readonly SlotSnapshot[],
  requestedAt: string,
  window: SlotGenerationOptions,
  kind?: BookingKind,
  actorRole?: string
): SlotSnapshot[] {
  return planSlots(schedule, existingSlots, window).filter((slot) => {
    if (kind !== undefined && slot.kind !== kind) return false;
    if (isSlotOccupied(slot.reservationId)) return true;
    try {
      assertSlotNotInPast(slot.startsAt, requestedAt);
      assertSlotMeetsLeadFor(slot.startsAt, requestedAt, actorRole);
      assertSlotWithinHorizonFor(slot.startsAt, requestedAt, actorRole);
      return true;
    } catch (error) {
      if (error instanceof DomainError && error.code === 'SLOT_UNAVAILABLE') {
        return false;
      }
      throw error;
    }
  });
}

/**
 * Closed hours, weekly rest days and blocked times are the same published
 * grid `planSlots` already owns. A fabricated slot document that is not on
 * that grid is unavailable — occupancy is a separate check.
 */
export function assertSlotOnPublishedSchedule(
  schedule: Schedule,
  slot: SlotSnapshot
): void {
  const published = planSlots(schedule, [], {
    startDate: taipeiCalendarDate(slot.startsAt),
    dayCount: 1
  });
  const onGrid = published.some(
    (candidate) =>
      candidate.id === slot.id &&
      candidate.startsAt === slot.startsAt &&
      candidate.kind === slot.kind
  );
  if (!onGrid) {
    throw new DomainError(
      'SLOT_UNAVAILABLE',
      'The slot does not exist or is already reserved.'
    );
  }
}
