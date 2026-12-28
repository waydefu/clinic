import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import {
  FieldValue,
  getFirestore,
  type Firestore
} from 'firebase-admin/firestore';
import {
  DomainError,
  resolveApprovedBusinessDeliveryPolicy
} from '@beauessence/domain';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  FirestoreBusinessRetentionRepository,
  RETENTION_COLLECTIONS,
  type ArchivePatientCommand,
  type PermanentlyDeletePatientCommand,
  type RestorePatientCommand,
  type SetPatientLegalHoldCommand
} from '../../apps/api/src/firestore/business-delivery-retention.repository.js';
import {
  EXPORT_COLLECTIONS,
  FirestoreBusinessExportRepository
} from '../../apps/api/src/firestore/business-delivery-export.repository.js';
import { COLLECTIONS } from '../../apps/api/src/firestore/booking.repository.js';
import { CALENDAR_PILOT_COLLECTIONS } from '../../apps/api/src/firestore/calendar-pilot/collections.js';
import {
  FirestorePatientDirectory,
  opaqueLookupIdentity,
  PATIENT_COLLECTIONS
} from '../../apps/api/src/patients/patient-directory.js';
import { ConflictError } from '../../apps/api/src/platform/errors/api-error.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';
import { PASSED_CHECK } from '../helpers/passed-check.js';

requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

const POLICY = resolveApprovedBusinessDeliveryPolicy(
  'BD-POLICY-2026-09-29',
  'internal_synthetic'
);
const NOW = '2030-10-20T00:00:00.000Z';
const ARCHIVE_NOW = '2030-10-01T00:00:00.000Z';
const RESTORABLE_UNTIL = '2030-10-31T00:00:00.000Z';
const PATIENT_ID = 'patient_ret_1';
const ACTOR_REF = 'a'.repeat(64);
const AUDIT_ID = 'audit_retention_keep';
const INDEX_ID = opaqueLookupIdentity('0900000001', '--05-20');

let app: App;
let db: Firestore;
let repository: FirestoreBusinessRetentionRepository;
let exportRepository: FirestoreBusinessExportRepository;

function baseCommand(overrides: Partial<ArchivePatientCommand> = {}) {
  return {
    idempotencyKey: 'retention-key-000001',
    patientId: PATIENT_ID,
    actorRef: ACTOR_REF,
    now: NOW,
    scope: 'internal_synthetic' as const,
    policy: POLICY,
    check: PASSED_CHECK,
    ...overrides
  };
}

async function wipe(): Promise<void> {
  for (const collection of [
    PATIENT_COLLECTIONS.patients,
    PATIENT_COLLECTIONS.lookupIndex,
    PATIENT_COLLECTIONS.returnSessions,
    PATIENT_COLLECTIONS.followUpState,
    COLLECTIONS.appointments,
    COLLECTIONS.patientBookingGuards,
    COLLECTIONS.phoneBookingGuards,
    COLLECTIONS.followUps,
    CALENDAR_PILOT_COLLECTIONS.candidates,
    RETENTION_COLLECTIONS.log,
    ...Object.values(EXPORT_COLLECTIONS)
  ]) {
    const documents = await db.collection(collection).listDocuments();
    await Promise.all(documents.map((document) => document.delete()));
  }
  await db.collection(COLLECTIONS.auditEvents).doc(AUDIT_ID).delete();
  // outbox_jobs is shared with other emulator files: remove only retention jobs.
  const retentionJobs = (
    await db.collection(COLLECTIONS.outboxJobs).get()
  ).docs.filter((document) =>
    /_ret_(archive|restore|delete)_/.test(document.id)
  );
  await Promise.all(retentionJobs.map((document) => document.ref.delete()));
}

async function retentionJobs(): Promise<Record<string, unknown>[]> {
  const snapshot = await db.collection(COLLECTIONS.outboxJobs).get();
  return snapshot.docs
    .filter((document) => /_ret_(archive|restore|delete)_/.test(document.id))
    .map((document) => document.data())
    .sort((left, right) =>
      String(left['idempotencyKey']).localeCompare(
        String(right['idempotencyKey'])
      )
    );
}

async function seedTitledHistory(archived: boolean): Promise<void> {
  await db
    .collection(COLLECTIONS.appointments)
    .doc('appointment_ret_titled')
    .set({
      patientId: PATIENT_ID,
      status: 'completed',
      startsAt: '2030-09-02T02:00:00.000Z',
      ...(archived ? { patientArchived: true } : {})
    });
  await db.collection(COLLECTIONS.followUps).doc('appointment_ret_titled').set({
    schemaVersion: 1,
    appointmentId: 'appointment_ret_titled',
    patientId: PATIENT_ID,
    decision: 'required',
    dueAt: '2030-11-02T02:00:00.000Z',
    decidedAt: '2030-09-02T03:00:00.000Z'
  });
}

function expectNoPatientFields(jobs: readonly Record<string, unknown>[]): void {
  const serialized = JSON.stringify(jobs);
  for (const value of ['合成患者甲', '0900000001', '05-20']) {
    expect(serialized).not.toContain(value);
  }
}

async function seedPatient(
  input: {
    readonly archived?: boolean;
    readonly legalHold?: boolean;
    readonly withIndex?: boolean;
  } = {}
): Promise<void> {
  await db
    .collection(PATIENT_COLLECTIONS.patients)
    .doc(PATIENT_ID)
    .set({
      patientId: PATIENT_ID,
      name: '合成患者甲',
      phoneDigits: '0900000001',
      birthMonthDay: '--05-20',
      ...(input.archived
        ? {
            archivedAt: ARCHIVE_NOW,
            archivedByRef: ACTOR_REF,
            restorableUntil: RESTORABLE_UNTIL
          }
        : {}),
      ...(input.legalHold ? { legalHold: true } : {})
    });
  if (input.withIndex !== false) {
    await db
      .collection(PATIENT_COLLECTIONS.lookupIndex)
      .doc(INDEX_ID)
      .set({
        patientIds: [PATIENT_ID],
        createdAt: ARCHIVE_NOW,
        updatedAt: ARCHIVE_NOW
      });
  }
}

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    `business-retention-${Date.now()}`
  );
  db = getFirestore(app);
  repository = new FirestoreBusinessRetentionRepository(db);
  exportRepository = new FirestoreBusinessExportRepository(db);
});

afterAll(async () => {
  // Emulator test files share a database; leave no synthetic patient data behind.
  await wipe();
  await deleteApp(app);
});

beforeEach(async () => {
  await wipe();
});

describe('calendar projection on retention', () => {
  it('removes the visit event and the reminder from the calendar on archive', async () => {
    await seedPatient();
    await seedTitledHistory(false);

    await repository.archive(baseCommand({ now: ARCHIVE_NOW }));

    const jobs = await retentionJobs();
    expect(
      jobs.map((job) => [
        job['appointmentId'],
        job['appointmentStatus'],
        job['followUpSourceId'] ?? null,
        job['startsAt'] ?? null
      ])
    ).toEqual(
      expect.arrayContaining([
        ['appointment_ret_titled', 'completed', null, null],
        [
          'appointment_ret_titled',
          'follow_up_not_required',
          'appointment_ret_titled',
          null
        ]
      ])
    );
    expect(jobs).toHaveLength(2);
    for (const job of jobs) {
      // The archive episode marker is the very value stored on the patient.
      expect(job).toMatchObject({
        status: 'pending',
        attempts: 0,
        retentionOperation: 'archive',
        retentionArchivedAt: ARCHIVE_NOW
      });
    }
    expect(
      (
        await db.collection(PATIENT_COLLECTIONS.patients).doc(PATIENT_ID).get()
      ).get('archivedAt')
    ).toBe(ARCHIVE_NOW);
    expectNoPatientFields(jobs);
  });

  it('re-adds only the reminder this return still needs on restore, not the old visit', async () => {
    await seedPatient({ archived: true });
    await seedTitledHistory(true);

    await repository.restore(baseCommand({ now: '2030-10-10T00:00:00.000Z' }));

    const jobs = await retentionJobs();
    expect(
      jobs.map((job) => [job['appointmentStatus'], job['startsAt'] ?? null])
    ).toEqual([['follow_up_required', '2030-11-02T02:00:00.000Z']]);
    expect(jobs[0]).toMatchObject({ retentionOperation: 'restore' });
    expectNoPatientFields(jobs);
  });

  it('re-adds an open future booking on restore and skips past or closed ones', async () => {
    await seedPatient({ archived: true });
    await seedTitledHistory(true);
    for (const [id, status, startsAt] of [
      ['appointment_ret_open', 'confirmed', '2030-12-01T02:00:00.000Z'],
      ['appointment_ret_closed', 'cancelled', '2030-12-02T02:00:00.000Z'],
      ['appointment_ret_past', 'confirmed', '2030-10-09T02:00:00.000Z']
    ] as const) {
      await db.collection(COLLECTIONS.appointments).doc(id).set({
        patientId: PATIENT_ID,
        patientArchived: true,
        status,
        startsAt
      });
    }

    await repository.restore(baseCommand({ now: '2030-10-10T00:00:00.000Z' }));

    const jobs = await retentionJobs();
    expect(jobs.map((job) => job['appointmentId']).sort()).toEqual([
      'appointment_ret_open',
      'appointment_ret_titled'
    ]);
  });

  it('deletes every calendar event the patient owned on permanent delete', async () => {
    await seedPatient({ archived: true });
    await seedTitledHistory(true);

    await repository.permanentlyDelete({
      ...baseCommand(),
      idempotencyKey: 'delete-key-calendar-01',
      now: '2030-10-31T00:00:00.000Z',
      reasonCode: 'patient_request'
    });

    const jobs = await retentionJobs();
    expect(
      jobs.map((job) => [job['appointmentStatus'], job['startsAt'] ?? null])
    ).toEqual(
      expect.arrayContaining([
        ['deleted', null],
        ['follow_up_not_required', null]
      ])
    );
    expect(jobs).toHaveLength(2);
    expectNoPatientFields(jobs);
    expect(
      (
        await db
          .collection(COLLECTIONS.appointments)
          .doc('appointment_ret_titled')
          .get()
      ).exists
    ).toBe(false);
  });

  it('does not enqueue calendar work when the archive is refused', async () => {
    await seedPatient();
    await db
      .collection(COLLECTIONS.appointments)
      .doc('appointment_ret_future')
      .set({
        patientId: PATIENT_ID,
        status: 'confirmed',
        startsAt: '2031-01-01T02:00:00.000Z'
      });

    await expect(repository.archive(baseCommand())).rejects.toBeInstanceOf(
      ConflictError
    );
    expect(await retentionJobs()).toEqual([]);
  });
});

describe('retention follow-up source ownership', () => {
  const FOREIGN_SOURCE = 'appointment_ret_foreign_source';
  const ORPHAN_SOURCE = 'appointment_ret_historical_orphan';
  const OWN_SOURCE = 'appointment_ret_titled';
  const collectionNames = [
    PATIENT_COLLECTIONS.patients,
    PATIENT_COLLECTIONS.lookupIndex,
    PATIENT_COLLECTIONS.returnSessions,
    PATIENT_COLLECTIONS.followUpState,
    COLLECTIONS.appointments,
    COLLECTIONS.patientBookingGuards,
    COLLECTIONS.followUps,
    COLLECTIONS.outboxJobs,
    RETENTION_COLLECTIONS.log
  ];

  async function snapshotAll() {
    return Object.fromEntries(
      await Promise.all(
        collectionNames.map(async (collection) => [
          collection,
          Object.fromEntries(
            (await db.collection(collection).get()).docs.map((document) => [
              document.id,
              document.data()
            ])
          )
        ])
      )
    );
  }

  async function seedForeignSource() {
    await db.collection(COLLECTIONS.appointments).doc(FOREIGN_SOURCE).set({
      patientId: 'patient_ret_foreign',
      status: 'completed',
      startsAt: '2030-09-02T02:00:00.000Z'
    });
    await db.collection(COLLECTIONS.followUps).doc(FOREIGN_SOURCE).set({
      schemaVersion: 1,
      appointmentId: FOREIGN_SOURCE,
      patientId: PATIENT_ID,
      decision: 'required',
      dueAt: '2030-11-02T02:00:00.000Z',
      decidedAt: '2030-09-02T03:00:00.000Z'
    });
  }

  function perform(operation: 'archive' | 'restore' | 'permanent_delete') {
    if (operation === 'archive') return repository.archive(baseCommand());
    if (operation === 'restore') return repository.restore(baseCommand());
    return repository.permanentlyDelete({
      ...baseCommand({ now: RESTORABLE_UNTIL }),
      reasonCode: 'patient_request'
    });
  }

  for (const operation of ['archive', 'restore', 'permanent_delete'] as const) {
    it(`refuses ${operation} with a foreign-owned completed reminder source and writes nothing`, async () => {
      await seedPatient({ archived: operation !== 'archive' });
      await seedTitledHistory(operation !== 'archive');
      await seedForeignSource();
      const before = await snapshotAll();
      const error: unknown = await perform(operation).catch(
        (thrown: unknown) => thrown
      );
      expect(error).toBeInstanceOf(ConflictError);
      expect((error as ConflictError).reason).toBe(
        operation === 'restore' ? 'PATIENT_RECORD_UNREADABLE' : undefined
      );
      expect(await snapshotAll()).toEqual(before);
    });

    it(`refuses ${operation} with a contradictory explicit source id, including undated decisions`, async () => {
      await seedPatient({ archived: operation !== 'archive' });
      await seedTitledHistory(operation !== 'archive');
      await db.collection(COLLECTIONS.followUps).doc(OWN_SOURCE).update({
        appointmentId: FOREIGN_SOURCE,
        dueAt: null
      });
      const before = await snapshotAll();
      await expect(perform(operation)).rejects.toBeInstanceOf(ConflictError);
      expect(await snapshotAll()).toEqual(before);
    });

    it(`preserves legal missing historical source handling on ${operation}`, async () => {
      await seedPatient({ archived: operation !== 'archive' });
      // A legacy decision may predate the stored appointmentId field, and its
      // completed source may already have been removed; neither is a foreign owner.
      await db.collection(COLLECTIONS.followUps).doc(ORPHAN_SOURCE).set({
        patientId: PATIENT_ID,
        decision: 'required',
        dueAt: '2030-11-02T02:00:00.000Z'
      });
      const result = await perform(operation);
      expect(result.patientId).toBe(PATIENT_ID);
      const jobs = await retentionJobs();
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({
        appointmentId: ORPHAN_SOURCE,
        followUpSourceId: ORPHAN_SOURCE
      });
      const stored = await db
        .collection(COLLECTIONS.followUps)
        .doc(ORPHAN_SOURCE)
        .get();
      expect(stored.exists).toBe(operation !== 'permanent_delete');
    });

    it(`preserves the exact ${operation} replay after a contradictory source arrives later`, async () => {
      await seedPatient({ archived: operation !== 'archive' });
      await seedTitledHistory(operation !== 'archive');
      const first = await perform(operation);
      await seedForeignSource();
      const before = await snapshotAll();
      await expect(perform(operation)).resolves.toEqual(first);
      expect(await snapshotAll()).toEqual(before);
    });
  }
});

describe('archive and restore', () => {
  it('archives the patient and hides archived appointments and return lookup', async () => {
    await seedPatient();
    await db.collection(COLLECTIONS.appointments).doc('appointment_ret_1').set({
      patientId: PATIENT_ID,
      startsAt: '2030-10-02T00:00:00.000Z',
      bookingKind: 'initial',
      slotId: 'slot_ret_1',
      status: 'completed'
    });
    await db.collection(COLLECTIONS.followUpState).doc(PATIENT_ID).set({
      required: true
    });

    const archived = await repository.archive(baseCommand());
    expect(archived).toEqual({
      patientId: PATIENT_ID,
      state: 'archived',
      restorableUntil: '2030-11-19T00:00:00.000Z'
    });
    expect(
      (
        await db.collection(PATIENT_COLLECTIONS.patients).doc(PATIENT_ID).get()
      ).data()
    ).toMatchObject({
      archivedAt: NOW,
      archivedByRef: ACTOR_REF,
      legalHold: false,
      restorableUntil: '2030-11-19T00:00:00.000Z'
    });
    expect(
      (
        await db
          .collection(COLLECTIONS.appointments)
          .doc('appointment_ret_1')
          .get()
      ).data()
    ).toMatchObject({ patientArchived: true });

    const directory = new FirestorePatientDirectory(db);
    await expect(directory.listClinic(50)).resolves.toEqual({ records: [] });
    await expect(
      directory.lookupReturn(
        '0900000001',
        '--05-20',
        NOW,
        () => 'session_ret_1'
      )
    ).resolves.toBeUndefined();
  });

  it.each(['confirmed', 'arrived'] as const)(
    'rejects archiving when a future %s appointment exists',
    async (status) => {
      await seedPatient();
      await db
        .collection(COLLECTIONS.appointments)
        .doc('appointment_ret_future')
        .set({
          patientId: PATIENT_ID,
          startsAt: '2030-10-20T00:00:00.001Z',
          status
        });
      await expect(repository.archive(baseCommand())).rejects.toBeInstanceOf(
        ConflictError
      );
      expect(
        (
          await db
            .collection(PATIENT_COLLECTIONS.patients)
            .doc(PATIENT_ID)
            .get()
        ).get('archivedAt')
      ).toBeUndefined();
    }
  );

  it.each([
    ['confirmed', 'not-a-timestamp'],
    ['arrived', 'not-a-timestamp'],
    ['confirmed', '2030-10-21T00:00:00'],
    ['confirmed', '2030-10-21T08:00:00+08:00'],
    ['confirmed', '2030-02-30T00:00:00.000Z'],
    ['confirmed', null],
    ['confirmed', 42],
    ['confirmed', undefined]
  ] as const)(
    'refuses active %s with malformed stored startsAt %s without effects',
    async (status, startsAt) => {
      await seedPatient();
      const appointment = db
        .collection(COLLECTIONS.appointments)
        .doc('appointment_ret_invalid_utc');
      await appointment.set({
        patientId: PATIENT_ID,
        status,
        ...(startsAt === undefined ? {} : { startsAt })
      });
      const patient = db
        .collection(PATIENT_COLLECTIONS.patients)
        .doc(PATIENT_ID);
      const index = db
        .collection(PATIENT_COLLECTIONS.lookupIndex)
        .doc(INDEX_ID);
      const patientBefore = (await patient.get()).data();
      const appointmentBefore = (await appointment.get()).data();
      const indexBefore = (await index.get()).data();

      await expect(repository.archive(baseCommand())).rejects.toBeInstanceOf(
        DomainError
      );
      expect((await patient.get()).data()).toEqual(patientBefore);
      expect((await appointment.get()).data()).toEqual(appointmentBefore);
      expect((await index.get()).data()).toEqual(indexBefore);
      expect(await retentionJobs()).toEqual([]);
      expect((await db.collection(RETENTION_COLLECTIONS.log).get()).empty).toBe(
        true
      );
    }
  );

  it.each([
    '2030-10-30T23:59:59.999Z',
    RESTORABLE_UNTIL,
    '2032-01-01T00:00:00.000Z'
  ])(
    'restores an undeleted archived patient without a time limit at %s',
    async (now) => {
      await seedPatient({ archived: true });
      await db
        .collection(COLLECTIONS.appointments)
        .doc('appointment_ret_restore')
        .set({
          patientId: PATIENT_ID,
          patientArchived: true,
          status: 'completed'
        });
      const command: RestorePatientCommand = {
        ...baseCommand(),
        idempotencyKey: 'restore-key-000001',
        now
      };
      await expect(repository.restore(command)).resolves.toEqual({
        patientId: PATIENT_ID,
        state: 'active'
      });
      expect(
        (
          await db
            .collection(PATIENT_COLLECTIONS.patients)
            .doc(PATIENT_ID)
            .get()
        ).get('archivedAt')
      ).toBeUndefined();
      expect(
        (
          await db
            .collection(COLLECTIONS.appointments)
            .doc('appointment_ret_restore')
            .get()
        ).get('patientArchived')
      ).toBeUndefined();

      const replay = await repository.restore(command);
      expect(replay).toEqual({ patientId: PATIENT_ID, state: 'active' });
    }
  );

  it('keeps archived IDs in the lookup and refuses restoration after a replacement', async () => {
    await seedPatient({ archived: true });
    const directory = new FirestorePatientDirectory(db);
    const newId = await directory.resolveFromIntake(
      {
        name: '合成患者甲',
        phone: '0900-000-001',
        birthDate: '--05-20',
        nationality: 'domestic',
        privacyConsent: true
      },
      NOW,
      () => 'patient_ret_new'
    );
    expect(newId).toBe('patient_ret_new');
    expect(
      (
        await db.collection(PATIENT_COLLECTIONS.lookupIndex).doc(INDEX_ID).get()
      ).get('patientIds')
    ).toEqual([PATIENT_ID, 'patient_ret_new']);
    await expect(
      repository.restore({
        ...baseCommand(),
        idempotencyKey: 'restore-conflict-0001'
      })
    ).rejects.toMatchObject({
      name: 'ConflictError',
      reason: 'PATIENT_ACTIVE_RECORD_EXISTS'
    });
    expect(
      (
        await db.collection(PATIENT_COLLECTIONS.patients).doc(PATIENT_ID).get()
      ).get('archivedAt')
    ).toBe(ARCHIVE_NOW);
  });
});

describe('permanent deletion', () => {
  function deleteCommand(
    overrides: Partial<PermanentlyDeletePatientCommand> = {}
  ): PermanentlyDeletePatientCommand {
    return {
      ...baseCommand(),
      idempotencyKey: 'delete-key-000001',
      now: '2030-10-31T00:00:00.000Z',
      reasonCode: 'patient_request',
      ...overrides
    };
  }

  it('rejects deletion before 30 days and while legal hold is set', async () => {
    await seedPatient({ archived: true });
    await expect(
      repository.permanentlyDelete(
        deleteCommand({ now: '2030-10-30T23:59:59.999Z' })
      )
    ).rejects.toMatchObject({ reason: 'PATIENT_RETENTION_PERIOD_ACTIVE' });

    const holdCommand: SetPatientLegalHoldCommand = {
      ...baseCommand(),
      idempotencyKey: 'legal-hold-key-0001',
      hold: true,
      reasonCode: 'other'
    };
    await repository.setLegalHold(holdCommand);
    await expect(
      repository.permanentlyDelete(
        deleteCommand({ idempotencyKey: 'delete-held-key-00001' })
      )
    ).rejects.toMatchObject({ reason: 'PATIENT_LEGAL_HOLD' });
  });

  it('removes listed data, preserves the audit event and returns layer counts', async () => {
    await seedPatient({ archived: true });
    await db
      .collection(COLLECTIONS.appointments)
      .doc('appointment_ret_delete')
      .set({
        patientId: PATIENT_ID,
        patientArchived: true,
        status: 'completed'
      });
    await db.collection(COLLECTIONS.patientBookingGuards).doc(PATIENT_ID).set({
      patientId: PATIENT_ID
    });
    await db.collection(COLLECTIONS.followUpState).doc(PATIENT_ID).set({
      patientId: PATIENT_ID,
      required: false
    });
    await db
      .collection(PATIENT_COLLECTIONS.returnSessions)
      .doc('session_ret_1')
      .set({
        patientId: PATIENT_ID
      });
    await db.collection(COLLECTIONS.followUps).doc('follow_ret_1').set({
      patientId: PATIENT_ID
    });
    await db.collection(COLLECTIONS.auditEvents).doc(AUDIT_ID).set({
      action: 'retention_test',
      targetId: PATIENT_ID,
      actorRef: ACTOR_REF
    });
    const auditCountBefore = (
      await db.collection(COLLECTIONS.auditEvents).get()
    ).size;

    const result = await repository.permanentlyDelete(deleteCommand());
    expect(result.layers).toEqual({
      patients: 1,
      appointments: 1,
      patient_booking_guards: 1,
      patient_follow_up_states: 1,
      return_sessions: 1,
      follow_ups: 1,
      patient_lookup_index_v2: 1
    });
    expect(
      await db.collection(PATIENT_COLLECTIONS.patients).doc(PATIENT_ID).get()
    ).toMatchObject({ exists: false });
    for (const collection of [
      COLLECTIONS.appointments,
      COLLECTIONS.patientBookingGuards,
      COLLECTIONS.followUpState,
      PATIENT_COLLECTIONS.returnSessions,
      COLLECTIONS.followUps,
      PATIENT_COLLECTIONS.lookupIndex
    ]) {
      expect((await db.collection(collection).get()).size).toBe(0);
    }
    expect((await db.collection(COLLECTIONS.auditEvents).get()).size).toBe(
      auditCountBefore
    );
    expect(
      await db.collection(COLLECTIONS.auditEvents).doc(AUDIT_ID).get()
    ).toMatchObject({ exists: true });
  });

  it('deletes a merged record with its survivor and drops references to it', async () => {
    await seedPatient({ archived: true });
    const patients = db.collection(PATIENT_COLLECTIONS.patients);
    const directory = new FirestorePatientDirectory(db);
    const retiredId = await directory.resolveFromIntake(
      {
        name: '合成患者甲',
        phone: '0900-000-001',
        birthDate: '--05-20',
        nationality: 'domestic',
        privacyConsent: true
      },
      ARCHIVE_NOW,
      () => 'patient_ret_merged'
    );
    await repository.confirmArchivedIdentity({
      ...baseCommand({ now: ARCHIVE_NOW }),
      idempotencyKey: 'merged_confirm_key',
      provisionalPatientId: retiredId,
      reasonCode: 'duplicate_record'
    });
    await patients.doc('patient_ret_bystander').set({
      identityReviewRequired: true,
      pendingArchivedPatientIds: [PATIENT_ID],
      rejectedArchivedPatientIds: [retiredId, 'patient_ret_unrelated']
    });
    await repository.archive(baseCommand({ now: ARCHIVE_NOW }));

    const result = await repository.permanentlyDelete({
      ...baseCommand(),
      idempotencyKey: 'merged_delete_key',
      now: RESTORABLE_UNTIL,
      reasonCode: 'patient_request'
    });

    expect(result.layers.patients).toBe(2);
    expect((await patients.doc(PATIENT_ID).get()).exists).toBe(false);
    expect((await patients.doc(retiredId).get()).exists).toBe(false);
    const bystander = (
      await patients.doc('patient_ret_bystander').get()
    ).data();
    expect(bystander).toEqual({
      identityReviewRequired: true,
      rejectedArchivedPatientIds: ['patient_ret_unrelated'],
      updatedAt: RESTORABLE_UNTIL
    });
  });

  it('shows only expired archived records in the pending-deletion list', async () => {
    await seedPatient({ archived: true, legalHold: true });
    await expect(repository.pendingDeletion(NOW)).resolves.toEqual({
      patients: []
    });
    const pending = await repository.pendingDeletion(RESTORABLE_UNTIL);
    expect(pending).toEqual({
      patients: [
        {
          patientId: PATIENT_ID,
          archivedAt: ARCHIVE_NOW,
          restorableUntil: RESTORABLE_UNTIL,
          legalHold: true
        }
      ]
    });
    expect(JSON.stringify(pending)).not.toContain('合成患者甲');
  });

  it('excludes archived appointments from business exports', async () => {
    await seedPatient({ archived: true });
    await db
      .collection(COLLECTIONS.appointments)
      .doc('appointment_ret_export')
      .set({
        patientId: PATIENT_ID,
        patientArchived: true,
        startsAt: '2030-10-02T04:00:00.000Z',
        bookingKind: 'initial',
        itemId: 'service_snoring',
        status: 'completed'
      });
    const job = await exportRepository.create({
      idempotencyKey: 'retention-export-key-01',
      from: '2030-10-01',
      to: '2030-10-31',
      startAt: '2030-09-30T16:00:00.000Z',
      endAt: '2030-10-31T16:00:00.000Z',
      actorRef: ACTOR_REF,
      now: NOW,
      policy: POLICY,
      check: PASSED_CHECK
    });
    expect(job.rowCount).toBe(0);
  });

  it('excludes an archived patient from exports even when the appointment flag is missing', async () => {
    await seedPatient({ archived: true });
    for (const [id, patientId] of [
      ['appointment_ret_export_unflagged', PATIENT_ID],
      ['appointment_ret_export_active', 'patient_ret_export_active']
    ] as const) {
      await db
        .collection(COLLECTIONS.appointments)
        .doc(id)
        .set({
          patientId,
          slotId: `slot_${id}`,
          startsAt: '2030-10-02T04:00:00.000Z',
          bookingKind: 'initial',
          itemId: 'service_snoring',
          status: 'completed'
        });
    }
    await db
      .collection(PATIENT_COLLECTIONS.patients)
      .doc('patient_ret_export_active')
      .set({ patientId: 'patient_ret_export_active', name: '合成患者丁' });
    const job = await exportRepository.create({
      idempotencyKey: 'retention-export-key-02',
      from: '2030-10-01',
      to: '2030-10-31',
      startAt: '2030-09-30T16:00:00.000Z',
      endAt: '2030-10-31T16:00:00.000Z',
      actorRef: ACTOR_REF,
      now: NOW,
      policy: POLICY,
      check: PASSED_CHECK
    });
    // Only the active patient's row is exported.
    expect(job.rowCount).toBe(1);
  });
});

// 日曆審核的待審卡片自己存了一份標題上的姓名、電話、生日。
describe('the person on Calendar review cards', () => {
  const cards = () => db.collection(CALENDAR_PILOT_COLLECTIONS.candidates);
  const title = (over: Record<string, unknown> = {}) => ({
    bookingKind: 'initial',
    name: '合成患者甲',
    phoneDigits: '0900000001',
    birthMonthDay: '--05-20',
    ...over
  });
  const card = (id: string, fields: Record<string, unknown>) =>
    cards()
      .doc(id)
      .set({
        candidateId: id,
        kind: 'unmatched',
        status: 'pending',
        expectedVersion: 1,
        displayLabel: '未對應事件',
        ...fields
      });
  const suggestion = {
    suggestedPatientId: PATIENT_ID,
    suggestionMethod: 'phone_month_day'
  };
  const read = async (id: string) => (await cards().doc(id).get()).data();
  const plain = (id: string, status = 'pending') => ({
    candidateId: id,
    kind: 'unmatched',
    status,
    expectedVersion: 1,
    displayLabel: '未對應事件'
  });
  const deletion = {
    ...baseCommand(),
    idempotencyKey: 'delete-cards-key-01',
    now: RESTORABLE_UNTIL,
    reasonCode: 'patient_request' as const
  };

  it('leaves the open cards, without the person, on archive and nothing at all after deletion', async () => {
    await seedPatient();
    await card('card_suggested', { titlePrefill: title(), ...suggestion });
    await card('card_id_only', {
      status: 'unmatched',
      suggestedPatientId: PATIENT_ID
    });
    await card('card_other_form', {
      status: 'conflict',
      titlePrefill: title({
        phoneDigits: '886900000001',
        name: ' 合成　患者甲 '
      })
    });
    await card('card_closed', { status: 'rejected', ...suggestion });

    await repository.archive(baseCommand({ now: ARCHIVE_NOW }));
    expect(await read('card_suggested')).toEqual(plain('card_suggested'));
    expect(await read('card_id_only')).toEqual(
      plain('card_id_only', 'unmatched')
    );
    expect(await read('card_other_form')).toEqual(
      plain('card_other_form', 'conflict')
    );
    expect(await read('card_closed')).toMatchObject(suggestion);

    // One that came in later, before the deletion.
    await card('card_late', { titlePrefill: title() });
    await repository.permanentlyDelete(deletion);
    expect(await read('card_closed')).toEqual(plain('card_closed', 'rejected'));
    expect(await read('card_late')).toEqual(plain('card_late'));
    // ADR-0010 item 5: the log and the audit keep the opaque id.
    const kept: readonly string[] = [
      RETENTION_COLLECTIONS.log,
      COLLECTIONS.auditEvents
    ];
    for (const collection of await db.listCollections()) {
      if (kept.includes(collection.id)) continue;
      const stored = JSON.stringify(
        (await collection.get()).docs.map((item) => [item.id, item.data()])
      );
      for (const value of [
        PATIENT_ID,
        '合成患者甲',
        '0900000001',
        '886900000001'
      ])
        expect(stored, collection.id).not.toContain(value);
    }
  });

  it('leaves the cards of other people alone, on the same phone too', async () => {
    await seedPatient();
    const others = {
      card_birthday: { titlePrefill: title({ birthMonthDay: '--05-21' }) },
      card_twin: { titlePrefill: title({ name: '合成患者乙' }) },
      card_phone: { titlePrefill: title({ phoneDigits: '0900000002' }) },
      card_suggests_other: {
        titlePrefill: title({ phoneDigits: '0900000002' }),
        ...suggestion,
        suggestedPatientId: 'patient_ret_other'
      }
    };
    for (const [id, fields] of Object.entries(others)) await card(id, fields);
    // The sync suggests by phone and birthday alone: the twin's card names
    // this patient as the suggestion.
    const twin = { titlePrefill: title({ name: '合成患者乙' }) };
    await card('card_twin_suggested', { ...twin, ...suggestion });
    await repository.archive(baseCommand({ now: ARCHIVE_NOW }));
    await repository.permanentlyDelete(deletion);
    for (const [id, fields] of Object.entries(others))
      expect(await read(id)).toEqual({ ...plain(id), ...fields });
    expect(await read('card_twin_suggested')).toEqual({
      ...plain('card_twin_suggested'),
      ...twin
    });
  });

  it('clears the cards of a record merged into this one', async () => {
    await seedPatient();
    await db
      .collection(PATIENT_COLLECTIONS.patients)
      .doc('patient_ret_old')
      .set({
        patientId: 'patient_ret_old',
        name: '合成患者舊名',
        phoneDigits: '0900000009',
        birthMonthDay: '--05-20',
        archivedAt: ARCHIVE_NOW,
        retiredIntoPatientId: PATIENT_ID
      });
    await card('card_old_title', {
      titlePrefill: title({ name: '合成患者舊名', phoneDigits: '0900000009' })
    });
    await card('card_old_id', {
      ...suggestion,
      suggestedPatientId: 'patient_ret_old'
    });
    await repository.archive(baseCommand({ now: ARCHIVE_NOW }));
    expect(await read('card_old_title')).toEqual(plain('card_old_title'));
    expect(await read('card_old_id')).toEqual(plain('card_old_id'));
  });

  it('clears them for a record retired into the deleted one, on deletion too', async () => {
    await seedPatient();
    await db
      .collection(PATIENT_COLLECTIONS.patients)
      .doc('patient_ret_old')
      .set({
        name: '合成患者舊名',
        phoneDigits: '0900000009',
        birthMonthDay: '--05-20',
        archivedAt: ARCHIVE_NOW,
        retiredIntoPatientId: PATIENT_ID
      });
    await repository.archive(baseCommand({ now: ARCHIVE_NOW }));
    // Came in after the archive.
    await card('card_old_late', {
      titlePrefill: title({ name: '合成患者舊名', phoneDigits: '0900000009' })
    });
    await repository.permanentlyDelete(deletion);
    expect(await read('card_old_late')).toEqual(plain('card_old_late'));
  });

  it('finds a title written 09 for a record written with the country code', async () => {
    await seedPatient();
    await db
      .collection(PATIENT_COLLECTIONS.patients)
      .doc(PATIENT_ID)
      .update({ phoneDigits: '886900000001' });
    await card('card_local_form', { titlePrefill: title() });
    await repository.archive(baseCommand({ now: ARCHIVE_NOW }));
    expect(await read('card_local_form')).toEqual(plain('card_local_form'));
  });

  // The same person may still be a patient under another record. What the title
  // says is theirs, and nobody could put it back.
  describe('with another record of the same person in use', () => {
    const others = () => db.collection(PATIENT_COLLECTIONS.patients);
    const inUse = {
      patientId: 'patient_ret_in_use',
      name: '合成 患者甲',
      phoneDigits: '886900000001',
      birthMonthDay: '--05-20'
    };
    const theirs = {
      titlePrefill: title(),
      ...suggestion,
      suggestedPatientId: 'patient_ret_in_use'
    };
    beforeEach(async () => {
      await others().doc('patient_ret_in_use').set(inUse);
      await db
        .collection(PATIENT_COLLECTIONS.lookupIndex)
        .doc(opaqueLookupIdentity('886900000001', '--05-20'))
        .set({ patientIds: ['patient_ret_in_use'], updatedAt: ARCHIVE_NOW });
      await card('card_in_use', theirs);
      await card('card_points_here', { titlePrefill: title(), ...suggestion });
    });
    const left = async () => {
      expect(await read('card_in_use')).toEqual({
        ...plain('card_in_use'),
        ...theirs
      });
      expect(await read('card_points_here')).toEqual({
        ...plain('card_points_here'),
        titlePrefill: title()
      });
    };

    it('only takes the suggestion away when one of two is archived', async () => {
      await seedPatient();
      await repository.archive(baseCommand({ now: ARCHIVE_NOW }));
      await left();
    });

    it('only takes the suggestion away when a record retired into it is deleted', async () => {
      await seedPatient({ archived: true });
      await others()
        .doc(PATIENT_ID)
        .update({ retiredIntoPatientId: 'patient_ret_in_use' });
      await repository.permanentlyDelete(deletion);
      await left();
    });

    // 合併以後姓名留這次填的，兩筆的寫法常常不一樣；還是同一個人。
    it('also when the two records write the name in another way', async () => {
      await others()
        .doc('patient_ret_in_use')
        .update({ name: '合成患者甲新名' });
      await seedPatient({ archived: true });
      await others()
        .doc(PATIENT_ID)
        .update({ retiredIntoPatientId: 'patient_ret_in_use' });
      await repository.permanentlyDelete(deletion);
      await left();
    });

    it('clears them once that one is archived as well', async () => {
      await others()
        .doc('patient_ret_in_use')
        .update({ archivedAt: ARCHIVE_NOW });
      await seedPatient();
      await repository.archive(baseCommand({ now: ARCHIVE_NOW }));
      expect(await read('card_points_here')).toEqual(plain('card_points_here'));
    });
  });

  // A hold stops deletion, and this is one: the cards wait for the deletion
  // that follows once the hold is lifted.
  it('keeps the cards of a person under a legal hold until they are deleted', async () => {
    await seedPatient({ legalHold: true });
    const held = { titlePrefill: title(), ...suggestion };
    await card('card_held', held);
    await repository.archive(baseCommand({ now: ARCHIVE_NOW }));
    expect(await read('card_held')).toEqual({ ...plain('card_held'), ...held });
    await repository.setLegalHold({
      ...baseCommand(),
      idempotencyKey: 'legal-hold-cards-01',
      hold: false,
      reasonCode: 'other'
    });
    await repository.permanentlyDelete(deletion);
    expect(await read('card_held')).toEqual(plain('card_held'));
  });

  it('counts them in the write limit of a deletion', async () => {
    await seedPatient({ archived: true });
    const batch = db.batch();
    // The patient, the index, the phone's guard, the log and 397 cards.
    for (let index = 0; index < 397; index += 1)
      batch.set(cards().doc(`card_cap_${index}`), {
        ...plain(`card_cap_${index}`),
        ...suggestion
      });
    await batch.commit();
    await expect(repository.permanentlyDelete(deletion)).rejects.toBeInstanceOf(
      ConflictError
    );
    expect(await read('card_cap_0')).toMatchObject(suggestion);
    await cards().doc('card_cap_0').delete();
    await repository.permanentlyDelete(deletion);
    expect(await read('card_cap_1')).toEqual(plain('card_cap_1'));
  });

  it('counts them in the write limit', async () => {
    await seedPatient();
    const batch = db.batch();
    // The patient, the log and 399 cards.
    for (let index = 0; index < 399; index += 1)
      batch.set(cards().doc(`card_cap_${index}`), {
        ...plain(`card_cap_${index}`),
        ...suggestion
      });
    await batch.commit();
    await expect(
      repository.archive(baseCommand({ now: ARCHIVE_NOW }))
    ).rejects.toBeInstanceOf(ConflictError);
    expect(await read('card_cap_0')).toMatchObject(suggestion);
    await cards().doc('card_cap_0').delete();
    await repository.archive(baseCommand({ now: ARCHIVE_NOW }));
    expect(await read('card_cap_1')).toEqual(plain('card_cap_1'));
  });
});

describe('idempotency and transaction bounds', () => {
  const reused = async (
    first: () => Promise<unknown>,
    second: () => Promise<unknown>
  ) => {
    await first();
    const everything = async () =>
      JSON.stringify(
        await Promise.all(
          [PATIENT_COLLECTIONS.patients, RETENTION_COLLECTIONS.log].map(
            async (collection) =>
              (await db.collection(collection).get()).docs.map((item) => [
                item.id,
                item.data()
              ])
          )
        )
      );
    const before = await everything();
    await expect(second()).rejects.toBeInstanceOf(ConflictError);
    expect(await everything()).toBe(before);
  };

  it('refuses a restore sent again for another patient', async () => {
    await seedPatient({ archived: true });
    await db.collection(PATIENT_COLLECTIONS.patients).doc('patient_ret_2').set({
      patientId: 'patient_ret_2',
      phoneDigits: '0900000002',
      birthMonthDay: '--05-21',
      archivedAt: ARCHIVE_NOW,
      restorableUntil: RESTORABLE_UNTIL
    });
    const restore = (patientId: string) => () =>
      repository.restore(baseCommand({ patientId }));
    await reused(restore(PATIENT_ID), restore('patient_ret_2'));
  });

  it('refuses a legal hold sent again with another answer or reason', async () => {
    await seedPatient();
    const hold =
      (value: boolean, reasonCode: 'other' | 'patient_request') => () =>
        repository.setLegalHold({
          ...baseCommand(),
          hold: value,
          reasonCode
        });
    await reused(hold(true, 'other'), hold(false, 'other'));
    await expect(hold(true, 'patient_request')()).rejects.toBeInstanceOf(
      ConflictError
    );
  });

  it('refuses a deletion sent again with another reason', async () => {
    await seedPatient({ archived: true });
    const remove =
      (reasonCode: PermanentlyDeletePatientCommand['reasonCode']) => () =>
        repository.permanentlyDelete({
          ...baseCommand({ now: RESTORABLE_UNTIL }),
          reasonCode
        });
    await reused(remove('patient_request'), remove('duplicate_record'));
  });

  it('keeps the other person findable when one of two on a phone and birthday is deleted', async () => {
    await seedPatient({ archived: true });
    const index = db.collection(PATIENT_COLLECTIONS.lookupIndex).doc(INDEX_ID);
    await index.update({ patientIds: [PATIENT_ID, 'patient_ret_twin'] });
    await repository.permanentlyDelete({
      ...baseCommand({ now: RESTORABLE_UNTIL }),
      reasonCode: 'patient_request'
    });
    expect((await index.get()).data()).toMatchObject({
      patientIds: ['patient_ret_twin']
    });
  });

  it('replays the same request and rejects a reused key with different content', async () => {
    await seedPatient();
    const first = await repository.archive(baseCommand());
    await expect(repository.archive(baseCommand())).resolves.toEqual(first);
    await expect(
      repository.archive(baseCommand({ patientId: 'patient_ret_other' }))
    ).rejects.toBeInstanceOf(ConflictError);
    expect((await db.collection(RETENTION_COLLECTIONS.log).get()).size).toBe(1);
  });

  it('allows only one of two concurrent archive operations', async () => {
    await seedPatient();
    const results = await Promise.allSettled([
      repository.archive(baseCommand({ idempotencyKey: 'archive-key-000001' })),
      repository.archive(baseCommand({ idempotencyKey: 'archive-key-000002' }))
    ]);
    expect(
      results.filter((result) => result.status === 'fulfilled')
    ).toHaveLength(1);
    expect(
      results.filter((result) => result.status === 'rejected')
    ).toHaveLength(1);
  });

  it('rejects a transaction above 400 writes without archiving', async () => {
    await seedPatient();
    const batch = db.batch();
    for (let index = 0; index < 399; index += 1) {
      batch.set(
        db
          .collection(COLLECTIONS.appointments)
          .doc(`appointment_ret_bulk_${index}`),
        {
          patientId: PATIENT_ID,
          status: 'completed',
          startsAt: '2030-10-02T00:00:00.000Z'
        }
      );
    }
    await batch.commit();
    await expect(repository.archive(baseCommand())).rejects.toBeInstanceOf(
      ConflictError
    );
    expect((await db.collection(RETENTION_COLLECTIONS.log).get()).size).toBe(0);
    expect(
      (
        await db.collection(PATIENT_COLLECTIONS.patients).doc(PATIENT_ID).get()
      ).get('archivedAt')
    ).toBeUndefined();
  });
});

// permanentlyDelete counts every write and refuses above MAX_TRANSACTION_WRITES
// = 400 via assertWriteLimit (business-delivery-retention.repository.ts, the
// permanent-delete transaction), with no partial delete. Fixture: patient +
// lookup index + phone booking guard + retention log = 4 fixed writes, plus 2
// per appointment (the delete and its calendar job).
describe('permanent deletion write limit (E6)', () => {
  const command = {
    ...baseCommand(),
    idempotencyKey: 'delete-limit-key-001',
    now: '2030-10-31T00:00:00.000Z',
    reasonCode: 'patient_request' as const
  };

  async function seedAtWriteCount(extraState: boolean): Promise<void> {
    await seedPatient({ archived: true });
    const batch = db.batch();
    for (let index = 0; index < 198; index += 1) {
      batch.set(
        db
          .collection(COLLECTIONS.appointments)
          .doc(`appointment_ret_cap_${index}`),
        { patientId: PATIENT_ID, patientArchived: true, status: 'completed' }
      );
    }
    batch.set(db.collection(COLLECTIONS.phoneBookingGuards).doc('pbg1_cap'), {
      pendingAppointmentIds: ['appointment_ret_cap_0'],
      updatedAt: ARCHIVE_NOW
    });
    if (extraState) {
      batch.set(db.collection(COLLECTIONS.followUpState).doc(PATIENT_ID), {
        patientId: PATIENT_ID,
        required: false
      });
    }
    await batch.commit();
  }

  it('deletes at exactly 400 writes', async () => {
    await seedAtWriteCount(false); // 4 + 2 * 198 = 400
    const result = await repository.permanentlyDelete(command);
    expect(result.layers.appointments).toBe(198);
    expect((await db.collection(COLLECTIONS.appointments).get()).size).toBe(0);
    // Found by appointment id, emptied and gone with the patient (OR-22).
    expect(
      (await db.collection(COLLECTIONS.phoneBookingGuards).get()).empty
    ).toBe(true);
    expect(await retentionJobs()).toHaveLength(198);
  });

  it('refuses at 401 writes and changes nothing', async () => {
    await seedAtWriteCount(true); // 401
    await expect(repository.permanentlyDelete(command)).rejects.toBeInstanceOf(
      ConflictError
    );
    expect((await db.collection(COLLECTIONS.appointments).get()).size).toBe(
      198
    );
    expect(
      (await db.collection(PATIENT_COLLECTIONS.patients).doc(PATIENT_ID).get())
        .exists
    ).toBe(true);
    expect((await db.collection(RETENTION_COLLECTIONS.log).get()).size).toBe(0);
    expect(await retentionJobs()).toHaveLength(0);
  });
});

// OWNER-ANSWERS-2026-12-27: at most 20 rows, newest record first. Newer records
// sort last by name, phone and document id, so any other order fails here.
describe('newest-first patient lists', () => {
  const idOf = (index: number) => `patient_new_${500 - index}`;
  const newest = (count: number, rows = 20) =>
    Array.from({ length: rows }, (_, n) => idOf(count - 1 - n));

  async function seedMany(
    count: number,
    extra: (index: number) => Record<string, unknown> = () => ({})
  ): Promise<void> {
    const batch = db.batch();
    for (let index = 0; index < count; index += 1) {
      batch.set(db.collection(PATIENT_COLLECTIONS.patients).doc(idOf(index)), {
        patientId: idOf(index),
        name: `合成患者${500 - index}`,
        phoneDigits: `0900000${500 - index}`,
        birthMonthDay: '--05-20',
        createdAt: new Date(Date.UTC(2030, 0, 1, 0, index)).toISOString(),
        ...extra(index)
      });
      if (extra(index)['identityReviewRequired'] === true)
        batch.set(
          db.collection(COLLECTIONS.appointments).doc(`review_${idOf(index)}`),
          {
            patientId: idOf(index),
            startsAt: '2030-01-02T04:00:00.000Z',
            status: 'confirmed',
            identityReviewRequired: true
          }
        );
    }
    await batch.commit();
  }
  const dropCreatedAt = (index: number) =>
    db
      .collection(PATIENT_COLLECTIONS.patients)
      .doc(idOf(index))
      .update({ createdAt: FieldValue.delete() });
  const ids = (result: {
    readonly patients: readonly { readonly patientId: string }[];
  }) => result.patients.map((patient) => patient.patientId);
  const search = (query: string) =>
    repository.searchPatients({ query, actorRef: ACTOR_REF, now: NOW });

  it.each(['合成患者', '0900000'])('search %s', async (query) => {
    await seedMany(25);
    await db
      .collection(PATIENT_COLLECTIONS.patients)
      .doc('patient_new_elsewhere')
      .set({
        name: '其他人',
        phoneDigits: '0911111111',
        createdAt: '2030-09-01T00:00:00.000Z'
      });
    const result = await search(query);
    expect(ids(result)).toEqual(newest(25));
    expect(result.hasMore).toBe(true);
  });

  it.each(['合成患者', '0900000'])(
    'search %s still finds a record with no creation time',
    async (query) => {
      await seedMany(20);
      await dropCreatedAt(19);
      const result = await search(query);
      expect(ids(result)).toEqual([...newest(19, 19), idOf(19)]);
      expect(result.hasMore).toBe(false);
    }
  );

  it('identity reviews read past archived records and keep undated ones', async () => {
    await seedMany(130, (index) => ({
      identityReviewRequired: index !== 3,
      ...(index < 6 ? {} : { archivedAt: NOW })
    }));
    await dropCreatedAt(5);
    await expect(repository.identityReviews()).resolves.toMatchObject({
      patients: [4, 2, 1, 0, 5].map((index) => ({ patientId: idOf(index) })),
      hasMore: false
    });
  });

  it('identity reviews say when more than 20 are waiting', async () => {
    await seedMany(21, () => ({ identityReviewRequired: true }));
    const result = await repository.identityReviews();
    expect(ids(result)).toEqual(newest(21));
    expect(result.hasMore).toBe(true);
  });
});

// A03 (SOL-RETENTION): the pending-deletion list is read in bounded pages that
// continue after the last record returned, ordered by (restorableUntil, ID),
// so records with the same time are neither skipped nor repeated.
describe('pending-deletion list paging (A03)', () => {
  async function seedArchived(
    id: string,
    restorableUntil: string,
    extra: Record<string, unknown> = {}
  ): Promise<void> {
    await db
      .collection(PATIENT_COLLECTIONS.patients)
      .doc(id)
      .set({
        patientId: id,
        name: '合成患者甲',
        archivedAt: ARCHIVE_NOW,
        archivedByRef: ACTOR_REF,
        restorableUntil,
        ...extra
      });
  }

  async function pageThrough(limit: number) {
    const pages: string[][] = [];
    let after: { restorableUntil: string; patientId: string } | undefined;
    for (let guard = 0; guard < 10; guard += 1) {
      const page = await repository.pendingDeletion(NOW, {
        limit,
        ...(after === undefined ? {} : { after })
      });
      pages.push(page.patients.map((patient) => patient.patientId));
      if (page.next === undefined) break;
      after = page.next;
    }
    return pages;
  }

  it('pages equal restorableUntil values without omissions or repeats and keeps the hold flag', async () => {
    // Five records share one time; one is later; one is not yet expired and one
    // was never archived, so neither is listed.
    for (const id of ['patient_pd_a', 'patient_pd_b', 'patient_pd_c'])
      await seedArchived(id, '2030-10-10T00:00:00.000Z');
    await seedArchived('patient_pd_d', '2030-10-10T00:00:00.000Z', {
      legalHold: true
    });
    await seedArchived('patient_pd_e', '2030-10-10T00:00:00.000Z');
    await seedArchived('patient_pd_f', '2030-10-15T00:00:00.000Z');
    await seedArchived('patient_pd_future', '2030-12-01T00:00:00.000Z');
    await db
      .collection(PATIENT_COLLECTIONS.patients)
      .doc('patient_pd_active')
      .set({ patientId: 'patient_pd_active', name: '合成患者乙' });

    const pages = await pageThrough(2);

    expect(pages).toEqual([
      ['patient_pd_a', 'patient_pd_b'],
      ['patient_pd_c', 'patient_pd_d'],
      ['patient_pd_e', 'patient_pd_f']
    ]);
    const all = await repository.pendingDeletion(NOW);
    expect(all.next).toBeUndefined();
    expect(
      all.patients.find((patient) => patient.patientId === 'patient_pd_d')
    ).toMatchObject({ legalHold: true });
    expect(
      all.patients.find((patient) => patient.patientId === 'patient_pd_a')
    ).toMatchObject({ legalHold: false });
    expect(JSON.stringify(all)).not.toContain('合成患者');
  });

  it('reports no continuation for exactly one full page, and one for one more record', async () => {
    for (const id of ['patient_pd_a', 'patient_pd_b'])
      await seedArchived(id, '2030-10-10T00:00:00.000Z');

    const exact = await repository.pendingDeletion(NOW, { limit: 2 });
    expect(exact.patients).toHaveLength(2);
    expect(exact.next).toBeUndefined();

    await seedArchived('patient_pd_c', '2030-10-10T00:00:00.000Z');
    const more = await repository.pendingDeletion(NOW, { limit: 2 });
    expect(more.patients).toHaveLength(2);
    expect(more.next).toEqual({
      restorableUntil: '2030-10-10T00:00:00.000Z',
      patientId: 'patient_pd_b'
    });
  });

  it('continues by value after a same-time cursor document no longer exists', async () => {
    const time = '2030-10-10T00:00:00.000Z';
    for (const id of [
      'patient_pd_a',
      'patient_pd_b',
      'patient_pd_c',
      'patient_pd_d'
    ])
      await seedArchived(id, time);
    const first = await repository.pendingDeletion(NOW, { limit: 2 });
    expect(first.patients.map((patient) => patient.patientId)).toEqual([
      'patient_pd_a',
      'patient_pd_b'
    ]);
    // Synthetic fixture deletion simulates the cursor record no longer existing.
    await db
      .collection(PATIENT_COLLECTIONS.patients)
      .doc('patient_pd_b')
      .delete();
    const second = await repository.pendingDeletion(NOW, {
      limit: 2,
      after: first.next!
    });
    expect(second.patients.map((patient) => patient.patientId)).toEqual([
      'patient_pd_c',
      'patient_pd_d'
    ]);
    expect(second.next).toBeUndefined();
  });

  it('fails closed if persisted cursor metadata is not a valid UTC time', async () => {
    await seedArchived('patient_pd_bad', '2030-02-31T00:00:00Z');
    await seedArchived('patient_pd_ok', '2030-10-10T00:00:00.000Z');
    const ref = db
      .collection(PATIENT_COLLECTIONS.patients)
      .doc('patient_pd_bad');
    const before = (await ref.get()).data();
    await expect(
      repository.pendingDeletion(NOW, { limit: 1 })
    ).rejects.toThrow();
    expect((await ref.get()).data()).toEqual(before);
  });

  it('never deletes or changes what it lists', async () => {
    await seedArchived('patient_pd_a', '2030-10-10T00:00:00.000Z');
    const before = (
      await db
        .collection(PATIENT_COLLECTIONS.patients)
        .doc('patient_pd_a')
        .get()
    ).data();

    await repository.pendingDeletion(NOW, { limit: 1 });

    expect(
      (
        await db
          .collection(PATIENT_COLLECTIONS.patients)
          .doc('patient_pd_a')
          .get()
      ).data()
    ).toEqual(before);
  });
});
