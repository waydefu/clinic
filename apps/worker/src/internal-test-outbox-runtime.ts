import {
  assertUtcTimestamp,
  isUtcIsoTimestamp,
  parseOutboxSnapshot
} from '@beauessence/domain';
import { isCalendarDeliveryFailure } from '@beauessence/domain/calendar-invariants.node';
import { SharedMaintenanceControl } from '@beauessence/domain/maintenance-control.node';
import type { Firestore } from 'firebase-admin/firestore';

import {
  invariantStore,
  latestInvariantAlerts,
  runCalendarInvariants,
  unresolvedFailedJobs,
  type CalendarInvariantRun,
  type InvariantTrigger
} from './calendar-invariants.js';
import {
  InMemoryCalendar,
  type CalendarPort,
  type CalendarReadPort,
  type CalendarTakeoverBinding
} from './calendar-port.js';
import { type CalendarTitleSource } from './calendar-title-source.js';
import {
  OUTBOX_COLLECTION,
  OutboxProcessor,
  type ProcessSummary
} from './outbox-processor.js';
import { evaluateOutboxSlo, type OutboxAlert } from './outbox-slo.js';
import {
  InMemoryWorkerMetrics,
  attemptFailRate10m,
  type WorkerMetricsPort,
  type WorkerQueueSnapshotMetric
} from './worker-observability.js';

export const INTERNAL_TEST_OUTBOX_FORBIDDEN_PROJECTS = new Set([
  'beauessence-clinic-staging'
]);

export type InternalTestOutboxExecution = 'emulator' | 'cloud';

export interface InternalTestOutboxDrain {
  readonly summary: ProcessSummary;
  readonly snapshot: WorkerQueueSnapshotMetric;
  readonly alerts: readonly OutboxAlert[];
  readonly attemptFailRate10m: number;
}

export interface InternalTestOutboxInspection {
  readonly snapshot: WorkerQueueSnapshotMetric;
  readonly alerts: readonly OutboxAlert[];
  readonly attemptFailRate10m: number;
}

export interface InternalTestOutboxRuntime {
  readonly maintenanceControl?: SharedMaintenanceControl;
  readonly calendar: CalendarPort;
  calendarReady(): Promise<void>;
  run(nowUtc?: string): Promise<InternalTestOutboxDrain>;
  inspect(nowUtc?: string): Promise<InternalTestOutboxInspection>;
  /** The read-only nightly check; absent when no Calendar can be read. */
  checkInvariants?(trigger?: InvariantTrigger): Promise<CalendarInvariantRun>;
}

export interface InternalTestOutboxRuntimeOptions {
  readonly db: Firestore;
  readonly calendar?: CalendarPort;
  readonly metrics?: WorkerMetricsPort;
  readonly clock?: () => string;
  readonly random?: () => number;
  readonly titleSource?: CalendarTitleSource;
  /** Where hand-made events turned into bookings are taken over. */
  readonly takeover?: CalendarTakeoverBinding;
  readonly maintenanceControl?: SharedMaintenanceControl;
  /** Where the nightly check reads our events from. */
  readonly readCalendar?: CalendarReadPort;
}

/**
 * IP-001 internal-test drain. Calendar stays an injectable projection
 * (InMemoryCalendar by default). This entry must not import the Google
 * Calendar adapter — production Calendar remains D-009/D-016.
 */
export function createInternalTestOutboxRuntime(
  options: InternalTestOutboxRuntimeOptions
): InternalTestOutboxRuntime {
  const calendar = options.calendar ?? new InMemoryCalendar();
  const metrics = options.metrics ?? new InMemoryWorkerMetrics();
  const processor = new OutboxProcessor(
    options.db,
    calendar,
    metrics,
    options.random ?? Math.random,
    undefined,
    undefined,
    options.titleSource,
    options.takeover
  );
  let emptyStreak = 0;
  const maintenanceControl =
    options.maintenanceControl ?? new SharedMaintenanceControl();

  // The alerts read the queue from this line, so it is written as soon as the
  // queue is read, before anything else can fail.
  const reportQueue = async (nowUtc: string) => {
    const snapshot = await readOutboxQueueSnapshot(options.db, nowUtc);
    logInternalTestOutboxSnapshot(snapshot);
    return snapshot;
  };

  const runtime: InternalTestOutboxRuntime = {
    calendar,
    async calendarReady() {
      await maintenanceControl.assertAvailable();
      await calendar.ready();
    },
    async inspect(nowUtc = options.clock?.() ?? new Date().toISOString()) {
      const snapshot = await reportQueue(nowUtc);
      const hasClaimableWork = await readHasClaimableWork(options.db, nowUtc);
      const failRate = attemptFailRate10m(metrics);
      const invariantAlerts = await latestInvariantAlerts(
        invariantStore(options.db),
        nowUtc
      );
      return {
        snapshot,
        attemptFailRate10m: failRate,
        alerts: [
          ...evaluateOutboxSlo({
            attemptFailRate10m: failRate,
            consecutiveEmptyBatchesWithPending: emptyStreak,
            hasClaimableWork,
            snapshot
          }),
          ...invariantAlerts
        ]
      };
    },
    ...(options.readCalendar === undefined
      ? {}
      : {
          checkInvariants: (trigger: InvariantTrigger = 'manual') =>
            runCalendarInvariants({
              trigger,
              store: invariantStore(options.db),
              calendar: options.readCalendar as CalendarReadPort,
              ...(options.clock === undefined ? {} : { now: options.clock })
            })
        }),
    async run(nowUtc = options.clock?.() ?? new Date().toISOString()) {
      assertUtcTimestamp(nowUtc, 'nowUtc');
      const summary = await processor
        .processDue(nowUtc)
        .catch(async (error: unknown) => {
          // A failed batch still reports the queue. If that read fails as
          // well, the batch's own error is the one to surface.
          await reportQueue(nowUtc).catch(() => undefined);
          throw error;
        });
      const snapshot = await reportQueue(nowUtc);
      try {
        metrics.recordQueueSnapshot(snapshot);
      } catch {
        // Metrics must not change delivery, matching OutboxProcessor.
      }
      const hasClaimableWork = await readHasClaimableWork(options.db, nowUtc);
      if (summary.completed === 0 && hasClaimableWork) emptyStreak += 1;
      else emptyStreak = 0;
      const failRate = attemptFailRate10m(metrics);
      return {
        summary,
        snapshot,
        attemptFailRate10m: failRate,
        alerts: evaluateOutboxSlo({
          attemptFailRate10m: failRate,
          consecutiveEmptyBatchesWithPending: emptyStreak,
          hasClaimableWork,
          snapshot
        })
      };
    }
  };
  return {
    ...runtime,
    maintenanceControl,
    async run(nowUtc = options.clock?.() ?? new Date().toISOString()) {
      assertUtcTimestamp(nowUtc, 'nowUtc');
      return maintenanceControl.run(() => runtime.run(nowUtc));
    }
  };
}

function decodedNextAttemptAt(id: string, data: unknown): string | undefined {
  try {
    return parseOutboxSnapshot(id, data).nextAttemptAt;
  } catch {
    return undefined;
  }
}

export async function readOutboxQueueSnapshot(
  db: Firestore,
  nowUtc: string
): Promise<WorkerQueueSnapshotMetric> {
  assertUtcTimestamp(nowUtc, 'nowUtc');
  const collection = db.collection(OUTBOX_COLLECTION);
  const [pending, inProgress, deadLettered, oldestDue] = await Promise.all([
    collection.where('status', '==', 'pending').get(),
    collection.where('status', '==', 'in_progress').get(),
    collection.where('status', '==', 'dead_letter').get(),
    collection
      .where('status', '==', 'pending')
      .where('nextAttemptAt', '<=', nowUtc)
      .orderBy('nextAttemptAt')
      .limit(1)
      .get()
  ]);
  const failed = [
    ...deadLettered.docs,
    ...pending.docs,
    ...inProgress.docs
  ].filter((document) => isCalendarDeliveryFailure(document.data()));
  // Not knowing which were made good counts them all: too loud, never silent,
  // and the queue line the alerts read still goes out.
  const unresolved = await unresolvedFailedJobs(
    invariantStore(db),
    failed
  ).catch(() => {
    console.warn(
      JSON.stringify({
        severity: 'WARNING',
        service: 'internal-test-outbox-worker',
        event: 'later_success_lookup_failed',
        errorCode: 'later_success_lookup_failed'
      })
    );
    return failed;
  });
  // A job that does not decode is not counted as the oldest; the claim
  // isolates it as a dead letter.
  const oldestDoc = oldestDue.docs[0];
  const oldest =
    oldestDoc === undefined
      ? undefined
      : decodedNextAttemptAt(oldestDoc.id, oldestDoc.data());
  const oldestMs =
    oldest !== undefined && isUtcIsoTimestamp(oldest)
      ? Date.parse(oldest)
      : Number.NaN;
  const nowMs = Date.parse(nowUtc);
  const oldestPendingAgeSeconds =
    Number.isFinite(oldestMs) && Number.isFinite(nowMs)
      ? Math.max(0, Math.floor((nowMs - oldestMs) / 1000))
      : 0;
  return {
    pending: pending.size,
    inProgress: inProgress.size,
    // Jobs still retrying that need a person count too, so the same alert
    // fires; a failure a later job made good does not, so it can go out again.
    deadLettered: unresolved.length,
    oldestPendingAgeSeconds
  };
}

export function assertInternalTestOutboxBootAllowed(
  env: NodeJS.ProcessEnv = process.env
): InternalTestOutboxExecution {
  const projectId = (
    env['GOOGLE_CLOUD_PROJECT'] ??
    env['GCLOUD_PROJECT'] ??
    env['GCLOUD_PROJECT_ID'] ??
    ''
  ).trim();
  if (INTERNAL_TEST_OUTBOX_FORBIDDEN_PROJECTS.has(projectId)) {
    throw new Error(
      'internal-test outbox refuses the forbidden staging project.'
    );
  }
  const execution = (
    env['INTERNAL_TEST_OUTBOX_EXECUTION'] ?? 'emulator'
  ).trim();
  const emulatorHost = (env['FIRESTORE_EMULATOR_HOST'] ?? '').trim();
  if (execution === 'emulator') {
    if (emulatorHost === '') {
      throw new Error(
        'internal-test outbox emulator execution requires FIRESTORE_EMULATOR_HOST; it does not drain cloud Firestore into an in-memory calendar.'
      );
    }
    return 'emulator';
  }
  if (execution !== 'cloud') {
    throw new Error(
      'INTERNAL_TEST_OUTBOX_EXECUTION must be emulator or cloud.'
    );
  }
  if (emulatorHost !== '') {
    throw new Error(
      'internal-test outbox cloud execution refuses FIRESTORE_EMULATOR_HOST.'
    );
  }
  if (!/^beauessence-clinic-stg-[a-z0-9]{1,7}$/.test(projectId)) {
    throw new Error(
      'internal-test outbox cloud execution requires an isolated C1 project id.'
    );
  }
  const processing = (
    env['INTERNAL_TEST_OUTBOX_PROCESSING_ENABLED'] ?? ''
  ).trim();
  if (processing !== 'true' && processing !== 'false') {
    throw new Error(
      'internal-test outbox cloud execution requires INTERNAL_TEST_OUTBOX_PROCESSING_ENABLED=true|false.'
    );
  }
  const calendarMode = (env['GOOGLE_CALENDAR_INTEGRATION_MODE'] ?? '').trim();
  if (calendarMode === 'production') {
    throw new Error(
      'internal-test outbox refuses GOOGLE_CALENDAR_INTEGRATION_MODE=production.'
    );
  }
  if (calendarMode !== 'test') {
    throw new Error(
      'internal-test outbox cloud execution requires GOOGLE_CALENDAR_INTEGRATION_MODE=test.'
    );
  }
  const calendarAuth = (env['GOOGLE_CALENDAR_AUTH'] ?? '').trim();
  if (calendarAuth !== 'CLOUD_ADC') {
    throw new Error(
      'internal-test outbox cloud execution requires GOOGLE_CALENDAR_AUTH=CLOUD_ADC; user-managed service-account keys are not used.'
    );
  }
  if ((env['GOOGLE_CALENDAR_ID'] ?? '').trim() === '') {
    throw new Error(
      'internal-test outbox cloud execution requires GOOGLE_CALENDAR_ID; it will not drain cloud Firestore into an in-memory calendar.'
    );
  }
  if ((env['GOOGLE_SERVICE_ACCOUNT_JSON'] ?? '').trim() !== '') {
    throw new Error(
      'internal-test outbox cloud execution forbids GOOGLE_SERVICE_ACCOUNT_JSON; use attached Cloud Run ADC.'
    );
  }
  if ((env['GOOGLE_APPLICATION_CREDENTIALS'] ?? '').trim() !== '') {
    throw new Error(
      'internal-test outbox cloud execution forbids GOOGLE_APPLICATION_CREDENTIALS; do not mount a private key file.'
    );
  }
  const sourceSha = (env['INTERNAL_TEST_SOURCE_SHA'] ?? '').trim();
  if (!/^[a-f0-9]{40}$/.test(sourceSha)) {
    throw new Error(
      'internal-test outbox cloud execution requires INTERNAL_TEST_SOURCE_SHA as a 40-character Git SHA.'
    );
  }
  return 'cloud';
}

export function isInternalTestOutboxProcessingEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (
    (env['INTERNAL_TEST_OUTBOX_EXECUTION'] ?? 'emulator').trim() !== 'cloud'
  ) {
    return true;
  }
  return env['INTERNAL_TEST_OUTBOX_PROCESSING_ENABLED'] === 'true';
}

export function logInternalTestOutboxSnapshot(
  snapshot: WorkerQueueSnapshotMetric,
  write: (line: string) => void = (line) => {
    process.stdout.write(`${line}\n`);
  }
): void {
  write(
    JSON.stringify({
      service: 'internal-test-outbox-worker',
      pending: snapshot.pending,
      inProgress: snapshot.inProgress,
      deadLettered: snapshot.deadLettered,
      oldestPendingAgeSeconds: snapshot.oldestPendingAgeSeconds,
      retryState: snapshot.deadLettered > 0 ? 'dead_lettered' : 'none'
    })
  );
}

/** Mirrors OutboxProcessor's claim queries: due pending or expired-lease in_progress. */
export async function readHasClaimableWork(
  db: Firestore,
  nowUtc: string
): Promise<boolean> {
  assertUtcTimestamp(nowUtc, 'nowUtc');
  const collection = db.collection(OUTBOX_COLLECTION);
  const [duePending, expiredLease] = await Promise.all([
    collection
      .where('status', '==', 'pending')
      .where('nextAttemptAt', '<=', nowUtc)
      .limit(1)
      .get(),
    collection
      .where('status', '==', 'in_progress')
      .where('leaseExpiresAt', '<=', nowUtc)
      .limit(1)
      .get()
  ]);
  return !duePending.empty || !expiredLease.empty;
}
