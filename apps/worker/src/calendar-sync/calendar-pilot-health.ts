import {
  CalendarPilotHealthRecordSchema,
  hasCalendarPilotWorkerLease,
  parseCalendarPilotRecord
} from '@beauessence/contracts';
import { assertUtcTimestamp } from '@beauessence/domain';
import { CALENDAR_PILOT_COLLECTIONS } from '../collections.js';

/**
 * Read-only CAL-PILOT `/health` inspect. Does not call Google Calendar and
 * does not mount CalendarWatchController. Labels stay low-cardinality: no
 * appointment, patient, event, or calendar ids.
 */

export type CalendarPilotHealthCode =
  'ok' | 'expired' | 'degraded' | 'disabled' | 'missing';

export type CalendarPilotHealthAlertSeverity = 'weekday' | 'immediate';

export type CalendarPilotHealthAlertCode =
  | 'configuration_missing'
  | 'configuration_expired'
  | 'inbound_outbound_disabled'
  | 'sync_degraded'
  | 'failed_jobs_present'
  | 'dead_letter_jobs_present'
  | 'worker_lease_stuck'
  | 'sync_stale';

// docs/runbooks/calendar-sync-failure.md: sync not successful for over 10 minutes.
const SYNC_STALE_AFTER_MS = 10 * 60_000;
// The sync commit sets nextScheduledSyncAt to its completion plus this interval
// (firestore-calendar-sync.repository.ts).
const SYNC_INTERVAL_MS = 5 * 60_000;

export interface CalendarPilotHealthAlert {
  readonly code: CalendarPilotHealthAlertCode;
  readonly severity: CalendarPilotHealthAlertSeverity;
}

export interface CalendarPilotJobSnapshot {
  readonly pending: number;
  readonly processing: number;
  readonly failed: number;
  /** H1-2: jobs that stopped retrying and wait for a person to requeue them. */
  readonly deadLetter: number;
}

export interface CalendarPilotHealthInspection {
  readonly health: CalendarPilotHealthCode;
  readonly snapshot: CalendarPilotJobSnapshot;
  readonly alerts: readonly CalendarPilotHealthAlert[];
  readonly inboundEnabled: boolean | null;
  readonly outboundEnabled: boolean | null;
}

export interface CalendarPilotHttpRuntime {
  run(): Promise<unknown>;
  reconcile?(): Promise<unknown>;
  inspect(nowUtc?: string): Promise<CalendarPilotHealthInspection>;
}

export interface CalendarPilotHealthStore {
  collection(name: string): {
    doc(id: string): {
      get(): Promise<{ exists: boolean; data(): unknown }>;
    };
    where(
      field: string,
      op: string,
      value: unknown
    ): {
      count(): { get(): Promise<{ data(): { count: number } }> };
    };
  };
}

export interface CalendarPilotHealthInput {
  readonly exists: boolean;
  readonly nowUtc: string;
  readonly health: unknown;
  readonly expiresAt: unknown;
  readonly inboundEnabled: unknown;
  readonly outboundEnabled: unknown;
  readonly failedJobs: number;
  readonly deadLetterJobs?: number;
  readonly workerLeaseOwner?: unknown;
  readonly workerLeaseExpiresAt?: unknown;
  readonly lastSuccessfulSyncAt?: unknown;
  readonly nextScheduledSyncAt?: unknown;
  readonly createdAt?: unknown;
}

function time(value: unknown): number {
  return typeof value === 'string' ? Date.parse(value) : Number.NaN;
}

/**
 * Last known successful sync. Source activation clears lastSuccessfulSyncAt,
 * so fall back to the previous commit's schedule, then to document creation.
 */
function lastSyncAnchor(input: CalendarPilotHealthInput): number {
  const last = time(input.lastSuccessfulSyncAt);
  if (Number.isFinite(last)) return last;
  const scheduled = time(input.nextScheduledSyncAt) - SYNC_INTERVAL_MS;
  return Number.isFinite(scheduled) ? scheduled : time(input.createdAt);
}

function immediate(
  code: CalendarPilotHealthAlertCode
): CalendarPilotHealthAlert {
  return { code, severity: 'immediate' };
}

export function evaluateCalendarPilotHealth(input: CalendarPilotHealthInput): {
  readonly health: CalendarPilotHealthCode;
  readonly alerts: readonly CalendarPilotHealthAlert[];
} {
  if (!input.exists) {
    return {
      health: 'missing',
      alerts: [immediate('configuration_missing')]
    };
  }

  const alerts: CalendarPilotHealthAlert[] = [];
  const expiredByField = input.health === 'expired';
  const expiredByTime =
    typeof input.expiresAt === 'string' &&
    Number.isFinite(Date.parse(input.expiresAt)) &&
    Date.parse(input.nowUtc) >= Date.parse(input.expiresAt);
  if (expiredByField || expiredByTime)
    alerts.push(immediate('configuration_expired'));
  if (input.inboundEnabled !== true || input.outboundEnabled !== true)
    alerts.push(immediate('inbound_outbound_disabled'));
  if (input.health === 'degraded') alerts.push(immediate('sync_degraded'));
  if (input.failedJobs > 0) alerts.push(immediate('failed_jobs_present'));
  if ((input.deadLetterJobs ?? 0) > 0)
    alerts.push(immediate('dead_letter_jobs_present'));
  // A run releases before its lease expires; an owner past it is stuck.
  const leaseExpiresAt = time(input.workerLeaseExpiresAt);
  if (
    hasCalendarPilotWorkerLease({
      workerLeaseOwner: input.workerLeaseOwner,
      workerLeaseExpiresAt: input.workerLeaseExpiresAt
    }) &&
    !(Date.parse(input.nowUtc) < leaseExpiresAt)
  )
    alerts.push(immediate('worker_lease_stuck'));
  // No readable anchor is no proof of a recent sync: alert (fail closed).
  if (
    input.inboundEnabled === true &&
    input.outboundEnabled === true &&
    !(Date.parse(input.nowUtc) - lastSyncAnchor(input) <= SYNC_STALE_AFTER_MS)
  )
    alerts.push(immediate('sync_stale'));

  const health: CalendarPilotHealthCode = alerts.some(
    (alert) => alert.code === 'configuration_expired'
  )
    ? 'expired'
    : alerts.some((alert) => alert.code === 'inbound_outbound_disabled')
      ? 'disabled'
      : alerts.length > 0
        ? 'degraded'
        : 'ok';
  return { health, alerts };
}

function recordField(data: unknown, field: string): unknown {
  if (typeof data !== 'object' || data === null) return undefined;
  return Reflect.get(data, field);
}

export async function inspectCalendarPilotHealth(
  db: CalendarPilotHealthStore,
  nowUtc: string
): Promise<CalendarPilotHealthInspection> {
  assertUtcTimestamp(nowUtc, 'nowUtc');
  const outbox = db.collection(CALENDAR_PILOT_COLLECTIONS.outbox);
  const [configuration, pending, processing, failed, deadLetter] =
    await Promise.all([
      db
        .collection(CALENDAR_PILOT_COLLECTIONS.configuration)
        .doc('active')
        .get(),
      outbox.where('status', '==', 'pending').count().get(),
      outbox.where('status', '==', 'processing').count().get(),
      outbox.where('status', '==', 'failed').count().get(),
      outbox.where('status', '==', 'dead_letter').count().get()
    ]);
  const pendingCount = pending.data().count;
  const processingCount = processing.data().count;
  const failedCount = failed.data().count;
  const deadLetterCount = deadLetter.data().count;
  const counts = [pendingCount, processingCount, failedCount, deadLetterCount];
  if (counts.some((count) => !Number.isSafeInteger(count) || count < 0))
    throw new Error('Unreadable CAL-PILOT job counts.');
  const data = configuration.exists
    ? parseCalendarPilotRecord(
        CalendarPilotHealthRecordSchema,
        configuration.data()
      )
    : undefined;
  const inboundEnabled = recordField(data, 'inboundEnabled');
  const outboundEnabled = recordField(data, 'outboundEnabled');
  const evaluated = evaluateCalendarPilotHealth({
    exists: configuration.exists,
    nowUtc,
    health: recordField(data, 'health'),
    expiresAt: recordField(data, 'expiresAt'),
    inboundEnabled,
    outboundEnabled,
    failedJobs: failedCount,
    deadLetterJobs: deadLetterCount,
    workerLeaseOwner: recordField(data, 'workerLeaseOwner'),
    workerLeaseExpiresAt: recordField(data, 'workerLeaseExpiresAt'),
    lastSuccessfulSyncAt: recordField(data, 'lastSuccessfulSyncAt'),
    nextScheduledSyncAt: recordField(data, 'nextScheduledSyncAt'),
    createdAt: recordField(data, 'createdAt')
  });
  return {
    health: evaluated.health,
    alerts: evaluated.alerts,
    inboundEnabled: typeof inboundEnabled === 'boolean' ? inboundEnabled : null,
    outboundEnabled:
      typeof outboundEnabled === 'boolean' ? outboundEnabled : null,
    snapshot: {
      pending: pendingCount,
      processing: processingCount,
      failed: failedCount,
      deadLetter: deadLetterCount
    }
  };
}
