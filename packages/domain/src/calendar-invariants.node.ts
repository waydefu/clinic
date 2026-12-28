import {
  calendarEventIdForAppointment,
  calendarEventIdForFollowUp,
  calendarEventIdForRescheduled,
  fromCalendarEventId,
  isCalendarEventId
} from './calendar-event-id.js';
import {
  isBookingRebuiltOnRestore,
  isReminderRebuiltOnRestore
} from './business-delivery-retention.js';
import { isUtcIsoTimestamp } from './timestamp.js';

/**
 * The conditions that must always hold between bookings, follow-up reminders,
 * Calendar events and calendar jobs (docs/architecture/calendar-invariants.md).
 *
 * Pure: the worker reads Firestore and Calendar, this decides. The input has no
 * title, name, phone or free text, so neither the result nor anything built from
 * it can carry one. The result has counts only, never an id.
 */

export const CALENDAR_INVARIANT_CODES = [
  'one_main_event',
  'event_matches_booking',
  'reschedule_events',
  'no_orphan_events',
  'follow_up_events',
  'delivery_in_time'
] as const;
export type CalendarInvariantCode = (typeof CALENDAR_INVARIANT_CODES)[number];

/** docs/runbooks/calendar-sync-failure.md: a sync not done after 10 minutes. */
export const CALENDAR_DELIVERY_LIMIT_MS = 10 * 60_000;
export const CALENDAR_INVARIANT_EVENT_MINUTES = 30;
export const CALENDAR_INVARIANT_PAST_DAYS = 30;
export const CALENDAR_INVARIANT_FUTURE_DAYS = 120;

/** Statuses whose booking keeps one event on the calendar. */
const EVENT_STATUSES: ReadonlySet<string> = new Set([
  'confirmed',
  'cancellation_requested',
  'arrived',
  'completed',
  'cancelled',
  'no_show'
]);
const FREE_STATUSES: ReadonlySet<string> = new Set(['cancelled', 'no_show']);

export interface InvariantAppointment {
  readonly id: string;
  readonly status: string;
  readonly startsAt: string;
  /** False when the patient is archived: no event may exist. */
  readonly patientActive: boolean;
  /** `calendarRescheduledFrom`: every start that may have a free event. */
  readonly rescheduledFrom: readonly string[];
  /** `calendar_event_takeovers/{id}`, when the booking has one. */
  readonly takeover?: {
    readonly state: 'pending' | 'taken_over' | 'manual_required' | 'released';
    readonly eventId: string;
  };
  /**
   * When the patient was last restored, for a booking made before the archive.
   * A restore puts back only open bookings still ahead, and no "改期" event, so
   * for the rest no event is right too; an event that is there must still match.
   */
  readonly restoredAt?: string;
}

export interface InvariantReminder {
  readonly sourceId: string;
  /** Present when the reminder is due: where its one event must be. */
  readonly dueStartsAt?: string;
  /** See {@link InvariantAppointment.restoredAt}. */
  readonly restoredAt?: string;
}

export interface InvariantEvent {
  readonly id: string;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly transparency: 'opaque' | 'transparent';
  /** The event carries our source marker. */
  readonly ours: boolean;
  readonly linkId?: string;
  readonly role?: string;
  readonly statusMarker?: string;
}

export interface InvariantJob {
  readonly appointmentId: string;
  readonly followUpSourceId?: string;
  /**
   * A `completed` job is passed in only when it is as young as the limit. The
   * calendar is read before the jobs, so work delivered in between would show
   * as a difference; it explains one and is never judged itself. A failure that
   * {@link unresolvedCalendarFailures} calls resolved is left out.
   */
  readonly status: 'pending' | 'in_progress' | 'dead_letter' | 'completed';
  readonly createdAt?: string;
}

export interface CalendarInvariantInput {
  readonly nowUtc: string;
  readonly windowFromUtc: string;
  readonly windowToUtc: string;
  readonly appointments: readonly InvariantAppointment[];
  readonly reminders: readonly InvariantReminder[];
  readonly events: readonly InvariantEvent[];
  readonly jobs: readonly InvariantJob[];
  /** The reading stopped early: the result must never count as a pass. */
  readonly incomplete: boolean;
}

export interface CalendarInvariantResult {
  readonly code: CalendarInvariantCode;
  readonly checked: number;
  readonly violations: number;
  /** Differences explained by a job that is still within its limit. */
  readonly inProgress: number;
}

export interface CalendarInvariantReport {
  readonly results: readonly CalendarInvariantResult[];
  readonly incomplete: boolean;
}

/** An `outbox_jobs` document as stored; nothing about it is trusted. */
export type StoredCalendarJob = Readonly<Record<string, unknown>>;

/** Starts the id of the job that carries out a refusal; the card's id follows. */
export const CALENDAR_REVIEW_JOB_PREFIX = 'outbox_calendar_review_';

/**
 * Starts the `lastError` of a `completed` job that wrote nothing. It settles that
 * job only, and makes no earlier failure good.
 */
const NOT_SENT = 'Not sent: ';
/** The event changed in Google after staff decided, so they are asked again. */
export const CALENDAR_JOB_NOT_SENT = `${NOT_SENT}staff have a newer Google change to decide.`;
/** The job of an archive or a restore that is over. */
export const CALENDAR_JOB_OUTDATED = `${NOT_SENT}the patient was archived or restored since.`;

/** The `lastError` of a job that waits until the sync has read a change. */
export const CALENDAR_CHANGE_UNREAD = 'Calendar change is not read yet.';

/** Done, and not one of those that end without a write. */
export function didWriteCalendarEvent(job: StoredCalendarJob): boolean {
  return (
    job['status'] === 'completed' &&
    !String(job['lastError']).startsWith(NOT_SENT)
  );
}

/** Gave up, or still retries but has asked for a person. */
export function isCalendarDeliveryFailure(job: StoredCalendarJob): boolean {
  return (
    job['status'] === 'dead_letter' ||
    (job['needsOperator'] === true && job['status'] !== 'completed')
  );
}

/** Not one that was given up while it waited: it wrote these before waiting. */
function owesMovedEvents(job: StoredCalendarJob): boolean {
  return writesMovedEvents(job) && job['lastError'] !== CALENDAR_CHANGE_UNREAD;
}

function writesMovedEvents(job: StoredCalendarJob): boolean {
  const starts = job['historyStartsAt'];
  return Array.isArray(starts) && starts.length > 0;
}

function settledAt(job: StoredCalendarJob): number {
  const at = job['settledAt'];
  return typeof at === 'string' && isUtcIsoTimestamp(at) ? Date.parse(at) : NaN;
}

/**
 * The failures that still need a person. The worker's queue snapshot, the
 * nightly check and the manager's list all ask this one question.
 *
 * A failure is resolved by a job for the same event (`idempotencyKey`, so a
 * reminder and its visit never answer for each other) that was created later,
 * that wrote, and that ended after the failure was tried last. A job that also
 * carried "改期" events is resolved only by one that carried them too, unless it
 * wrote them itself before it waited: any other job writes the main event alone. A failure whose key or creation time cannot
 * be read stays unresolved, and so does one when either end cannot be read.
 *
 * What was right before the last attempt says nothing about after it: somebody
 * may have changed the event in Google since, or that attempt itself gave up the
 * event staff had typed. So there can be a row too many, which goes away when
 * the job is sent again, but no event that nobody has.
 *
 * `completedAfter` returns every completed job of `idempotencyKey` created
 * after `createdAt`; it is asked once per key.
 */
export async function unresolvedCalendarFailures<T>(
  failures: readonly T[],
  jobOf: (failure: T) => StoredCalendarJob,
  completedAfter: (
    idempotencyKey: string,
    createdAt: string
  ) => Promise<readonly StoredCalendarJob[]>
): Promise<T[]> {
  const identified = failures.map((failure) => {
    const job = jobOf(failure);
    const key = job['idempotencyKey'];
    const createdAt = job['createdAt'];
    return {
      failure,
      moved: owesMovedEvents(job),
      triedAt: settledAt(job),
      ...(typeof key === 'string' &&
      key !== '' &&
      typeof createdAt === 'string' &&
      isUtcIsoTimestamp(createdAt)
        ? { event: { key, createdAt } }
        : {})
    };
  });
  const oldest = new Map<string, string>();
  for (const { event } of identified) {
    if (event === undefined) continue;
    const known = oldest.get(event.key);
    if (known === undefined || event.createdAt < known)
      oldest.set(event.key, event.createdAt);
  }
  const completed = new Map(
    await Promise.all(
      [...oldest].map(
        async ([key, createdAt]) =>
          [key, await completedAfter(key, createdAt)] as const
      )
    )
  );
  return identified.flatMap(({ failure, event, moved, triedAt }) => {
    const resolved =
      event !== undefined &&
      (completed.get(event.key) ?? []).some((job) => {
        const createdAt = job['createdAt'];
        return (
          typeof createdAt === 'string' &&
          createdAt > event.createdAt &&
          // False when either cannot be read.
          settledAt(job) > triedAt &&
          didWriteCalendarEvent(job) &&
          (!moved || writesMovedEvents(job))
        );
      });
    return resolved ? [] : [failure];
  });
}

/** True only when the whole range was read and nothing differs. */
export function calendarInvariantsPassed(
  report: CalendarInvariantReport
): boolean {
  return (
    !report.incomplete &&
    report.results.every((entry) => entry.violations === 0)
  );
}

type EventKind = 'main' | 'history' | 'reminder' | 'unknown';

const HISTORY_KEY = /^calendar_history_(.+)_(\d{4}-\d\d-\d\dT[\d:.]+Z)$/u;

function decodeKey(eventId: string): string | undefined {
  if (!isCalendarEventId(eventId)) return undefined;
  try {
    return fromCalendarEventId(eventId);
  } catch {
    return undefined;
  }
}

/** Which kind of event this is and the booking it belongs to, by id then marker. */
function classify(event: InvariantEvent): {
  kind: EventKind;
  ownerId?: string;
} {
  const key = decodeKey(event.id);
  if (key !== undefined) {
    const history = HISTORY_KEY.exec(key);
    if (history?.[1] !== undefined)
      return { kind: 'history', ownerId: history[1] };
    if (key.startsWith('calendar_followup_'))
      return {
        kind: 'reminder',
        ownerId: key.slice('calendar_followup_'.length)
      };
    if (key.startsWith('calendar_'))
      return { kind: 'main', ownerId: key.slice('calendar_'.length) };
  }
  if (event.role === 'history') return { kind: 'history' };
  if (event.linkId === undefined) return { kind: 'unknown' };
  return {
    kind: event.statusMarker?.startsWith('follow_up_') ? 'reminder' : 'main',
    ownerId: event.linkId
  };
}

/** The booking id an event of ours belongs to, for a lookup; undefined if none. */
export function calendarEventOwnerId(
  event: InvariantEvent
): string | undefined {
  return classify(event).ownerId;
}

function ms(value: string | undefined): number {
  return value === undefined ? Number.NaN : Date.parse(value);
}

export function calendarInvariantWindow(nowUtc: string): {
  readonly fromUtc: string;
  readonly toUtc: string;
} {
  // Taipei is UTC+8 all year: its midnight is 16:00 UTC the day before.
  const taipei = new Date(Date.parse(nowUtc) + 8 * 3_600_000);
  const midnight =
    Date.UTC(
      taipei.getUTCFullYear(),
      taipei.getUTCMonth(),
      taipei.getUTCDate()
    ) -
    8 * 3_600_000;
  const day = 86_400_000;
  return {
    fromUtc: new Date(
      midnight - CALENDAR_INVARIANT_PAST_DAYS * day
    ).toISOString(),
    toUtc: new Date(
      midnight + CALENDAR_INVARIANT_FUTURE_DAYS * day
    ).toISOString()
  };
}

export function checkCalendarInvariants(
  input: CalendarInvariantInput
): CalendarInvariantReport {
  const from = ms(input.windowFromUtc);
  const to = ms(input.windowToUtc);
  const now = ms(input.nowUtc);
  const inWindow = (startsAt: string): boolean => {
    const value = ms(startsAt);
    return value >= from && value < to;
  };
  const tally = new Map<CalendarInvariantCode, CalendarInvariantResult>(
    CALENDAR_INVARIANT_CODES.map((code) => [
      code,
      { code, checked: 0, violations: 0, inProgress: 0 }
    ])
  );
  const count = (
    code: CalendarInvariantCode,
    outcome: 'ok' | 'violation' | 'inProgress'
  ): void => {
    const current = tally.get(code);
    if (current === undefined) return;
    tally.set(code, {
      ...current,
      checked: current.checked + 1,
      violations: current.violations + (outcome === 'violation' ? 1 : 0),
      inProgress: current.inProgress + (outcome === 'inProgress' ? 1 : 0)
    });
  };

  // A job still inside its limit explains a difference for its booking.
  const withinLimit = (job: InvariantJob): boolean => {
    const created = ms(job.createdAt);
    return (
      Number.isFinite(created) && now - created <= CALENDAR_DELIVERY_LIMIT_MS
    );
  };
  const inFlight = new Set<string>();
  for (const job of input.jobs)
    if (job.status !== 'dead_letter' && withinLimit(job)) {
      inFlight.add(job.appointmentId);
      if (job.followUpSourceId !== undefined)
        inFlight.add(job.followUpSourceId);
    }
  const judge = (
    code: CalendarInvariantCode,
    ok: boolean,
    ownerId: string | undefined
  ): void =>
    count(
      code,
      ok
        ? 'ok'
        : ownerId !== undefined && inFlight.has(ownerId)
          ? 'inProgress'
          : 'violation'
    );

  const appointments = new Map(input.appointments.map((a) => [a.id, a]));
  const reminders = new Map(input.reminders.map((r) => [r.sourceId, r]));
  const eventsById = new Map<string, InvariantEvent[]>();
  for (const event of input.events)
    eventsById.set(event.id, [...(eventsById.get(event.id) ?? []), event]);
  const classified = input.events.map((event) => ({
    event,
    ...classify(event)
  }));
  const eligible = (a: InvariantAppointment | undefined): boolean =>
    a !== undefined && a.patientActive && EVENT_STATUSES.has(a.status);
  const expectedIds = new Set<string>();

  const shapeOk = (
    event: InvariantEvent,
    startsAt: string,
    transparency: 'opaque' | 'transparent'
  ): boolean =>
    ms(event.startsAt) === ms(startsAt) &&
    ms(event.endsAt) - ms(event.startsAt) ===
      CALENDAR_INVARIANT_EVENT_MINUTES * 60_000 &&
    event.transparency === transparency;

  // 1 and 2: the main event of each booking.
  for (const a of input.appointments) {
    if (!eligible(a)) continue;
    const standardId = calendarEventIdForAppointment(a.id);
    const linked =
      a.takeover?.state === 'taken_over' ? a.takeover.eventId : standardId;
    const mine = classified.filter(
      (c) => c.kind === 'main' && (c.ownerId === a.id || c.event.id === linked)
    );
    const found = [...new Set(mine.map((c) => c.event.id))];
    // A booking with no event near the range and none inside it is out of scope.
    if (!inWindow(a.startsAt) && found.length === 0) continue;
    expectedIds.add(linked);
    if (a.takeover?.state === 'pending') {
      // The takeover has not run: right only while its job is within the limit.
      judge('one_main_event', false, a.id);
      continue;
    }
    if (
      found.length === 0 &&
      a.restoredAt !== undefined &&
      !isBookingRebuiltOnRestore(a, a.restoredAt)
    ) {
      count('one_main_event', 'ok');
      continue;
    }
    const single = found.length === 1 && found[0] === linked;
    judge('one_main_event', single, a.id);
    const event = single ? eventsById.get(linked)?.[0] : undefined;
    if (event === undefined) continue;
    judge(
      'event_matches_booking',
      shapeOk(
        event,
        a.startsAt,
        FREE_STATUSES.has(a.status) ? 'transparent' : 'opaque'
      ) && event.statusMarker === a.status,
      a.id
    );
  }

  // 3: the free "改期" events. The start the booking now has is on the list but
  // has none (the worker takes it away), as the architecture note says.
  for (const a of input.appointments) {
    if (!eligible(a)) continue;
    for (const start of new Set(a.rescheduledFrom)) {
      if (!inWindow(start)) continue;
      const id = calendarEventIdForRescheduled(a.id, start);
      const here = eventsById.get(id) ?? [];
      if (ms(start) === ms(a.startsAt)) {
        judge('reschedule_events', here.length === 0, a.id);
        continue;
      }
      expectedIds.add(id);
      if (here.length === 0 && a.restoredAt !== undefined) {
        count('reschedule_events', 'ok');
        continue;
      }
      const [event] = here;
      judge(
        'reschedule_events',
        here.length === 1 &&
          event !== undefined &&
          shapeOk(event, start, 'transparent'),
        a.id
      );
    }
  }
  for (const c of classified) {
    if (c.kind !== 'history' || expectedIds.has(c.event.id)) continue;
    const owner =
      c.ownerId === undefined ? undefined : appointments.get(c.ownerId);
    if (!eligible(owner)) continue; // an orphan, counted below
    // Reaching here means the list says it should not exist (or is the
    // booking's current start, which was judged above).
    if (
      owner !== undefined &&
      owner.rescheduledFrom.some((start) => ms(start) === ms(c.event.startsAt))
    )
      continue;
    judge('reschedule_events', false, c.ownerId);
  }

  // 5: follow-up reminders.
  for (const r of input.reminders) {
    const id = calendarEventIdForFollowUp(r.sourceId);
    const mine = classified.filter(
      (c) =>
        c.kind === 'reminder' && (c.ownerId === r.sourceId || c.event.id === id)
    );
    const found = [...new Set(mine.map((c) => c.event.id))];
    if (r.dueStartsAt === undefined) {
      if (found.length > 0) judge('follow_up_events', false, r.sourceId);
      continue;
    }
    // Due outside the range with an event inside it is a wrong date, not ours
    // to skip.
    if (!inWindow(r.dueStartsAt) && found.length === 0) continue;
    expectedIds.add(id);
    if (
      found.length === 0 &&
      r.restoredAt !== undefined &&
      !isReminderRebuiltOnRestore(r.dueStartsAt, r.restoredAt)
    ) {
      count('follow_up_events', 'ok');
      continue;
    }
    const event =
      found.length === 1 && found[0] === id
        ? eventsById.get(id)?.[0]
        : undefined;
    judge(
      'follow_up_events',
      event !== undefined && shapeOk(event, r.dueStartsAt, 'transparent'),
      r.sourceId
    );
  }

  // 4: nothing of ours without a booking or a due reminder to belong to.
  for (const c of classified) {
    if (!c.event.ours) continue;
    let belongs = expectedIds.has(c.event.id);
    if (!belongs && c.ownerId !== undefined) {
      if (c.kind === 'reminder') belongs = reminders.has(c.ownerId);
      else belongs = eligible(appointments.get(c.ownerId));
    }
    judge('no_orphan_events', belongs, c.ownerId);
  }

  // 6: nothing waits longer than the limit, and no failure is left unresolved.
  for (const job of input.jobs) {
    if (job.status === 'completed') continue;
    if (job.status === 'dead_letter') count('delivery_in_time', 'violation');
    else
      count('delivery_in_time', withinLimit(job) ? 'inProgress' : 'violation');
  }

  return {
    results: CALENDAR_INVARIANT_CODES.map(
      (code) =>
        tally.get(code) ?? { code, checked: 0, violations: 0, inProgress: 0 }
    ),
    incomplete: input.incomplete
  };
}
