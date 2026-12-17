import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { FirestoreCalendarPilotRepository } from '../../apps/api/src/firestore/calendar-pilot.repository.js';
import { ConflictError } from '../../apps/api/src/platform/errors/api-error.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';

requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

const NOW = '2026-09-06T08:00:00.000Z';
// Thursdays 13:00 Asia/Taipei: inside clinic hours, on the 30-minute grid.
const FIRST_START = '2026-09-10T05:00:00.000Z';
const MOVED_START = '2026-09-17T05:00:00.000Z';
const ACTOR = 'actor_lifecycle_probe';

const COLLECTIONS = [
  'calendar_pilot_configuration',
  'calendar_pilot_sources',
  'calendar_pilot_preflights',
  'calendar_pilot_patients',
  'calendar_pilot_availability_blocks',
  'calendar_pilot_appointments',
  'calendar_pilot_patient_guards',
  'calendar_pilot_idempotency',
  'calendar_pilot_audit_events',
  'calendar_pilot_outbox'
] as const;

let app: App;
let db: Firestore;
let repository: FirestoreCalendarPilotRepository;

async function wipe(): Promise<void> {
  for (const collection of COLLECTIONS) {
    const documents = await db.collection(collection).listDocuments();
    await Promise.all(documents.map((document) => document.delete()));
  }
}

const configuration = () =>
  db.collection('calendar_pilot_configuration').doc('active');

async function count(collection: (typeof COLLECTIONS)[number]) {
  return (await db.collection(collection).get()).size;
}

async function seed(overrides: Record<string, unknown> = {}): Promise<void> {
  await configuration().set({
    activeSourceId: 'calendar_source_primary',
    previousSourceId: null,
    version: 1,
    expiresAt: '2026-12-31T04:51:37Z',
    health: 'healthy',
    lastSuccessfulSyncAt: NOW,
    nextScheduledSyncAt: '2026-09-06T08:05:00.000Z',
    inboundEnabled: true,
    outboundEnabled: true,
    ...overrides
  });
  for (const sourceId of [
    'calendar_source_primary',
    'calendar_source_secondary'
  ])
    await db
      .collection('calendar_pilot_sources')
      .doc(sourceId)
      .set({ displayName: sourceId, enabled: true });
  await db
    .collection('calendar_pilot_patients')
    .doc('A17')
    .set({ enabled: true });
}

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    `pilot-lifecycle-${Date.now()}`
  );
  db = getFirestore(app);
  repository = new FirestoreCalendarPilotRepository(db);
});

afterAll(async () => {
  try {
    await wipe();
  } finally {
    await deleteApp(app);
  }
});

beforeEach(async () => {
  await wipe();
  await seed();
});

describe('CAL-PILOT source preflight request', () => {
  const command = (overrides: Record<string, unknown> = {}) => ({
    sourceId: 'calendar_source_secondary',
    expectedVersion: 1,
    idempotencyKey: 'preflight-key-0001',
    actorId: ACTOR,
    occurredAt: NOW,
    ...overrides
  });

  it('queues one preflight with an outbox job and an audit event, and replays the same key without new writes', async () => {
    const first = await repository.requestSourcePreflight(command());
    expect(first).toMatchObject({
      sourceId: 'calendar_source_secondary',
      expectedVersion: 1,
      status: 'queued',
      readable: false,
      writable: false,
      expiresAt: '2026-09-06T08:15:00.000Z'
    });
    expect(await count('calendar_pilot_preflights')).toBe(1);
    expect(await count('calendar_pilot_outbox')).toBe(1);
    expect(await count('calendar_pilot_audit_events')).toBe(1);
    expect(await repository.getSourcePreflight(first.preflightId)).toEqual(
      first
    );

    await expect(repository.requestSourcePreflight(command())).resolves.toEqual(
      first
    );
    expect(await count('calendar_pilot_preflights')).toBe(1);
    expect(await count('calendar_pilot_outbox')).toBe(1);
    expect(await count('calendar_pilot_audit_events')).toBe(1);
  });

  it('refuses a reused key for a different request and a stale version, writing nothing', async () => {
    await repository.requestSourcePreflight(command());
    await expect(
      repository.requestSourcePreflight(
        command({ sourceId: 'calendar_source_primary' })
      )
    ).rejects.toBeInstanceOf(ConflictError);
    await expect(
      repository.requestSourcePreflight(
        command({ idempotencyKey: 'preflight-key-0002', expectedVersion: 7 })
      )
    ).rejects.toBeInstanceOf(ConflictError);
    expect(await count('calendar_pilot_preflights')).toBe(1);
    expect(await count('calendar_pilot_outbox')).toBe(1);
  });

  it('refuses an unknown or disabled source', async () => {
    await db
      .collection('calendar_pilot_sources')
      .doc('calendar_source_secondary')
      .update({ enabled: false });
    for (const sourceId of [
      'calendar_source_secondary',
      'calendar_source_none'
    ])
      await expect(
        repository.requestSourcePreflight(command({ sourceId }))
      ).rejects.toBeInstanceOf(ConflictError);
    expect(await count('calendar_pilot_preflights')).toBe(0);
  });
});

describe('CAL-PILOT source rollback', () => {
  const rollback = {
    expectedVersion: 2,
    preflightId: 'preflight_rollback',
    idempotencyKey: 'rollback-key-0001',
    actorId: ACTOR,
    occurredAt: NOW
  };

  async function seedSwitched(preflight: Record<string, unknown> = {}) {
    await seed({
      activeSourceId: 'calendar_source_secondary',
      previousSourceId: 'calendar_source_primary',
      version: 2
    });
    await db
      .collection('calendar_pilot_preflights')
      .doc('preflight_rollback')
      .set({
        preflightId: 'preflight_rollback',
        sourceId: 'calendar_source_primary',
        expectedVersion: 2,
        status: 'passed',
        readable: true,
        writable: true,
        scannedEvents: 0,
        validEvents: 0,
        invalidEvents: 0,
        completedAt: NOW,
        expiresAt: '2026-09-07T00:00:00.000Z',
        ...preflight
      });
  }

  it('returns to the previous source, bumps the version, and records one outbox job and audit event; replay is idempotent', async () => {
    await seedSwitched();
    const result = await repository.rollbackSource(rollback);
    expect(result.version).toBe(3);
    expect(result.activeSource.sourceId).toBe('calendar_source_primary');
    expect(result.previousSource?.sourceId).toBe('calendar_source_secondary');
    expect((await configuration().get()).data()).toMatchObject({
      activeSourceId: 'calendar_source_primary',
      previousSourceId: 'calendar_source_secondary',
      version: 3,
      health: 'syncing'
    });
    const outbox = (await db.collection('calendar_pilot_outbox').get()).docs;
    expect(outbox).toHaveLength(1);
    expect(outbox[0]!.data()).toMatchObject({
      kind: 'calendar_source_activated',
      sourceId: 'calendar_source_primary',
      previousSourceId: 'calendar_source_secondary',
      generation: 3,
      status: 'pending'
    });
    expect(await count('calendar_pilot_audit_events')).toBe(1);

    await expect(repository.rollbackSource(rollback)).resolves.toEqual(result);
    expect(await count('calendar_pilot_outbox')).toBe(1);
    expect(await count('calendar_pilot_audit_events')).toBe(1);
  });

  it.each([
    ['an unfinished preflight', { status: 'queued' }],
    [
      'a preflight for a different source',
      { sourceId: 'calendar_source_secondary' }
    ],
    ['an expired preflight', { expiresAt: '2026-09-06T07:00:00.000Z' }],
    ['a preflight for another version', { expectedVersion: 1 }]
  ])(
    'refuses %s and leaves the active source unchanged',
    async (_name, preflight) => {
      await seedSwitched(preflight);
      await expect(repository.rollbackSource(rollback)).rejects.toBeInstanceOf(
        ConflictError
      );
      expect((await configuration().get()).data()).toMatchObject({
        activeSourceId: 'calendar_source_secondary',
        version: 2
      });
      expect(await count('calendar_pilot_outbox')).toBe(0);
    }
  );
});

describe('CAL-PILOT synthetic appointment reschedule and cancel', () => {
  const create = {
    idempotencyKey: 'create-key-0000001',
    expectedVersion: 0 as const,
    patientCode: 'A17',
    bookingKind: 'initial' as const,
    serviceId: 'service_snoring' as const,
    startsAt: FIRST_START,
    actorId: ACTOR,
    occurredAt: NOW
  };
  const move = (overrides: Record<string, unknown> = {}) => ({
    idempotencyKey: 'move-key-00000001',
    expectedVersion: 1,
    startsAt: MOVED_START,
    actorId: ACTOR,
    occurredAt: NOW,
    ...overrides
  });
  const cancel = (overrides: Record<string, unknown> = {}) => ({
    idempotencyKey: 'cancel-key-0000001',
    expectedVersion: 1,
    actorId: ACTOR,
    occurredAt: NOW,
    ...overrides
  });

  const block = (appointmentId: string) =>
    db
      .collection('calendar_pilot_availability_blocks')
      .doc(appointmentId)
      .get();
  const guard = () =>
    db.collection('calendar_pilot_patient_guards').doc('A17').get();

  it('moves the appointment, its availability block and its outbox projection together', async () => {
    const { appointment } = await repository.createSyntheticAppointment(create);
    const moved = await repository.rescheduleSyntheticAppointment(
      appointment.appointmentId,
      move()
    );
    expect(moved.replayed).toBe(false);
    expect(moved.appointment).toMatchObject({
      appointmentId: appointment.appointmentId,
      status: 'confirmed',
      version: 2,
      startsAt: MOVED_START
    });
    expect(
      (
        await db
          .collection('calendar_pilot_appointments')
          .doc(appointment.appointmentId)
          .get()
      ).data()
    ).toMatchObject({ version: 2, startsAt: MOVED_START });
    expect((await block(appointment.appointmentId)).data()).toMatchObject({
      kind: 'appointment',
      startsAt: MOVED_START
    });
    expect((await guard()).data()).toEqual({
      recordId: appointment.appointmentId
    });
    const outbox = (
      await db.collection('calendar_pilot_outbox').get()
    ).docs.map((document) => document.data());
    expect(outbox).toHaveLength(2);
    expect(
      outbox.every((job) => job['kind'] === 'calendar_projection_upsert')
    ).toBe(true);
    expect(await count('calendar_pilot_audit_events')).toBe(2);
  });

  it('replays a completed reschedule without another write, and refuses a stale version or a different body under the same key', async () => {
    const { appointment } = await repository.createSyntheticAppointment(create);
    const first = await repository.rescheduleSyntheticAppointment(
      appointment.appointmentId,
      move()
    );
    await expect(
      repository.rescheduleSyntheticAppointment(
        appointment.appointmentId,
        move()
      )
    ).resolves.toEqual({ ...first, replayed: true });
    await expect(
      repository.rescheduleSyntheticAppointment(
        appointment.appointmentId,
        move({ startsAt: FIRST_START })
      )
    ).rejects.toBeInstanceOf(ConflictError);
    await expect(
      repository.rescheduleSyntheticAppointment(
        appointment.appointmentId,
        move({ idempotencyKey: 'move-key-00000002' })
      )
    ).rejects.toBeInstanceOf(ConflictError);
    expect(await count('calendar_pilot_outbox')).toBe(2);
    expect(await count('calendar_pilot_audit_events')).toBe(2);
  });

  it('refuses to reschedule or cancel an unknown appointment', async () => {
    await expect(
      repository.rescheduleSyntheticAppointment('missing_appointment', move())
    ).rejects.toBeInstanceOf(ConflictError);
    await expect(
      repository.cancelSyntheticAppointment('missing_appointment', cancel())
    ).rejects.toBeInstanceOf(ConflictError);
    expect(await count('calendar_pilot_outbox')).toBe(0);
  });

  it('cancels: keeps the record as cancelled, frees the block and the patient guard, queues a projection update (the event stays, as a free cancelled one)', async () => {
    const { appointment } = await repository.createSyntheticAppointment(create);
    const cancelled = await repository.cancelSyntheticAppointment(
      appointment.appointmentId,
      cancel()
    );
    expect(cancelled.appointment).toMatchObject({
      status: 'cancelled',
      version: 2
    });
    expect((await block(appointment.appointmentId)).exists).toBe(false);
    expect((await guard()).exists).toBe(false);
    const kinds = (await db.collection('calendar_pilot_outbox').get()).docs
      .map((document) => document.data()['kind'])
      .sort();
    expect(kinds).toEqual([
      'calendar_projection_upsert',
      'calendar_projection_upsert'
    ]);
    await expect(
      repository.cancelSyntheticAppointment(appointment.appointmentId, cancel())
    ).resolves.toEqual({ ...cancelled, replayed: true });
    await expect(
      repository.cancelSyntheticAppointment(
        appointment.appointmentId,
        cancel({ idempotencyKey: 'cancel-key-0000002' })
      )
    ).rejects.toBeInstanceOf(ConflictError);
  });
});
