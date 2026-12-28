import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  COLLECTIONS,
  FirestoreBookingRepository
} from '../../apps/api/src/firestore/booking.repository.js';
import {
  notesAppointmentIdempotency,
  transitionAppointmentIdempotency
} from '../../apps/api/src/idempotency/appointment-idempotency.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';

requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

type Tag = 'same_day' | 'overseas' | 'long_distance';
interface Note {
  readonly noteTags: readonly Tag[];
  readonly noteText: string;
}

const APPOINTMENT = 'appointment_notes';
const SLOT = 'slot_20300102_1200';
const VISIT_AT = '2030-01-02T04:30:00.000Z';
const EMPTY: Note = { noteTags: [], noteText: '' };
const note = (noteText: string, ...noteTags: Tag[]): Note => ({
  noteTags,
  noteText
});

let app: App;
let db: Firestore;
let repository: FirestoreBookingRepository;

const read = async (collection: string) =>
  Object.fromEntries(
    (await db.collection(collection).get()).docs.map((document) => [
      document.id,
      document.data()
    ])
  );
/** Everything a note save may write. */
const stored = async () => ({
  appointments: await read(COLLECTIONS.appointments),
  audit: await read(COLLECTIONS.auditEvents),
  keys: await read(COLLECTIONS.idempotencyKeys)
});
const savedNote = async () => {
  const data = (await read(COLLECTIONS.appointments))[APPOINTMENT];
  return { noteTags: data?.['noteTags'], noteText: data?.['noteText'] };
};

function save(who: string, key: string, wanted: Note, seenNotes?: Note) {
  const actorId = `actor_${who}`;
  const seen = seenNotes === undefined ? {} : { seenNotes };
  return repository.updateNotes({
    appointmentId: APPOINTMENT,
    ...wanted,
    ...seen,
    requestedAt: '2029-12-30T01:00:00.000Z',
    audit: {
      actorId,
      actorRole: 'test_front_desk',
      correlationId: `corr_${key}`,
      source: 'api',
      reasonCode: null,
      policyVersion: null
    },
    idempotency: notesAppointmentIdempotency({
      key,
      actorId,
      appointmentId: APPOINTMENT,
      ...wanted,
      ...seen
    })
  });
}

const refused = { reason: 'APPOINTMENT_NOTES_CHANGED' };

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    `notes-${Date.now()}`
  );
  db = getFirestore(app);
  repository = new FirestoreBookingRepository(db, {
    syntheticUnpublishedSlots: true
  });
});

afterAll(async () => {
  await deleteApp(app);
});

beforeEach(async () => {
  for (const collection of Object.values(COLLECTIONS)) {
    const documents = await db.collection(collection).listDocuments();
    await Promise.all(documents.map((document) => document.delete()));
  }
  await db
    .collection('patients')
    .doc('patient_notes')
    .set({ patientId: 'patient_notes' });
  await db.collection(COLLECTIONS.slots).doc(SLOT).set({
    kind: 'initial',
    startsAt: '2030-01-02T04:00:00.000Z',
    reservationId: APPOINTMENT
  });
  // As an ordinary booking is stored: no note fields until someone writes one.
  await db.collection(COLLECTIONS.appointments).doc(APPOINTMENT).set({
    slotId: SLOT,
    startsAt: '2030-01-02T04:00:00.000Z',
    patientId: 'patient_notes',
    bookingKind: 'initial',
    status: 'confirmed',
    updatedAt: '2029-12-29T01:00:00.000Z'
  });
  await db
    .collection(COLLECTIONS.patientBookingGuards)
    .doc('patient_notes')
    .set({
      activeAppointmentId: APPOINTMENT,
      status: 'confirmed',
      updatedAt: '2029-12-29T01:00:00.000Z'
    });
});

describe('saving a note someone else changed meanwhile', () => {
  it('refuses the later save, writes nothing and keeps the other note', async () => {
    await save('front_a', 'first', note('帶舊的片子'), EMPTY);
    const seenByA = note('帶舊的片子');

    await save('front_b', 'b_changes', note('要輪椅', 'overseas'), seenByA);
    const before = await stored();

    await expect(
      save('front_a', 'a_saves', note('帶舊的片子，會晚到'), seenByA)
    ).rejects.toMatchObject(refused);

    expect(await stored()).toEqual(before);
    expect(await savedNote()).toEqual({
      noteTags: ['overseas'],
      noteText: '要輪椅'
    });
  });

  it('refuses when the other person cleared the note or changed only a tag', async () => {
    await save('front_a', 'first', note('帶舊的片子', 'same_day'), EMPTY);
    const seen = note('帶舊的片子', 'same_day');
    await save('front_b', 'untag', note('帶舊的片子'), seen);
    await expect(
      save('front_a', 'second', note('會晚到', 'same_day'), seen)
    ).rejects.toMatchObject(refused);

    await save('front_b', 'clear', EMPTY, note('帶舊的片子'));
    await expect(
      save('front_a', 'third', note('會晚到'), note('帶舊的片子'))
    ).rejects.toMatchObject(refused);
    expect(await savedNote()).toEqual(EMPTY);
  });

  it('takes the save once it is made from the current note', async () => {
    await save('front_b', 'b_first', note('要輪椅'), EMPTY);
    await expect(
      save('front_a', 'a_old', note('會晚到'), EMPTY)
    ).rejects.toMatchObject(refused);

    await save('front_a', 'a_again', note('會晚到'), note('要輪椅'));
    expect(await savedNote()).toEqual(note('會晚到'));
  });

  it('lets exactly one of two saves made at the same time through', async () => {
    const results = await Promise.allSettled([
      save('front_a', 'at_once_a', note('甲寫的'), EMPTY),
      save('front_b', 'at_once_b', note('乙寫的'), EMPTY)
    ]);
    const lost = results.filter((result) => result.status === 'rejected');
    expect(lost).toHaveLength(1);
    expect(lost[0]?.reason).toMatchObject(refused);
    const winner = results[0].status === 'fulfilled' ? '甲寫的' : '乙寫的';
    expect(await savedNote()).toEqual(note(winner));
    expect(Object.keys(await read(COLLECTIONS.auditEvents))).toHaveLength(1);
  });
});

describe('what does not refuse a note', () => {
  it('saves after the customer arrived in between', async () => {
    await save('front_a', 'first', note('帶舊的片子'), EMPTY);
    const actorId = 'actor_front_b';
    await repository.transition({
      appointmentId: APPOINTMENT,
      transition: 'arrive',
      requestedAt: VISIT_AT,
      audit: {
        actorId,
        actorRole: 'test_front_desk',
        correlationId: 'corr_arrive',
        source: 'api',
        reasonCode: 'test_operator_action',
        policyVersion: null
      },
      idempotency: transitionAppointmentIdempotency({
        key: 'arrive',
        actorId,
        appointmentId: APPOINTMENT,
        transition: 'arrive'
      })
    });

    await save('front_a', 'after', note('會晚到'), note('帶舊的片子'));

    expect((await read(COLLECTIONS.appointments))[APPOINTMENT]).toMatchObject({
      status: 'arrived',
      noteText: '會晚到'
    });
  });

  it('compares what the list shows: tag order and an unreadable stored tag do not count', async () => {
    await db
      .collection(COLLECTIONS.appointments)
      .doc(APPOINTMENT)
      .update({
        noteTags: ['overseas', 'retired_tag', 'same_day'],
        noteText: ''
      });
    await save(
      'front_a',
      'ordered',
      note('會晚到'),
      note('', 'same_day', 'overseas')
    );
    expect(await savedNote()).toEqual(note('會晚到'));
  });

  it('does not refuse its own note after a lost answer', async () => {
    await save('front_a', 'lost', note('會晚到'), EMPTY);
    // The same request again is replayed; under a new key the words are there.
    await expect(
      save('front_a', 'lost', note('會晚到'), EMPTY)
    ).resolves.toMatchObject({ replayed: true });
    await expect(
      save('front_a', 'new_key', note('會晚到'), EMPTY)
    ).resolves.toMatchObject({ replayed: false });
  });

  it('keeps replacing for a page that does not say what it saw', async () => {
    await save('front_b', 'b_first', note('要輪椅'), EMPTY);
    await save('front_a', 'older_page', note('會晚到'));
    expect(await savedNote()).toEqual(note('會晚到'));
  });
});

describe('a booking that is over', () => {
  it.each(['cancelled', 'no_show'])(
    'takes no note once it is %s, and nothing is written',
    async (status) => {
      await db
        .collection(COLLECTIONS.appointments)
        .doc(APPOINTMENT)
        .update({ status, noteText: '原本的備註', noteTags: [] });
      const before = await stored();
      await expect(
        save('front_a', 'too_late', note('結束後才寫的'))
      ).rejects.toMatchObject({ code: 'TRANSITION_NOT_ALLOWED' });
      expect(await stored()).toEqual(before);
    }
  );
});
