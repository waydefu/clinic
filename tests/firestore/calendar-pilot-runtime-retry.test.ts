import { createHash } from 'node:crypto';
import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { syntheticOpenMaintenanceControl } from '../helpers/synthetic-maintenance.js';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from 'vitest';

import {
  CalendarPilotRuntime,
  C1_SYNTHETIC_CALENDAR_SOURCE_ID
} from '../../apps/worker/src/calendar-sync/calendar-pilot-runtime.js';
import { CalendarSyncEngine } from '../../apps/worker/src/calendar-sync/sync-engine.js';
import { CalendarError } from '../../apps/worker/src/calendar-port.js';
import { backoffSeconds } from '../../packages/domain/src/outbox.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';

// H1-2 (POSTACCEPT-EARLY-2026-12-09): retry with backoff, dead-letter and
// requeue. No token provider or Calendar request reaches a real service.
const providers = vi.hoisted(() => ({
  beforeToken: (): void | Promise<void> => {}
}));
vi.mock('../../apps/worker/src/google-calendar.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createCloudAdcTokenProvider: () => async () => {
    await providers.beforeToken();
    return 'test';
  },
  createServiceAccountTokenProvider: () => {
    throw new Error(
      'Service-account authentication is not allowed in this test.'
    );
  }
}));
requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

const NOW = '2026-09-01T00:00:00.000Z';
const SYNTHETIC_ETAG = '"synthetic-etag"';
const SOURCE = C1_SYNTHETIC_CALENDAR_SOURCE_ID;
const CONFIG = 'calendar_pilot_configuration';
const OUTBOX = 'calendar_pilot_outbox';
const collections = [
  CONFIG,
  OUTBOX,
  'calendar_pilot_sources',
  'calendar_pilot_patients',
  'calendar_pilot_appointments',
  'calendar_pilot_audit_events',
  'calendar_pilot_lease_recovery'
];
const environment = {
  CALENDAR_PILOT_RUNTIME_MODE: 'C1_SYNTHETIC_ADC',
  GOOGLE_CLOUD_PROJECT: 'beauessence-clinic-stg-c1a01',
  CALENDAR_PILOT_PSEUDONYM_KEY: 'p'.repeat(32),
  GOOGLE_CALENDAR_AUTH: 'CLOUD_ADC',
  GOOGLE_CALENDAR_ID: 'synthetic-calendar-id'
};
let app: App;
let db: Firestore;
let clock: string;
const now = () => clock;
const configuration = () => db.collection(CONFIG).doc('active');
const jobRef = (id: string) => db.collection(OUTBOX).doc(id);
const state = async (id: string) => (await jobRef(id).get()).data();
const dispatch = vi.fn<typeof fetch>();
let mutationFailure:
  | {
      readonly method: 'DELETE';
      readonly status?: number;
      readonly unknown?: boolean;
    }
  | undefined;

async function wipe(): Promise<void> {
  for (const collection of collections) {
    const documents = await db.collection(collection).listDocuments();
    await Promise.all(documents.map((document) => document.delete()));
  }
}

async function seedJob(id: string, fields: Record<string, unknown> = {}) {
  await jobRef(id).set({
    kind: 'calendar_projection_delete',
    status: 'pending',
    sourceId: SOURCE,
    localRecordId: id,
    generation: 1,
    attemptCount: 0,
    createdAt: NOW,
    ...fields
  });
}

const appointmentRef = (id: string) =>
  db.collection('calendar_pilot_appointments').doc(id);

async function seedAppointment(id: string, status: string) {
  await appointmentRef(id).set({
    appointmentId: id,
    patientCode: 'A17',
    bookingKind: 'initial',
    serviceId: 'service_snoring',
    startsAt: '2026-09-01T04:00:00.000Z',
    endsAt: '2026-09-01T04:30:00.000Z',
    status,
    version: 1
  });
}

function runtime() {
  return new CalendarPilotRuntime(
    db,
    environment,
    now,
    syntheticOpenMaintenanceControl()
  );
}

/** One worker run at the current test clock (acquire and claim agree). */
function run() {
  return runtime().run(clock);
}

/** The next run's token request fails before any Calendar request is sent. */
function failNextTokenRequest(before?: () => Promise<void>) {
  providers.beforeToken = async () => {
    providers.beforeToken = () => {};
    await before?.();
    throw new CalendarError('Synthetic token exchange failure.', true);
  };
}

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    'runtime-retry'
  );
  db = getFirestore(app);
});
beforeEach(async () => {
  await wipe();
  clock = NOW;
  providers.beforeToken = () => {};
  mutationFailure = undefined;
  dispatch.mockReset();
  dispatch.mockImplementation(async (url, init) => {
    // 讓下面的 throw 成為 rejected promise（fetch 的失敗形態），不是同步拋出。
    await Promise.resolve();
    const target =
      typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
    expect(target.startsWith('https://www.googleapis.com/calendar/v3/')).toBe(
      true
    );
    const method = init?.method ?? 'GET';
    if (method === 'GET' && new URL(target).pathname.includes('/events/')) {
      const eventId = new URL(target).pathname.split('/').at(-1);
      const linkId = ['job_a', 'job_b'].find(
        (id) =>
          eventId ===
          `calpilot${createHash('sha256').update(id).digest('hex').slice(0, 40)}`
      );
      if (linkId === undefined) throw new Error('Unknown synthetic event.');
      return Response.json({
        id: eventId,
        etag: SYNTHETIC_ETAG,
        status: 'confirmed',
        summary: 'Synthetic event',
        start: { dateTime: '2026-09-01T04:00:00.000Z' },
        end: { dateTime: '2026-09-01T04:30:00.000Z' },
        extendedProperties: { private: { beauessenceLinkId: linkId } }
      });
    }
    const failure = mutationFailure;
    if (failure !== undefined && failure.method === method) {
      mutationFailure = undefined;
      if (failure.unknown)
        throw new Error('synthetic mutation outcome unknown');
      return new Response(null, { status: failure.status });
    }
    return Response.json({ items: [] });
  });
  vi.stubGlobal('fetch', dispatch);
  vi.spyOn(CalendarSyncEngine.prototype, 'run').mockResolvedValue({
    mode: 'full',
    pages: 0,
    seen: 0,
    candidates: 0,
    skipped: 0,
    rebuiltAfterExpiredToken: false,
    completedAt: NOW
  });
  await configuration().set({
    activeSourceId: SOURCE,
    version: 1,
    expiresAt: '2026-09-02T00:00:00.000Z',
    inboundEnabled: true,
    outboundEnabled: true,
    health: 'healthy'
  });
  await db
    .collection('calendar_pilot_sources')
    .doc(SOURCE)
    .set({ syncToken: 'test' });
  await seedJob('job_a');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
afterAll(async () => {
  await wipe();
  await deleteApp(app);
});

describe('CAL-PILOT job retry and dead-letter (H1-2)', () => {
  it('backs off a transient failure and claims the job only once it is due', async () => {
    failNextTokenRequest();
    await expect(run()).resolves.toMatchObject({
      acquired: true,
      processedJobs: 0,
      failedJobs: 1
    });
    expect(dispatch).not.toHaveBeenCalled();
    const dueAt = new Date(
      Date.parse(NOW) + backoffSeconds(1) * 1000
    ).toISOString();
    expect(await state('job_a')).toMatchObject({
      status: 'pending',
      attemptCount: 1,
      nextAttemptAt: dueAt,
      leaseOwner: null,
      leaseExpiresAt: null
    });

    // Not yet due: the claim skips it and nothing reaches the provider.
    clock = new Date(Date.parse(dueAt) - 1000).toISOString();
    await expect(run()).resolves.toMatchObject({
      acquired: true,
      processedJobs: 0,
      failedJobs: 0
    });
    expect(dispatch).not.toHaveBeenCalled();
    expect(await state('job_a')).toMatchObject({
      status: 'pending',
      attemptCount: 1
    });

    clock = dueAt;
    await expect(run()).resolves.toMatchObject({
      acquired: true,
      processedJobs: 1,
      failedJobs: 0
    });
    expect(await state('job_a')).toMatchObject({ status: 'completed' });
    expect((await db.collection(OUTBOX).get()).size).toBe(1);
  });

  it('dead-letters a transient failure on the sixth attempt', async () => {
    await jobRef('job_a').update({ attemptCount: 5 });
    failNextTokenRequest();
    await expect(run()).resolves.toMatchObject({ failedJobs: 1 });
    expect(await state('job_a')).toMatchObject({
      status: 'dead_letter',
      attemptCount: 6,
      nextAttemptAt: null,
      deadLetteredAt: NOW,
      leaseOwner: null
    });
  });

  it('dead-letters a permanent failure without dispatching', async () => {
    await jobRef('job_a').update({ kind: 'calendar_projection_upsert' });
    await expect(run()).resolves.toMatchObject({ failedJobs: 1 });
    expect(dispatch).not.toHaveBeenCalled();
    expect(await state('job_a')).toMatchObject({
      status: 'dead_letter',
      attemptCount: 1,
      lastErrorCode: 'worker_error'
    });
    await expect(runtime().deadLetters()).resolves.toEqual([
      expect.objectContaining({ jobId: 'job_a', attemptCount: 1 })
    ]);
  });

  it('writes the free cancelled event when a retried upsert finds its appointment cancelled', async () => {
    await jobRef('job_a').update({ kind: 'calendar_projection_upsert' });
    await seedAppointment('job_a', 'confirmed');
    failNextTokenRequest();
    await expect(run()).resolves.toMatchObject({ failedJobs: 1 });
    const job = await state('job_a');
    expect(job).toMatchObject({ status: 'pending', attemptCount: 1 });

    await appointmentRef('job_a').update({ status: 'cancelled', version: 2 });
    const answer = dispatch.getMockImplementation()!;
    dispatch.mockImplementation((url, init) =>
      init?.method === 'POST'
        ? Promise.resolve(Response.json({ status: 'confirmed' }))
        : answer(url, init)
    );
    clock = String(job?.['nextAttemptAt']);
    await expect(run()).resolves.toMatchObject({
      processedJobs: 1,
      failedJobs: 0
    });
    const posted = dispatch.mock.calls.filter(
      ([, init]) => init?.method === 'POST'
    );
    expect(posted).toHaveLength(1);
    expect(JSON.parse(posted[0]?.[1]?.body as string)).toMatchObject({
      transparency: 'transparent',
      summary: expect.stringMatching(/^取消｜/u) as string
    });
    expect(await state('job_a')).toMatchObject({ status: 'completed' });
  });

  it('dead-letters an upsert whose appointment status is unrecognised', async () => {
    await jobRef('job_a').update({ kind: 'calendar_projection_upsert' });
    await seedAppointment('job_a', 'synthetic_unknown_status');
    await expect(run()).resolves.toMatchObject({ failedJobs: 1 });
    expect(dispatch).not.toHaveBeenCalled();
    expect(await state('job_a')).toMatchObject({
      status: 'dead_letter',
      attemptCount: 1,
      lastErrorCode: 'worker_error'
    });
  });

  it('leaves the job unchanged when its lease is lost before settling', async () => {
    failNextTokenRequest(async () => {
      await jobRef('job_a').update({ leaseOwner: 'synthetic_other_worker' });
    });
    await expect(run()).rejects.toThrow(/lease/iu);
    const job = await state('job_a');
    expect(job).toMatchObject({
      status: 'processing',
      leaseOwner: 'synthetic_other_worker',
      attemptCount: 0
    });
    expect(job).not.toHaveProperty('nextAttemptAt');
    expect(job).not.toHaveProperty('lastErrorCode');
  });

  it.each([
    { name: 'unknown transport outcome', unknown: true },
    { name: 'non-retryable reply after the write', status: 403 }
  ])(
    'keeps an outcome-unknown write at needs_reconcile: $name',
    async ({ status, unknown }: { status?: number; unknown?: boolean }) => {
      mutationFailure = {
        method: 'DELETE',
        ...(status === undefined ? {} : { status }),
        ...(unknown === true ? { unknown: true } : {})
      };
      await run().catch(() => undefined);
      const job = await state('job_a');
      expect(job).toMatchObject({
        status: 'failed',
        lastErrorCode: 'needs_reconcile',
        attemptCount: 0
      });
      expect(job).not.toHaveProperty('nextAttemptAt');
      expect(
        dispatch.mock.calls.filter(([, init]) => init?.method === 'DELETE')
      ).toHaveLength(1);
    }
  );
});

describe('CAL-PILOT dead-letter requeue (H1-2)', () => {
  it('resets the same job and records who requeued it', async () => {
    await seedJob('job_a', {
      status: 'dead_letter',
      attemptCount: 6,
      nextAttemptAt: null,
      lastErrorCode: 'worker_error',
      deadLetteredAt: NOW,
      leaseOwner: null,
      leaseExpiresAt: null
    });
    await expect(runtime().requeue('job_a', 'synthetic_staff_1')).resolves.toBe(
      'pending'
    );
    const job = await state('job_a');
    expect(job).toMatchObject({
      status: 'pending',
      attemptCount: 0,
      nextAttemptAt: null,
      leaseOwner: null,
      requeuedBy: 'synthetic_staff_1'
    });
    expect(job?.['requeuedAt']).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u
    );
    expect((await db.collection(OUTBOX).get()).size).toBe(1);
    await expect(runtime().deadLetters()).resolves.toEqual([]);

    await expect(run()).resolves.toMatchObject({ processedJobs: 1 });
    expect(await state('job_a')).toMatchObject({ status: 'completed' });
  });

  it('supersedes a stale-generation job instead of resending it', async () => {
    await seedJob('job_a', {
      status: 'dead_letter',
      generation: 0,
      attemptCount: 2,
      leaseOwner: null
    });
    await expect(runtime().requeue('job_a', 'synthetic_staff_1')).resolves.toBe(
      'superseded'
    );
    expect(await state('job_a')).toMatchObject({
      status: 'superseded',
      requeuedBy: 'synthetic_staff_1'
    });
    await run();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('requeues a dead-lettered upsert whose appointment is cancelled: its free event is still written', async () => {
    await seedJob('job_a', {
      kind: 'calendar_projection_upsert',
      status: 'dead_letter',
      attemptCount: 6,
      deadLetteredAt: NOW,
      leaseOwner: null
    });
    await seedAppointment('job_a', 'cancelled');
    await expect(runtime().requeue('job_a', 'synthetic_staff_1')).resolves.toBe(
      'pending'
    );
    expect(await state('job_a')).toMatchObject({
      status: 'pending',
      requeuedBy: 'synthetic_staff_1'
    });
  });

  it('refuses to requeue an upsert whose appointment status is unrecognised', async () => {
    await seedJob('job_a', {
      kind: 'calendar_projection_upsert',
      status: 'dead_letter',
      attemptCount: 6,
      leaseOwner: null
    });
    await seedAppointment('job_a', 'synthetic_unknown_status');
    await expect(
      runtime().requeue('job_a', 'synthetic_staff_1')
    ).rejects.toThrow(/not recognised/u);
    expect(await state('job_a')).toMatchObject({ status: 'dead_letter' });
    expect(await state('job_a')).not.toHaveProperty('requeuedBy');
  });

  it('refuses to requeue a failed needs_reconcile job', async () => {
    await seedJob('job_a', {
      status: 'failed',
      lastErrorCode: 'needs_reconcile',
      leaseOwner: null
    });
    await expect(
      runtime().requeue('job_a', 'synthetic_staff_1')
    ).rejects.toThrow(/not dead-lettered/u);
    expect(await state('job_a')).toMatchObject({
      status: 'failed',
      lastErrorCode: 'needs_reconcile'
    });
    expect(await state('job_a')).not.toHaveProperty('requeuedBy');
  });

  it('refuses to requeue a job that is not dead-lettered', async () => {
    await expect(
      runtime().requeue('job_a', 'synthetic_staff_1')
    ).rejects.toThrow(/not dead-lettered/u);
    expect(await state('job_a')).toMatchObject({
      status: 'pending',
      attemptCount: 0
    });
    expect(await state('job_a')).not.toHaveProperty('requeuedBy');
  });
});
