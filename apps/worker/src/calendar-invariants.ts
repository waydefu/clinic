import {
  CalendarTakeoverLinkRecordSchema,
  InternalTestOutboxInvariantsResponseSchema
} from '@beauessence/contracts';
import {
  resolveEffectiveFollowUpState,
  type EffectiveFollowUpState
} from '@beauessence/domain';
import {
  CALENDAR_DELIVERY_LIMIT_MS,
  calendarEventOwnerId,
  calendarInvariantWindow,
  calendarInvariantsPassed,
  checkCalendarInvariants,
  isCalendarDeliveryFailure,
  unresolvedCalendarFailures,
  type CalendarInvariantReport,
  type InvariantAppointment,
  type InvariantEvent,
  type InvariantJob,
  type InvariantReminder
} from '@beauessence/domain/calendar-invariants.node';

import { Timestamp, type Firestore } from 'firebase-admin/firestore';

import type { CalendarReadPort } from './calendar-port.js';
import { CALENDAR_TAKEOVERS_COLLECTION } from './calendar-takeover.js';
import {
  APPOINTMENTS_COLLECTION,
  FOLLOW_UPS_COLLECTION,
  FOLLOW_UP_STATE_COLLECTION,
  OUTBOX_COLLECTION,
  PATIENTS_COLLECTION,
  resolveFollowUpReminderProjection,
  storedHistoryStarts
} from './outbox-processor.js';
import { decideRetentionProjection } from './retention-projection-gate.js';

/**
 * The nightly check that the calendar still matches the bookings
 * (docs/architecture/calendar-invariants.md). It only reads: Google through
 * {@link CalendarReadPort}, Firestore through reads; the one write is the small
 * result document. It repairs nothing, resends nothing and deletes nothing.
 *
 * Nothing it stores or logs carries a name, phone, title or id of a booking,
 * event or job: counts and fixed codes only.
 */

export const CALENDAR_INVARIANT_RUNS_COLLECTION = 'calendar_invariant_runs';
/** Where the API records an archive, a restore and an identity confirmed. */
const RETENTION_LOG_COLLECTION = 'bd_retention_log';
const RESTORE_ACTIONS = ['restore', 'confirm_identity'] as const;
const RESULT_KEEP_DAYS = 30;
/** A nightly run this late did not happen. */
const STALE_AFTER_MS = 36 * 3_600_000;
// shortcut: one run reads the whole range in one request within this cap and, if it runs out, ends incomplete and starts over the next night; there is no cursor kept between runs. Upgrade when a run no longer fits in the cap.
const DEFAULT_MAX_DURATION_MS = 200_000;
const PAGE_SIZE = 200;
// The index gate resolves only a literal in this file; the type keeps it equal.
const JOBS: typeof OUTBOX_COLLECTION = 'outbox_jobs';
const GET_ALL_CHUNK = 100;

export interface InvariantSnapshot {
  readonly id: string;
  readonly exists: boolean;
  data(): unknown;
}
export interface InvariantQuery {
  where(
    field: string,
    op: '==' | '>' | '>=' | '<',
    value: unknown
  ): InvariantQuery;
  orderBy(field: string, direction?: 'asc' | 'desc'): InvariantQuery;
  startAfter(after: InvariantSnapshot): InvariantQuery;
  limit(count: number): InvariantQuery;
  get(): Promise<{ readonly docs: readonly InvariantSnapshot[] }>;
}
export interface InvariantDocument {
  get(): Promise<InvariantSnapshot>;
  set(data: Record<string, unknown>): Promise<unknown>;
}
/** The slice of Firestore this check uses. */
export interface InvariantStore {
  collection(name: string): InvariantQuery & {
    doc(id: string): InvariantDocument;
  };
  getAll(
    ...documents: InvariantDocument[]
  ): Promise<readonly InvariantSnapshot[]>;
}

/**
 * Firestore, seen through the slice above. One cast, here: `getAll` takes
 * `DocumentReference`s, which the slice names only by the two calls it makes.
 */
export function invariantStore(db: Firestore): InvariantStore {
  return db as unknown as InvariantStore;
}

export type InvariantIncompleteReason =
  'deadline' | 'read_failed' | 'unreadable_record';

export type InvariantTrigger = 'schedule' | 'manual';

export interface CalendarInvariantRun {
  readonly schemaVersion: 1;
  /** Who started it: only a scheduled run is expected again the next night. */
  readonly trigger: InvariantTrigger;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly windowFromUtc: string;
  readonly windowToUtc: string;
  readonly incomplete: boolean;
  readonly incompleteReason?: InvariantIncompleteReason;
  readonly passed: boolean;
  readonly results: CalendarInvariantReport['results'];
  /**
   * When the stored result goes. The document holds it as a Timestamp: a TTL
   * policy ignores a field of any other type.
   */
  readonly purgeAt: string;
}

class Unreadable extends Error {}
class OutOfTime extends Error {}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function utc(value: unknown): string | undefined {
  return typeof value === 'string' &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/u.test(value) &&
    Number.isFinite(Date.parse(value))
    ? new Date(value).toISOString()
    : undefined;
}

async function readPages(
  query: InvariantQuery,
  guard: () => void
): Promise<InvariantSnapshot[]> {
  const all: InvariantSnapshot[] = [];
  let last: InvariantSnapshot | undefined;
  for (;;) {
    guard();
    const page = last === undefined ? query : query.startAfter(last);
    const { docs } = await page.limit(PAGE_SIZE).get();
    all.push(...docs);
    const tail = docs[docs.length - 1];
    if (docs.length < PAGE_SIZE || tail === undefined) return all;
    last = tail;
  }
}

async function readMany(
  store: InvariantStore,
  collection: string,
  ids: Iterable<string>,
  guard: () => void
): Promise<Map<string, InvariantSnapshot>> {
  const wanted = [...new Set(ids)].filter((id) => id !== '');
  const found = new Map<string, InvariantSnapshot>();
  for (let index = 0; index < wanted.length; index += GET_ALL_CHUNK) {
    guard();
    const chunk = wanted.slice(index, index + GET_ALL_CHUNK);
    const snapshots = await store.getAll(
      ...chunk.map((id) => store.collection(collection).doc(id))
    );
    for (const snapshot of snapshots) found.set(snapshot.id, snapshot);
  }
  return found;
}

/**
 * The failed calendar jobs among `docs` that no later job made good; the rule
 * is `unresolvedCalendarFailures`. Uses the composite index outbox_jobs
 * (idempotencyKey, status, createdAt).
 */
export async function unresolvedFailedJobs<
  T extends Pick<InvariantSnapshot, 'id' | 'data'>
>(store: InvariantStore, docs: readonly T[]): Promise<T[]> {
  const jobOf = (doc: Pick<InvariantSnapshot, 'id' | 'data'>) => ({
    ...record(doc.data()),
    id: doc.id
  });
  return unresolvedCalendarFailures(
    docs.filter((doc) => isCalendarDeliveryFailure(jobOf(doc))),
    jobOf,
    async (idempotencyKey, createdAt) => {
      const { docs: later } = await store
        .collection(JOBS)
        .where('idempotencyKey', '==', idempotencyKey)
        .where('status', '==', 'completed')
        .where('createdAt', '>', createdAt)
        .get();
      return later.map(jobOf);
    }
  );
}

interface Collected {
  readonly appointments: InvariantAppointment[];
  readonly reminders: InvariantReminder[];
  readonly events: InvariantEvent[];
  readonly jobs: InvariantJob[];
}

async function collect(
  store: InvariantStore,
  calendar: CalendarReadPort,
  window: { fromUtc: string; toUtc: string },
  recentFromUtc: string,
  guard: () => void
): Promise<Collected> {
  // Google: our events in the range.
  const events: InvariantEvent[] = [];
  let pageToken: string | undefined;
  do {
    guard();
    const page = await calendar.listOurEvents({
      timeMin: window.fromUtc,
      timeMax: window.toUtc,
      maxResults: PAGE_SIZE,
      ...(pageToken === undefined ? {} : { pageToken })
    });
    events.push(...page.events);
    pageToken = page.nextPageToken;
  } while (pageToken !== undefined);

  // Bookings in the range, then the owner of every event that is not one of them
  // (a booking moved out of the range can still have an event inside it).
  const appointmentDocs = new Map<string, InvariantSnapshot>();
  for (const doc of await readPages(
    store
      .collection(APPOINTMENTS_COLLECTION)
      .where('startsAt', '>=', window.fromUtc)
      .where('startsAt', '<', window.toUtc)
      .orderBy('startsAt'),
    guard
  ))
    appointmentDocs.set(doc.id, doc);
  const reminderDecisions = new Map<string, InvariantSnapshot>();
  for (const doc of await readPages(
    store
      .collection(FOLLOW_UPS_COLLECTION)
      .where('dueAt', '>=', window.fromUtc)
      .where('dueAt', '<', window.toUtc)
      .orderBy('dueAt'),
    guard
  ))
    reminderDecisions.set(doc.id, doc);
  const owners = new Set<string>();
  const reminderSources = new Set(reminderDecisions.keys());
  for (const event of events) {
    const owner = calendarEventOwnerId(event);
    if (owner === undefined) continue;
    owners.add(owner);
    if (event.statusMarker?.startsWith('follow_up_') === true)
      reminderSources.add(owner);
  }
  for (const [id, snapshot] of await readMany(
    store,
    FOLLOW_UPS_COLLECTION,
    [...reminderSources].filter((id) => !reminderDecisions.has(id)),
    guard
  ))
    if (snapshot.exists) reminderDecisions.set(id, snapshot);
  for (const [id, snapshot] of await readMany(
    store,
    APPOINTMENTS_COLLECTION,
    [...owners, ...reminderSources].filter((id) => !appointmentDocs.has(id)),
    guard
  ))
    if (snapshot.exists) appointmentDocs.set(id, snapshot);

  // The patient state of the reminders, and the booking a reminder points at.
  const patientIdOf = (id: string): string | undefined => {
    const value = record(appointmentDocs.get(id)?.data())?.['patientId'];
    return typeof value === 'string' && value !== '' ? value : undefined;
  };
  const patientIds = [...appointmentDocs.keys()].flatMap((id) => {
    const patientId = patientIdOf(id);
    return patientId === undefined ? [] : [patientId];
  });
  const patients = await readMany(
    store,
    PATIENTS_COLLECTION,
    patientIds,
    guard
  );
  const states = await readMany(
    store,
    FOLLOW_UP_STATE_COLLECTION,
    [...reminderSources].flatMap((id) => {
      const patientId = patientIdOf(id);
      return patientId === undefined ? [] : [patientId];
    }),
    guard
  );
  const activeIds = [...states.values()].flatMap((state) => {
    const active = record(state.data())?.['activeFollowUpAppointmentId'];
    return typeof active === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(active)
      ? [active]
      : [];
  });
  for (const [id, snapshot] of await readMany(
    store,
    APPOINTMENTS_COLLECTION,
    activeIds.filter((id) => !appointmentDocs.has(id)),
    guard
  ))
    if (snapshot.exists) appointmentDocs.set(id, snapshot);
  const takeovers = await readMany(
    store,
    CALENDAR_TAKEOVERS_COLLECTION,
    appointmentDocs.keys(),
    guard
  );

  // When each of these patients went into the archive and came back. The log of
  // a confirmed identity names the record merged in, whose archives count too:
  // its bookings lost their events then.
  const mergedInto = new Map<string, string>();
  const loggedAt = async (
    actions: readonly string[]
  ): Promise<Map<string, string[]>> => {
    const times = new Map<string, string[]>();
    for (const action of actions)
      for (const doc of await readPages(
        store
          .collection(RETENTION_LOG_COLLECTION)
          .where('action', '==', action),
        guard
      )) {
        const data = record(doc.data());
        const patientId = data?.['patientId'];
        if (typeof patientId !== 'string') throw new Unreadable();
        const merged = record(data?.['result'])?.['provisionalPatientId'];
        if (typeof merged === 'string') mergedInto.set(merged, patientId);
        // Up to the last record it was merged into (a record merged twice over
        // counts for both); never round a loop.
        const owners = [patientId];
        for (
          let next = mergedInto.get(patientId);
          next !== undefined && !owners.includes(next);
          next = mergedInto.get(next)
        )
          owners.push(next);
        for (const owner of owners) {
          if (!patients.has(owner)) continue;
          const at = utc(data?.['at']);
          if (at === undefined) throw new Unreadable();
          times.set(owner, [...(times.get(owner) ?? []), at]);
        }
      }
    return times;
  };
  const restores = await loggedAt(RESTORE_ACTIONS); // first: fills mergedInto
  const archives = await loggedAt(['archive']);
  /**
   * The last restore of the booking's patient, when the archive before it took
   * this booking's events away. One made after that archive, or that came along
   * with a confirmed identity, never lost them and is checked like any other.
   */
  const restoredAt = (id: string): string | undefined => {
    const patientId = patientIdOf(id);
    if (patientId === undefined) return undefined;
    const restored = restores.get(patientId)?.sort().at(-1);
    if (restored === undefined) return undefined;
    const removed =
      archives
        .get(patientId)
        ?.filter((at) => at <= restored)
        .sort()
        .at(-1) ?? restored;
    const createdAt = utc(
      record(appointmentDocs.get(id)?.data())?.['createdAt']
    );
    return createdAt === undefined || createdAt <= removed
      ? restored
      : undefined;
  };

  const patientActive = (id: string): boolean => {
    const data = record(appointmentDocs.get(id)?.data());
    const patientId = patientIdOf(id);
    const patient =
      patientId === undefined ? undefined : patients.get(patientId);
    return (
      decideRetentionProjection(
        {},
        {
          appointment: data,
          patient: patient?.exists === true ? record(patient.data()) : undefined
        }
      ) === 'proceed'
    );
  };

  const appointments: InvariantAppointment[] = [];
  for (const [id, snapshot] of appointmentDocs) {
    const data = record(snapshot.data());
    const status = data?.['status'];
    const startsAt = utc(data?.['startsAt']);
    if (typeof status !== 'string' || startsAt === undefined)
      throw new Unreadable();
    const link = takeovers.get(id);
    let takeover: InvariantAppointment['takeover'];
    if (link?.exists === true) {
      const parsed = CalendarTakeoverLinkRecordSchema.safeParse(link.data());
      if (!parsed.success || parsed.data.appointmentId !== id)
        throw new Unreadable();
      takeover = {
        state: parsed.data.state,
        eventId: parsed.data.externalEventId
      };
    }
    const restored = restoredAt(id);
    appointments.push({
      id,
      status,
      startsAt,
      patientActive: patientActive(id),
      rescheduledFrom: storedHistoryStarts(data),
      ...(takeover === undefined ? {} : { takeover }),
      ...(restored === undefined ? {} : { restoredAt: restored })
    });
  }

  // A reminder is due the way the worker decides it: the stored decision and the
  // patient's current entitlement, never a copy.
  const reminders: InvariantReminder[] = [];
  for (const sourceId of reminderSources) {
    const decision = reminderDecisions.get(sourceId);
    const source = appointmentDocs.get(sourceId);
    const patientId = patientIdOf(sourceId);
    let dueStartsAt: string | undefined;
    if (
      source?.exists === true &&
      patientId !== undefined &&
      patientActive(sourceId)
    ) {
      const stored = decision?.exists === true ? decision.data() : undefined;
      const storedRecord = record(stored);
      if (
        storedRecord !== undefined &&
        (storedRecord['appointmentId'] !== sourceId ||
          storedRecord['patientId'] !== patientId)
      )
        throw new Unreadable();
      const stateSnapshot = states.get(patientId);
      const stateData =
        stateSnapshot?.exists === true ? stateSnapshot.data() : undefined;
      const activeId = record(stateData)?.['activeFollowUpAppointmentId'];
      const active =
        typeof activeId === 'string'
          ? appointmentDocs.get(activeId)?.data()
          : undefined;
      let entitlement: EffectiveFollowUpState;
      try {
        entitlement = resolveEffectiveFollowUpState(
          stateData,
          patientId,
          active
        );
      } catch {
        throw new Unreadable();
      }
      let projection;
      try {
        projection = resolveFollowUpReminderProjection(storedRecord, {
          sourceAppointmentId: sourceId,
          state: entitlement
        });
      } catch {
        throw new Unreadable();
      }
      if (
        projection.projectionStatus === 'follow_up_required' &&
        projection.startsAt !== ''
      )
        dueStartsAt = projection.startsAt;
    }
    const restored = restoredAt(sourceId);
    reminders.push({
      sourceId,
      ...(dueStartsAt === undefined ? {} : { dueStartsAt }),
      ...(restored === undefined ? {} : { restoredAt: restored })
    });
  }

  // Jobs that are not finished, or that gave up and were not made good since;
  // then the young finished ones, delivered while this was reading.
  const jobs: InvariantJob[] = [];
  const addJob = (
    doc: InvariantSnapshot,
    status: InvariantJob['status']
  ): void => {
    const data = record(doc.data());
    const appointmentId = data?.['appointmentId'];
    const followUpSourceId = data?.['followUpSourceId'];
    const createdAt = utc(data?.['createdAt']);
    jobs.push({
      appointmentId: typeof appointmentId === 'string' ? appointmentId : '',
      ...(typeof followUpSourceId === 'string' ? { followUpSourceId } : {}),
      status,
      ...(createdAt === undefined ? {} : { createdAt })
    });
  };
  for (const status of ['pending', 'in_progress', 'dead_letter'] as const) {
    const docs = await readPages(
      store.collection(OUTBOX_COLLECTION).where('status', '==', status),
      guard
    );
    guard();
    const unresolved = new Set(await unresolvedFailedJobs(store, docs));
    for (const doc of docs)
      if (
        unresolved.has(doc) ||
        !isCalendarDeliveryFailure(record(doc.data()) ?? {})
      )
        addJob(doc, status);
  }
  for (const doc of await readPages(
    store
      .collection(OUTBOX_COLLECTION)
      .where('createdAt', '>=', recentFromUtc)
      .orderBy('createdAt'),
    guard
  ))
    if (record(doc.data())?.['status'] === 'completed')
      addJob(doc, 'completed');
  return { appointments, reminders, events, jobs };
}

export interface CalendarInvariantRunOptions {
  readonly store: InvariantStore;
  readonly calendar: CalendarReadPort;
  readonly trigger?: InvariantTrigger;
  readonly now?: () => string;
  readonly maxDurationMs?: number;
}

export async function runCalendarInvariants(
  options: CalendarInvariantRunOptions
): Promise<CalendarInvariantRun> {
  const now = options.now ?? ((): string => new Date().toISOString());
  const startedAt = now();
  const startedMs = Date.parse(startedAt);
  const limitMs = options.maxDurationMs ?? DEFAULT_MAX_DURATION_MS;
  const window = calendarInvariantWindow(startedAt);
  const guard = (): void => {
    if (Date.parse(now()) - startedMs > limitMs) throw new OutOfTime();
  };
  let data: Collected = {
    appointments: [],
    reminders: [],
    events: [],
    jobs: []
  };
  let incompleteReason: InvariantIncompleteReason | undefined;
  try {
    data = await collect(
      options.store,
      options.calendar,
      window,
      new Date(startedMs - CALENDAR_DELIVERY_LIMIT_MS).toISOString(),
      guard
    );
  } catch (error) {
    incompleteReason =
      error instanceof OutOfTime
        ? 'deadline'
        : error instanceof Unreadable
          ? 'unreadable_record'
          : 'read_failed';
  }
  // Half-read data would show differences that are not there: judge nothing.
  const report = checkCalendarInvariants({
    nowUtc: startedAt,
    windowFromUtc: window.fromUtc,
    windowToUtc: window.toUtc,
    ...data,
    incomplete: incompleteReason !== undefined
  });
  const completedAt = now();
  const run: CalendarInvariantRun = {
    schemaVersion: 1,
    trigger: options.trigger ?? 'manual',
    startedAt,
    completedAt,
    windowFromUtc: window.fromUtc,
    windowToUtc: window.toUtc,
    incomplete: report.incomplete,
    ...(incompleteReason === undefined ? {} : { incompleteReason }),
    passed: calendarInvariantsPassed(report),
    results: report.results,
    purgeAt: new Date(
      Date.parse(completedAt) + RESULT_KEEP_DAYS * 86_400_000
    ).toISOString()
  };
  await options.store
    .collection(CALENDAR_INVARIANT_RUNS_COLLECTION)
    .doc(`run_${startedAt.replace(/\D/gu, '')}`)
    .set({ ...run, purgeAt: Timestamp.fromDate(new Date(run.purgeAt)) });
  return run;
}

export type InvariantAlertCode =
  | 'calendar_invariants_violation'
  | 'calendar_invariants_incomplete'
  | 'calendar_invariants_stale';

export interface InvariantAlert {
  readonly code: InvariantAlertCode;
  readonly severity: 'weekday';
}

const alert = (code: InvariantAlertCode): InvariantAlert => ({
  code,
  severity: 'weekday'
});

/** The stored document, as far as the alert reads it. */
const StoredRunSchema = InternalTestOutboxInvariantsResponseSchema.omit({
  purgeAt: true
}).strip();

/**
 * The health alerts for the latest stored run: a difference, a run that did not
 * finish or cannot be read, and a schedule that stopped. No run yet is no alert:
 * the schedule ships paused. A run started by hand is never called late.
 */
export async function latestInvariantAlerts(
  store: InvariantStore,
  nowUtc: string
): Promise<InvariantAlert[]> {
  let latest: unknown;
  try {
    const { docs } = await store
      .collection(CALENDAR_INVARIANT_RUNS_COLLECTION)
      .orderBy('startedAt', 'desc')
      .limit(1)
      .get();
    if (docs[0] === undefined) return [];
    latest = docs[0].data();
  } catch {
    // The health read itself goes on; not knowing is never shown as fine.
    return [alert('calendar_invariants_incomplete')];
  }
  const stored = StoredRunSchema.safeParse(latest);
  if (!stored.success || stored.data.incomplete)
    return [alert('calendar_invariants_incomplete')];
  const run = stored.data;
  const late =
    run.trigger === 'schedule' &&
    !(Date.parse(nowUtc) - Date.parse(run.startedAt) <= STALE_AFTER_MS);
  return [
    ...(!run.passed || run.results.some((entry) => entry.violations !== 0)
      ? [alert('calendar_invariants_violation')]
      : []),
    ...(late ? [alert('calendar_invariants_stale')] : [])
  ];
}
