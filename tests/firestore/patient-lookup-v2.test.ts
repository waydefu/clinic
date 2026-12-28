import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import {
  getFirestore,
  Timestamp,
  type Firestore
} from 'firebase-admin/firestore';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  FirestorePatientDirectory,
  PATIENT_COLLECTIONS,
  opaqueLookupIdentity
} from '../../apps/api/src/patients/patient-directory.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';

requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

const NOW = '2026-09-28T04:00:00.000Z';

let app: App;
let db: Firestore;
let sequence = 0;
const nextId = (prefix: string) => () => {
  sequence += 1;
  return `${prefix}_${sequence}`;
};

const intake = (phone: string, name: string) => ({
  name,
  phone,
  birthDate: '--02-29',
  nationality: 'domestic' as const,
  privacyConsent: true as const
});

async function indexIds(phone: string): Promise<string[]> {
  const snapshot = await db
    .collection(PATIENT_COLLECTIONS.lookupIndex)
    .doc(opaqueLookupIdentity(phone, '--02-29'))
    .get();
  const value: unknown = snapshot.data()?.['patientIds'];
  return Array.isArray(value) ? (value as string[]) : [];
}

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    'patient-lookup-v2'
  );
  db = getFirestore(app);
});

afterAll(async () => {
  await deleteApp(app);
});

describe('patient lookup v2 on the Firestore emulator', () => {
  it('admits stored return-session UTC before releasing an identity', async () => {
    const directory = new FirestorePatientDirectory(db);
    const patientId = 'synthetic_return_session_utc';
    const patient = db.collection(PATIENT_COLLECTIONS.patients).doc(patientId);
    const session = db
      .collection(PATIENT_COLLECTIONS.returnSessions)
      .doc('rs_synthetic_return_session_utc');
    await patient.set({ patientId });
    for (const [expiresAt, nowUtc, active] of [
      ['2028-02-29T00:00:00.500Z', '2028-02-29T00:00:00Z', true],
      ['2028-02-29T00:00:00Z', '2028-02-29T00:00:00.001Z', false],
      ['2028-02-29T00:00:00Z', '2028-02-29T00:00:00.000Z', false],
      ['2028-02-29T00:00:00.100Z', '2028-02-29T00:00:00.100000000Z', false],
      ['2028-02-29T00:00:00.100000000Z', '2028-02-29T00:00:00.100Z', false],
      ['Jan 1 2030 GMT', '2028-02-29T00:00:00Z', false],
      ['2030-02-30T00:00:00Z', '2028-02-29T00:00:00Z', false],
      [
        '2028-02-29T00:00:00.100000001Z',
        '2028-02-29T00:00:00.100000000Z',
        true
      ],
      [
        '2028-02-29T00:00:00.100000000Z',
        '2028-02-29T00:00:00.100000001Z',
        false
      ],
      [
        '2028-02-29T00:00:00.1000000010Z',
        '2028-02-29T00:00:00.100000001Z',
        false
      ]
    ] as const) {
      await session.set({ schemaVersion: 1, patientId, expiresAt });
      expect(await directory.readReturnSession(session.id, nowUtc)).toBe(
        active ? patientId : undefined
      );
      expect((await session.get()).data()?.['expiresAt']).toBe(expiresAt);
    }
    await patient.update({ archivedAt: NOW });
    await session.set({
      schemaVersion: 1,
      patientId,
      expiresAt: '2028-02-29T00:00:00.500Z'
    });
    expect(
      await directory.readReturnSession(session.id, '2028-02-29T00:00:00Z')
    ).toBeUndefined();
    await patient.delete();
    expect(
      await directory.readReturnSession(session.id, '2028-02-29T00:00:00Z')
    ).toBeUndefined();
    await session.delete();
  });

  it('source owner fence denies lookup without allocating or writing a session', async () => {
    const directory = new FirestorePatientDirectory(db);
    const patientId = 'synthetic_source_owner_patient';
    const phone = '0900000199';
    const index = db
      .collection(PATIENT_COLLECTIONS.lookupIndex)
      .doc(opaqueLookupIdentity(phone, '--02-29'));
    const patient = db.collection(PATIENT_COLLECTIONS.patients).doc(patientId);
    const state = db
      .collection(PATIENT_COLLECTIONS.followUpState)
      .doc(patientId);
    const source = db
      .collection('appointments')
      .doc('synthetic_other_patient_source');
    await patient.set({ patientId });
    await index.set({ patientIds: [patientId] });
    await source.set({
      patientId: 'another_synthetic_patient',
      status: 'completed',
      bookingKind: 'initial'
    });
    await state.set({ required: true, sourceAppointmentId: source.id });
    const sessionsBefore = (
      await db.collection(PATIENT_COLLECTIONS.returnSessions).get()
    ).size;
    let allocations = 0;
    const allocate = () => {
      allocations += 1;
      return 'synthetic_source_owner_session';
    };
    try {
      await expect(
        directory.readFollowUpState(patientId)
      ).resolves.toBeUndefined();
      await expect(
        directory.lookupReturn(phone, '--02-29', NOW, allocate)
      ).resolves.toBeUndefined();
      expect(allocations).toBe(0);
      expect(
        (await db.collection(PATIENT_COLLECTIONS.returnSessions).get()).size
      ).toBe(sessionsBefore);
      await source.update({ patientId });
      await expect(
        directory.lookupReturn(phone, '--02-29', NOW, allocate)
      ).resolves.toMatchObject({ outcome: 'schedule', patientId });
    } finally {
      await Promise.all([
        patient.delete(),
        index.delete(),
        state.delete(),
        source.delete(),
        db
          .collection(PATIENT_COLLECTIONS.returnSessions)
          .doc('rs_synthetic_source_owner_session')
          .delete()
      ]);
    }
  });

  it('lets concurrent creates for the same person converge on one patient', async () => {
    const directory = new FirestorePatientDirectory(db);
    const phone = '0900000101';
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        directory.resolveFromIntake(
          intake(phone, '合成患者丙'),
          NOW,
          nextId('patient_v2_same')
        )
      )
    );
    expect(new Set(results).size).toBe(1);
    expect(await indexIds(phone)).toEqual([results[0]]);
  });

  it('lets exactly one of two different people on the same key through', async () => {
    const directory = new FirestorePatientDirectory(db);
    const phone = '0900000102';
    const settled = await Promise.allSettled([
      directory.resolveFromIntake(
        intake(phone, '合成患者丙'),
        NOW,
        nextId('patient_v2_race')
      ),
      directory.resolveFromIntake(
        intake(phone, '合成患者丁'),
        NOW,
        nextId('patient_v2_race')
      )
    ]);
    const fulfilled = settled.filter((item) => item.status === 'fulfilled');
    const rejected = settled.filter((item) => item.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      code: 'PATIENT_IDENTITY_AMBIGUOUS'
    });
    expect(await indexIds(phone)).toHaveLength(1);
  });

  describe('a Taiwan mobile stored or typed with its country code', () => {
    const foreign = (phone: string, name: string) => ({
      ...intake(phone, name),
      nationality: 'foreign' as const
    });
    const patient = async (id: string) =>
      (await db.collection(PATIENT_COLLECTIONS.patients).doc(id).get()).data();
    const wanted = (id: string) =>
      db
        .collection(PATIENT_COLLECTIONS.followUpState)
        .doc(id)
        .set({ required: true });

    it.each([
      ['0900009201', '+886 900 009 201'],
      ['+886900009202', '0900009202']
    ])(
      'finds the person stored as %s when %s is typed',
      async (first, second) => {
        const directory = new FirestorePatientDirectory(db);
        const of = first.startsWith('+') ? foreign : intake;
        const id = await directory.resolveFromIntake(
          of(first, '合成患者己'),
          NOW,
          nextId('patient_form')
        );
        const stored = await patient(id);

        await expect(
          directory.resolveFromIntake(
            foreign(second, '合成患者己'),
            NOW,
            nextId('patient_form')
          )
        ).resolves.toBe(id);
        // Another name is still another person nobody may guess about.
        await expect(
          directory.resolveFromIntake(
            foreign(second, '合成患者庚'),
            NOW,
            nextId('patient_form')
          )
        ).rejects.toMatchObject({ code: 'PATIENT_IDENTITY_AMBIGUOUS' });
        expect(await patient(id)).toEqual(stored);

        await wanted(id);
        await expect(
          directory.lookupReturn(second, '--02-29', NOW, nextId('session'))
        ).resolves.toMatchObject({ patientId: id });
      }
    );

    it('keeps answering with the record of the number as typed when both exist', async () => {
      const directory = new FirestorePatientDirectory(db);
      // Stored separately, as before the two were compared.
      const [plain, coded] = ['patient_form_plain', 'patient_form_coded'];
      for (const [id, digits] of [
        [plain, '0900009203'],
        [coded, '886900009203']
      ] as const) {
        await db.collection(PATIENT_COLLECTIONS.patients).doc(id).set({
          patientId: id,
          name: '合成患者辛',
          phoneDigits: digits,
          birthMonthDay: '--02-29'
        });
        await db
          .collection(PATIENT_COLLECTIONS.lookupIndex)
          .doc(opaqueLookupIdentity(digits, '--02-29'))
          .set({ patientIds: [id], createdAt: NOW, updatedAt: NOW });
        await wanted(id);
      }
      for (const [typed, id] of [
        ['0900009203', plain],
        ['+886900009203', coded]
      ] as const) {
        await expect(
          directory.resolveFromIntake(
            foreign(typed, '合成患者辛'),
            NOW,
            nextId('patient_form')
          )
        ).resolves.toBe(id);
        await expect(
          directory.lookupReturn(typed, '--02-29', NOW, nextId('session'))
        ).resolves.toMatchObject({ patientId: id });
      }

      // Nothing to book under the way it was typed: the other one answers.
      const states = db.collection(PATIENT_COLLECTIONS.followUpState);
      await states.doc(plain).delete();
      for (const typed of ['0900009203', '+886900009203'])
        await expect(
          directory.lookupReturn(typed, '--02-29', NOW, nextId('session'))
        ).resolves.toMatchObject({ patientId: coded });
      await states.doc(coded).delete();
      await expect(
        directory.lookupReturn('0900009203', '--02-29', NOW, nextId('session'))
      ).resolves.toBeUndefined();
    });

    it('answers like a miss when two people in use share the phone and birthday', async () => {
      const ids = ['patient_form_twin_a', 'patient_form_twin_b'];
      for (const id of ids) {
        await db.collection(PATIENT_COLLECTIONS.patients).doc(id).set({
          patientId: id,
          name: '合成患者癸',
          phoneDigits: '0900000905',
          birthMonthDay: '--02-29'
        });
        await wanted(id);
      }
      await db
        .collection(PATIENT_COLLECTIONS.lookupIndex)
        .doc(opaqueLookupIdentity('0900000905', '--02-29'))
        .set({ patientIds: ids, createdAt: NOW, updatedAt: NOW });
      const sessions = db.collection(PATIENT_COLLECTIONS.returnSessions);
      const before = (await sessions.get()).size;
      const directory = new FirestorePatientDirectory(db);
      for (const typed of ['0900000905', '+886900000905'])
        await expect(
          directory.lookupReturn(typed, '--02-29', NOW, nextId('session'))
        ).resolves.toBeUndefined();
      expect((await sessions.get()).size).toBe(before);
    });

    it('makes one record of two first bookings sent at the same time', async () => {
      const directory = new FirestorePatientDirectory(db);
      const results = await Promise.all(
        ['0900009204', '+886900009204'].map((phone) =>
          directory.resolveFromIntake(
            foreign(phone, '合成患者壬'),
            NOW,
            nextId('patient_form')
          )
        )
      );
      expect(new Set(results).size).toBe(1);
    });
  });

  it('never reads or rewrites the legacy v1 index', async () => {
    const legacyRef = db
      .collection(PATIENT_COLLECTIONS.legacyLookupIndex)
      .doc('rlk_legacy_fixture_0001');
    await legacyRef.set({ patientId: 'patient_legacy_0001', createdAt: NOW });
    const directory = new FirestorePatientDirectory(db);
    await directory.resolveFromIntake(
      intake('0900000103', '合成患者戊'),
      NOW,
      nextId('patient_v2_legacy')
    );
    expect((await legacyRef.get()).data()).toEqual({
      patientId: 'patient_legacy_0001',
      createdAt: NOW
    });
    await legacyRef.delete();
  });
});

describe('patient contact storage on the Firestore emulator', () => {
  it('stores phone digits and month-day with the new patient', async () => {
    const directory = new FirestorePatientDirectory(db);
    const id = await directory.resolveFromIntake(
      intake('0900-000-201', '合成患者丁'),
      NOW,
      nextId('patient_contact_new')
    );
    const data = (
      await db.collection(PATIENT_COLLECTIONS.patients).doc(id).get()
    ).data();
    expect(data).toMatchObject({
      name: '合成患者丁',
      phoneDigits: '0900000201',
      birthMonthDay: '--02-29'
    });
  });

  it('fills a pre-existing record once on reuse and never overwrites', async () => {
    const directory = new FirestorePatientDirectory(db);
    const phone = '0900000202';
    await db
      .collection(PATIENT_COLLECTIONS.lookupIndex)
      .doc(opaqueLookupIdentity(phone, '--02-29'))
      .set({ patientIds: ['patient_contact_legacy'] });
    await db
      .collection(PATIENT_COLLECTIONS.patients)
      .doc('patient_contact_legacy')
      .set({ patientId: 'patient_contact_legacy', name: '合成患者戊' });

    await directory.resolveFromIntake(
      intake(phone, '合成患者戊'),
      NOW,
      nextId('unused')
    );
    const ref = db
      .collection(PATIENT_COLLECTIONS.patients)
      .doc('patient_contact_legacy');
    expect((await ref.get()).data()).toMatchObject({
      phoneDigits: '0900000202',
      birthMonthDay: '--02-29'
    });

    await ref.update({ phoneDigits: '0900000999' });
    await directory.resolveFromIntake(
      intake(phone, '合成患者戊'),
      NOW,
      nextId('unused')
    );
    expect((await ref.get()).data()?.['phoneDigits']).toBe('0900000999');
  });
});

// A05 (SOL-TTL): a new return session carries a Timestamp `purgeAt` 24 hours
// after its expiry, which a Firestore TTL policy can act on; the string
// `expiresAt` stays the field the service checks.
describe('return session purge time on the Firestore emulator', () => {
  it('stores a Timestamp purgeAt beside the unchanged string expiresAt', async () => {
    const directory = new FirestorePatientDirectory(db);
    const phone = '0900000977';
    const patientId = await directory.resolveFromIntake(
      intake(phone, '合成患者戊'),
      NOW,
      nextId('patient_v2_purge')
    );
    // lookupReturn only opens a session for a patient owed a follow-up.
    await db
      .collection(PATIENT_COLLECTIONS.followUpState)
      .doc(patientId)
      .set({ required: true });

    const result = await directory.lookupReturn(
      phone,
      '--02-29',
      NOW,
      nextId('purge')
    );

    expect(result).toBeDefined();
    const stored = (
      await db
        .collection(PATIENT_COLLECTIONS.returnSessions)
        .doc(result!.sessionId)
        .get()
    ).data();
    expect(stored?.['expiresAt']).toBe(result!.expiresAt);
    expect(stored?.['purgeAt']).toBeInstanceOf(Timestamp);
    expect((stored?.['purgeAt'] as Timestamp).toMillis()).toBe(
      Date.parse(result!.expiresAt) + 24 * 60 * 60 * 1000
    );
  });
});
