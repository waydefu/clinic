import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { SharedMaintenanceControl } from '@beauessence/domain/maintenance-control.node';

import type {
  CollectionReference,
  DocumentReference,
  DocumentSnapshot,
  Firestore,
  Transaction
} from 'firebase-admin/firestore';

import {
  CalendarPilotJobLeaseRecordSchema,
  CalendarPilotJobSelectionRecordSchema,
  CalendarPilotLeaseConfigurationRecordSchema,
  CalendarPilotMirrorReviewRecordSchema,
  CalendarPilotRuntimeAppointmentRecordSchema,
  CalendarPilotRuntimeConfigurationRecordSchema,
  CalendarPilotRuntimeJobRecordSchema,
  hasCalendarPilotWorkerLease,
  parseCalendarPilotRecord,
  type CalendarPilotRuntimeJobRecord
} from '@beauessence/contracts';
import {
  decideCalendarPilotJobRetry,
  formatBusyTitle,
  formatSyntheticAppointmentTitle,
  isUtcIsoTimestamp,
  parseCalendarEntry,
  type CalendarPilotFailureClass,
  type ParsedCalendarEntry
} from '@beauessence/domain';
import { CALENDAR_PILOT_COLLECTIONS } from '../collections.js';
import {
  createCloudAdcTokenProvider,
  createServiceAccountTokenProvider
} from '../google-calendar.js';
import { CalendarError } from '../calendar-port.js';
import {
  appointmentWriteEvent,
  type StoredAppointment
} from './calendar-pilot-appointment-event.js';
import { calendarEventId } from './calendar-pilot-event-id.js';
import { FirestoreCalendarPilotReconciliationAdapter } from './calendar-pilot-reconcile-adapter.js';
import {
  CalendarPilotInvalidPageTokenError,
  FirestoreCalendarPilotFullScanPort
} from './calendar-pilot-full-scan-adapter.js';
import {
  isCalendarPilotFullScanState,
  runCalendarPilotFullScanRound,
  type CalendarPilotFullScanState
} from './calendar-pilot-full-scan.js';
import { verifyReconciliationDocuments } from './calendar-pilot-reconcile-store.js';
import { FirestoreCalendarSyncRepository } from './firestore-calendar-sync.repository.js';
import {
  GoogleCalendarEventReader,
  GoogleCalendarEventWriter,
  GoogleCalendarSyncError,
  type CalendarWriteEvent
} from './google-sync-client.js';
import { isDeletionEtag } from './deletion-etag.js';
import { CalendarSyncEngine, type CalendarSyncSummary } from './sync-engine.js';
import {
  ACTIVATION_COPY_PAGES,
  activationCopyPageId,
  assertSameCalendarActivationProgress,
  parseCalendarActivationProgress,
  runCalendarActivationStep
} from './calendar-pilot-activation.js';
import {
  assertCalendarPilotWorkerLease,
  CalendarPilotLeaseLostError,
  type CalendarPilotWorkerLease
} from './calendar-pilot-worker-lease.js';

const READ_SCOPE = 'https://www.googleapis.com/auth/calendar.events.readonly';
const WRITE_SCOPE = 'https://www.googleapis.com/auth/calendar.events';
export const C1_SYNTHETIC_CALENDAR_SOURCE_ID = 'c1_synthetic_calendar';
export const C1_SYNTHETIC_ADC_MODE = 'C1_SYNTHETIC_ADC';
export const C1_SYNTHETIC_PROJECT_ID = 'beauessence-clinic-stg-c1a01';
const LEASE_MS = 4 * 60_000;
// Conservative dispatch cutoff, not an extension of any lease or timeout.
const DISPATCH_SAFETY_MARGIN_MS = 1_000;
const JOB_BATCH_SIZE = 20;
const RECONCILIATION_CURSOR_MAX_AGE_MS = 24 * 60 * 60_000;
// D2 (register PHASE1-FIX-PLAN-DECISIONS-2026-12-02): stuck worker lease recovery.
const AUTO_UNLOCK_GRACE_MS = 15 * 60_000;
const AUTO_UNLOCK_LIMIT_MS = 24 * 60 * 60_000;

class CalendarPilotOutcomeUnknownError extends CalendarPilotLeaseLostError {}

/** Firestore's read time for a snapshot: the server clock, never this worker's. */
function serverReadTime(snapshot: DocumentSnapshot): number {
  const readTime = snapshot.readTime as
    { readonly toMillis?: () => number } | undefined;
  const millis = readTime?.toMillis?.();
  return typeof millis === 'number' && Number.isFinite(millis)
    ? millis
    : Number.NaN;
}

function utcTime(value: unknown): number {
  return typeof value === 'string' && isUtcIsoTimestamp(value)
    ? Date.parse(value)
    : Number.NaN;
}

interface SourceSecret {
  readonly calendarId: string;
}

type SourceRegistry = Readonly<Record<string, SourceSecret>>;

type PilotJob = CalendarPilotRuntimeJobRecord;

function leaseExpired(
  job: Pick<PilotJob, 'leaseExpiresAt'>,
  now: string
): boolean {
  return (
    typeof job.leaseExpiresAt !== 'string' ||
    Date.parse(job.leaseExpiresAt) <= Date.parse(now)
  );
}

/**
 * A pending job is due when its backoff has elapsed. Same convention as
 * `isDue` in packages/domain/src/outbox.ts: a missing `nextAttemptAt` (every
 * job the API enqueues, and any job never retried) is due immediately, so this
 * cannot be a `nextAttemptAt <= now` range query — Firestore would drop those
 * documents. A present but unreadable value fails closed (never due).
 */
function backoffElapsed(
  job: Pick<PilotJob, 'nextAttemptAt'>,
  now: string
): boolean {
  const nextAttemptAt = job.nextAttemptAt;
  if (nextAttemptAt === undefined || nextAttemptAt === null) return true;
  return (
    typeof nextAttemptAt === 'string' &&
    isUtcIsoTimestamp(nextAttemptAt) &&
    Date.parse(nextAttemptAt) <= Date.parse(now)
  );
}

/**
 * Oldest-first pending jobs whose backoff has elapsed. Backed-off jobs are
 * skipped while paging, so a full page of them cannot hide due work behind it.
 */
async function duePendingJobs(
  collection: CollectionReference,
  now: string,
  limit: number
): Promise<DocumentSnapshot[]> {
  const due: DocumentSnapshot[] = [];
  let cursor: DocumentSnapshot | undefined;
  while (due.length < limit) {
    const base = collection
      .where('status', '==', 'pending')
      .orderBy('createdAt', 'asc')
      .limit(JOB_BATCH_SIZE);
    const page = await (
      cursor === undefined ? base : base.startAfter(cursor)
    ).get();
    for (const document of page.docs) {
      if (
        due.length < limit &&
        backoffElapsed(
          parseCalendarPilotRecord(
            CalendarPilotJobSelectionRecordSchema,
            document.data()
          ),
          now
        )
      )
        due.push(document);
    }
    if (page.docs.length < JOB_BATCH_SIZE) break;
    cursor = page.docs[page.docs.length - 1];
  }
  return due;
}

/**
 * Claims due pending work and reclaims processing work whose worker lease
 * expired. Each candidate is re-read in a transaction so two Worker instances
 * cannot take the same external effect concurrently, and the backoff is
 * re-checked there against the authoritative document.
 */
export async function claimCalendarPilotJobs(
  db: Firestore,
  owner: string,
  now: string,
  limit = JOB_BATCH_SIZE
): Promise<readonly DocumentSnapshot[]> {
  if (!Number.isInteger(limit) || limit < 1 || limit > JOB_BATCH_SIZE)
    throw new Error('Calendar pilot job claim limit is invalid.');
  if (!isUtcIsoTimestamp(now)) throw new CalendarPilotLeaseLostError();
  const collection = db.collection(CALENDAR_PILOT_COLLECTIONS.outbox);
  const [expiredProcessing, pending] = await Promise.all([
    collection
      .where('status', '==', 'processing')
      .where('leaseExpiresAt', '<=', now)
      .orderBy('leaseExpiresAt', 'asc')
      .limit(limit)
      .get(),
    duePendingJobs(collection, now, limit)
  ]);
  const candidates = [...expiredProcessing.docs, ...pending].slice(0, limit);
  const claimed: DocumentSnapshot[] = [];
  for (const candidate of candidates) {
    const document = await db.runTransaction(async (transaction) => {
      const current = await transaction.get(candidate.ref);
      if (!current.exists) return undefined;
      const job = parseCalendarPilotRecord(
        CalendarPilotRuntimeJobRecordSchema,
        current.data()
      );
      if (
        !(job.status === 'pending' && backoffElapsed(job, now)) &&
        !(job.status === 'processing' && leaseExpired(job, now))
      )
        return undefined;
      transaction.update(current.ref, {
        status: 'processing',
        leaseOwner: owner,
        leaseExpiresAt: new Date(Date.parse(now) + LEASE_MS).toISOString()
      });
      return current;
    });
    if (document !== undefined) claimed.push(document);
  }
  return claimed;
}

interface PilotLeaseContext extends CalendarPilotWorkerLease {
  readonly document?: DocumentSnapshot;
  /**
   * `lastWrite`: the latest dispatched request could change the Calendar.
   * `writes`: non-GET requests dispatched so far in this run (H1-2 uses the
   * per-job delta to tell whether a failed job may already have taken effect).
   */
  readonly dispatch: { pending: number; lastWrite?: boolean; writes?: number };
  readonly timing: { readonly wall: number; readonly monotonic: number };
  readonly reconciliationDeadline?: number;
}

export interface StoredMirror {
  readonly externalEventId: string;
  readonly etag: string;
  readonly parsed: Extract<ParsedCalendarEntry, { readonly ok: true }>;
  readonly linkId?: string;
}

export interface CalendarPilotRunSummary {
  readonly acquired: boolean;
  readonly processedJobs: number;
  readonly failedJobs: number;
  readonly sync?: CalendarSyncSummary;
  /**
   * A usage limit ended the run, so nothing else may call Google this round.
   * For the server only: it is not part of the HTTP response.
   */
  readonly usageLimited?: true;
}

function parseSourceRegistry(raw: string | undefined): SourceRegistry {
  if (raw === undefined || raw.trim() === '')
    throw new Error('CALENDAR_PILOT_SOURCE_MAP_JSON is required.');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('CALENDAR_PILOT_SOURCE_MAP_JSON is not valid JSON.');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    throw new Error('CALENDAR_PILOT_SOURCE_MAP_JSON must be an object.');
  const entries = Object.entries(parsed as Record<string, unknown>);
  if (entries.length !== 2)
    throw new Error(
      'CAL-PILOT requires exactly two allowlisted Calendar sources.'
    );
  const registry: Record<string, SourceSecret> = {};
  for (const [sourceId, value] of entries) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(sourceId))
      throw new Error('CAL-PILOT source ID is invalid.');
    if (typeof value !== 'object' || value === null || Array.isArray(value))
      throw new Error('CAL-PILOT source entry is invalid.');
    const calendarId = (value as Record<string, unknown>)['calendarId'];
    if (typeof calendarId !== 'string' || calendarId.trim() === '')
      throw new Error('CAL-PILOT source calendar ID is missing.');
    registry[sourceId] = { calendarId: calendarId.trim() };
  }
  return registry;
}

export type CalendarPilotRuntimeConfiguration =
  | {
      readonly auth: 'cloud_adc';
      readonly pseudonymKey: string;
      readonly sources: SourceRegistry;
    }
  | {
      readonly auth: 'service_account_json';
      readonly pseudonymKey: string;
      readonly sources: SourceRegistry;
      readonly readerCredentials: string;
      readonly writerCredentials: string;
    };

/**
 * Resolves the isolated C1 keyless runtime separately from the retained
 * legacy two-source CAL-PILOT mode. C1 accepts one allowlisted synthetic
 * Calendar and refuses every user-managed credential path.
 */
export function resolveCalendarPilotRuntimeConfiguration(
  environment: NodeJS.ProcessEnv
): CalendarPilotRuntimeConfiguration {
  const pseudonymKey = environment['CALENDAR_PILOT_PSEUDONYM_KEY'];
  if (pseudonymKey === undefined || pseudonymKey.length < 32)
    throw new Error(
      'CALENDAR_PILOT_PSEUDONYM_KEY must be at least 32 characters.'
    );

  if (environment['CALENDAR_PILOT_RUNTIME_MODE'] === C1_SYNTHETIC_ADC_MODE) {
    if (environment['GOOGLE_CLOUD_PROJECT'] !== C1_SYNTHETIC_PROJECT_ID)
      throw new Error('C1 Calendar sync requires the isolated C1 project.');
    if (environment['GOOGLE_CALENDAR_AUTH'] !== 'CLOUD_ADC')
      throw new Error(
        'C1 Calendar sync requires GOOGLE_CALENDAR_AUTH=CLOUD_ADC.'
      );
    if (
      environment['GOOGLE_APPLICATION_CREDENTIALS'] !== undefined ||
      environment['GOOGLE_SERVICE_ACCOUNT_JSON'] !== undefined ||
      environment['CALENDAR_PILOT_READER_SERVICE_ACCOUNT_JSON'] !== undefined ||
      environment['CALENDAR_PILOT_WRITER_SERVICE_ACCOUNT_JSON'] !== undefined
    )
      throw new Error(
        'C1 Calendar sync forbids user-managed service-account credentials.'
      );
    const calendarId = environment['GOOGLE_CALENDAR_ID'];
    if (calendarId === undefined || calendarId.trim() === '')
      throw new Error('C1 Calendar sync requires GOOGLE_CALENDAR_ID.');
    return {
      auth: 'cloud_adc',
      pseudonymKey,
      sources: {
        [C1_SYNTHETIC_CALENDAR_SOURCE_ID]: {
          calendarId: calendarId.trim()
        }
      }
    };
  }

  if (environment['CALENDAR_PILOT_RUNTIME_MODE'] !== undefined)
    throw new Error('Unknown Calendar pilot runtime mode.');

  const readerCredentials =
    environment['CALENDAR_PILOT_READER_SERVICE_ACCOUNT_JSON'];
  const writerCredentials =
    environment['CALENDAR_PILOT_WRITER_SERVICE_ACCOUNT_JSON'];
  if (readerCredentials === undefined || writerCredentials === undefined)
    throw new Error('CAL-PILOT reader and writer credentials are required.');
  return {
    auth: 'service_account_json',
    pseudonymKey,
    sources: parseSourceRegistry(environment['CALENDAR_PILOT_SOURCE_MAP_JSON']),
    readerCredentials,
    writerCredentials
  };
}

function safeFailureCode(error: unknown): string {
  if (error instanceof Error && error.name === 'CalendarSyncTokenExpiredError')
    return 'sync_token_expired';
  if (error instanceof Error && error.name === 'GoogleCalendarSyncError')
    return 'calendar_api_error';
  return 'worker_error';
}

// Firestore/gRPC status codes that report a request that was not carried out
// and may be retried: DEADLINE_EXCEEDED, RESOURCE_EXHAUSTED, ABORTED, UNAVAILABLE.
const TRANSIENT_GRPC_CODES: ReadonlySet<unknown> = new Set([4, 8, 10, 14]);

/**
 * H1-2 failure classes for a job that reached the generic failure branch of
 * `runAdmitted` (POSTACCEPT-EARLY-2026-12-09). Conservative by construction:
 *
 * | Condition (checked in order)                                   | Class           |
 * | -------------------------------------------------------------- | --------------- |
 * | (quarantine branch) OutcomeUnknown, Calendar 412,              | outcome_unknown |
 * |   retryable Calendar status (408/425/429/5xx) or read failure  |                 |
 * |   except a usage limit on a read before any write              |                 |
 * | a non-GET Calendar request was dispatched in this attempt      | outcome_unknown |
 * | Calendar usage limit (403 by its reason, or 429) on a read     | transient       |
 * | retryable OAuth token exchange failure (no Calendar request)   | transient       |
 * | Firestore DEADLINE_EXCEEDED / RESOURCE_EXHAUSTED / ABORTED /   | transient       |
 * |   UNAVAILABLE, no Calendar write dispatched                    |                 |
 * | anything else with no Calendar write dispatched (validation,   | permanent       |
 * |   non-retryable Calendar 4xx on a read, unreadable records)    |                 |
 *
 * `transient` is only ever chosen when no Calendar write left this worker in
 * the attempt, so a retry cannot double-write. `outcome_unknown` is never
 * retried; it stays `failed` + `needs_reconcile` for the reconciler.
 */
export function classifyCalendarPilotJobFailure(
  error: unknown,
  writeDispatched: boolean
): CalendarPilotFailureClass {
  if (writeDispatched) return 'outcome_unknown';
  if (error instanceof CalendarError && error.retryable) return 'transient';
  if (error instanceof GoogleCalendarSyncError && error.usageLimited)
    return 'transient';
  const code =
    typeof error === 'object' && error !== null
      ? (error as { readonly code?: unknown }).code
      : undefined;
  if (
    !(error instanceof GoogleCalendarSyncError) &&
    !(error instanceof CalendarError) &&
    TRANSIENT_GRPC_CODES.has(code)
  )
    return 'transient';
  return 'permanent';
}

/**
 * H1-2 review: an upsert job settles against the appointment's current
 * status. A cancelled appointment keeps its event as a free event with the
 * status word (CALENDAR-KEEP-EVENTS-2026-12-15), so both known statuses are
 * written. Any other status fails closed: the error is thrown before any
 * Calendar request, so nothing reaches Google and the job dead-letters as a
 * permanent failure.
 */
export function appointmentUpsertDisposition(value: unknown): 'upsert' {
  const status =
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)['status']
      : undefined;
  if (status === 'confirmed' || status === 'cancelled') return 'upsert';
  throw new Error('Synthetic appointment status is not recognised.');
}

function storedAppointment(value: unknown): StoredAppointment {
  return parseCalendarPilotRecord(
    CalendarPilotRuntimeAppointmentRecordSchema,
    value
  );
}

function storedMirror(value: unknown): StoredMirror {
  const data = parseCalendarPilotRecord(
    CalendarPilotMirrorReviewRecordSchema,
    value
  );
  if (!data.parsed.ok) throw new Error('Calendar mirror record is invalid.');
  return {
    externalEventId: data.externalEventId,
    etag: data.etag,
    parsed: data.parsed,
    ...(data.linkId === undefined ? {} : { linkId: data.linkId })
  };
}

export function calendarWriteEventForMirror(
  mirror: StoredMirror,
  fallbackLinkId: string
): CalendarWriteEvent {
  const parsed = mirror.parsed;
  const common = {
    eventId: mirror.externalEventId,
    title:
      parsed.kind === 'appointment'
        ? formatSyntheticAppointmentTitle(parsed)
        : formatBusyTitle(parsed.busyReason),
    linkId: mirror.linkId ?? fallbackLinkId
  };
  return parsed.kind === 'busy' && parsed.allDay === true
    ? {
        ...common,
        allDay: true,
        startDate: parsed.startDate as string,
        endDate: parsed.endDate as string
      }
    : {
        ...common,
        startsAt: parsed.startsAt,
        endsAt: parsed.endsAt
      };
}

/**
 * The event an appointment projects as: the booking title, or for a
 * cancelled booking the same title behind `取消｜`, free instead of busy.
 */
export function calendarWriteEventForAppointment(
  mirror: StoredMirror,
  appointmentValue: unknown,
  localRecordId: string
): CalendarWriteEvent {
  if (
    localRecordId.trim() === '' ||
    mirror.linkId !== localRecordId ||
    typeof appointmentValue !== 'object' ||
    appointmentValue === null ||
    Array.isArray(appointmentValue)
  )
    throw new Error('Calendar restore link is invalid.');
  const appointmentRecord = appointmentValue as Record<string, unknown>;
  if (
    appointmentRecord['appointmentId'] !== localRecordId ||
    (appointmentRecord['status'] !== 'confirmed' &&
      appointmentRecord['status'] !== 'cancelled')
  )
    throw new Error('Synthetic appointment is missing or changed.');
  return appointmentWriteEvent(
    mirror.externalEventId,
    localRecordId,
    appointmentRecord['status'],
    storedAppointment(appointmentRecord)
  );
}

export function assertExpectedMirrorEtag(
  mirror: StoredMirror,
  expectedEtag: string | undefined
): asserts expectedEtag is string {
  if (
    typeof expectedEtag !== 'string' ||
    expectedEtag.trim() === '' ||
    mirror.etag !== expectedEtag
  )
    throw new Error('Calendar event version is stale.');
}

/** Private Cloud Run worker; only its service identity receives Calendar secrets. */
export class CalendarPilotRuntime {
  private readonly repository: FirestoreCalendarSyncRepository;
  private readonly pseudonymKey: string;
  private readonly sources: SourceRegistry;
  private readonly readToken: () => Promise<string>;
  private readonly writeToken: () => Promise<string>;
  private readonly reconciliationWorkerAccount: string | undefined;
  private readonly syntheticReconcileAllowed: boolean;

  public constructor(
    private readonly db: Firestore,
    environment: NodeJS.ProcessEnv = process.env,
    private readonly clock: () => string = () => new Date().toISOString(),
    public readonly maintenanceControl = new SharedMaintenanceControl(),
    private readonly monotonicClock: () => number = () => performance.now()
  ) {
    const configuration = resolveCalendarPilotRuntimeConfiguration(environment);
    this.syntheticReconcileAllowed = configuration.auth === 'cloud_adc';
    this.reconciliationWorkerAccount =
      environment['CALENDAR_PILOT_WORKER_SERVICE_ACCOUNT_EMAIL'];
    this.pseudonymKey = configuration.pseudonymKey;
    this.repository = new FirestoreCalendarSyncRepository(
      db,
      configuration.pseudonymKey
    );
    this.sources = configuration.sources;
    if (configuration.auth === 'cloud_adc') {
      this.readToken = createCloudAdcTokenProvider(
        fetch,
        Date.now,
        30_000,
        READ_SCOPE
      );
      this.writeToken = createCloudAdcTokenProvider(
        fetch,
        Date.now,
        30_000,
        WRITE_SCOPE
      );
    } else {
      this.readToken = createServiceAccountTokenProvider(
        configuration.readerCredentials,
        fetch,
        Date.now,
        30_000,
        READ_SCOPE
      );
      this.writeToken = createServiceAccountTokenProvider(
        configuration.writerCredentials,
        fetch,
        Date.now,
        30_000,
        WRITE_SCOPE
      );
    }
  }

  private withLease(
    lease: PilotLeaseContext,
    write?: (
      transaction: Transaction,
      now: string,
      currentJob?: Record<string, unknown>
    ) => unknown
  ): Promise<(dispatch?: boolean) => void> {
    return this.db.runTransaction(async (transaction) => {
      const configuration = await transaction.get(
        this.db
          .collection(CALENDAR_PILOT_COLLECTIONS.configuration)
          .doc('active')
      );
      const job =
        lease.document === undefined
          ? undefined
          : await transaction.get(lease.document.ref);
      if (!configuration.exists || (job !== undefined && !job.exists))
        throw new CalendarPilotLeaseLostError();
      const configurationData = parseCalendarPilotRecord(
        CalendarPilotLeaseConfigurationRecordSchema,
        configuration.data()
      );
      const jobData =
        job === undefined
          ? undefined
          : parseCalendarPilotRecord(
              CalendarPilotJobLeaseRecordSchema,
              job.data()
            );
      const now = assertCalendarPilotWorkerLease(
        configurationData,
        lease,
        jobData
      );
      await write?.(transaction, now, jobData);
      return (dispatch = false) => {
        assertCalendarPilotWorkerLease(configurationData, lease, jobData);
        if (dispatch) {
          const deadline = Math.min(
            Date.parse(configurationData.expiresAt),
            Date.parse(String(configurationData.workerLeaseExpiresAt)),
            jobData === undefined
              ? Number.POSITIVE_INFINITY
              : Date.parse(String(jobData.leaseExpiresAt))
          );
          const elapsed = this.monotonicClock() - lease.timing.monotonic;
          if (
            !Number.isFinite(deadline) ||
            !Number.isFinite(lease.timing.wall) ||
            !Number.isFinite(elapsed) ||
            elapsed < 0 ||
            lease.timing.wall + elapsed >= deadline - DISPATCH_SAFETY_MARGIN_MS
          )
            throw new CalendarPilotLeaseLostError();
        }
      };
    });
  }

  private async beginReconciliationSlice(
    lease: PilotLeaseContext,
    scope: string,
    now: string
  ) {
    const ref = this.db
      .collection(CALENDAR_PILOT_COLLECTIONS.configuration)
      .doc('active');
    return this.db.runTransaction(async (transaction: Transaction) => {
      const document = await transaction.get(ref);
      const record = parseCalendarPilotRecord(
        CalendarPilotLeaseConfigurationRecordSchema,
        document.data()
      );
      assertCalendarPilotWorkerLease(record, lease);
      const raw: unknown = record['reconciliationScan'];
      const stored =
        typeof raw === 'object' && raw !== null && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : undefined;
      const startedAt = stored?.['startedAt'];
      const state = stored?.['state'];
      const valid =
        stored !== undefined &&
        typeof startedAt === 'string' &&
        isUtcIsoTimestamp(startedAt) &&
        Date.parse(now) >= Date.parse(startedAt) &&
        Date.parse(now) - Date.parse(startedAt) <
          RECONCILIATION_CURSOR_MAX_AGE_MS &&
        isCalendarPilotFullScanState(state) &&
        state.scope === scope &&
        state.pageSize === JOB_BATCH_SIZE &&
        state.phase !== 'complete' &&
        stored['inFlight'] === null;
      const completed =
        stored !== undefined &&
        isCalendarPilotFullScanState(state) &&
        state.phase === 'complete' &&
        stored['inFlight'] === null;
      const discarded = raw !== undefined && !valid && !completed;
      const start = valid ? startedAt : now;
      const expected = {
        startedAt: start,
        state: valid ? state : null,
        inFlight: lease.owner
      };
      transaction.update(ref, { reconciliationScan: expected });
      return {
        state: valid ? state : undefined,
        startedAt: start,
        discarded,
        expected
      };
    });
  }

  private async finishReconciliationSlice(
    lease: PilotLeaseContext,
    expected: {
      startedAt: string;
      state: CalendarPilotFullScanState | null;
      inFlight: string;
    },
    state: CalendarPilotFullScanState | null
  ) {
    const ref = this.db
      .collection(CALENDAR_PILOT_COLLECTIONS.configuration)
      .doc('active');
    await this.db.runTransaction(async (transaction: Transaction) => {
      const document = await transaction.get(ref);
      const record = parseCalendarPilotRecord(
        CalendarPilotLeaseConfigurationRecordSchema,
        document.data()
      );
      assertCalendarPilotWorkerLease(record, lease);
      const raw: unknown = record['reconciliationScan'];
      if (!isDeepStrictEqual(raw, expected))
        throw new CalendarPilotLeaseLostError();
      transaction.update(ref, {
        reconciliationScan: {
          startedAt: expected.startedAt,
          state,
          inFlight: null
        }
      });
    });
  }

  private guardedFetch(lease: PilotLeaseContext): typeof fetch {
    return async (input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input.toString()
      );
      const allowed = Object.values(this.sources).some(({ calendarId }) => {
        const events = `/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`;
        const event = url.pathname.slice(events.length + 1);
        return (
          url.pathname === events ||
          (url.pathname.startsWith(`${events}/`) &&
            event !== '' &&
            !event.includes('/') &&
            !/%2f/iu.test(event))
        );
      });
      if (
        url.origin !== 'https://www.googleapis.com' ||
        url.username !== '' ||
        url.password !== '' ||
        !allowed
      )
        throw new Error('CAL-PILOT Calendar transport is not allowlisted.');
      if (lease.dispatch.pending !== 0) throw new CalendarPilotLeaseLostError();
      // Tokens may be slow: check here, after the client obtains its token.
      const beforeDispatch = await this.withLease(lease);
      if (lease.dispatch.pending !== 0) throw new CalendarPilotLeaseLostError();
      // Even the transaction reply may arrive after the checked deadline.
      if (
        lease.reconciliationDeadline !== undefined &&
        this.monotonicClock() >= lease.reconciliationDeadline
      )
        throw new CalendarPilotLeaseLostError();
      beforeDispatch(true);
      const write =
        (
          init?.method ?? (input instanceof Request ? input.method : 'GET')
        ).toUpperCase() !== 'GET';
      lease.dispatch.pending += 1;
      lease.dispatch.lastWrite = write;
      if (write) lease.dispatch.writes = (lease.dispatch.writes ?? 0) + 1;
      let response: Response;
      try {
        response = await fetch(input instanceof Request ? input : url.href, {
          ...init,
          redirect: 'error'
        });
      } catch {
        // An unknown transport outcome must not release this owner for reuse.
        if (write) throw new CalendarPilotOutcomeUnknownError();
        // A read cannot change the Calendar, so it gives its slot back.
        lease.dispatch.pending -= 1;
        throw new GoogleCalendarSyncError(
          'Google Calendar read did not complete.',
          0,
          true
        );
      }
      try {
        const afterResponse = await this.withLease(lease);
        afterResponse();
      } catch {
        if (write) throw new CalendarPilotOutcomeUnknownError();
        lease.dispatch.pending -= 1;
        throw new CalendarPilotLeaseLostError();
      }
      lease.dispatch.pending -= 1;
      return response;
    };
  }

  private source(sourceId: string): SourceSecret {
    const source = this.sources[sourceId];
    if (source === undefined)
      throw new Error('Calendar source is not allowlisted.');
    return source;
  }

  private reader(
    sourceId: string,
    lease: PilotLeaseContext
  ): GoogleCalendarEventReader {
    return new GoogleCalendarEventReader(
      this.source(sourceId).calendarId,
      this.readToken,
      this.guardedFetch(lease)
    );
  }

  private writer(
    sourceId: string,
    lease: PilotLeaseContext
  ): GoogleCalendarEventWriter {
    return new GoogleCalendarEventWriter(
      this.source(sourceId).calendarId,
      this.writeToken,
      this.guardedFetch(lease)
    );
  }

  private readonly healthBeforeLease = new Map<string, string>();

  private async acquire(
    owner: string,
    now: string
  ): Promise<number | undefined> {
    if (!isUtcIsoTimestamp(now)) throw new CalendarPilotLeaseLostError();
    const ref = this.db
      .collection(CALENDAR_PILOT_COLLECTIONS.configuration)
      .doc('active');
    return this.db.runTransaction(async (transaction) => {
      const document = await transaction.get(ref);
      if (!document.exists)
        throw new Error('CAL-PILOT configuration is missing.');
      const configuration = parseCalendarPilotRecord(
        CalendarPilotRuntimeConfigurationRecordSchema,
        document.data()
      );
      const expiresAt = configuration['expiresAt'];
      if (
        typeof expiresAt !== 'string' ||
        !isUtcIsoTimestamp(expiresAt) ||
        Date.parse(now) >= Date.parse(expiresAt)
      ) {
        transaction.update(ref, {
          health: 'expired',
          inboundEnabled: false,
          outboundEnabled: false
        });
        return undefined;
      }
      if (
        configuration['inboundEnabled'] !== true ||
        configuration['outboundEnabled'] !== true
      )
        return undefined;
      // Expiry alone cannot prove that the previous dispatcher has stopped;
      // only D2's server-time GRACE may release it, and not in this run.
      if (hasCalendarPilotWorkerLease(configuration)) {
        await this.recoverStuckLease(transaction, ref, document, configuration);
        return undefined;
      }
      const version = configuration['version'];
      if (
        typeof version !== 'number' ||
        !Number.isSafeInteger(version) ||
        version < 0
      )
        throw new CalendarPilotLeaseLostError();
      const started = serverReadTime(document);
      transaction.update(ref, {
        workerLeaseOwner: owner,
        workerLeaseExpiresAt: new Date(
          Date.parse(now) + LEASE_MS
        ).toISOString(),
        // Server time: D2 measures the GRACE from here, not from a worker clock.
        workerLeaseAcquiredAt: Number.isFinite(started)
          ? new Date(started).toISOString()
          : null,
        health: 'syncing'
      });
      // Remember what to put back; a prior 'syncing' (a failed earlier run) stays as it is.
      const previous = configuration['health'];
      if (typeof previous === 'string' && previous !== 'syncing')
        this.healthBeforeLease.set(owner, previous);
      return version;
    });
  }

  /**
   * D2: release a stuck owner once its lease plus GRACE has passed by
   * Firestore time, at most once per 24 hours (a persisted marker). A second
   * case in that window alerts and leaves the owner for a person. Any null,
   * missing or malformed time fails closed: nothing is released.
   */
  private async recoverStuckLease(
    transaction: Transaction,
    ref: DocumentReference,
    document: DocumentSnapshot,
    configuration: Readonly<Record<string, unknown>>
  ): Promise<void> {
    const owner = configuration['workerLeaseOwner'];
    const acquiredAt = configuration['workerLeaseAcquiredAt'];
    const expiresAt = configuration['workerLeaseExpiresAt'];
    const now = serverReadTime(document);
    if (
      typeof owner !== 'string' ||
      owner.trim() === '' ||
      typeof acquiredAt !== 'string' ||
      typeof expiresAt !== 'string' ||
      !(now >= utcTime(acquiredAt) + LEASE_MS + AUTO_UNLOCK_GRACE_MS) ||
      !(now >= utcTime(expiresAt) + AUTO_UNLOCK_GRACE_MS)
    )
      return;
    const markerRef = this.db
      .collection(CALENDAR_PILOT_COLLECTIONS.leaseRecovery)
      .doc('active');
    const marker = await transaction.get(markerRef);
    const lastUnlock = marker.exists
      ? utcTime(marker.data()?.['lastAutoUnlockAt'])
      : Number.NEGATIVE_INFINITY;
    if (!(now - lastUnlock >= AUTO_UNLOCK_LIMIT_MS)) {
      const alert = {
        health: 'degraded',
        lastErrorCode: 'worker_lease_auto_unlock_limited'
      };
      if (
        configuration['health'] !== alert.health ||
        configuration['lastErrorCode'] !== alert.lastErrorCode
      )
        transaction.update(ref, alert);
      return;
    }
    const occurredAt = new Date(now).toISOString();
    transaction.update(ref, {
      workerLeaseOwner: null,
      workerLeaseExpiresAt: null,
      workerLeaseAcquiredAt: null,
      health: 'degraded',
      lastErrorCode: 'worker_lease_auto_unlocked'
    });
    transaction.set(markerRef, { lastAutoUnlockAt: occurredAt });
    // create, never set: one record per stuck lease, and no overwrite.
    transaction.create(
      this.db
        .collection(CALENDAR_PILOT_COLLECTIONS.auditEvents)
        .doc(
          'worker_lease_auto_unlock_' +
            createHash('sha256').update(`${owner}|${acquiredAt}`).digest('hex')
        ),
      {
        action: 'calendar_worker_lease_auto_unlocked',
        actorId: 'calendar_sync_worker',
        previousOwner: owner,
        // The update above replaces it; keep why the owner was held.
        previousErrorCode: configuration['lastErrorCode'] ?? null,
        leaseAcquiredAt: acquiredAt,
        leaseExpiresAt: expiresAt,
        occurredAt
      }
    );
  }

  /**
   * `failure` marks a run that ended early: its own 'syncing' or 'healthy'
   * becomes 'degraded'. `retainOwner` keeps the owner for an unknown write outcome.
   */
  private async release(
    owner: string,
    restoreHealth = false,
    failure?: { readonly code: string; readonly retainOwner: boolean }
  ): Promise<void> {
    const ref = this.db
      .collection(CALENDAR_PILOT_COLLECTIONS.configuration)
      .doc('active');
    await this.db.runTransaction(async (transaction) => {
      const document = await transaction.get(ref);
      if (!document.exists) return;
      const configuration = parseCalendarPilotRecord(
        CalendarPilotRuntimeConfigurationRecordSchema,
        document.data()
      );
      if (configuration.workerLeaseOwner !== owner) return;
      const restore = restoreHealth
        ? this.healthBeforeLease.get(owner)
        : undefined;
      this.healthBeforeLease.delete(owner);
      // Only replace our own 'syncing'; a sync commit or failure already set the
      // real value. A run that ended early after such a commit is not healthy: a
      // full read stores its new token before it reads some events alone.
      const syncing = configuration['health'] === 'syncing';
      const healthy = configuration['health'] === 'healthy';
      const fields = {
        ...(failure?.retainOwner === true
          ? {}
          : {
              workerLeaseOwner: null,
              workerLeaseExpiresAt: null,
              workerLeaseAcquiredAt: null
            }),
        ...((syncing || healthy) && failure !== undefined
          ? { health: 'degraded', lastErrorCode: failure.code }
          : syncing && restore !== undefined
            ? { health: restore }
            : {})
      };
      if (Object.keys(fields).length > 0) transaction.update(ref, fields);
    });
  }

  // One audit record per source, generation and subject: a conflict that persists must
  // not add a new record on every scan (the deterministic id also makes create idempotent).
  private async recordConflictAudit(
    lease: PilotLeaseContext,
    sourceId: string,
    generation: number,
    identifier: string
  ): Promise<void> {
    const subjectHash = createHash('sha256').update(identifier).digest('hex');
    const key = createHash('sha256')
      .update([sourceId, String(generation), subjectHash].join('|'))
      .digest('hex');
    const reference = this.db
      .collection(CALENDAR_PILOT_COLLECTIONS.auditEvents)
      .doc('conflict_' + key);
    // Read and create in one transaction (no writes happen before the read).
    await this.withLease(lease, async (transaction, occurredAt) => {
      if ((await transaction.get(reference)).exists) return;
      transaction.create(reference, {
        action: 'calendar_reconciliation_conflict',
        sourceId,
        subjectHash,
        occurredAt
      });
    });
  }

  /**
   * A preflight job that will not run again also ends the preflight the
   * administrator is waiting on; otherwise it stays `queued`.
   */
  private failPreflight(
    transaction: Transaction,
    document: DocumentSnapshot,
    completedAt: string
  ): void {
    if (document.data()?.['kind'] !== 'calendar_source_preflight') return;
    transaction.set(
      this.db
        .collection(CALENDAR_PILOT_COLLECTIONS.preflights)
        .doc(document.id),
      { status: 'failed', completedAt },
      { merge: true }
    );
  }

  private async completeJob(
    document: DocumentSnapshot,
    lease: PilotLeaseContext,
    status: 'completed' | 'failed' | 'superseded',
    errorCode?: string
  ): Promise<void> {
    await this.withLease({ ...lease, document }, (transaction, now) => {
      if (status === 'failed') this.failPreflight(transaction, document, now);
      transaction.update(document.ref, {
        status,
        completedAt: now,
        leaseOwner: null,
        leaseExpiresAt: null,
        ...(errorCode === undefined ? {} : { lastErrorCode: errorCode })
      });
    });
  }

  /**
   * H1-2: settles a failed attempt with `decideCalendarPilotJobRetry` under
   * the same job lease fence as completion; a lost lease throws and writes
   * nothing. The attempt count comes from the authoritative job document.
   */
  private async settleFailedJob(
    document: DocumentSnapshot,
    lease: PilotLeaseContext,
    failureClass: CalendarPilotFailureClass,
    errorCode: string
  ): Promise<void> {
    if (failureClass === 'outcome_unknown') {
      await this.completeJob(document, lease, 'failed', 'needs_reconcile');
      return;
    }
    await this.withLease(
      { ...lease, document },
      (transaction, now, currentJob) => {
        const stored: unknown = currentJob?.['attemptCount'] ?? 0;
        const previous =
          typeof stored === 'number' &&
          Number.isSafeInteger(stored) &&
          stored >= 0
            ? stored
            : undefined;
        // An unreadable count cannot bound retries: stop instead of looping.
        const decision = decideCalendarPilotJobRetry({
          attempts: previous === undefined ? 1 : previous + 1,
          failureClass: previous === undefined ? 'permanent' : failureClass,
          now
        });
        const released = {
          leaseOwner: null,
          leaseExpiresAt: null,
          lastErrorCode: errorCode,
          attemptCount: decision.attempts
        };
        if (decision.status !== 'pending')
          this.failPreflight(transaction, document, now);
        transaction.update(
          document.ref,
          decision.status === 'pending'
            ? {
                ...released,
                status: 'pending',
                nextAttemptAt: decision.nextAttemptAt
              }
            : {
                ...released,
                status: 'dead_letter',
                nextAttemptAt: null,
                deadLetteredAt: now
              }
        );
      }
    );
  }

  /** Gives claimed jobs that were never started back; not a failed attempt. */
  private async returnUnstartedJobs(
    documents: readonly DocumentSnapshot[],
    lease: PilotLeaseContext
  ): Promise<void> {
    for (const document of documents)
      await this.withLease({ ...lease, document }, (transaction) => {
        transaction.update(document.ref, {
          status: 'pending',
          leaseOwner: null,
          leaseExpiresAt: null
        });
      });
  }

  /** H1-2: dead-lettered jobs, oldest first (uses the (status, createdAt) index). */
  public async deadLetters(limit = JOB_BATCH_SIZE): Promise<
    readonly {
      readonly jobId: string;
      readonly kind: unknown;
      readonly attemptCount: unknown;
      readonly lastErrorCode: unknown;
      readonly deadLetteredAt: unknown;
      readonly generation: unknown;
    }[]
  > {
    if (!Number.isInteger(limit) || limit < 1 || limit > JOB_BATCH_SIZE)
      throw new Error('Calendar pilot dead-letter limit is invalid.');
    const page = await this.db
      .collection(CALENDAR_PILOT_COLLECTIONS.outbox)
      .where('status', '==', 'dead_letter')
      .orderBy('createdAt', 'asc')
      .limit(limit)
      .get();
    return page.docs.map((document) => {
      const data: Record<string, unknown> = document.data();
      return {
        jobId: document.id,
        kind: data['kind'],
        attemptCount: data['attemptCount'],
        lastErrorCode: data['lastErrorCode'],
        deadLetteredAt: data['deadLetteredAt'],
        generation: data['generation']
      };
    });
  }

  /**
   * H1-2: puts a dead-lettered job back on the same document (never a new
   * job). A job whose generation is no longer the active source generation is
   * marked `superseded` instead of being resent, and so is an upsert whose
   * appointment has since been cancelled (an unrecognised appointment status
   * rejects the requeue). The transaction re-reads the
   * job, so only a `dead_letter` job (which no worker holds) can change; the
   * time recorded is Firestore's read time, not this worker's clock.
   */
  public async requeue(
    jobId: string,
    requestedBy: string
  ): Promise<'pending' | 'superseded'> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(jobId))
      throw new Error('Calendar pilot job ID is invalid.');
    if (
      requestedBy.trim() === '' ||
      requestedBy !== requestedBy.trim() ||
      requestedBy.length > 128
    )
      throw new Error('Calendar pilot requeue actor is invalid.');
    return this.maintenanceControl.run(() =>
      this.db.runTransaction(async (transaction) => {
        const ref = this.db
          .collection(CALENDAR_PILOT_COLLECTIONS.outbox)
          .doc(jobId);
        const current = await transaction.get(ref);
        const configuration = await transaction.get(
          this.db
            .collection(CALENDAR_PILOT_COLLECTIONS.configuration)
            .doc('active')
        );
        if (!current.exists) throw new Error('Calendar pilot job is missing.');
        if (!configuration.exists)
          throw new Error('CAL-PILOT configuration is missing.');
        const job = parseCalendarPilotRecord(
          CalendarPilotRuntimeJobRecordSchema,
          current.data()
        );
        if (job.status !== 'dead_letter')
          throw new Error('Calendar pilot job is not dead-lettered.');
        if (job.kind === 'calendar_projection_upsert') {
          if (job.localRecordId === undefined)
            throw new Error('Local record is missing.');
          const appointment = await transaction.get(
            this.db
              .collection(CALENDAR_PILOT_COLLECTIONS.appointments)
              .doc(job.localRecordId)
          );
          if (!appointment.exists)
            throw new Error('Synthetic appointment is missing.');
          // A cancelled booking is still written (as its free event), so
          // only an unreadable status stops the requeue.
          appointmentUpsertDisposition(appointment.data());
        }
        const version = parseCalendarPilotRecord(
          CalendarPilotLeaseConfigurationRecordSchema,
          configuration.data()
        ).version;
        const readTime = serverReadTime(current);
        if (!Number.isFinite(readTime))
          throw new Error('Firestore read time is unavailable.');
        const requeuedAt = new Date(readTime).toISOString();
        const audit = { requeuedBy: requestedBy, requeuedAt };
        if (job.generation !== undefined && job.generation !== version) {
          transaction.update(ref, {
            ...audit,
            status: 'superseded',
            completedAt: requeuedAt
          });
          return 'superseded' as const;
        }
        transaction.update(ref, {
          ...audit,
          status: 'pending',
          attemptCount: 0,
          nextAttemptAt: null,
          leaseOwner: null,
          leaseExpiresAt: null
        });
        return 'pending' as const;
      })
    );
  }

  private async preflight(
    job: PilotJob,
    document: DocumentSnapshot,
    lease: PilotLeaseContext
  ) {
    const now = lease.now();
    if (!isUtcIsoTimestamp(now)) throw new CalendarPilotLeaseLostError();
    if (job.sourceId === undefined)
      throw new Error('Preflight source is missing.');
    const configuration = await this.repository.loadConfiguration();
    const reader = this.reader(job.sourceId, lease);
    const baseRequest = {
      timeMin: new Date(Date.parse(now) - 30 * 86_400_000).toISOString(),
      timeMax: new Date(Date.parse(now) + 60 * 86_400_000).toISOString()
    };
    let validEvents = 0;
    let invalidEvents = 0;
    let scannedEvents = 0;
    let pageToken;
    do {
      const page = await reader.listEvents({
        ...baseRequest,
        ...(pageToken === undefined ? {} : { pageToken })
      });
      // Events the reader could not read count as invalid, never as unseen.
      const malformed = page.malformedEvents ?? 0;
      scannedEvents += page.events.length + malformed;
      invalidEvents += malformed;
      for (const event of page.events) {
        const parsed = parseCalendarEntry(
          event,
          configuration.knownPatientCodes
        );
        if (parsed.ok) validEvents += 1;
        else invalidEvents += 1;
      }
      pageToken = page.nextPageToken;
    } while (pageToken !== undefined);
    await this.writer(job.sourceId, lease).verifyWriteAccess(document.id);
    await this.withLease(lease, (transaction, completedAt) =>
      transaction.set(
        this.db
          .collection(CALENDAR_PILOT_COLLECTIONS.preflights)
          .doc(document.id),
        {
          status: 'passed',
          readable: true,
          writable: true,
          scannedEvents,
          validEvents,
          invalidEvents,
          completedAt
        },
        { merge: true }
      )
    );
  }

  private async outbound(
    job: PilotJob,
    lease: PilotLeaseContext
  ): Promise<'completed' | 'superseded' | 'in_progress'> {
    const configuration = await this.repository.loadSourceConfiguration();
    if (job.generation !== configuration.version) return 'superseded';
    const writer = this.writer(configuration.activeSourceId, lease);
    if (job.kind === 'calendar_source_activated') {
      if (job.previousSourceId === undefined || lease.document === undefined)
        throw new Error('Activation source or job is missing.');
      // Two logical source IDs may name the same physical Calendar. Never
      // remove the target Calendar's own projections as an old-source cleanup.
      if (
        this.source(job.previousSourceId).calendarId ===
        this.source(configuration.activeSourceId).calendarId
      )
        return 'superseded';
      const document = lease.document;
      const oldWriter = this.writer(job.previousSourceId, lease);
      return runCalendarActivationStep({
        db: this.db,
        document,
        sourceId: configuration.activeSourceId,
        previousSourceId: job.previousSourceId,
        generation: configuration.version,
        // Persist only opaque bindings, never Calendar IDs from the registry.
        sourceBinding: createHash('sha256')
          .update(this.source(configuration.activeSourceId).calendarId)
          .digest('hex'),
        previousSourceBinding: createHash('sha256')
          .update(this.source(job.previousSourceId).calendarId)
          .digest('hex'),
        now: lease.now,
        progress: job.activationProgress,
        copy: async (localRecordId, data) => {
          const appointment = storedAppointment(data);
          // Activation copies the open (confirmed) bookings only; the kept
          // free events of cancelled ones stay on the old calendar as history.
          await writer.upsert(
            appointmentWriteEvent(
              calendarEventId(localRecordId),
              localRecordId,
              'confirmed',
              appointment
            )
          );
        },
        removeOld: (localRecordId) =>
          oldWriter.remove(calendarEventId(localRecordId), localRecordId),
        checkpoint: async (change) => {
          await this.withLease(lease, (transaction, _now, currentJob) => {
            assertSameCalendarActivationProgress(
              change.expected,
              currentJob?.['activationProgress']
            );
            const next = parseCalendarActivationProgress(change.next);
            if (next === undefined)
              throw new Error('Activation progress is missing.');
            if (change.receipt !== undefined) {
              const index =
                change.receipt.kind === 'create'
                  ? change.receipt.value.pageIndex
                  : change.receipt.pageIndex;
              const ref = document.ref
                .collection(ACTIVATION_COPY_PAGES)
                .doc(activationCopyPageId(index));
              if (change.receipt.kind === 'create')
                transaction.create(ref, change.receipt.value);
              else transaction.delete(ref);
            }
            transaction.update(document.ref, {
              activationProgress: next,
              ...(change.release
                ? {
                    status: 'pending',
                    leaseOwner: null,
                    leaseExpiresAt: null,
                    nextAttemptAt: null
                  }
                : {})
            });
          });
        }
      });
    }
    if (job.kind === 'calendar_projection_restore') {
      if (job.mirrorId === undefined)
        throw new Error('Mirror link is missing.');
      const mirror = await this.db
        .collection(CALENDAR_PILOT_COLLECTIONS.mirrors)
        .doc(job.mirrorId)
        .get();
      if (!mirror.exists) throw new Error('Mirror is missing.');
      const data = storedMirror(mirror.data());
      if (
        job.restoreSource !== undefined &&
        job.restoreSource !== 'confirmed_appointment'
      )
        throw new Error('Calendar restore source is unsupported.');
      if (job.writeMode === undefined && job.restoreSource === undefined)
        return this.restoreClinicSide(
          writer,
          data,
          job.mirrorId,
          job.expectedEtag ?? data.etag
        );
      let event: CalendarWriteEvent;
      if (job.restoreSource === 'confirmed_appointment') {
        if (
          job.writeMode !== 'update_existing' ||
          job.localRecordId === undefined
        )
          throw new Error('Confirmed appointment restore link is missing.');
        const appointment = await this.db
          .collection(CALENDAR_PILOT_COLLECTIONS.appointments)
          .doc(job.localRecordId)
          .get();
        if (!appointment.exists)
          throw new Error('Synthetic appointment is missing.');
        event = calendarWriteEventForAppointment(
          data,
          appointment.data(),
          job.localRecordId
        );
      } else {
        event = calendarWriteEventForMirror(data, job.mirrorId);
      }
      assertExpectedMirrorEtag(data, job.expectedEtag);
      await writer.update(event, job.expectedEtag);
      return 'completed';
    }
    if (job.localRecordId === undefined)
      throw new Error('Local record is missing.');
    if (job.kind === 'calendar_projection_delete') {
      await writer.remove(
        calendarEventId(job.localRecordId),
        job.localRecordId
      );
      return 'completed';
    }
    const appointment = await this.db
      .collection(CALENDAR_PILOT_COLLECTIONS.appointments)
      .doc(job.localRecordId)
      .get();
    if (!appointment.exists)
      throw new Error('Synthetic appointment is missing.');
    appointmentUpsertDisposition(appointment.data());
    const data = storedAppointment(appointment.data());
    await writer.upsert(
      appointmentWriteEvent(
        calendarEventId(job.localRecordId),
        job.localRecordId,
        (appointment.data() as { status: 'confirmed' | 'cancelled' }).status,
        data
      )
    );
    return 'completed';
  }

  /**
   * Staff kept the clinic side of a deleted event, or of one both sides
   * changed. Google gets the booking as the clinic has it: the mirror only
   * holds the Google version staff just refused.
   */
  private async restoreClinicSide(
    writer: GoogleCalendarEventWriter,
    mirror: StoredMirror,
    mirrorId: string,
    reviewedEtag: string
  ): Promise<'completed' | 'superseded'> {
    const appointment =
      mirror.linkId === undefined
        ? undefined
        : await this.db
            .collection(CALENDAR_PILOT_COLLECTIONS.appointments)
            .doc(mirror.linkId)
            .get();
    const event =
      appointment?.exists === true
        ? calendarWriteEventForAppointment(
            mirror,
            appointment.data(),
            appointment.id
          )
        : calendarWriteEventForMirror(mirror, mirrorId);
    const written = await writer.restore(event, async (stored) => {
      // Changed or deleted in Google since staff decided: the next sync brings
      // it to them. A deletion listed without a version has none to compare, so
      // it counts as the reviewed one while the event is still deleted and the
      // sync has not read a later change.
      if (
        stored.etag !== reviewedEtag &&
        !(
          stored.deleted &&
          mirror.etag === reviewedEtag &&
          isDeletionEtag(reviewedEtag, event.eventId)
        )
      )
        return false;
      // An event typed by hand has no marker, and one that was released and
      // adopted again has the old one. Only a marker that still names a record
      // makes the event somebody else's.
      if (
        stored.linkId !== undefined &&
        stored.linkId !== event.linkId &&
        !(await this.repository.isReleasedLink(stored.linkId))
      )
        throw new Error('Calendar event belongs to another clinic record.');
      return true;
    });
    return written ? 'completed' : 'superseded';
  }

  private async hasUnfinishedActivation(generation: number): Promise<boolean> {
    // API source activation enqueues one job per generation. Inspect at most
    // two metadata records: duplicates/unknown states fail closed, without
    // scanning history or depending on a pending job being claimable now.
    const jobs = await this.db
      .collection(CALENDAR_PILOT_COLLECTIONS.outbox)
      .where('kind', '==', 'calendar_source_activated')
      .where('generation', '==', generation)
      .limit(2)
      .get();
    if (jobs.size > 1) return true;
    return jobs.docs.some((document) => {
      const record = CalendarPilotJobSelectionRecordSchema.safeParse(
        document.data()
      );
      // Preserve the existing admission denial for unreadable activation
      // metadata; never turn an unknown record into a terminal activation.
      if (!record.success) return true;
      const status = record.data.status;
      return status !== 'completed' && status !== 'superseded';
    });
  }

  public runReconciliationRound() {
    return this.maintenanceControl.run(async () => {
      if (!this.syntheticReconcileAllowed)
        throw new Error(
          'CAL-PILOT reconciliation is restricted to the synthetic C1 runtime.'
        );
      const workerAccount = this.reconciliationWorkerAccount;
      if (
        workerAccount === undefined ||
        workerAccount === '' ||
        workerAccount !== workerAccount.trim()
      )
        throw new Error(
          'CAL-PILOT reconciliation worker identity is not configured.'
        );
      const monotonic = this.monotonicClock();
      const anchor = this.clock();
      if (!Number.isFinite(monotonic) || !isUtcIsoTimestamp(anchor))
        throw new CalendarPilotLeaseLostError();
      const owner = randomUUID();
      const generation = await this.acquire(owner, anchor);
      if (generation === undefined) {
        const current = await this.db
          .collection(CALENDAR_PILOT_COLLECTIONS.configuration)
          .doc('active')
          .get();
        const data = current.data();
        return {
          acquired: false,
          blocked: hasCalendarPilotWorkerLease(data ?? {})
            ? 'owner_present'
            : 'not_enabled',
          processed: 0,
          converged: false
        };
      }
      const lease: PilotLeaseContext = {
        owner,
        generation,
        now: this.clock,
        dispatch: { pending: 0 },
        timing: { wall: Date.parse(anchor), monotonic },
        reconciliationDeadline: monotonic + 15_000
      };
      let failureCode: string | undefined;
      try {
        await this.withLease(lease);
        const configuration = await this.repository.loadConfiguration();
        if (
          configuration.activeSourceId !== C1_SYNTHETIC_CALENDAR_SOURCE_ID ||
          (await this.hasUnfinishedActivation(generation))
        )
          return {
            acquired: true,
            blocked: 'source_or_activation',
            processed: 0,
            converged: false
          };
        const sourceId = configuration.activeSourceId;
        const scope = `${sourceId}_${generation}_${createHash('sha256').update(workerAccount).update('\0').update(this.source(sourceId).calendarId).digest('hex')}`;
        const reader = this.reader(sourceId, lease);
        const writer = this.writer(sourceId, lease);
        const deadline = monotonic + 15_000;
        const isReleasedLink = (linkId: string): Promise<boolean> =>
          this.repository.isReleasedLink(linkId);
        const audit = (identifier: string): Promise<void> =>
          this.recordConflictAudit(lease, sourceId, generation, identifier);
        const reconciler = new FirestoreCalendarPilotReconciliationAdapter({
          db: this.db,
          lease,
          sourceId,
          workerServiceAccount: workerAccount,
          buildDesired: calendarWriteEventForAppointment,
          reader,
          writer,
          isReleasedLink,
          deadline,
          now: this.monotonicClock,
          onUncertainWrite: (error) => {
            // Only a provider reply to a write can leave its effect unknown,
            // and a definite refusal (400, 403, 404) did not take effect.
            // A transport loss already holds its slot (OutcomeUnknown), and a
            // write stopped before dispatch must not keep the owner.
            if (
              error instanceof GoogleCalendarSyncError &&
              error.status !== 412 &&
              (error.retryable || error.status < 400) &&
              lease.dispatch.lastWrite === true
            )
              lease.dispatch.pending += 1;
          },
          compareBeforeApply: (expected) =>
            verifyReconciliationDocuments(this.db, lease, expected),
          recordConflict: (snapshot) => audit(snapshot.linkId)
        });
        const port = new FirestoreCalendarPilotFullScanPort({
          db: this.db,
          lease,
          sourceId,
          reader,
          reconciler,
          isReleasedLink,
          recordUnattributedConflict: audit
        });
        const checkpoint = await this.beginReconciliationSlice(
          lease,
          scope,
          anchor
        );
        try {
          const result = await runCalendarPilotFullScanRound(
            port,
            {
              scope,
              maxItems: JOB_BATCH_SIZE,
              deadline,
              now: this.monotonicClock
            },
            checkpoint.state
          );
          await this.finishReconciliationSlice(
            lease,
            checkpoint.expected,
            result.state
          );
          return {
            acquired: true,
            blocked: undefined,
            ...result,
            converged: result.converged && !checkpoint.discarded
          };
        } catch (error) {
          if (!(error instanceof CalendarPilotInvalidPageTokenError))
            throw error;
          await this.finishReconciliationSlice(
            lease,
            checkpoint.expected,
            null
          );
          return {
            acquired: true,
            blocked: 'page_token_expired',
            processed: 0,
            converged: false
          };
        }
      } catch (error) {
        failureCode = safeFailureCode(error);
        throw error;
      } finally {
        await this.release(owner, true, this.leaseFailure(lease, failureCode));
      }
    });
  }

  /** How release() settles a run: undefined restores health, else degraded. */
  private leaseFailure(
    lease: PilotLeaseContext,
    failureCode: string | undefined
  ) {
    return failureCode === undefined && lease.dispatch.pending === 0
      ? undefined
      : {
          code: failureCode ?? 'worker_error',
          retainOwner: lease.dispatch.pending !== 0
        };
  }

  public run(now = this.clock()): Promise<CalendarPilotRunSummary> {
    return this.maintenanceControl.run(() => this.runAdmitted(now));
  }

  private async runAdmitted(now: string): Promise<CalendarPilotRunSummary> {
    const monotonic = this.monotonicClock();
    const anchor = this.clock();
    if (!Number.isFinite(monotonic) || !isUtcIsoTimestamp(anchor))
      throw new CalendarPilotLeaseLostError();
    const owner = randomUUID();
    const generation = await this.acquire(owner, now);
    if (generation === undefined)
      return { acquired: false, processedJobs: 0, failedJobs: 0 };
    const lease: PilotLeaseContext = {
      owner,
      generation,
      now: this.clock,
      dispatch: { pending: 0 },
      timing: { wall: Date.parse(anchor), monotonic }
    };
    let processedJobs = 0;
    let failedJobs = 0;
    let activationInProgress = false;
    let failureCode: string | undefined;
    try {
      await this.withLease(lease);
      const jobs = await claimCalendarPilotJobs(this.db, owner, this.clock());
      for (const [index, document] of jobs.entries()) {
        const job = parseCalendarPilotRecord(
          CalendarPilotRuntimeJobRecordSchema,
          document.data()
        );
        const jobLease = { ...lease, document };
        const writesBefore = lease.dispatch.writes ?? 0;
        try {
          await this.withLease(jobLease);
          if (job.kind === 'calendar_source_preflight')
            await this.preflight(job, document, jobLease);
          const status =
            job.kind === 'calendar_source_preflight'
              ? 'completed'
              : await this.outbound(job, jobLease);
          if (status === 'in_progress') {
            activationInProgress = true;
            continue;
          }
          await this.completeJob(document, lease, status);
          processedJobs += 1;
        } catch (error) {
          const writeDispatched = (lease.dispatch.writes ?? 0) !== writesBefore;
          if (
            error instanceof CalendarPilotOutcomeUnknownError ||
            (error instanceof GoogleCalendarSyncError &&
              (error.status === 412 || error.retryable) &&
              // A limit met while only reading changed nothing: back off.
              (writeDispatched || !error.usageLimited))
          ) {
            // Retain the owner if a provider mutation may still take effect;
            // a failed read cannot, so it does not hold the owner.
            if (
              error instanceof GoogleCalendarSyncError &&
              error.retryable &&
              lease.dispatch.lastWrite === true
            )
              lease.dispatch.pending += 1;
            await this.completeJob(
              document,
              lease,
              'failed',
              'needs_reconcile'
            );
            // Keep the provider cause for health; the rethrow only stops the run.
            failureCode = safeFailureCode(error);
            throw new CalendarPilotLeaseLostError();
          }
          if (error instanceof CalendarPilotLeaseLostError) throw error;
          await this.settleFailedJob(
            document,
            lease,
            classifyCalendarPilotJobFailure(error, writeDispatched),
            safeFailureCode(error)
          );
          failedJobs += 1;
          if (error instanceof GoogleCalendarSyncError && error.usageLimited) {
            // The limit is not this job's: every further request would meet it
            // and cost another job an attempt. Stop here and skip the sync too,
            // but show that it did not run.
            await this.returnUnstartedJobs(jobs.slice(index + 1), lease);
            failureCode = safeFailureCode(error);
            return {
              acquired: true,
              processedJobs,
              failedJobs,
              usageLimited: true
            };
          }
        }
      }
      // Do not run inbound sync or advertise its healthy checkpoint while the
      // current source switch is still copying/cleaning acknowledged pages.
      if (
        activationInProgress ||
        (await this.hasUnfinishedActivation(generation))
      )
        return { acquired: true, processedJobs, failedJobs };
      await this.withLease(lease);
      const configuration = await this.repository.loadConfiguration();
      let sync;
      try {
        sync = await new CalendarSyncEngine(
          this.reader(configuration.activeSourceId, lease),
          new FirestoreCalendarSyncRepository(this.db, this.pseudonymKey, lease)
        ).run(this.clock());
      } catch (error) {
        if (!(error instanceof CalendarPilotLeaseLostError))
          await this.withLease(lease, (transaction) => {
            transaction.update(
              this.db
                .collection(CALENDAR_PILOT_COLLECTIONS.configuration)
                .doc('active'),
              { health: 'degraded', lastErrorCode: safeFailureCode(error) }
            );
          });
        throw error;
      }
      return { acquired: true, processedJobs, failedJobs, sync };
    } catch (error) {
      failureCode ??= safeFailureCode(error);
      throw error;
    } finally {
      await this.release(owner, true, this.leaseFailure(lease, failureCode));
    }
  }
}
