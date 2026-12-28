import {
  planAuditEvent,
  type AuditContext,
  type AuditEventV2
} from './audit.js';
import { taipeiCalendarDate } from './booking-horizon.js';
import type { SlotSnapshot } from './booking-transaction.js';
import { DomainError } from './errors.js';
import {
  assertIdempotencyContext,
  planIdempotencyRecord,
  type IdempotencyContext,
  type PlannedIdempotencyRecord
} from './idempotency.js';
import {
  assertScheduleValid,
  assertScheduleVersionMatches,
  planSlots,
  scheduleImpact,
  type Schedule,
  type ScheduledAppointmentSnapshot,
  type SchedulePublicationState,
  type SlotGenerationOptions,
  type TimeInterval
} from './schedule.js';
import { assertUtcTimestamp } from './timestamp.js';

/**
 * Publishing a schedule. Split from `schedule.ts` because only the API
 * publishes: the booking page loads the slot rules, never this planner.
 */

export interface SchedulePublicationRequest {
  readonly draft: Schedule;
  /**
   * 發布者以為自己接在哪一版之後。與現況不符即代表有人先發布了，必須擋下
   * 而不是覆蓋——排班是所有可預約時段的來源，靜默覆蓋會讓另一位管理者的
   * 變更消失無蹤。
   */
  readonly expectedVersion: number;
  readonly slotGeneration: SlotGenerationOptions;
  readonly audit: AuditContext;
  readonly requestedAt: string;
  readonly idempotency: IdempotencyContext;
}

export interface SchedulePublicationPlan {
  readonly publishedVersion: number;
  readonly publishedAt: string;
  readonly schedule: Schedule;
  readonly slots: readonly SlotSnapshot[];
  readonly auditEvent: AuditEventV2;
  readonly idempotencyRecord: PlannedIdempotencyRecord;
}

/** 每週設定裡，某一天平常的營業時段（不看例外）。 */
function weeklyIntervalsOn(
  schedule: Schedule,
  date: string
): readonly TimeInterval[] {
  const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
  return (
    schedule.weeklyAvailability.find((entry) => entry.weekday === weekday)
      ?.intervals ?? []
  );
}

/**
 * 從 `fromDate` 起，加開時段和當天平常的營業時段重疊的日期（剛好相接不算）。
 *
 * 發布時要擋下這些日期。不放進 `assertScheduleValid`：讀取已發布的班表也會呼叫
 * 它，舊資料裡的一天重疊不能讓整份班表讀不出來。
 */
export function overlappingExtraOpenDates(
  schedule: Schedule,
  fromDate: string
): string[] {
  return schedule.dateExceptions
    .filter(
      (entry) =>
        entry.kind === 'extra_open' &&
        entry.date >= fromDate &&
        weeklyIntervalsOn(schedule, entry.date).some((weekly) =>
          (entry.intervals ?? []).some(
            (extra) =>
              extra.startLocalTime < weekly.endLocalTime &&
              weekly.startLocalTime < extra.endLocalTime
          )
        )
    )
    .map((entry) => entry.date)
    .sort();
}

/**
 * Days before `today` that the draft closes, opens or partly closes and the
 * published schedule does not hold exactly so: almost always a wrong year
 * (OWNER-ANSWERS-2026-12-28). Entry by entry, not by the day alone: a holiday
 * closed last year is the likeliest wrong year of all. What was published while
 * it was still ahead stays in the draft and must not stop anybody.
 */
export function newPastDates(
  draft: Schedule,
  published: Schedule | null,
  today: string
): string[] {
  const past = (schedule: Schedule | null) => [
    ...(schedule?.dateExceptions ?? []).map(({ date, kind, intervals }) => ({
      date,
      entry: [
        kind,
        ...(intervals ?? [])
          .map((open) => `${open.startLocalTime}-${open.endLocalTime}`)
          .sort()
      ].join()
    })),
    // Whether it came from Google Calendar is not what somebody typed.
    ...(schedule?.closures ?? []).map((closed) => ({
      date: closed.date,
      entry: `${closed.startLocalTime}-${closed.endLocalTime},${closed.reason}`
    }))
  ];
  const known = new Set(
    past(published).map(({ date, entry }) => `${date},${entry}`)
  );
  const added = past(draft).filter(
    ({ date, entry }) => date < today && !known.has(`${date},${entry}`)
  );
  return [...new Set(added.map(({ date }) => date))].sort();
}

/**
 * Plans a schedule publication.
 *
 * Two things make this more than "regenerate the slots". First, publishing is
 * optimistically concurrent: the caller states which version it believes it is
 * replacing, and a mismatch is a conflict rather than a silent overwrite —
 * otherwise the second of two administrators editing at the same time would
 * erase the first one's work without either of them seeing it. Second, a
 * publication that would orphan a live appointment is refused, because the
 * patient would be holding a booking whose slot no longer exists.
 */
export function planSchedulePublication(
  request: SchedulePublicationRequest,
  current: SchedulePublicationState,
  existingSlots: readonly SlotSnapshot[],
  appointments: readonly ScheduledAppointmentSnapshot[]
): SchedulePublicationPlan {
  assertUtcTimestamp(request.requestedAt, 'requestedAt');
  assertIdempotencyContext(request.idempotency, request.audit.actorId);
  assertScheduleValid(request.draft);

  assertScheduleVersionMatches(request.expectedVersion, current);
  if (
    current.publishedHasClosures === true &&
    request.draft.closures === undefined
  ) {
    throw new DomainError(
      'SCHEDULE_VERSION_CONFLICT',
      'The published schedule has closures this draft does not carry; reload before publishing.'
    );
  }

  // Checked for every date from today on, not only the generated window: an
  // overlap further out would surface only once its date came into range.
  const overlapping = overlappingExtraOpenDates(
    request.draft,
    taipeiCalendarDate(request.requestedAt)
  );
  if (overlapping.length > 0) {
    throw new DomainError(
      'SCHEDULE_INTERVALS_OVERLAP',
      `Extra opening hours overlap the weekly hours on ${overlapping.join(', ')}.`
    );
  }

  const slots = planSlots(request.draft, existingSlots, request.slotGeneration);
  const orphaned = scheduleImpact(
    appointments,
    request.draft,
    request.requestedAt
  );
  if (orphaned.length > 0) {
    throw new DomainError(
      'SCHEDULE_ORPHANS_APPOINTMENTS',
      `Publishing would leave ${orphaned.length} open appointment(s) without a slot.`
    );
  }

  const publishedVersion = current.publishedVersion + 1;
  return {
    publishedVersion,
    publishedAt: request.requestedAt,
    schedule: request.draft,
    slots,
    auditEvent: planAuditEvent({
      eventId: `audit_schedule_v${publishedVersion}`,
      occurredAt: request.requestedAt,
      action: 'schedule_published',
      resourceType: 'schedule',
      resourceId: 'schedule',
      before: {
        version: current.publishedVersion,
        // The same days under the hours that were published, so that the two
        // numbers of one line can be compared.
        slotCount:
          current.schedule == null
            ? 0
            : planSlots(current.schedule, [], request.slotGeneration).length
      },
      after: { version: publishedVersion, slotCount: slots.length },
      context: request.audit
    }),
    idempotencyRecord: planIdempotencyRecord(
      request.idempotency,
      `schedule_v${publishedVersion}`,
      request.requestedAt,
      'schedule'
    )
  };
}
