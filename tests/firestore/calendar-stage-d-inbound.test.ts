import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import {
  FieldValue,
  getFirestore,
  type Firestore
} from 'firebase-admin/firestore';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from 'vitest';

import { CalendarChangeCandidateSchema } from '../../packages/contracts/src/calendar-sync.js';
import { calendarEventIdForAppointment } from '@beauessence/domain';
import { opaqueLookupIdentity } from '@beauessence/domain/patient-lookup-identity.node';
import {
  CalendarSyncEngine,
  CalendarSyncTokenExpiredError
} from '../../apps/worker/src/calendar-sync/sync-engine.js';
import { FirestoreCalendarSyncRepository } from '../../apps/worker/src/calendar-sync/firestore-calendar-sync.repository.js';
import { FirestoreCalendarPilotRepository } from '../../apps/api/src/firestore/calendar-pilot.repository.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';

requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

const NOW = '2026-08-28T08:00:00.000Z';
const SOURCE = 'calendar_source_primary';

let app: App;
let db: Firestore;

async function wipe(names: readonly string[]): Promise<void> {
  for (const collection of names) {
    const documents = await db.collection(collection).listDocuments();
    await Promise.all(documents.map((document) => document.delete()));
  }
}

// Documents a test caused: present now, absent from the snapshot taken before
// it ran. Other suites' leftovers in a shared collection never count.
async function documentIds(collection: string): Promise<ReadonlySet<string>> {
  const references = await db.collection(collection).listDocuments();
  return new Set(references.map((reference) => reference.id));
}

async function addedDocumentIds(
  collection: string,
  before: ReadonlySet<string>
): Promise<string[]> {
  return [...(await documentIds(collection))]
    .filter((id) => !before.has(id))
    .sort();
}

const SYNC_WRITES = [
  'calendar_pilot_mirrors',
  'calendar_pilot_candidates',
  'calendar_pilot_audit_events'
] as const;

async function snapshotSyncWrites(): Promise<
  Record<(typeof SYNC_WRITES)[number], ReadonlySet<string>>
> {
  const [mirrors, candidates, audits] = await Promise.all([
    documentIds(SYNC_WRITES[0]),
    documentIds(SYNC_WRITES[1]),
    documentIds(SYNC_WRITES[2])
  ]);
  return {
    calendar_pilot_mirrors: mirrors,
    calendar_pilot_candidates: candidates,
    calendar_pilot_audit_events: audits
  };
}

// Unrelated synthetic documents another suite could leave in shared collections.
const UNRELATED_PATIENT_ID = 'l2b_unrelated_patient_001';
const UNRELATED_APPOINTMENT_ID = 'l2b_unrelated_appointment_001';

async function seedUnrelatedFixtures(): Promise<void> {
  await Promise.all([
    db
      .collection('patients')
      .doc(UNRELATED_PATIENT_ID)
      .set({ patientId: UNRELATED_PATIENT_ID, name: '合成無關患者' }),
    db.collection('appointments').doc(UNRELATED_APPOINTMENT_ID).set({
      appointmentId: UNRELATED_APPOINTMENT_ID,
      status: 'confirmed',
      startsAt: '2030-03-04T02:00:00.000Z',
      bookingKind: 'follow_up'
    })
  ]);
}

const SUGGESTION_PHONE = '0987654321';
const SUGGESTION_BIRTHDAY = '--11-23';
const SUGGESTION_INDEX_ID = opaqueLookupIdentity(
  SUGGESTION_PHONE,
  SUGGESTION_BIRTHDAY
);
const SUGGESTION_PATIENT_IDS = [
  'l2b_suggestion_patient_001',
  'l2b_suggestion_patient_002',
  'l2b_suggestion_patient_archived_001'
] as const;

async function clearOwnFixtures(): Promise<void> {
  await Promise.all([
    db.collection('patient_lookup_index_v2').doc(SUGGESTION_INDEX_ID).delete(),
    db.collection('patients').doc(UNRELATED_PATIENT_ID).delete(),
    db.collection('appointments').doc(UNRELATED_APPOINTMENT_ID).delete(),
    ...SUGGESTION_PATIENT_IDS.map((patientId) =>
      db.collection('patients').doc(patientId).delete()
    )
  ]);
}

async function seedSuggestionPatients(
  patientIds: readonly string[],
  archivedPatientIds: readonly string[] = []
): Promise<void> {
  await db
    .collection('patient_lookup_index_v2')
    .doc(SUGGESTION_INDEX_ID)
    .set({
      patientIds: [...patientIds]
    });
  await Promise.all(
    patientIds.map((patientId, index) =>
      db
        .collection('patients')
        .doc(patientId)
        .set({
          patientId,
          name: index === 0 ? '合成患者甲' : '合成患者乙',
          ...(archivedPatientIds.includes(patientId)
            ? { archivedAt: '2030-10-01T00:00:00.000Z' }
            : {})
        })
    )
  );
}

async function runManualEvent(summary: string): Promise<void> {
  const repository = new FirestoreCalendarSyncRepository(
    db,
    'synthetic-pseudonym-key-32-characters-min'
  );
  const engine = new CalendarSyncEngine(
    {
      listEvents: () =>
        Promise.resolve({
          events: [
            {
              id: 'manual_event_001',
              etag: 'manual_etag_001',
              status: 'confirmed',
              summary,
              start: { dateTime: '2026-09-02T14:00:00+08:00' },
              end: { dateTime: '2026-09-02T14:30:00+08:00' }
            }
          ],
          nextSyncToken: 'sync-manual-suggestion'
        })
    },
    repository
  );
  await engine.run(NOW);
}

describe('Stage D Calendar inbound emulator', () => {
  beforeAll(() => {
    app = initializeApp(
      { projectId: LOCAL_FIREBASE_PROJECT_ID },
      'calendar-stage-d-inbound'
    );
    db = getFirestore(app);
  });

  afterAll(async () => {
    await clearOwnFixtures();
    await deleteApp(app);
  });

  beforeEach(async () => {
    await clearOwnFixtures();
    await wipe([
      'calendar_pilot_configuration',
      'calendar_pilot_sources',
      'calendar_pilot_candidates',
      'calendar_pilot_mirrors',
      'calendar_pilot_patients',
      'calendar_pilot_audit_events',
      'calendar_pilot_appointments',
      'appointments'
    ]);
    await db.collection('calendar_pilot_configuration').doc('active').set({
      activeSourceId: SOURCE,
      version: 1,
      expiresAt: '2026-12-31T04:51:37Z',
      health: 'healthy',
      inboundEnabled: true,
      outboundEnabled: true
    });
    await db.collection('calendar_pilot_sources').doc(SOURCE).set({
      displayName: 'synthetic source'
    });
    await db.collection('calendar_pilot_patients').doc('A17').set({
      enabled: true
    });
  });

  it.each(['cancelled', 'moved', 'aba', 'deleted'])(
    'rejects a linked appointment changed between detection and transaction: %s',
    async (change) => {
      const appointmentId = 'guarded_appointment';
      const appointment = db.collection('appointments').doc(appointmentId);
      await appointment.set({
        appointmentId,
        status: 'confirmed',
        startsAt: '2030-01-02T06:15:00.000Z',
        bookingKind: 'follow_up'
      });
      const repository = new FirestoreCalendarSyncRepository(
        db,
        'synthetic-pseudonym-key-32-characters-min'
      );
      const original = repository.commitSync.bind(repository);
      vi.spyOn(repository, 'commitSync').mockImplementationOnce(
        async (commit) => {
          if (change === 'deleted') await appointment.delete();
          else if (change === 'aba') {
            await appointment.update({ status: 'cancelled' });
            await appointment.update({ status: 'confirmed' });
          } else
            await appointment.update(
              change === 'cancelled'
                ? { status: 'cancelled' }
                : change === 'moved'
                  ? { startsAt: '2030-01-02T06:30:00.000Z' }
                  : { status: 'confirmed' }
            );
          await original(commit);
        }
      );
      const reader = {
        listEvents: () =>
          Promise.resolve({
            events: [
              {
                id: calendarEventIdForAppointment(appointmentId),
                etag: 'guarded-etag',
                status: 'confirmed' as const,
                summary: 'manual move',
                start: { dateTime: '2030-01-02T06:45:00.000Z' },
                end: { dateTime: '2030-01-02T07:15:00.000Z' }
              }
            ],
            nextSyncToken: 'guarded-next'
          })
      };
      const before = await snapshotSyncWrites();
      await expect(
        new CalendarSyncEngine(reader, repository).run(NOW)
      ).rejects.toThrow('appointment changed');
      for (const collection of SYNC_WRITES)
        expect(await addedDocumentIds(collection, before[collection])).toEqual(
          []
        );
      expect(
        (await db.collection('calendar_pilot_sources').doc(SOURCE).get()).data()
      ).not.toHaveProperty('syncToken');
      expect(
        (
          await db
            .collection('calendar_pilot_configuration')
            .doc('active')
            .get()
        ).data()
      ).not.toHaveProperty('lastSuccessfulSyncAt');
      await new CalendarSyncEngine(reader, repository).run(NOW);
      // A cancelled booking's event is ours to keep (CALENDAR-KEEP-EVENTS):
      // what staff do to it opens no review card.
      const opened = change === 'cancelled' ? 0 : 1;
      expect(
        await addedDocumentIds(
          'calendar_pilot_candidates',
          before.calendar_pilot_candidates
        )
      ).toHaveLength(opened);
      expect(
        await addedDocumentIds(
          'calendar_pilot_audit_events',
          before.calendar_pilot_audit_events
        )
      ).toHaveLength(opened);
    }
  );

  it('rejects a pilot appointment changed after the managed projection match', async () => {
    const linkId = 'managed_pilot_appointment';
    const pilot = db.collection('calendar_pilot_appointments').doc(linkId);
    await pilot.set({
      appointmentId: linkId,
      patientCode: 'A17',
      bookingKind: 'initial',
      serviceId: 'service_snoring',
      startsAt: '2026-09-02T06:00:00.000Z',
      endsAt: '2026-09-02T06:30:00.000Z',
      status: 'confirmed',
      version: 1
    });
    const repository = new FirestoreCalendarSyncRepository(
      db,
      'synthetic-pseudonym-key-32-characters-min'
    );
    const original = repository.commitSync.bind(repository);
    vi.spyOn(repository, 'commitSync').mockImplementationOnce(
      async (commit) => {
        await pilot.update({ startsAt: '2026-09-02T07:00:00.000Z' });
        await original(commit);
      }
    );
    const reader = {
      listEvents: () =>
        Promise.resolve({
          events: [
            {
              id: 'plain_managed_event',
              etag: 'managed-etag',
              status: 'confirmed' as const,
              summary: '[預約] A17｜初診｜止鼾',
              start: { dateTime: '2026-09-02T14:00:00+08:00' },
              end: { dateTime: '2026-09-02T14:30:00+08:00' },
              extendedProperties: { private: { beauessenceLinkId: linkId } }
            }
          ],
          nextSyncToken: 'sync-managed-race'
        })
    };
    await expect(
      new CalendarSyncEngine(reader, repository).run(NOW)
    ).rejects.toThrow('changed before sync commit');
    expect(
      (await db.collection('calendar_pilot_sources').doc(SOURCE).get()).data()
    ).not.toHaveProperty('syncToken');
    expect((await db.collection('calendar_pilot_mirrors').get()).size).toBe(0);
  });

  it('revalidates every distinct projection version read for one link in a chunk', async () => {
    const linkId = 'managed_pilot_two_reads';
    const pilot = db.collection('calendar_pilot_appointments').doc(linkId);
    await pilot.set({ appointmentId: linkId, status: 'confirmed' });
    const live = (await pilot.get()).updateTime!;
    const repository = new FirestoreCalendarSyncRepository(
      db,
      'synthetic-pseudonym-key-32-characters-min'
    );
    const mutation = (
      id: string,
      readVersion: { seconds: number; nanoseconds: number }
    ) =>
      ({
        mirror: { mirrorId: id },
        managedProjectionGuard: { linkId, readVersion }
      }) as never;
    await expect(
      repository.commitSync({
        sourceId: SOURCE,
        expectedSourceVersion: 1,
        fullSync: false,
        mutations: [
          mutation('stale_mirror', { seconds: 1, nanoseconds: 0 }),
          mutation('fresh_mirror', {
            seconds: live.seconds,
            nanoseconds: live.nanoseconds
          })
        ]
      })
    ).rejects.toThrow('changed before sync commit');
  });

  it('keeps committed page prefixes idempotent across an interrupted later chunk', async () => {
    const repository = new FirestoreCalendarSyncRepository(
      db,
      'synthetic-pseudonym-key-32-characters-min'
    );
    const original = repository.commitSync.bind(repository);
    let attempts = 0;
    const spy = vi
      .spyOn(repository, 'commitSync')
      .mockImplementation(async (commit) => {
        if (++attempts === 2) throw new Error('synthetic chunk stop');
        await original(commit);
      });
    const reader = {
      listEvents: () =>
        Promise.resolve({
          events: Array.from({ length: 47 }, (_, index) => ({
            id: `bounded_${index}`,
            etag: `etag_${index}`,
            status: 'confirmed' as const,
            summary: '[預約] 回診｜A17｜皮拉提斯',
            start: { dateTime: '2026-09-02T06:00:00Z' },
            end: { dateTime: '2026-09-02T06:30:00Z' }
          })),
          nextSyncToken: 'chunk-final'
        })
    };
    await expect(
      new CalendarSyncEngine(reader, repository).run(NOW)
    ).rejects.toThrow('synthetic chunk stop');
    expect((await db.collection('calendar_pilot_mirrors').get()).size).toBe(20);
    expect((await db.collection('calendar_pilot_candidates').get()).size).toBe(
      20
    );
    expect(
      (await db.collection('calendar_pilot_audit_events').get()).size
    ).toBe(20);
    expect(
      (await db.collection('calendar_pilot_sources').doc(SOURCE).get()).data()
    ).not.toHaveProperty('syncToken');
    spy.mockRestore();
    await new CalendarSyncEngine(reader, repository).run(NOW);
    for (const collection of [
      'calendar_pilot_mirrors',
      'calendar_pilot_candidates',
      'calendar_pilot_audit_events'
    ])
      expect((await db.collection(collection).get()).size).toBe(47);
    const audits = (
      await db.collection('calendar_pilot_audit_events').get()
    ).docs.map((document) => document.data()['candidateId']);
    expect(new Set(audits).size).toBe(47);
    expect(
      (
        await db.collection('calendar_pilot_sources').doc(SOURCE).get()
      ).data()?.['syncToken']
    ).toBe('chunk-final');
  });

  it('rejects a changed generation between chunks without advancing the source token', async () => {
    const repository = new FirestoreCalendarSyncRepository(
      db,
      'synthetic-pseudonym-key-32-characters-min'
    );
    const original = repository.commitSync.bind(repository);
    let attempts = 0;
    vi.spyOn(repository, 'commitSync').mockImplementation(async (commit) => {
      if (++attempts === 2)
        await db
          .collection('calendar_pilot_configuration')
          .doc('active')
          .update({ version: 2 });
      await original(commit);
    });
    const reader = {
      listEvents: () =>
        Promise.resolve({
          events: Array.from({ length: 21 }, (_, index) => ({
            id: `generation_${index}`,
            etag: `generation_etag_${index}`,
            status: 'confirmed' as const,
            summary: '[預約] 回診｜A17｜皮拉提斯',
            start: { dateTime: '2026-09-02T06:00:00Z' },
            end: { dateTime: '2026-09-02T06:30:00Z' }
          })),
          nextSyncToken: 'must-not-advance'
        })
    };
    await expect(
      new CalendarSyncEngine(reader, repository).run(NOW)
    ).rejects.toThrow('generation');
    expect((await db.collection('calendar_pilot_mirrors').get()).size).toBe(20);
    expect(
      (await db.collection('calendar_pilot_audit_events').get()).size
    ).toBe(20);
    expect(
      (await db.collection('calendar_pilot_sources').doc(SOURCE).get()).data()
    ).not.toHaveProperty('syncToken');
  });

  it('omits an optional patient suggestion when the complete index exceeds the fixed read budget', async () => {
    await seedSuggestionPatients([SUGGESTION_PATIENT_IDS[0]]);
    await db
      .collection('patient_lookup_index_v2')
      .doc(SUGGESTION_INDEX_ID)
      .set({
        patientIds: [
          SUGGESTION_PATIENT_IDS[0],
          ...Array.from(
            { length: 100 },
            (_, index) => `synthetic_missing_${index}`
          )
        ]
      });
    await runManualEvent('合成患者甲0987654321 801123');
    const candidates = await db.collection('calendar_pilot_candidates').get();
    expect(candidates.size).toBe(1);
    expect(candidates.docs[0]?.data()['kind']).toBe('unmatched');
    expect(candidates.docs[0]?.data()).not.toHaveProperty('suggestedPatientId');
    expect(candidates.docs[0]?.data()).not.toHaveProperty('suggestionMethod');
  });

  it('refuses an oversized direct repository commit before starting its transaction', async () => {
    const repository = new FirestoreCalendarSyncRepository(
      db,
      'synthetic-pseudonym-key-32-characters-min'
    );
    const original = repository.commitSync.bind(repository);
    const spy = vi.spyOn(repository, 'commitSync');
    const reader = {
      listEvents: () =>
        Promise.resolve({
          events: [
            {
              id: 'bound_fixture',
              etag: 'bound_etag',
              status: 'confirmed' as const,
              summary: '[預約] A17｜初診｜止鼾',
              start: { dateTime: '2026-09-02T06:00:00Z' },
              end: { dateTime: '2026-09-02T06:30:00Z' }
            }
          ],
          nextSyncToken: 'bound-final'
        })
    };
    await new CalendarSyncEngine(reader, repository).run(NOW);
    const captured = spy.mock.calls[0]?.[0];
    const mutation = captured?.mutations[0];
    if (captured === undefined || mutation === undefined)
      throw new Error('Expected actual engine commit fixture.');
    const transaction = vi.spyOn(db, 'runTransaction');
    try {
      await expect(
        original({
          ...captured,
          mutations: Array.from({ length: 21 }, () => mutation)
        })
      ).rejects.toThrow('resource bound');
      expect(transaction).not.toHaveBeenCalled();
    } finally {
      transaction.mockRestore();
    }
  });

  it('creates a pending candidate without mutating the clinic appointment', async () => {
    const appointmentId = 'appointment_001';
    await db.collection('appointments').doc(appointmentId).set({
      appointmentId,
      status: 'confirmed',
      startsAt: '2030-01-02T06:15:00.000Z',
      bookingKind: 'follow_up'
    });
    const eventId = calendarEventIdForAppointment(appointmentId);
    const repository = new FirestoreCalendarSyncRepository(
      db,
      'synthetic-pseudonym-key-32-characters-min'
    );
    const engine = new CalendarSyncEngine(
      {
        listEvents: () =>
          Promise.resolve({
            events: [
              {
                id: eventId,
                etag: 'etag-moved',
                status: 'confirmed',
                summary: 'manual move',
                start: { dateTime: '2030-01-02T06:45:00.000Z' },
                end: { dateTime: '2030-01-02T07:15:00.000Z' }
              }
            ],
            nextSyncToken: 'sync-pending'
          })
      },
      repository
    );

    const summary = await engine.run(NOW);
    expect(summary.candidates).toBe(1);
    const live = await db.collection('appointments').doc(appointmentId).get();
    expect(live.data()?.['startsAt']).toBe('2030-01-02T06:15:00.000Z');
    expect(live.data()?.['status']).toBe('confirmed');
  });

  it('stores the status and the start the appointment had on its candidate and keeps both out of the staff candidate list', async () => {
    const appointmentId = 'appointment_001';
    await db.collection('appointments').doc(appointmentId).set({
      appointmentId,
      status: 'confirmed',
      startsAt: '2030-01-02T06:15:00.000Z',
      bookingKind: 'follow_up'
    });
    const repository = new FirestoreCalendarSyncRepository(
      db,
      'synthetic-pseudonym-key-32-characters-min'
    );
    await new CalendarSyncEngine(
      {
        listEvents: () =>
          Promise.resolve({
            events: [
              {
                id: calendarEventIdForAppointment(appointmentId),
                etag: 'etag-moved-status',
                status: 'confirmed',
                summary: 'manual move',
                start: { dateTime: '2030-01-02T06:45:00.000Z' },
                end: { dateTime: '2030-01-02T07:15:00.000Z' }
              }
            ],
            nextSyncToken: 'sync-pending-status'
          })
      },
      repository
    ).run(NOW);

    const stored = (
      await db.collection('calendar_pilot_candidates').get()
    ).docs[0]?.data();
    expect(stored).toMatchObject({
      kind: 'update_appointment',
      appointmentStatusAtDetection: 'confirmed',
      appointmentStartsAtAtDetection: '2030-01-02T06:15:00.000Z'
    });
    const listed = await new FirestoreCalendarPilotRepository(
      db
    ).listCandidates();
    expect(listed).toHaveLength(1);
    // The staff-facing shape is a strict contract; the internal field is not in it.
    expect(listed[0]).not.toHaveProperty('appointmentStatusAtDetection');
    expect(listed[0]).not.toHaveProperty('appointmentStartsAtAtDetection');
    expect(CalendarChangeCandidateSchema.safeParse(listed[0]).success).toBe(
      true
    );
  });

  it('stores and lists the days of all-day events as dates, never as a time', async () => {
    const appointmentId = 'appointment_001';
    await db.collection('appointments').doc(appointmentId).set({
      appointmentId,
      status: 'confirmed',
      startsAt: '2030-01-02T06:15:00.000Z',
      bookingKind: 'follow_up'
    });
    await new CalendarSyncEngine(
      {
        listEvents: () =>
          Promise.resolve({
            events: [
              {
                id: calendarEventIdForAppointment(appointmentId),
                etag: 'etag-all-day-booking',
                status: 'confirmed',
                summary: 'manual all day',
                start: { date: '2030-01-02' },
                end: { date: '2030-01-03' }
              },
              {
                id: 'manual-all-day',
                etag: 'etag-all-day-manual',
                status: 'confirmed',
                summary: 'Birthday trip',
                start: { date: '2026-12-30' },
                end: { date: '2027-01-02' }
              }
            ],
            nextSyncToken: 'sync-all-day'
          })
      },
      new FirestoreCalendarSyncRepository(
        db,
        'synthetic-pseudonym-key-32-characters-min'
      )
    ).run(NOW);

    const documents = (await db.collection('calendar_pilot_candidates').get())
      .docs;
    expect(JSON.stringify(documents.map((one) => one.data()))).not.toMatch(
      /Birthday|manual all day/
    );
    const repository = new FirestoreCalendarPilotRepository(db);
    const listed = await repository.listCandidates();
    expect(listed).toMatchObject([
      {
        kind: 'update_appointment',
        startsAt: null,
        endsAt: null,
        allDay: { startDate: '2030-01-02' }
      },
      {
        kind: 'unmatched',
        startsAt: null,
        endsAt: null,
        allDay: { startDate: '2026-12-30', endDate: '2027-01-02' }
      }
    ]);
    for (const candidate of listed)
      expect(CalendarChangeCandidateSchema.safeParse(candidate).success).toBe(
        true
      );

    // What an earlier worker stored: the same card without the field.
    await Promise.all(
      documents.map((one) => one.ref.update({ allDay: FieldValue.delete() }))
    );
    const older = await repository.listCandidates();
    expect(older).toEqual(listed.map(({ allDay: _allDay, ...rest }) => rest));
  });

  it('does not auto-create a patient or appointment for an unmatched event', async () => {
    await seedUnrelatedFixtures();
    const existingPatientIds = (await db.collection('patients').listDocuments())
      .map((ref) => ref.id)
      .sort();
    const existingAppointmentIds = await documentIds('appointments');
    const unrelatedPatient = await db
      .collection('patients')
      .doc(UNRELATED_PATIENT_ID)
      .get();
    const repository = new FirestoreCalendarSyncRepository(
      db,
      'synthetic-pseudonym-key-32-characters-min'
    );
    const engine = new CalendarSyncEngine(
      {
        listEvents: () =>
          Promise.resolve({
            events: [
              {
                id: 'manual-unmatched',
                etag: 'etag-unmatched',
                status: 'confirmed',
                summary: 'Birthday party',
                start: { dateTime: '2026-09-02T14:00:00+08:00' },
                end: { dateTime: '2026-09-02T15:00:00+08:00' }
              }
            ],
            nextSyncToken: 'sync-unmatched'
          })
      },
      repository
    );
    await engine.run(NOW);
    const patients = await db.collection('patients').listDocuments();
    expect(
      await addedDocumentIds('appointments', existingAppointmentIds)
    ).toEqual([]);
    expect(
      (await db.collection('appointments').doc(UNRELATED_APPOINTMENT_ID).get())
        .exists
    ).toBe(true);
    expect(patients.map((ref) => ref.id).sort()).toEqual(existingPatientIds);
    expect(existingPatientIds).toContain(UNRELATED_PATIENT_ID);
    expect(
      (await db.collection('patients').doc(UNRELATED_PATIENT_ID).get()).data()
    ).toEqual(unrelatedPatient.data());
    const candidates = await db.collection('calendar_pilot_candidates').get();
    expect(candidates.docs[0]?.data()?.['kind']).toBe('unmatched');
    expect(candidates.docs[0]?.data()?.['status']).toBe('unmatched');
  });

  it.each([
    ['forward', ['manual-a', 'manual-b']],
    ['reverse', ['manual-b', 'manual-a']]
  ] as const)(
    'keeps patients unchanged for unmatched events in %s order',
    async (_label, ids) => {
      await seedUnrelatedFixtures();
      const patientIds = await documentIds('patients');
      const unrelated = await db
        .collection('patients')
        .doc(UNRELATED_PATIENT_ID)
        .get();
      const events = ids.map((id) => ({
        id,
        etag: 'synthetic-etag',
        status: 'confirmed' as const,
        summary: 'Birthday party',
        start: { dateTime: '2026-09-02T14:00:00+08:00' },
        end: { dateTime: '2026-09-02T15:00:00+08:00' }
      }));
      const repository = new FirestoreCalendarSyncRepository(
        db,
        'synthetic-pseudonym-key-32-characters-min'
      );
      await new CalendarSyncEngine(
        {
          listEvents: () =>
            Promise.resolve({ events, nextSyncToken: 'synthetic-sync' })
        },
        repository
      ).run(NOW);
      expect(await documentIds('patients')).toEqual(patientIds);
      expect(patientIds.has(UNRELATED_PATIENT_ID)).toBe(true);
      expect(
        (await db.collection('patients').doc(UNRELATED_PATIENT_ID).get()).data()
      ).toEqual(unrelated.data());
      const candidates = await db.collection('calendar_pilot_candidates').get();
      expect(candidates.docs.map((doc) => doc.data()['kind'])).toEqual([
        'unmatched',
        'unmatched'
      ]);
    }
  );

  it('suggests the sole active phone + month-day match without storing contact values', async () => {
    const patientId = SUGGESTION_PATIENT_IDS[0];
    const existingAppointmentIds = await documentIds('appointments');
    await seedSuggestionPatients([patientId]);
    await runManualEvent('合成患者甲 0987-654-321　801123');

    const candidates = await db.collection('calendar_pilot_candidates').get();
    expect(candidates.docs).toHaveLength(1);
    const candidate = candidates.docs[0]?.data();
    expect(candidate).toMatchObject({
      kind: 'unmatched',
      status: 'unmatched',
      suggestedPatientId: patientId,
      suggestionMethod: 'phone_month_day',
      startsAt: '2026-09-02T06:00:00.000Z',
      endsAt: '2026-09-02T06:30:00.000Z'
    });
    const serialized = JSON.stringify(candidate);
    expect(serialized).not.toContain(SUGGESTION_PHONE);
    expect(serialized).not.toContain(SUGGESTION_BIRTHDAY);
    expect(serialized).not.toContain(SUGGESTION_INDEX_ID);
    const apiCandidates = await new FirestoreCalendarPilotRepository(
      db
    ).listCandidates();
    expect(apiCandidates[0]).toMatchObject({
      suggestedPatientId: patientId,
      suggestedPatientName: '合成患者甲',
      suggestionMethod: 'phone_month_day'
    });
    await db
      .collection('patients')
      .doc(patientId)
      .update({ archivedAt: '2030-10-01T00:00:00.000Z' });
    const candidatesAfterArchive = await new FirestoreCalendarPilotRepository(
      db
    ).listCandidates();
    expect(candidatesAfterArchive).toMatchObject([{ kind: 'unmatched' }]);
    expect(candidatesAfterArchive).not.toContainEqual(
      expect.objectContaining({ suggestedPatientId: patientId })
    );
    expect(
      await addedDocumentIds('appointments', existingAppointmentIds)
    ).toEqual([]);
  });

  it('the scoped no-new-document check still fails on a forbidden write', async () => {
    const forbiddenId = 'l2b_forbidden_appointment_001';
    await seedUnrelatedFixtures();
    const before = await documentIds('appointments');
    expect(await addedDocumentIds('appointments', before)).toEqual([]);
    await db.collection('appointments').doc(forbiddenId).set({
      appointmentId: forbiddenId
    });
    try {
      expect(await addedDocumentIds('appointments', before)).toEqual([
        forbiddenId
      ]);
    } finally {
      await db.collection('appointments').doc(forbiddenId).delete();
    }
  });

  it('does not suggest when the lookup index is ambiguous', async () => {
    await seedSuggestionPatients(SUGGESTION_PATIENT_IDS.slice(0, 2));
    await runManualEvent('合成患者甲0987654321 801123');

    const candidate = (
      await db.collection('calendar_pilot_candidates').get()
    ).docs[0]?.data();
    expect(candidate).not.toHaveProperty('suggestedPatientId');
    expect(candidate).not.toHaveProperty('suggestionMethod');
  });

  it('does not suggest when the lookup index has no patient', async () => {
    await runManualEvent('合成患者甲0987654321 801123');

    const candidate = (
      await db.collection('calendar_pilot_candidates').get()
    ).docs[0]?.data();
    expect(candidate).not.toHaveProperty('suggestedPatientId');
    expect(candidate).not.toHaveProperty('suggestionMethod');
  });

  it('does not suggest an archived patient', async () => {
    await seedSuggestionPatients(
      [SUGGESTION_PATIENT_IDS[2]],
      [SUGGESTION_PATIENT_IDS[2]]
    );
    await runManualEvent('合成患者甲0987654321 801123');

    const candidate = (
      await db.collection('calendar_pilot_candidates').get()
    ).docs[0]?.data();
    expect(candidate).not.toHaveProperty('suggestedPatientId');
    expect(candidate).not.toHaveProperty('suggestionMethod');
  });

  it('suggests the sole active patient when an archived patient shares the lookup key', async () => {
    const activeId = SUGGESTION_PATIENT_IDS[0];
    const archivedId = SUGGESTION_PATIENT_IDS[2];
    // PR #208 keeps archived patients' IDs in the index, so a new patient with
    // the same phone + month-day yields two indexed IDs but one active patient.
    await seedSuggestionPatients([archivedId, activeId], [archivedId]);
    await runManualEvent('合成患者甲0987654321 801123');

    const candidate = (
      await db.collection('calendar_pilot_candidates').get()
    ).docs[0]?.data();
    expect(candidate).toMatchObject({
      kind: 'unmatched',
      suggestedPatientId: activeId,
      suggestionMethod: 'phone_month_day'
    });
    const serialized = JSON.stringify(candidate);
    expect(serialized).not.toContain(archivedId);
    expect(serialized).not.toContain(SUGGESTION_PHONE);
    expect(serialized).not.toContain(SUGGESTION_BIRTHDAY);
    expect(serialized).not.toContain(SUGGESTION_INDEX_ID);
    const apiCandidates = await new FirestoreCalendarPilotRepository(
      db
    ).listCandidates();
    expect(apiCandidates[0]).toMatchObject({
      suggestedPatientId: activeId,
      suggestedPatientName: '合成患者乙',
      suggestionMethod: 'phone_month_day'
    });
  });

  it('does not suggest when two active patients share the lookup key, archived or not', async () => {
    await seedSuggestionPatients(
      [
        SUGGESTION_PATIENT_IDS[2],
        SUGGESTION_PATIENT_IDS[0],
        SUGGESTION_PATIENT_IDS[1]
      ],
      [SUGGESTION_PATIENT_IDS[2]]
    );
    await runManualEvent('合成患者甲0987654321 801123');

    const candidate = (
      await db.collection('calendar_pilot_candidates').get()
    ).docs[0]?.data();
    expect(candidate).toMatchObject({ kind: 'unmatched' });
    expect(candidate).not.toHaveProperty('suggestedPatientId');
    expect(candidate).not.toHaveProperty('suggestionMethod');
  });

  it('does not suggest when every indexed patient is archived or missing', async () => {
    await seedSuggestionPatients(
      [SUGGESTION_PATIENT_IDS[2]],
      [SUGGESTION_PATIENT_IDS[2]]
    );
    // An index entry whose patient document no longer exists is not a patient.
    await db
      .collection('patient_lookup_index_v2')
      .doc(SUGGESTION_INDEX_ID)
      .set({
        patientIds: [SUGGESTION_PATIENT_IDS[2], 'l2b_suggestion_patient_gone']
      });
    await runManualEvent('合成患者甲0987654321 801123');

    const candidate = (
      await db.collection('calendar_pilot_candidates').get()
    ).docs[0]?.data();
    expect(candidate).not.toHaveProperty('suggestedPatientId');
    expect(candidate).not.toHaveProperty('suggestionMethod');
  });

  it('does not suggest from a malformed lookup index entry', async () => {
    await seedSuggestionPatients([SUGGESTION_PATIENT_IDS[0]]);
    await db
      .collection('patient_lookup_index_v2')
      .doc(SUGGESTION_INDEX_ID)
      .set({ patientIds: [SUGGESTION_PATIENT_IDS[0], 'not/a-valid-id'] });
    await runManualEvent('合成患者甲0987654321 801123');

    const candidate = (
      await db.collection('calendar_pilot_candidates').get()
    ).docs[0]?.data();
    expect(candidate).not.toHaveProperty('suggestedPatientId');
    expect(candidate).not.toHaveProperty('suggestionMethod');
  });

  it('keeps the clinic appointment when Calendar deletes the projected event', async () => {
    const appointmentId = 'appointment_001';
    await db.collection('appointments').doc(appointmentId).set({
      appointmentId,
      status: 'confirmed',
      startsAt: '2030-01-02T06:15:00.000Z',
      bookingKind: 'follow_up'
    });
    const eventId = calendarEventIdForAppointment(appointmentId);
    const repository = new FirestoreCalendarSyncRepository(
      db,
      'synthetic-pseudonym-key-32-characters-min'
    );
    const engine = new CalendarSyncEngine(
      {
        listEvents: () =>
          Promise.resolve({
            events: [
              {
                id: eventId,
                etag: 'etag-deleted',
                status: 'cancelled'
              }
            ],
            nextSyncToken: 'sync-deleted'
          })
      },
      repository
    );
    const summary = await engine.run(NOW);
    expect(summary.candidates).toBe(1);
    const live = await db.collection('appointments').doc(appointmentId).get();
    expect(live.exists).toBe(true);
    expect(live.data()?.['status']).toBe('confirmed');
    const candidates = await db.collection('calendar_pilot_candidates').get();
    expect(candidates.docs[0]?.data()?.['kind']).toBe('cancel_appointment');
    expect(candidates.docs[0]?.data()?.['status']).toBe('pending');
  });

  it('recovers from a 410 without overwriting clinic appointments', async () => {
    const appointmentId = 'appointment_001';
    await db.collection('appointments').doc(appointmentId).set({
      appointmentId,
      status: 'confirmed',
      startsAt: '2030-01-02T06:15:00.000Z',
      bookingKind: 'follow_up'
    });
    await db.collection('calendar_pilot_sources').doc(SOURCE).set({
      displayName: 'synthetic source',
      syncToken: 'expired-token',
      lastFullSyncAt: '2026-08-28T07:00:00.000Z'
    });
    let calls = 0;
    const repository = new FirestoreCalendarSyncRepository(
      db,
      'synthetic-pseudonym-key-32-characters-min'
    );
    const engine = new CalendarSyncEngine(
      {
        listEvents: (request) => {
          calls += 1;
          if (calls === 1) {
            expect(request.syncToken).toBe('expired-token');
            return Promise.reject(new CalendarSyncTokenExpiredError('gone'));
          }
          expect(request.syncToken).toBeUndefined();
          return Promise.resolve({
            events: [],
            nextSyncToken: 'fresh-token'
          });
        }
      },
      repository
    );
    const summary = await engine.run(NOW);
    expect(summary.rebuiltAfterExpiredToken).toBe(true);
    const live = await db.collection('appointments').doc(appointmentId).get();
    expect(live.data()?.['startsAt']).toBe('2030-01-02T06:15:00.000Z');
    const source = await db
      .collection('calendar_pilot_sources')
      .doc(SOURCE)
      .get();
    expect(source.data()?.['syncToken']).toBe('fresh-token');
    const audits = await db.collection('calendar_pilot_audit_events').get();
    expect(
      audits.docs.some(
        (document) =>
          document.data()?.['action'] === 'calendar_sync_token_410_recovered'
      )
    ).toBe(true);
  });

  // api-calendar-2: review is fenced to the mirror's current ETag, so the
  // pending candidate of a replaced revision must not stay in the queue.
  // F-1201-03: a clinic candidate is not a title the staff must correct.
  it('supersedes the pending candidate of the replaced revision in the same commit', async () => {
    const appointmentId = 'appointment_revision_001';
    await db.collection('appointments').doc(appointmentId).set({
      appointmentId,
      status: 'confirmed',
      startsAt: '2030-01-02T06:15:00.000Z',
      bookingKind: 'follow_up'
    });
    const repository = new FirestoreCalendarSyncRepository(
      db,
      'synthetic-pseudonym-key-32-characters-min'
    );
    const moved = (etag: string, startsAt: string, endsAt: string) =>
      new CalendarSyncEngine(
        {
          listEvents: () =>
            Promise.resolve({
              events: [
                {
                  id: calendarEventIdForAppointment(appointmentId),
                  etag,
                  status: 'confirmed' as const,
                  summary: '醫美回診/合成患者乙0900000002 0611',
                  start: { dateTime: startsAt },
                  end: { dateTime: endsAt }
                }
              ],
              nextSyncToken: `sync-${etag}`
            })
        },
        repository
      ).run(NOW);
    const candidates = async () =>
      (await db.collection('calendar_pilot_candidates').get()).docs.map(
        (document) => document.data()
      );

    await moved(
      'revision-etag-1',
      '2030-01-02T06:45:00.000Z',
      '2030-01-02T07:15:00.000Z'
    );
    const [first] = await candidates();
    expect(first).toMatchObject({
      kind: 'update_appointment',
      status: 'pending',
      displayLabel: '診所預約',
      validationErrors: []
    });

    await moved(
      'revision-etag-2',
      '2030-01-02T07:15:00.000Z',
      '2030-01-02T07:45:00.000Z'
    );
    const second = await candidates();
    expect(second).toHaveLength(2);
    expect(
      second.find(
        (candidate) => candidate['candidateId'] === first?.['candidateId']
      )
    ).toMatchObject({
      status: 'superseded',
      expectedVersion: (first?.['expectedVersion'] as number) + 1,
      supersededReason: 'newer_event_revision'
    });
    const current = second.find(
      (candidate) => candidate['candidateId'] !== first?.['candidateId']
    );
    expect(current).toMatchObject({
      status: 'pending',
      expectedEtag: 'revision-etag-2'
    });
    const audits = (
      await db.collection('calendar_pilot_audit_events').get()
    ).docs.map((document) => document.data());
    expect(audits).toContainEqual(
      expect.objectContaining({
        action: 'calendar_candidate_superseded',
        candidateId: first?.['candidateId']
      })
    );

    // A decided candidate keeps its decision when a later revision arrives.
    await db
      .collection('calendar_pilot_candidates')
      .doc(current?.['candidateId'] as string)
      .update({ status: 'rejected' });
    await moved(
      'revision-etag-3',
      '2030-01-02T07:45:00.000Z',
      '2030-01-02T08:15:00.000Z'
    );
    expect(
      (await candidates()).find(
        (candidate) => candidate['candidateId'] === current?.['candidateId']
      )?.['status']
    ).toBe('rejected');
  });

  // The clinic review fences unmatched and conflict candidates to the
  // mirror's current ETag too, so a replaced revision must not leave either
  // one open in the queue.
  it('supersedes an open unmatched or conflict candidate of the replaced revision', async () => {
    const repository = new FirestoreCalendarSyncRepository(
      db,
      'synthetic-pseudonym-key-32-characters-min'
    );
    const revision = (etag: string, startsAt: string, endsAt: string) =>
      new CalendarSyncEngine(
        {
          listEvents: () =>
            Promise.resolve({
              events: [
                {
                  id: 'manual_event_revision',
                  etag,
                  status: 'confirmed' as const,
                  summary: '合成手建事件',
                  start: { dateTime: startsAt },
                  end: { dateTime: endsAt }
                }
              ],
              nextSyncToken: `sync-${etag}`
            })
        },
        repository
      ).run(NOW);
    const byEtag = async (etag: string) =>
      (await db.collection('calendar_pilot_candidates').get()).docs
        .map((document) => document.data())
        .find((candidate) => candidate['expectedEtag'] === etag);

    await revision(
      'manual-rev-1',
      '2026-09-02T14:00:00+08:00',
      '2026-09-02T14:30:00+08:00'
    );
    expect(await byEtag('manual-rev-1')).toMatchObject({
      kind: 'unmatched',
      status: 'unmatched'
    });
    await revision(
      'manual-rev-2',
      '2026-09-02T15:00:00+08:00',
      '2026-09-02T15:30:00+08:00'
    );
    expect(await byEtag('manual-rev-1')).toMatchObject({
      status: 'superseded',
      supersededReason: 'newer_event_revision'
    });
    expect(await byEtag('manual-rev-2')).toMatchObject({
      status: 'unmatched'
    });

    // An unlinked unmatched candidate a reviewer accepted becomes `conflict`
    // and stays open behind the same fence.
    await db
      .collection('calendar_pilot_candidates')
      .doc((await byEtag('manual-rev-2'))?.['candidateId'] as string)
      .update({ status: 'conflict' });
    await revision(
      'manual-rev-3',
      '2026-09-02T16:00:00+08:00',
      '2026-09-02T16:30:00+08:00'
    );
    expect(await byEtag('manual-rev-2')).toMatchObject({
      status: 'superseded'
    });
    expect(await byEtag('manual-rev-3')).toMatchObject({
      status: 'unmatched'
    });
  });
});
