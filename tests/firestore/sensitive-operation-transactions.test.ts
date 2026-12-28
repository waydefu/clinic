import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  OPERATIONAL_ROLES,
  resolveApprovedBusinessDeliveryPolicy
} from '@beauessence/domain';
import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import {
  getFirestore,
  type DocumentReference,
  type Firestore,
  type Transaction
} from 'firebase-admin/firestore';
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

import { AppointmentApplicationService } from '../../apps/api/src/appointments/appointment.application-service.js';
import {
  SensitiveOperationGate,
  type SensitiveOperationCheck
} from '../../apps/api/src/auth/step-up/sensitive-operation-gate.js';
import { BusinessDeliveryApplicationService } from '../../apps/api/src/business-delivery/business-delivery.application-service.js';
import { BusinessExportApplicationService } from '../../apps/api/src/business-delivery/business-export.application-service.js';
import { BusinessRetentionApplicationService } from '../../apps/api/src/business-delivery/business-retention.application-service.js';
import { BusinessTerminationApplicationService } from '../../apps/api/src/business-delivery/business-termination.application-service.js';
import {
  COLLECTIONS,
  FirestoreBookingRepository
} from '../../apps/api/src/firestore/booking.repository.js';
import {
  EXPORT_COLLECTIONS,
  FirestoreBusinessExportRepository
} from '../../apps/api/src/firestore/business-delivery-export.repository.js';
import { FirestoreBusinessRetentionRepository } from '../../apps/api/src/firestore/business-delivery-retention.repository.js';
import { FirestoreBusinessTerminationRepository } from '../../apps/api/src/firestore/business-delivery-termination.repository.js';
import { FirestoreBusinessDeliveryRepository } from '../../apps/api/src/firestore/business-delivery.repository.js';
import { createAppointmentIdempotency } from '../../apps/api/src/idempotency/appointment-idempotency.js';
import { PATIENT_COLLECTIONS } from '../../apps/api/src/patients/patient-directory.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';
import { PASSED_CHECK } from '../helpers/passed-check.js';
import { asSomeoneElse } from '../helpers/strict-transactions.js';

requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

/**
 * STAFF-STEP-UP-2026-12-17: every operation that asks for the code is judged
 * again inside its own transaction. Each one runs here with the real service,
 * the real check and the real repository, and the session or the authenticator
 * is changed at the worst moment: the check has passed, the transaction has
 * not started. Nothing may be written then.
 */
const POLICY = resolveApprovedBusinessDeliveryPolicy(
  'BD-POLICY-2026-09-29',
  'internal_synthetic'
);
const CONFIG = {
  enabled: true,
  policy: POLICY,
  scope: 'internal_synthetic',
  observedSince: '2030-09-01T00:00:00.000Z'
} as const;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = '2031-03-01T00:00:30.000Z';
const ago = (ms: number) => new Date(Date.parse(NOW) - ms).toISOString();
const taipeiDate = (at: string) =>
  new Date(Date.parse(at) + 8 * HOUR).toISOString().slice(0, 10);

const STAFF = {
  actorId: 'actor_alpha',
  actorRole: OPERATIONAL_ROLES[0],
  sessionId: 'session_alpha'
};
const ACTOR_REF = 'a'.repeat(64);
const STEP_UP_ID = 'synthetic_step_up_0001';
const PATIENT = 'patient_alpha';
const APPOINTMENT = 'appointment_alpha';
const SESSION_PATH = `calendar_pilot_sessions/${STAFF.sessionId}`;
const FACTOR_PATH = `staff_step_up_factors/${STAFF.actorId}`;

let app: App;
let db: Firestore;

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    `sensitive-operations-${Date.now()}`
  );
  db = getFirestore(app);
});
afterAll(async () => {
  await wipe();
  await deleteApp(app);
});
beforeEach(async () => {
  await wipe();
  await seedVerification();
});
afterEach(() => vi.restoreAllMocks());

async function wipe(): Promise<void> {
  for (const collection of await db.listCollections())
    await Promise.all(
      (await collection.listDocuments()).map((document) => document.delete())
    );
}

/** Every stored document, so "nothing was written" covers all collections. */
async function dump(): Promise<Record<string, unknown>> {
  const stored: Record<string, unknown> = {};
  for (const collection of await db.listCollections())
    for (const document of (await collection.get()).docs)
      stored[document.ref.path] = document.data();
  return stored;
}

/** A session that entered its code a minute ago, and its authenticator. */
async function seedVerification(): Promise<void> {
  await db.doc(SESSION_PATH).set({
    actorId: STAFF.actorId,
    actorRole: STAFF.actorRole,
    csrfHash: 'a'.repeat(64),
    createdAt: ago(HOUR),
    lastSeenAt: ago(60_000),
    expiresAt: ago(-6 * DAY),
    revokedAt: null,
    stepUpVerifiedAt: ago(60_000),
    stepUpExpiresAt: ago(60_000 - 600_000),
    stepUpId: STEP_UP_ID,
    factorVersion: 1,
    stepUpCounter: 1,
    stepUpFailures: 0
  });
  await db.doc(FACTOR_PATH).set({
    status: 'active',
    factorVersion: 1,
    secretCipher: 'synthetic-cipher',
    lastCounter: 1
  });
}

const endSession = () => db.doc(SESSION_PATH).update({ revokedAt: NOW });
const rebindAuthenticator = () =>
  db.doc(FACTOR_PATH).update({ factorVersion: 2 });

const serverCheck = () =>
  new SensitiveOperationGate(
    'server',
    { assertFresh: () => Promise.reject(new Error('not asked here')) },
    db
  );
const firebaseCheck = () =>
  new SensitiveOperationGate(
    'firebase',
    { assertFresh: () => Promise.resolve() },
    db
  );

const now = () => NOW;
const milestones = (check: SensitiveOperationCheck) =>
  new BusinessDeliveryApplicationService(
    CONFIG,
    new FirestoreBusinessDeliveryRepository(db),
    check,
    now
  );
const exportsOf = (check: SensitiveOperationCheck) =>
  new BusinessExportApplicationService(
    CONFIG,
    new FirestoreBusinessExportRepository(db),
    check,
    now
  );
const retention = (check: SensitiveOperationCheck) =>
  new BusinessRetentionApplicationService(
    CONFIG,
    new FirestoreBusinessRetentionRepository(db),
    check,
    now
  );
const terminations = (check: SensitiveOperationCheck) =>
  new BusinessTerminationApplicationService(
    CONFIG,
    new FirestoreBusinessTerminationRepository(db),
    check,
    now
  );

// ---- stored state each operation starts from ----------------------------

const seedPatient = (extra: object = {}) =>
  db
    .collection(PATIENT_COLLECTIONS.patients)
    .doc(PATIENT)
    .set({
      patientId: PATIENT,
      phoneDigits: '0900000001',
      birthMonthDay: '--05-20',
      legalHold: false,
      ...extra
    });

const seedLaunch = () =>
  new FirestoreBusinessDeliveryRepository(db).acknowledge({
    milestoneId: 'formal_launch',
    idempotencyKey: 'seed-launch-000001',
    expectedVersion: 0,
    evidenceRef: 'evidence_launch',
    launchDate: '2031-02-20',
    actorRef: ACTOR_REF,
    now: ago(DAY),
    policy: POLICY,
    check: PASSED_CHECK
  });

/** A downloaded export, ready to be signed for. */
async function seedExport(at: string): Promise<string> {
  const { exportId } = await new FirestoreBusinessExportRepository(db).create({
    idempotencyKey: 'seed-export-000001',
    from: '2031-01-01',
    to: '2031-01-31',
    startAt: '2030-12-31T16:00:00.000Z',
    endAt: '2031-01-31T16:00:00.000Z',
    actorRef: ACTOR_REF,
    now: at,
    policy: POLICY,
    check: PASSED_CHECK
  });
  await db
    .collection(EXPORT_COLLECTIONS.jobs)
    .doc(exportId)
    .update({ downloadCount: 1 });
  return exportId;
}

const seedNotice = (at: string) =>
  new FirestoreBusinessTerminationRepository(db).create({
    idempotencyKey: 'seed-termination-000001',
    noticeDate: taipeiDate(at),
    actorRef: ACTOR_REF,
    now: at,
    scope: 'internal_synthetic',
    policy: POLICY,
    check: PASSED_CHECK
  });

/** A case whose data is back and whose checklist and retention are done. */
async function seedClosable() {
  const notice = await seedNotice(ago(62 * DAY));
  const repository = new FirestoreBusinessTerminationRepository(db);
  const base = {
    terminationId: notice.terminationId,
    actorRef: ACTOR_REF,
    scope: 'internal_synthetic',
    policy: POLICY,
    check: PASSED_CHECK
  } as const;
  let current = await repository.acknowledge({
    ...base,
    now: ago(31 * DAY),
    request: {
      idempotencyKey: 'seed-return-000001',
      receiptKind: 'data_return',
      exportId: await seedExport(ago(31 * DAY))
    }
  });
  for (const receiptKind of [
    'backup_disposition',
    'audit_disposition',
    'access_revocation'
  ] as const)
    current = await repository.acknowledge({
      ...base,
      now: ago(HOUR),
      request: {
        idempotencyKey: `seed-${receiptKind}-0001`,
        receiptKind,
        evidenceRef: `evidence_${receiptKind}`
      }
    });
  return current;
}

async function seedAppointment(): Promise<void> {
  await seedPatient();
  await db
    .collection(COLLECTIONS.slots)
    .doc('slot_alpha')
    .set({ kind: 'initial', startsAt: ago(-2 * DAY) });
  const request = {
    patientId: PATIENT,
    slotId: 'slot_alpha',
    bookingKind: 'initial',
    itemId: 'service_snoring'
  } as const;
  await new FirestoreBookingRepository(db, {
    syntheticUnpublishedSlots: true
  }).reserve({
    ...request,
    appointmentId: APPOINTMENT,
    requestedAt: ago(DAY),
    audit: {
      actorId: STAFF.actorId,
      actorRole: STAFF.actorRole,
      correlationId: 'corr_seed',
      source: 'api',
      reasonCode: null,
      policyVersion: null
    },
    idempotency: createAppointmentIdempotency({
      ...request,
      key: 'seed_booking_0001',
      actorId: STAFF.actorId
    })
  });
}

// ---- the operations -----------------------------------------------------

interface Operation {
  /** As the decision register lists it. */
  readonly name: string;
  /** The service method that asks for the code. */
  readonly entry: string;
  /** The domain planner takes `reauthenticated` for this one. */
  readonly planned?: true;
  /** Seeds the stored state, then returns the call a manager makes. */
  readonly prepare: () => Promise<
    (check: SensitiveOperationCheck) => Promise<unknown>
  >;
}

const legalHold = (hold: boolean): Operation['prepare'] => {
  return async () => {
    await seedPatient({ legalHold: !hold });
    return (check) =>
      retention(check).setLegalHold(
        {
          idempotencyKey: 'run-legal-hold-0001',
          patientId: PATIENT,
          hold,
          reasonCode: 'other'
        },
        undefined,
        STAFF
      );
  };
};

const OPERATIONS: readonly Operation[] = [
  {
    name: 'confirm a milestone',
    entry: 'BusinessDeliveryApplicationService.acknowledge',
    prepare: () =>
      Promise.resolve((check) =>
        milestones(check).acknowledge(
          'formal_launch',
          {
            idempotencyKey: 'run-milestone-0001',
            expectedVersion: 0,
            evidenceRef: 'evidence_alpha',
            launchDate: '2031-02-20'
          },
          'token',
          STAFF
        )
      )
  },
  {
    name: 'correct the launch date',
    entry: 'BusinessDeliveryApplicationService.correctLaunchDate',
    prepare: async () => {
      await seedLaunch();
      return (check) =>
        milestones(check).correctLaunchDate(
          {
            idempotencyKey: 'run-correction-0001',
            expectedVersion: 1,
            launchDate: '2031-02-18',
            reasonCode: 'wrong_date'
          },
          'token',
          STAFF
        );
    }
  },
  {
    name: 'create an export',
    entry: 'BusinessExportApplicationService.create',
    prepare: () =>
      Promise.resolve((check) =>
        exportsOf(check).create(
          {
            idempotencyKey: 'run-export-000001',
            format: 'csv',
            from: '2031-02-01',
            to: '2031-02-28'
          },
          'token',
          STAFF
        )
      )
  },
  {
    name: 'download an export',
    entry: 'BusinessExportApplicationService.download',
    prepare: async () => {
      const exportId = await seedExport(ago(HOUR));
      return (check) => exportsOf(check).download(exportId, STAFF);
    }
  },
  {
    name: 'archive a patient',
    entry: 'BusinessRetentionApplicationService.archive',
    planned: true,
    prepare: async () => {
      await seedPatient();
      return (check) =>
        retention(check).archive(
          { idempotencyKey: 'run-archive-000001', patientId: PATIENT },
          'token',
          STAFF
        );
    }
  },
  {
    name: 'permanently delete a patient',
    entry: 'BusinessRetentionApplicationService.permanentlyDelete',
    planned: true,
    prepare: async () => {
      await seedPatient({
        archivedAt: ago(40 * DAY),
        archivedByRef: ACTOR_REF,
        restorableUntil: ago(10 * DAY)
      });
      return (check) =>
        retention(check).permanentlyDelete(
          {
            idempotencyKey: 'run-delete-0000001',
            patientId: PATIENT,
            reasonCode: 'patient_request'
          },
          'token',
          STAFF
        );
    }
  },
  {
    name: 'set a legal hold',
    entry: 'BusinessRetentionApplicationService.setLegalHold',
    prepare: legalHold(true)
  },
  {
    name: 'clear a legal hold',
    entry: 'BusinessRetentionApplicationService.setLegalHold',
    prepare: legalHold(false)
  },
  {
    name: 'open a termination',
    entry: 'BusinessTerminationApplicationService.create',
    planned: true,
    prepare: () =>
      Promise.resolve((check) =>
        terminations(check).create(
          {
            idempotencyKey: 'run-termination-0001',
            noticeDate: taipeiDate(NOW)
          },
          'token',
          STAFF
        )
      )
  },
  {
    name: 'sign for a termination step',
    entry: 'BusinessTerminationApplicationService.acknowledge',
    planned: true,
    prepare: async () => {
      const { terminationId } = await seedNotice(ago(31 * DAY));
      const exportId = await seedExport(ago(HOUR));
      return (check) =>
        terminations(check).acknowledge(
          terminationId,
          {
            idempotencyKey: 'run-return-000001',
            receiptKind: 'data_return',
            exportId
          },
          'token',
          STAFF
        );
    }
  },
  {
    name: 'close a termination',
    entry: 'BusinessTerminationApplicationService.close',
    planned: true,
    prepare: async () => {
      const { terminationId, version } = await seedClosable();
      return (check) =>
        terminations(check).close(
          terminationId,
          { idempotencyKey: 'run-close-0000001', expectedVersion: version },
          'token',
          STAFF
        );
    }
  },
  {
    name: 'cancel a termination',
    entry: 'BusinessTerminationApplicationService.cancel',
    planned: true,
    prepare: async () => {
      const { terminationId, version } = await seedNotice(ago(DAY));
      return (check) =>
        terminations(check).cancel(
          terminationId,
          {
            idempotencyKey: 'run-cancel-0000001',
            expectedVersion: version,
            reasonCode: 'opened_by_mistake'
          },
          'token',
          STAFF
        );
    }
  },
  {
    name: 'delete an appointment',
    entry: 'AppointmentApplicationService.delete',
    prepare: async () => {
      await seedAppointment();
      return (check) =>
        new AppointmentApplicationService(
          new FirestoreBookingRepository(db, {
            syntheticUnpublishedSlots: true
          }),
          { assertCanDelete: () => Promise.resolve() } as never,
          { next: () => 'id_alpha' },
          { nowUtc: now },
          { next: () => 'corr_alpha' },
          undefined,
          undefined,
          check
        ).delete(
          APPOINTMENT,
          {
            idempotencyKey: 'run_delete_booking_0001',
            reasonCode: 'created_in_error'
          },
          undefined,
          STAFF
        );
    }
  }
];

// ---- watching the transaction -------------------------------------------

/** One list per attempt: the paths of each read, or `query`. */
type Attempts = string[][][];

function watched(transaction: Transaction, reads: string[][]): Transaction {
  return new Proxy(transaction, {
    get(target, name) {
      const value: unknown = Reflect.get(target, name, target);
      if (typeof value !== 'function') return value;
      const call = (value as (...args: unknown[]) => unknown).bind(target);
      if (name !== 'get' && name !== 'getAll') return call;
      return (...args: unknown[]) => {
        reads.push(
          args.map((arg) => (arg as Partial<DocumentReference>).path ?? 'query')
        );
        return call(...args);
      };
    }
  });
}

/**
 * Records what every transaction reads. `opening` runs after the check passed
 * and before the transaction starts; with `conflict`, the first attempt is
 * thrown away the way Firestore reports contention and `retrying` runs before
 * the next one reads anything.
 */
function watchTransactions(
  hooks: {
    readonly opening?: () => Promise<unknown>;
    readonly conflict?: { readonly retrying: () => Promise<unknown> };
  } = {}
): Attempts {
  const attempts: Attempts = [];
  const open = db.runTransaction.bind(db);
  vi.spyOn(db, 'runTransaction').mockImplementation(async (body, options) => {
    await hooks.opening?.();
    return open(async (transaction) => {
      const reads: string[][] = [];
      attempts.push(reads);
      if (attempts.length === 2)
        await asSomeoneElse(() => hooks.conflict?.retrying());
      const result = await body(watched(transaction, reads));
      if (hooks.conflict !== undefined && attempts.length === 1)
        throw Object.assign(new Error('synthetic contention'), { code: 10 });
      return result;
    }, options);
  });
  return attempts;
}

describe.each(OPERATIONS)('$name', ({ name, prepare }) => {
  it('confirms the code as its first read, then writes and names the verification', async () => {
    const run = await prepare();
    const before = await dump();
    const attempts = watchTransactions();

    await run(serverCheck());

    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.[0]).toEqual([SESSION_PATH, FACTOR_PATH]);
    const after = await dump();
    expect(after).not.toEqual(before);
    const { [SESSION_PATH]: _session, ...business } = after;
    expect(JSON.stringify(business)).toContain(STEP_UP_ID);
  });

  it.each([
    ['the session is ended', endSession, 'AUTHENTICATION_REQUIRED'],
    ['the authenticator is bound anew', rebindAuthenticator, 'STEP_UP_REQUIRED']
  ])(
    'is refused and writes nothing when %s after the check passed',
    async (_change, change, apiCode) => {
      const run = await prepare();
      let before: unknown;
      const attempts = watchTransactions({
        opening: async () => {
          await change();
          before = await dump();
        }
      });

      await expect(run(serverCheck())).rejects.toMatchObject({ apiCode });

      expect(attempts).toHaveLength(1);
      expect(await dump()).toEqual(before);
    }
  );

  it('confirms again when Firestore runs the transaction again', async () => {
    const run = await prepare();
    let before: unknown;
    const attempts = watchTransactions({
      conflict: {
        retrying: async () => {
          await endSession();
          before = await dump();
        }
      }
    });

    await expect(run(serverCheck())).rejects.toMatchObject({
      apiCode: 'AUTHENTICATION_REQUIRED'
    });

    expect(attempts).toHaveLength(2);
    expect(await dump()).toEqual(before);
  });

  // A download has no key: each one is meant to count.
  it.skipIf(name === 'download an export')(
    'answers the same request again without writing',
    async () => {
      const run = await prepare();
      await run(firebaseCheck());
      const before = await dump();
      await expect(run(firebaseCheck())).resolves.toBeDefined();
      expect(await dump()).toEqual(before);
    }
  );

  it('reads and records nothing about a code in firebase mode', async () => {
    const run = await prepare();
    const before = await dump();
    const attempts = watchTransactions();

    await run(firebaseCheck());

    expect(attempts.flat(2)).not.toContain(SESSION_PATH);
    const after = await dump();
    expect(after).not.toEqual(before);
    const { [SESSION_PATH]: _session, ...business } = after;
    expect(JSON.stringify(business)).not.toContain('stepUpId');
  });
});

describe('the domain planners', () => {
  it.each(OPERATIONS.filter(({ planned }) => planned))(
    '$name: refused when the transaction did not confirm who is there',
    async ({ prepare }) => {
      const run = await prepare();
      const before = await dump();
      const attempts = watchTransactions();
      const passed = {
        reauthenticated: true,
        confirm: () => Promise.resolve({ reauthenticated: false })
      };

      await expect(
        run({
          assertFresh: () => Promise.resolve(passed),
          assertServerStepUp: () => Promise.resolve(passed)
        })
      ).rejects.toThrow();

      expect(attempts).toHaveLength(1);
      expect(await dump()).toEqual(before);
    }
  );
});

describe('the list above', () => {
  const API = fileURLToPath(new URL('../../apps/api/src/', import.meta.url));
  const sources = readdirSync(API, { recursive: true, encoding: 'utf8' })
    .filter(
      (file) =>
        file.endsWith('.ts') &&
        !file.endsWith('.test.ts') &&
        !file.startsWith('auth/step-up/')
    )
    .map((file) => readFileSync(`${API}${file}`, 'utf8'));

  it('names every method that asks for the code, so a new one has to prove its transaction', () => {
    const asking = sources.flatMap((source) =>
      [...source.matchAll(/\bassertSensitive(?:ServerOnly)?\(/g)].map(
        ({ index }) => {
          const above = source.slice(0, index);
          const last = (pattern: RegExp) =>
            [...above.matchAll(pattern)].at(-1)?.[1];
          return `${last(/^export class (\w+)/gm)}.${last(/^ {2}(?:public |private )?(?:async )?(\w+)\(/gm)}`;
        }
      )
    );
    expect(asking.length).toBeGreaterThan(0);
    expect([...new Set(asking)].sort()).toEqual(
      [...new Set(OPERATIONS.map(({ entry }) => entry))].sort()
    );
  });

  it('is complete because nothing outside the shared helpers calls the check itself', () => {
    expect(
      sources.filter((source) =>
        /\.(?:assertFresh|assertServerStepUp)\(/.test(source)
      )
    ).toEqual([]);
  });
});
