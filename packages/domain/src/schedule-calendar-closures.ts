import type {
  Schedule,
  ScheduleClosure,
  ScheduleClosureReason
} from './schedule.js';
import { assertUtcTimestamp } from './timestamp.js';

/**
 * Adopting a Google "busy" event closes that time for customers. Split from
 * `schedule.ts` because only the API does it; browser code must not import it.
 */

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const TAIPEI_OFFSET_MS = 8 * 3_600_000;

function clock(minuteOfDay: number): string {
  const hours = String(Math.floor(minuteOfDay / 60)).padStart(2, '0');
  return `${hours}:${String(minuteOfDay % 60).padStart(2, '0')}`;
}

/**
 * One closure per Taipei date the event touches. Seconds round outward (start
 * down, end up). A part that ends at midnight is written 23:59, because a
 * closure needs start < end on one day; a part that would then be empty
 * (23:59 to midnight) is dropped.
 */
export function closuresForCalendarBlock(input: {
  readonly calendarBlockId: string;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly reason: ScheduleClosureReason;
}): readonly ScheduleClosure[] {
  assertUtcTimestamp(input.startsAt, 'startsAt');
  assertUtcTimestamp(input.endsAt, 'endsAt');
  // Minutes since the Taipei epoch, so dates and clock times are plain division.
  const start = Math.floor(
    (Date.parse(input.startsAt) + TAIPEI_OFFSET_MS) / MINUTE_MS
  );
  const end = Math.ceil(
    (Date.parse(input.endsAt) + TAIPEI_OFFSET_MS) / MINUTE_MS
  );
  const minutesPerDay = DAY_MS / MINUTE_MS;
  const closures: ScheduleClosure[] = [];
  for (
    let day = Math.floor(start / minutesPerDay);
    day * minutesPerDay < end;
    day += 1
  ) {
    const from = Math.max(start, day * minutesPerDay) - day * minutesPerDay;
    const to = Math.min(end, (day + 1) * minutesPerDay) - day * minutesPerDay;
    const last = Math.min(to, minutesPerDay - 1);
    if (from >= last) continue;
    closures.push({
      date: new Date(day * DAY_MS).toISOString().slice(0, 10),
      startLocalTime: clock(from),
      endLocalTime: clock(last),
      reason: input.reason,
      calendarBlockId: input.calendarBlockId
    });
  }
  return closures;
}

const keyOf = (closure: ScheduleClosure): string =>
  JSON.stringify([
    closure.date,
    closure.startLocalTime,
    closure.endLocalTime,
    closure.reason,
    closure.calendarBlockId ?? null
  ]);

/**
 * Replaces the closures of one calendar event (an empty list removes them) and
 * drops calendar-made closures dated before today. Closures without a
 * `calendarBlockId` are never touched. Returns the same object when nothing
 * changes, so the caller can skip publishing a new version.
 */
export function withCalendarClosures(
  schedule: Schedule,
  calendarBlockId: string,
  closures: readonly ScheduleClosure[],
  todayLocalDate: string
): Schedule {
  const existing = schedule.closures ?? [];
  const next = [
    ...existing.filter(
      (closure) =>
        closure.calendarBlockId !== calendarBlockId &&
        !(
          closure.calendarBlockId !== undefined && closure.date < todayLocalDate
        )
    ),
    ...closures.map((closure) => ({ ...closure, calendarBlockId }))
  ];
  const before = existing.map(keyOf).sort();
  const after = next.map(keyOf).sort();
  if (
    before.length === after.length &&
    before.every((key, index) => key === after[index])
  )
    return schedule;
  return { ...schedule, closures: next };
}
