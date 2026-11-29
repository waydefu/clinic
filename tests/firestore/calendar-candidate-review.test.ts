import { createHash } from 'node:crypto';

import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { CalendarPilotApplicationService } from '../../apps/api/src/calendar/calendar-pilot.application-service.js';
import { ClinicCalendarReviewApplicationService } from '../../apps/api/src/calendar/clinic-calendar-review.application-service.js';
import {
  COLLECTIONS as BOOKING_COLLECTIONS,
  FirestoreBookingRepository
} from '../../apps/api/src/firestore/booking.repository.js';
import { FirestoreCalendarPilotRepository } from '../../apps/api/src/firestore/calendar-pilot.repository.js';
import { ConflictError } from '../../apps/api/src/platform/errors/api-error.js';
import { FirestoreClinicCalendarCandidateStore } from '../../apps/api/src/firestore/clinic-calendar-review.repository.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';

requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

const NOW = '2026-09-24T03:00:00.000Z';
const SOURCE_ID = 'calendar_source_synthetic';
const CANDIDATE_ID = 'candidate_update_001';
const MIRROR_ID = 'mirror_update_001';
const APPOINTMENT_ID = 'appointment_001';
const COLLECTIONS = [
  'calendar_pilot_configuration',
  'calendar_pilot_candidates',
  'calendar_pilot_mirrors',
  'calendar_pilot_appointments',
  'calendar_pilot_idempotency',
  'calendar_pilot_audit_events',
  'calendar_pilot_outbox'
] as const;

let app: App;
let db: Firestore;

async function wipe(): Promise<void> {
  for (const collection of COLLECTIONS) {
    const documents = await db.collection(collection).listDocuments();
    await Promise.all(documents.map((document) => document.delete()));
  }
}

async function seedUpdateCandidate(): Promise<void> {
  await db.collection('calendar_pilot_configuration').doc('active').set({
    activeSourceId: SOURCE_ID,
    version: 1,
    expiresAt: '2026-12-31T04:51:37Z',
    health: 'healthy',
    lastSuccessfulSyncAt: NOW,
    nextScheduledSyncAt: '2026-09-24T03:05:00.000Z',
    inboundEnabled: true,
    outboundEnabled: true
  });
  await db.collection('calendar_pilot_appointments').doc(APPOINTMENT_ID).set({
    appointmentId: APPOINTMENT_ID,
    patientCode: 'A17',
    bookingKind: 'initial',
    serviceId: 'service_snoring',
    startsAt: '2030-01-02T04:00:00.000Z',
    endsAt: '2030-01-02T04:30:00.000Z',
    status: 'confirmed',
    version: 1
  });
  await db
    .collection('calendar_pilot_mirrors')
    .doc(MIRROR_ID)
    .set({
      sourceId: SOURCE_ID,
      externalEventId: 'linked_external_event_77',
      etag: '"etag-001"',
      linkId: APPOINTMENT_ID,
      parsed: {
        ok: true,
        kind: 'appointment',
        patientCode: 'A17',
        bookingKind: 'initial',
        serviceId: 'service_snoring',
        displayLabel: 'A17，初診，止鼾',
        startsAt: '2030-01-02T04:30:00.000Z',
        endsAt: '2030-01-02T05:00:00.000Z'
      }
    });
  await db
    .collection('calendar_pilot_candidates')
    .doc(CANDIDATE_ID)
    .set({
      candidateId: CANDIDATE_ID,
      kind: 'update_appointment',
      status: 'pending',
      displayLabel: 'A17，初診，止鼾',
      startsAt: '2030-01-02T04:30:00.000Z',
      endsAt: '2030-01-02T05:00:00.000Z',
      sourceId: SOURCE_ID,
      sourceVersion: 1,
      expectedVersion: 1,
      validationErrors: [],
      createdAt: NOW,
      before: {
        kind: 'appointment',
        displayLabel: 'A17，初診，止鼾',
        startsAt: '2030-01-02T04:00:00.000Z',
        endsAt: '2030-01-02T04:30:00.000Z'
      },
      mirrorId: MIRROR_ID,
      expectedEtag: '"etag-001"',
      parsed: {
        ok: true,
        kind: 'appointment',
        patientCode: 'A17',
        bookingKind: 'initial',
        serviceId: 'service_snoring',
        displayLabel: 'A17，初診，止鼾',
        startsAt: '2030-01-02T04:30:00.000Z',
        endsAt: '2030-01-02T05:00:00.000Z'
      },
      localRecordId: APPOINTMENT_ID
    });
}

function reviewCommand(overrides: Record<string, unknown> = {}) {
  return {
    candidateId: CANDIDATE_ID,
    action: 'reject' as const,
    expectedVersion: 1,
    idempotencyKey: 'candidate_reject_update_0001',
    actorId: 'manager_001',
    actorRole: 'manager' as const,
    occurredAt: NOW,
    ...overrides
  };
}

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    'candidate-review'
  );
  db = getFirestore(app);
});

beforeEach(async () => {
  await wipe();
  await seedUpdateCandidate();
});

afterAll(async () => {
  await wipe();
  await deleteApp(app);
});

describe('Calendar candidate rejection transaction', () => {
  it('rejects an update and queues an ETag guarded restore for the linked appointment', async () => {
    const repository = new FirestoreCalendarPilotRepository(db);
    const appointmentRef = db
      .collection('calendar_pilot_appointments')
      .doc(APPOINTMENT_ID);
    const appointmentBefore = (await appointmentRef.get()).data();
    const response = await repository.reviewCandidate(reviewCommand());

    expect(response.candidate).toMatchObject({
      candidateId: CANDIDATE_ID,
      kind: 'update_appointment',
      status: 'rejected',
      expectedVersion: 2
    });
    const outbox = await db.collection('calendar_pilot_outbox').get();
    expect(outbox.size).toBe(1);
    expect(outbox.docs[0]?.data()).toMatchObject({
      kind: 'calendar_projection_restore',
      writeMode: 'update_existing',
      restoreSource: 'confirmed_appointment',
      localRecordId: APPOINTMENT_ID,
      mirrorId: MIRROR_ID,
      expectedEtag: '"etag-001"',
      generation: 1,
      status: 'pending'
    });
    const audits = await db.collection('calendar_pilot_audit_events').get();
    expect(audits.size).toBe(1);
    expect(audits.docs[0]?.data()).toMatchObject({
      action: 'calendar_candidate_reject',
      actorId: 'manager_001',
      candidateId: CANDIDATE_ID
    });
    expect((await appointmentRef.get()).data()).toEqual(appointmentBefore);
  });

  it('restores the linked patient when the rejected edit names another patient', async () => {
    await db.collection('calendar_pilot_mirrors').doc(MIRROR_ID).update({
      'parsed.patientCode': 'A18',
      'parsed.displayLabel': 'A18，初診，止鼾'
    });
    await db.collection('calendar_pilot_candidates').doc(CANDIDATE_ID).update({
      'parsed.patientCode': 'A18',
      'parsed.displayLabel': 'A18，初診，止鼾',
      displayLabel: 'A18，初診，止鼾'
    });
    const repository = new FirestoreCalendarPilotRepository(db);
    const response = await repository.reviewCandidate(reviewCommand());
    expect(response.candidate.status).toBe('rejected');
    expect(
      (
        await db
          .collection('calendar_pilot_appointments')
          .doc(APPOINTMENT_ID)
          .get()
      ).data()
    ).toMatchObject({ patientCode: 'A17', status: 'confirmed', version: 1 });
    const outbox = await db.collection('calendar_pilot_outbox').get();
    expect(outbox.size).toBe(1);
    expect(outbox.docs[0]?.data()).toMatchObject({
      kind: 'calendar_projection_restore',
      restoreSource: 'confirmed_appointment',
      localRecordId: APPOINTMENT_ID,
      mirrorId: MIRROR_ID,
      expectedEtag: '"etag-001"'
    });
    const audits = await db.collection('calendar_pilot_audit_events').get();
    expect(audits.size).toBe(1);
    expect(audits.docs[0]?.data()).toMatchObject({
      action: 'calendar_candidate_reject'
    });
  });

  it('rejects stale or already decided update candidates without writes', async () => {
    const repository = new FirestoreCalendarPilotRepository(db);
    const beforeStale = await candidateDecisionSnapshot();
    await expect(
      repository.reviewCandidate(reviewCommand({ expectedVersion: 0 }))
    ).rejects.toBeInstanceOf(ConflictError);
    expect(await candidateDecisionSnapshot()).toEqual(beforeStale);

    await repository.reviewCandidate(reviewCommand());
    const beforeSecondDecision = await candidateDecisionSnapshot();
    await expect(
      repository.reviewCandidate(
        reviewCommand({
          expectedVersion: 2,
          idempotencyKey: 'candidate_reject_second_decision'
        })
      )
    ).rejects.toBeInstanceOf(ConflictError);
    expect(await candidateDecisionSnapshot()).toEqual(beforeSecondDecision);
  });

  it('replays the same request before stale candidate checks without duplicate writes', async () => {
    const repository = new FirestoreCalendarPilotRepository(db);
    const first = await repository.reviewCandidate(reviewCommand());
    const replay = await repository.reviewCandidate(
      reviewCommand({ occurredAt: '2026-09-24T03:01:00.000Z' })
    );

    expect(replay).toEqual(first);
    expect((await db.collection('calendar_pilot_outbox').get()).size).toBe(1);
    expect(
      (await db.collection('calendar_pilot_audit_events').get()).size
    ).toBe(1);
  });

  it('replays a reject through the clinic review wiring instead of answering 409', async () => {
    await db
      .collection(BOOKING_COLLECTIONS.appointments)
      .doc(APPOINTMENT_ID)
      .delete();
    const clock = { nowUtc: () => NOW };
    const service = new CalendarPilotApplicationService(
      new FirestoreCalendarPilotRepository(db),
      clock,
      new ClinicCalendarReviewApplicationService(
        new FirestoreClinicCalendarCandidateStore(
          db,
          new FirestoreBookingRepository(db)
        ),
        clock.nowUtc,
        () => undefined
      )
    );
    const request = {
      idempotencyKey: 'candidate_reject_update_0001',
      expectedVersion: 1
    };
    const manager = { actorId: 'manager_001', actorRole: 'manager' as const };

    const first = await service.reviewCandidate(
      CANDIDATE_ID,
      'reject',
      request,
      manager
    );
    const replay = await service.reviewCandidate(
      CANDIDATE_ID,
      'reject',
      request,
      manager
    );

    expect(first.candidate).toMatchObject({
      status: 'rejected',
      expectedVersion: 2
    });
    expect(replay).toEqual(first);
    expect((await db.collection('calendar_pilot_outbox').get()).size).toBe(1);
    expect(
      (await db.collection('calendar_pilot_audit_events').get()).size
    ).toBe(1);
  });

  it('accepts exact retries of legacy idempotency records and rejects a changed request', async () => {
    const repository = new FirestoreCalendarPilotRepository(db);
    const first = await repository.reviewCandidate(reviewCommand());
    const legacyFingerprint = createHash('sha256')
      .update(JSON.stringify({ candidateId: CANDIDATE_ID, action: 'reject' }))
      .digest('hex');
    const idempotencyId = createHash('sha256')
      .update('manager_001:candidate_reject_update_0001')
      .digest('hex')
      .slice(0, 40);
    await db
      .collection('calendar_pilot_idempotency')
      .doc(idempotencyId)
      .update({ fingerprint: legacyFingerprint });

    await expect(repository.reviewCandidate(reviewCommand())).resolves.toEqual(
      first
    );
    await expect(
      repository.reviewCandidate(reviewCommand({ expectedVersion: 2 }))
    ).rejects.toThrow();
    expect((await db.collection('calendar_pilot_outbox').get()).size).toBe(1);
    expect(
      (await db.collection('calendar_pilot_audit_events').get()).size
    ).toBe(1);
  });

  it.each([
    'missing appointment',
    'cancelled appointment',
    'mismatched mirror link',
    'stale mirror ETag'
  ])('fails closed for %s without partial writes', async (scenario) => {
    if (scenario === 'missing appointment')
      await db
        .collection('calendar_pilot_appointments')
        .doc(APPOINTMENT_ID)
        .delete();
    if (scenario === 'cancelled appointment')
      await db
        .collection('calendar_pilot_appointments')
        .doc(APPOINTMENT_ID)
        .update({ status: 'cancelled' });
    if (scenario === 'mismatched mirror link')
      await db
        .collection('calendar_pilot_mirrors')
        .doc(MIRROR_ID)
        .update({ linkId: 'another_appointment' });
    if (scenario === 'stale mirror ETag')
      await db
        .collection('calendar_pilot_mirrors')
        .doc(MIRROR_ID)
        .update({ etag: '"etag-002"' });

    const repository = new FirestoreCalendarPilotRepository(db);
    await expect(repository.reviewCandidate(reviewCommand())).rejects.toThrow();
    expect(
      (
        await db.collection('calendar_pilot_candidates').doc(CANDIDATE_ID).get()
      ).data()?.['status']
    ).toBe('pending');
    expect((await db.collection('calendar_pilot_outbox').get()).empty).toBe(
      true
    );
    expect(
      (await db.collection('calendar_pilot_audit_events').get()).empty
    ).toBe(true);
  });

  it('does not queue a restore when rejecting an unmatched event', async () => {
    await db
      .collection('calendar_pilot_candidates')
      .doc(CANDIDATE_ID)
      .set({
        candidateId: CANDIDATE_ID,
        kind: 'unmatched',
        status: 'unmatched',
        displayLabel: '未對應事件',
        startsAt: null,
        endsAt: null,
        sourceId: SOURCE_ID,
        sourceVersion: 1,
        expectedVersion: 1,
        validationErrors: ['title_format_invalid'],
        createdAt: NOW,
        before: null,
        mirrorId: MIRROR_ID,
        expectedEtag: '"etag-001"',
        parsed: { ok: false, errors: ['title_format_invalid'] }
      });

    const repository = new FirestoreCalendarPilotRepository(db);
    const response = await repository.reviewCandidate(reviewCommand());
    expect(response.candidate.status).toBe('rejected');
    expect((await db.collection('calendar_pilot_outbox').get()).empty).toBe(
      true
    );
  });
});

const UNMATCHED_ID = 'candidate_unmatched_terminal_guard';
async function seedUnmatchedTerminalFixture(
  status = 'unmatched',
  expectedVersion = 1
) {
  await db
    .collection('calendar_pilot_mirrors')
    .doc('mirror_unmatched_terminal_guard')
    .create({
      sourceId: SOURCE_ID,
      externalEventId: 'manual_unmatched_terminal_guard',
      etag: '"unmatched-etag"',
      parsed: { ok: false, errors: ['title_format_invalid'] },
      localDirty: false,
      sourceVersion: 1
    });
  await db
    .collection('calendar_pilot_candidates')
    .doc(UNMATCHED_ID)
    .create({
      candidateId: UNMATCHED_ID,
      kind: 'unmatched',
      status,
      displayLabel: '未對應事件',
      startsAt: null,
      endsAt: null,
      sourceId: SOURCE_ID,
      sourceVersion: 1,
      expectedVersion,
      validationErrors: ['title_format_invalid'],
      createdAt: NOW,
      before: null,
      mirrorId: 'mirror_unmatched_terminal_guard',
      expectedEtag: '"unmatched-etag"',
      parsed: { ok: false, errors: ['title_format_invalid'] },
      appointmentId: null
    });
}
async function candidateDecisionSnapshot() {
  return Promise.all(
    COLLECTIONS.map(async (collection) => ({
      collection,
      documents: (await db.collection(collection).get()).docs
        .map((document) => ({ id: document.id, data: document.data() }))
        .sort((a, b) => a.id.localeCompare(b.id))
    }))
  );
}

describe('terminal unmatched candidate decision guard', () => {
  it('rejects unknown diagnostics without changing any collection', async () => {
    await seedUnmatchedTerminalFixture();
    await db
      .collection('calendar_pilot_candidates')
      .doc(UNMATCHED_ID)
      .update({
        validationErrors: ['unmatched_event'],
        parsed: { ok: false, errors: ['unmatched_event'] }
      });
    const before = await candidateDecisionSnapshot();
    const repository = new FirestoreCalendarPilotRepository(db);
    await expect(
      repository.reviewCandidate(reviewCommand({ candidateId: UNMATCHED_ID }))
    ).rejects.toThrow('Unreadable CAL-PILOT record.');
    expect(await candidateDecisionSnapshot()).toEqual(before);
  });

  it('keeps exact rejection replay but refuses a new decision at the terminal candidate fresh version without writing', async () => {
    await seedUnmatchedTerminalFixture();
    const repository = new FirestoreCalendarPilotRepository(db);
    const command = reviewCommand({
      candidateId: UNMATCHED_ID,
      idempotencyKey: 'unmatched_first_decision'
    });
    const first = await repository.reviewCandidate(command);
    expect(first.candidate).toMatchObject({
      status: 'rejected',
      expectedVersion: 2
    });
    const audits = (await db.collection('calendar_pilot_audit_events').get())
      .docs;
    expect(audits).toHaveLength(1);
    expect(audits[0]?.data()).toMatchObject({
      action: 'calendar_candidate_reject',
      candidateId: UNMATCHED_ID
    });
    const before = await candidateDecisionSnapshot();
    await expect(
      repository.reviewCandidate({
        ...command,
        occurredAt: '2026-09-24T03:01:00.000Z'
      })
    ).resolves.toEqual(first);
    expect(await candidateDecisionSnapshot()).toEqual(before);
    await expect(
      repository.reviewCandidate({
        ...command,
        idempotencyKey: 'unmatched_stale_decision'
      })
    ).rejects.toBeInstanceOf(ConflictError);
    expect(await candidateDecisionSnapshot()).toEqual(before);
    await expect(
      repository.reviewCandidate({
        ...command,
        idempotencyKey: 'unmatched_second_decision',
        expectedVersion: 2
      })
    ).rejects.toBeInstanceOf(ConflictError);
    expect(await candidateDecisionSnapshot()).toEqual(before);
  });
  it.each(['accepted', 'superseded'])(
    'denies a new unmatched-kind decision on terminal persisted status %s',
    async (status) => {
      await seedUnmatchedTerminalFixture(status, 2);
      const repository = new FirestoreCalendarPilotRepository(db);
      const before = await candidateDecisionSnapshot();
      await expect(
        repository.reviewCandidate(
          reviewCommand({
            candidateId: UNMATCHED_ID,
            expectedVersion: 2,
            idempotencyKey: 'unmatched_terminal_fresh_key'
          })
        )
      ).rejects.toBeInstanceOf(ConflictError);
      expect(await candidateDecisionSnapshot()).toEqual(before);
    }
  );
});
