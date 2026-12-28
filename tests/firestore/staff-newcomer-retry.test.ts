import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { AppointmentApplicationService } from '../../apps/api/src/appointments/appointment.application-service.js';
import {
  COLLECTIONS,
  FirestoreBookingRepository
} from '../../apps/api/src/firestore/booking.repository.js';
import {
  FirestorePatientDirectory,
  PATIENT_COLLECTIONS
} from '../../apps/api/src/patients/patient-directory.js';
import { createRbacAppointmentPolicy } from '../../apps/api/src/platform/authorization/rbac-appointment-policy.js';
import type { CandidateRole } from '../../apps/api/src/platform/authorization/rbac.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';
import type { CreateAppointmentRequest } from '../../packages/contracts/src/index.js';
import { firebaseModeGate } from '../helpers/firebase-mode-gate.js';

requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

const NOW = '2029-12-15T09:00:00.000Z';
const STAFF = { actorId: 'actor_front_desk_001', actorRole: 'front_desk' };
const NEWCOMER: CreateAppointmentRequest = {
  idempotencyKey: 'booking-idempotency-0109',
  slotId: 'slot_20300102_1200',
  serviceId: 'service_snoring',
  bookingKind: 'initial',
  noticeChannel: 'phone',
  intake: {
    name: '合成新客人',
    phone: '0912000009',
    birthDate: '--05-20',
    nationality: 'domestic'
  }
};

let app: App;
let db: Firestore;
let next = 0;

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    `newcomer-${Date.now()}`
  );
  db = getFirestore(app);
});
afterAll(() => deleteApp(app));
beforeEach(async () => {
  for (const collection of new Set([
    ...Object.values(COLLECTIONS),
    ...Object.values(PATIENT_COLLECTIONS)
  ]))
    await Promise.all(
      (await db.collection(collection).listDocuments()).map((document) =>
        document.delete()
      )
    );
  await db
    .collection(COLLECTIONS.schedules)
    .doc('current')
    .set({
      schemaVersion: 1,
      publishedVersion: 1,
      publishedAt: NOW,
      schedule: {
        timeZone: 'Asia/Taipei',
        weeklyAvailability: [
          {
            weekday: 3,
            intervals: [{ startLocalTime: '12:00', endLocalTime: '20:30' }]
          }
        ],
        dateExceptions: []
      }
    });
});

/** Holds the first `count` look-ups until all of them have answered. */
class HeldDirectory extends FirestorePatientDirectory {
  private readonly held: (() => void)[] = [];
  private seen = 0;
  public constructor(
    store: Firestore,
    private readonly count: number
  ) {
    super(store);
  }
  public override async prepareIntake(
    ...input: Parameters<FirestorePatientDirectory['prepareIntake']>
  ) {
    const prepared = await super.prepareIntake(...input);
    this.seen += 1;
    if (this.seen > this.count) return prepared;
    await new Promise<void>((release) => {
      this.held.push(release);
      if (this.held.length === this.count) this.held.forEach((go) => go());
    });
    return prepared;
  }
}

function service(directory = new FirestorePatientDirectory(db)) {
  const ids = { next: () => `opaque_${(next += 1)}` };
  return new AppointmentApplicationService(
    new FirestoreBookingRepository(db),
    createRbacAppointmentPolicy(
      (context) => context.actorRole as CandidateRole
    ),
    ids,
    { nowUtc: () => NOW },
    ids,
    directory,
    undefined,
    firebaseModeGate()
  );
}

const sizes = async () => [
  (await db.collection(COLLECTIONS.appointments).get()).size,
  (await db.collection(PATIENT_COLLECTIONS.patients).get()).size
];

describe('staff booking for a newcomer, sent again', () => {
  it('gives both requests the same booking when the first is still being handled', async () => {
    const booking = service(new HeldDirectory(db, 2));

    const [first, second] = await Promise.all([
      booking.create(NEWCOMER, STAFF),
      booking.create(NEWCOMER, STAFF)
    ]);

    expect(second).toEqual(first);
    expect(await sizes()).toEqual([1, 1]);
    // And once more after both answers.
    await expect(booking.create(NEWCOMER, STAFF)).resolves.toEqual(first);
    expect(await sizes()).toEqual([1, 1]);
  });

  it.each([
    [
      'another time',
      { slotId: 'slot_20300102_1230' },
      'IDEMPOTENCY_KEY_REUSED'
    ],
    [
      'another phone',
      { intake: { ...NEWCOMER.intake, phone: '0912000010' } },
      'IDEMPOTENCY_KEY_REUSED'
    ],
    [
      'another name',
      { intake: { ...NEWCOMER.intake, name: '合成另一位' } },
      'PATIENT_IDENTITY_AMBIGUOUS'
    ]
  ])('refuses the same key for %s', async (_case, change, code) => {
    const booking = service();
    await booking.create(NEWCOMER, STAFF);

    await expect(
      booking.create(
        { ...NEWCOMER, ...change } as CreateAppointmentRequest,
        STAFF
      )
    ).rejects.toMatchObject({ code });

    expect(await sizes()).toEqual([1, 1]);
  });

  it('refuses the same key for another name while the first is still being handled', async () => {
    const booking = service(new HeldDirectory(db, 2));

    const settled = await Promise.allSettled([
      booking.create(NEWCOMER, STAFF),
      booking.create(
        {
          ...NEWCOMER,
          intake: { ...NEWCOMER.intake, name: '合成另一位' }
        } as CreateAppointmentRequest,
        STAFF
      )
    ]);

    const refused = settled.filter((item) => item.status === 'rejected');
    expect(refused).toHaveLength(1);
    expect(refused[0]?.reason).toMatchObject({
      code: 'IDEMPOTENCY_KEY_REUSED'
    });
    expect(await sizes()).toEqual([1, 1]);
  });
});
