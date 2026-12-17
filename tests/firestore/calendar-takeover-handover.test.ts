import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  COLLECTIONS,
  FirestoreBookingRepository
} from '../../apps/api/src/firestore/booking.repository.js';
import { createAppointmentIdempotency } from '../../apps/api/src/idempotency/appointment-idempotency.js';
import {
  FirestorePatientDirectory,
  PATIENT_COLLECTIONS
} from '../../apps/api/src/patients/patient-directory.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';
import { takeoverClaimId } from '../../packages/domain/src/calendar-takeover.node.js';

requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

// HANDMADE-TITLE-2026-12-14, OWNER-S1S4 O10-O12: staff approve a hand-made
// Calendar event by booking its slot. Link, claim, candidate and appointment
// commit together or not at all.
const NOW = '2029-12-15T09:00:00.000Z';
const SLOT = 'slot_20300102_1200';
const SLOT_STARTS_AT = '2030-01-02T04:00:00.000Z';
const SLOT_ENDS_AT = '2030-01-02T04:30:00.000Z';
const SOURCE_ID = 'calendar_source_synthetic';
const EVENT_ID = 'handmadeevent01';
const CANDIDATE_ID = 'candidate_handmade_001';
const MIRROR_ID = 'mirror_handmade_001';
const CLAIM_ID = takeoverClaimId(SOURCE_ID, EVENT_ID);
const LINKS = 'calendar_event_takeovers';
const CLAIMS = 'calendar_event_takeover_events';
const CALENDAR = [
  'calendar_pilot_configuration',
  'calendar_pilot_candidates',
  'calendar_pilot_mirrors',
  'calendar_pilot_audit_events',
  LINKS,
  CLAIMS
] as const;

function person(index: number) {
  return {
    name: `合成患者${index === 1 ? '丙' : '丁'}`,
    phone: `0900-000 80${index}`,
    birthDate: '--04-04',
    nationality: 'domestic' as const,
    privacyConsent: true as const
  };
}

let app: App;
let db: Firestore;
let bookings: FirestoreBookingRepository;
let keyNumber = 0;

async function seedEvent(
  candidate: Record<string, unknown> = {},
  mirror: Record<string, unknown> = {}
): Promise<void> {
  await db.collection('calendar_pilot_configuration').doc('active').set({
    activeSourceId: SOURCE_ID,
    version: 1,
    expiresAt: '2030-12-31T04:51:37Z',
    health: 'healthy',
    inboundEnabled: true,
    outboundEnabled: true
  });
  await db
    .collection('calendar_pilot_mirrors')
    .doc(MIRROR_ID)
    .set({
      mirrorId: MIRROR_ID,
      sourceId: SOURCE_ID,
      externalEventId: EVENT_ID,
      etag: '"etag-001"',
      externalStatus: 'confirmed',
      sourceVersion: 1,
      parsed: { ok: false, errors: ['title_format_invalid'] },
      localDirty: false,
      updatedAt: NOW,
      ...mirror
    });
  await db
    .collection('calendar_pilot_candidates')
    .doc(CANDIDATE_ID)
    .set({
      candidateId: CANDIDATE_ID,
      kind: 'unmatched',
      status: 'unmatched',
      displayLabel: '未對應事件',
      startsAt: SLOT_STARTS_AT,
      endsAt: SLOT_ENDS_AT,
      sourceId: SOURCE_ID,
      sourceVersion: 1,
      expectedVersion: 0,
      validationErrors: [],
      createdAt: NOW,
      before: null,
      mirrorId: MIRROR_ID,
      expectedEtag: '"etag-001"',
      parsed: { ok: false, errors: ['title_format_invalid'] },
      titlePrefill: {
        bookingKind: 'initial',
        name: '合成患者丙',
        phoneDigits: '0900000801',
        birthMonthDay: '--04-04'
      },
      ...candidate
    });
}

async function book(index: number, appointmentId: string, takeover = true) {
  const intake = person(index);
  const patientId = `patient_handmade_${index}`;
  const prepared = await new FirestorePatientDirectory(db).prepareIntake(
    intake,
    NOW,
    () => patientId
  );
  return bookings.reserve(
    {
      appointmentId,
      slotId: SLOT,
      patientId: prepared.patientId,
      bookingKind: 'initial',
      itemId: 'service_snoring',
      audit: {
        actorId: 'actor_front_desk',
        actorRole: 'front_desk',
        correlationId: `corr_handmade_${index}`,
        source: 'api',
        reasonCode: null,
        policyVersion: null
      },
      requestedAt: NOW,
      idempotency: createAppointmentIdempotency({
        key: `handmade_key_${String((keyNumber += 1)).padStart(4, '0')}`,
        actorId: 'actor_front_desk',
        patientId: prepared.patientId,
        slotId: SLOT,
        bookingKind: 'initial',
        itemId: 'service_snoring',
        ...(takeover ? { calendarCandidateId: CANDIDATE_ID } : {})
      })
    },
    prepared,
    takeover ? { calendarCandidateId: CANDIDATE_ID } : {}
  );
}

async function wipe(): Promise<void> {
  for (const collection of [
    ...Object.values(COLLECTIONS),
    ...Object.values(PATIENT_COLLECTIONS),
    ...CALENDAR
  ]) {
    const documents = await db.collection(collection).listDocuments();
    await Promise.all(documents.map((document) => document.delete()));
  }
}

const candidate = async () =>
  (
    await db.collection('calendar_pilot_candidates').doc(CANDIDATE_ID).get()
  ).data();
const count = async (collection: string) =>
  (await db.collection(collection).get()).size;

async function expectNothingWritten(): Promise<void> {
  expect(await count(LINKS)).toBe(0);
  expect(await count(CLAIMS)).toBe(0);
  expect(await count('calendar_pilot_audit_events')).toBe(0);
  expect(await count(COLLECTIONS.appointments)).toBe(0);
  expect(await count(COLLECTIONS.outboxJobs)).toBe(0);
  expect(await candidate()).toMatchObject({
    status: 'unmatched',
    expectedVersion: 0
  });
  expect(await candidate()).not.toHaveProperty('localRecordId');
}

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    `calendar-takeover-${Date.now()}`
  );
  db = getFirestore(app);
  bookings = new FirestoreBookingRepository(db, {
    syntheticUnpublishedSlots: true
  });
});
beforeEach(async () => {
  await wipe();
  await db
    .collection(COLLECTIONS.slots)
    .doc(SLOT)
    .set({ kind: 'initial', startsAt: SLOT_STARTS_AT });
  await seedEvent();
});
afterAll(async () => {
  await wipe();
  await deleteApp(app);
});

describe('taking over a hand-made Calendar event with a booking', () => {
  it('commits the booking, its job, the link, the claim, the candidate and the audit together', async () => {
    await book(1, 'appointment_handmade');
    expect(
      (
        await db
          .collection(COLLECTIONS.appointments)
          .doc('appointment_handmade')
          .get()
      ).exists
    ).toBe(true);
    expect(await count(COLLECTIONS.outboxJobs)).toBe(1);
    expect(
      (await db.collection(LINKS).doc('appointment_handmade').get()).data()
    ).toMatchObject({
      appointmentId: 'appointment_handmade',
      candidateId: CANDIDATE_ID,
      sourceId: SOURCE_ID,
      externalEventId: EVENT_ID,
      etagAtLink: '"etag-001"',
      state: 'pending'
    });
    expect(
      (await db.collection(CLAIMS).doc(CLAIM_ID).get()).data()
    ).toMatchObject({
      appointmentId: 'appointment_handmade',
      externalEventId: EVENT_ID
    });
    expect(await candidate()).toMatchObject({
      status: 'accepted',
      expectedVersion: 1,
      localRecordId: 'appointment_handmade'
    });
    expect(await candidate()).not.toHaveProperty('titlePrefill');
    const audits = await db.collection('calendar_pilot_audit_events').get();
    expect(audits.size).toBe(1);
    expect(audits.docs[0]?.data()).toMatchObject({
      action: 'calendar_candidate_accepted',
      candidateId: CANDIDATE_ID,
      appointmentId: 'appointment_handmade'
    });
  });

  it('a slot that is already taken leaves the candidate untouched and no link behind', async () => {
    await book(2, 'appointment_first', false);
    await expect(book(1, 'appointment_second')).rejects.toMatchObject({
      code: 'SLOT_UNAVAILABLE'
    });
    expect(await count(LINKS)).toBe(0);
    expect(await count(CLAIMS)).toBe(0);
    expect(await candidate()).toMatchObject({
      status: 'unmatched',
      expectedVersion: 0
    });
    expect(await count(COLLECTIONS.appointments)).toBe(1);
  });

  it('an event that is not the slot exactly is refused and nothing is written', async () => {
    await seedEvent({ endsAt: '2030-01-02T05:00:00.000Z' });
    await expect(book(1, 'appointment_handmade')).rejects.toMatchObject({
      reason: 'CALENDAR_TAKEOVER_TIME_DIFFERS'
    });
    await expectNothingWritten();
  });

  it('an event edited since the candidate is refused and nothing is written', async () => {
    await seedEvent({}, { etag: '"etag-002"' });
    await expect(book(1, 'appointment_handmade')).rejects.toMatchObject({
      reason: 'CALENDAR_TAKEOVER_EVENT_CHANGED'
    });
    await expectNothingWritten();
  });

  it('an event already tied to a booking or a closed time is refused', async () => {
    await seedEvent({}, { linkId: 'appointment_other' });
    await expect(book(1, 'appointment_handmade')).rejects.toMatchObject({
      reason: 'CALENDAR_TAKEOVER_EVENT_IN_USE'
    });
    await expectNothingWritten();
  });

  it('an expired Calendar window takes no takeover', async () => {
    await db
      .collection('calendar_pilot_configuration')
      .doc('active')
      .update({ expiresAt: '2029-12-01T00:00:00Z' });
    await expect(book(1, 'appointment_handmade')).rejects.toBeDefined();
    await expectNothingWritten();
  });

  it('two bookings racing for one event: exactly one takes it', async () => {
    const results = await Promise.allSettled([
      book(1, 'appointment_race_1'),
      book(2, 'appointment_race_2')
    ]);
    expect(
      results.filter((result) => result.status === 'fulfilled')
    ).toHaveLength(1);
    expect(await count(LINKS)).toBe(1);
    expect(await count(CLAIMS)).toBe(1);
    expect(await count(COLLECTIONS.appointments)).toBe(1);
    expect(await candidate()).toMatchObject({
      status: 'accepted',
      expectedVersion: 1
    });
  });

  it('a booking without a candidate id writes nothing of the takeover', async () => {
    await book(1, 'appointment_plain', false);
    expect(await count(LINKS)).toBe(0);
    expect(await count(CLAIMS)).toBe(0);
    expect(await candidate()).toMatchObject({ status: 'unmatched' });
  });
});
