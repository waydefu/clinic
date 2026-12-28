import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import {
  getFirestore,
  Timestamp,
  type Firestore
} from 'firebase-admin/firestore';
import {
  DomainError,
  resolveApprovedBusinessDeliveryPolicy
} from '@beauessence/domain';
import type { BusinessTerminationResponse } from '@beauessence/contracts';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from 'vitest';

import { BusinessTerminationResponseSchema } from '../../packages/contracts/src/business-delivery.js';
import {
  EXPORT_COLLECTIONS,
  FirestoreBusinessExportRepository,
  type CreateExportCommand
} from '../../apps/api/src/firestore/business-delivery-export.repository.js';
import {
  FirestoreBusinessTerminationRepository,
  TERMINATION_COLLECTIONS,
  type AcknowledgeTerminationCommand,
  type CancelTerminationCommand,
  type CloseTerminationCommand,
  type CreateTerminationCommand
} from '../../apps/api/src/firestore/business-delivery-termination.repository.js';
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
const PRODUCTION_REPLAY_POLICY = {
  ...POLICY,
  applicableScopes: ['production'] as const
};
const ACTOR = 'a'.repeat(64);
const NOTICE_AT = '2030-10-20T04:00:00.000Z';
const NOTICE_DATE = '2030-10-20';
const NOTICE_DUE = '2030-11-19T04:00:00.000Z';
const RETENTION_DUE = '2030-12-19T04:00:00.000Z';
const HOUR = 3_600_000;
const at = (value: string, offsetMs: number) =>
  new Date(Date.parse(value) + offsetMs).toISOString();

let app: App;
let db: Firestore;
let exports: FirestoreBusinessExportRepository;
let terminations: FirestoreBusinessTerminationRepository;

function createTerminationCommand(
  overrides: Partial<CreateTerminationCommand> = {}
): CreateTerminationCommand {
  return {
    idempotencyKey: 'termination-key-00000001',
    noticeDate: NOTICE_DATE,
    actorRef: ACTOR,
    now: NOTICE_AT,
    scope: 'internal_synthetic',
    policy: POLICY,
    check: PASSED_CHECK,
    ...overrides
  };
}

function createExportCommand(
  overrides: Partial<CreateExportCommand> = {}
): CreateExportCommand {
  return {
    idempotencyKey: 'termination-export-00000001',
    from: NOTICE_DATE,
    to: NOTICE_DATE,
    startAt: '2030-10-19T16:00:00.000Z',
    endAt: '2030-10-20T16:00:00.000Z',
    actorRef: ACTOR,
    now: NOTICE_DUE,
    policy: POLICY,
    check: PASSED_CHECK,
    ...overrides
  };
}

async function downloadedExport(overrides: Partial<CreateExportCommand> = {}) {
  const command = createExportCommand(overrides);
  const job = await exports.create(command);
  const downloaded = await exports.download(
    job.exportId,
    ACTOR,
    command.now,
    PASSED_CHECK
  );
  expect(downloaded).toBeDefined();
  return job;
}

function acknowledgement(
  terminationId: string,
  request: AcknowledgeTerminationCommand['request'],
  now: string
): AcknowledgeTerminationCommand {
  return {
    terminationId,
    request,
    actorRef: ACTOR,
    now,
    scope: 'internal_synthetic',
    policy: POLICY,
    check: PASSED_CHECK
  };
}

function closeCommand(
  terminationId: string,
  expectedVersion: number,
  now: string,
  idempotencyKey = 'termination-close-00000001'
): CloseTerminationCommand {
  return {
    terminationId,
    idempotencyKey,
    expectedVersion,
    actorRef: ACTOR,
    now,
    scope: 'internal_synthetic',
    policy: POLICY,
    check: PASSED_CHECK
  };
}

function cancelCommand(
  terminationId: string,
  overrides: Partial<CancelTerminationCommand> = {}
): CancelTerminationCommand {
  return {
    terminationId,
    idempotencyKey: 'termination-cancel-0000001',
    expectedVersion: 1,
    reasonCode: 'opened_by_mistake',
    actorRef: 'b'.repeat(64),
    now: at(NOTICE_AT, HOUR),
    scope: 'internal_synthetic',
    policy: POLICY,
    check: PASSED_CHECK,
    ...overrides
  };
}

// A case stored before the one-notice rule, when several could be open at
// once. Written straight to the emulator because create() now refuses it.
async function legacyCase(
  digit: string,
  overrides: Record<string, unknown> = {}
): Promise<string> {
  const terminationId = `term_${digit.repeat(40)}`;
  await db
    .collection(TERMINATION_COLLECTIONS.records)
    .doc(terminationId)
    .set({
      terminationId,
      state: 'termination_pending',
      noticeDate: NOTICE_DATE,
      noticeStartedAt: NOTICE_AT,
      noticeDueAt: NOTICE_DUE,
      noticeExceptionReference: null,
      returnManifestReference: null,
      recipientConfirmationReference: null,
      returnCompletedAt: null,
      controlledRetentionUntil: null,
      receipts: [],
      version: 1,
      createdAt: NOTICE_AT,
      createdByRef: ACTOR,
      updatedAt: NOTICE_AT,
      closeReviewRequestedAt: null,
      policyVersion: POLICY.version,
      scope: 'internal_synthetic',
      ...overrides
    });
  return terminationId;
}

async function wipe(): Promise<void> {
  for (const collection of [
    ...Object.values(TERMINATION_COLLECTIONS),
    ...Object.values(EXPORT_COLLECTIONS)
  ]) {
    const documents = await db.collection(collection).listDocuments();
    await Promise.all(documents.map((document) => document.delete()));
  }
}

// Compare complete synthetic documents and their write timestamps, not merely
// counts. A refused acknowledgement must leave no receipt, claim, log or
// export mutation, including a write that happens to preserve the same data.
async function storedDeliveryState() {
  return Promise.all(
    [
      ...Object.values(TERMINATION_COLLECTIONS),
      ...Object.values(EXPORT_COLLECTIONS)
    ].map(async (collection) => ({
      collection,
      documents: (await db.collection(collection).get()).docs.map((doc) => ({
        id: doc.id,
        data: doc.data(),
        updateTime: doc.updateTime
      }))
    }))
  );
}

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    `business-termination-${Date.now()}`
  );
  db = getFirestore(app);
  exports = new FirestoreBusinessExportRepository(db);
  terminations = new FirestoreBusinessTerminationRepository(db);
});

afterAll(async () => {
  await wipe();
  await deleteApp(app);
});

beforeEach(wipe);

describe('business termination notice and receipts', () => {
  // Two at the same moment read no case yet; only these documents, which both
  // must write, make one of them start over.
  it('writes the documents that keep one notice per scope and one case per export', async () => {
    const { terminationId } = await terminations.create(
      createTerminationCommand()
    );
    const { exportId } = await downloadedExport();
    await terminations.acknowledge(
      acknowledgement(
        terminationId,
        {
          idempotencyKey: 'termination-ack-claims-001',
          receiptKind: 'data_return',
          exportId
        },
        NOTICE_DUE
      )
    );
    const claims = async (collection: string) =>
      (await db.collection(collection).get()).docs.map((item) => item.data());
    expect(await claims(TERMINATION_COLLECTIONS.guards)).toEqual([
      expect.objectContaining({ scope: 'internal_synthetic', terminationId })
    ]);
    expect(await claims(TERMINATION_COLLECTIONS.exportReceipts)).toEqual([
      expect.objectContaining({ exportId, terminationId })
    ]);
  });

  it('records a manager-started notice, preserves idempotency, and rejects key reuse', async () => {
    const command = createTerminationCommand();
    const created = await terminations.create(command);
    expect(created).toMatchObject({
      state: 'termination_pending',
      noticeDate: NOTICE_DATE,
      noticeStartedAt: NOTICE_AT,
      noticeDueAt: NOTICE_DUE,
      version: 1,
      closeReadiness: {
        ready: false,
        missingSteps: expect.arrayContaining(['data_return'])
      }
    });
    await expect(
      terminations.get(created.terminationId, NOTICE_AT, 'production')
    ).resolves.toBeUndefined();
    const replay = await terminations.create(command);
    expect(replay).toMatchObject({
      terminationId: created.terminationId,
      version: 1,
      replayed: true
    });
    const nextTaipeiDayReplay = await terminations.create({
      ...command,
      now: '2030-10-20T16:00:00.000Z'
    });
    expect(nextTaipeiDayReplay).toMatchObject({
      terminationId: created.terminationId,
      noticeStartedAt: NOTICE_AT,
      replayed: true
    });
    await expect(
      terminations.create({
        ...command,
        idempotencyKey: 'termination-key-stale-date-001',
        now: '2030-10-20T16:00:00.000Z'
      })
    ).rejects.toBeInstanceOf(DomainError);
    await expect(
      terminations.create({
        ...command,
        scope: 'production',
        policy: PRODUCTION_REPLAY_POLICY
      })
    ).rejects.toBeInstanceOf(ConflictError);
    await expect(
      terminations.create({ ...command, noticeDate: '2030-10-21' })
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it('rejects return acknowledgement before the 30-day notice boundary', async () => {
    const created = await terminations.create(createTerminationCommand());
    const job = await downloadedExport();
    await expect(
      terminations.acknowledge(
        acknowledgement(
          created.terminationId,
          {
            idempotencyKey: 'termination-ack-early-00001',
            receiptKind: 'data_return',
            exportId: job.exportId
          },
          at(NOTICE_DUE, -1)
        )
      )
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it('uses only a downloaded server export job hash and rejects invalid receipts', async () => {
    const created = await terminations.create(createTerminationCommand());
    const job = await downloadedExport();
    const ackCommand = acknowledgement(
      created.terminationId,
      {
        idempotencyKey: 'termination-ack-valid-0001',
        receiptKind: 'data_return',
        exportId: job.exportId
      },
      NOTICE_DUE
    );
    const ack = await terminations.acknowledge(ackCommand);
    expect(ack).toMatchObject({
      state: 'controlled_retention',
      version: 2,
      controlledRetentionUntil: RETENTION_DUE,
      receipts: [
        {
          receiptKind: 'data_return',
          exportId: job.exportId,
          actorRef: ACTOR,
          acknowledgedAt: NOTICE_DUE,
          sha256: job.sha256,
          from: job.from,
          to: job.to,
          rowCount: job.rowCount,
          byteLength: job.byteLength
        }
      ]
    });
    expect(await terminations.acknowledge(ackCommand)).toMatchObject({
      replayed: true,
      version: 2,
      receipts: ack.receipts
    });
    await expect(
      terminations.acknowledge({
        ...ackCommand,
        scope: 'production',
        policy: PRODUCTION_REPLAY_POLICY
      })
    ).rejects.toBeInstanceOf(ConflictError);
    const storedReceipt = await db
      .collection(TERMINATION_COLLECTIONS.exportReceipts)
      .doc(job.exportId)
      .get();
    expect(storedReceipt.data()).toMatchObject({
      terminationId: created.terminationId,
      actorRef: ACTOR,
      acknowledgedAt: NOTICE_DUE,
      sha256: job.sha256,
      from: job.from,
      to: job.to,
      rowCount: job.rowCount,
      byteLength: job.byteLength
    });
    const auditLogs = await db
      .collection(TERMINATION_COLLECTIONS.log)
      .where('terminationId', '==', created.terminationId)
      .get();
    expect(auditLogs.size).toBe(2);
    const auditEvents = auditLogs.docs.map((document) => document.data());
    for (const event of auditEvents) {
      expect(Object.keys(event).sort()).toEqual(
        [
          'schemaVersion',
          'terminationId',
          'action',
          'actorRef',
          'at',
          'idempotencyKeyHash',
          'version',
          'requestHash',
          'result'
        ].sort()
      );
      expect(
        BusinessTerminationResponseSchema.safeParse(event['result']).success
      ).toBe(true);
    }
    expect(auditEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: 'created',
          actorRef: ACTOR,
          at: NOTICE_AT,
          version: 1,
          idempotencyKeyHash: expect.stringMatching(/^[a-f0-9]{64}$/)
        }),
        expect.objectContaining({
          action: 'acknowledged',
          actorRef: ACTOR,
          at: NOTICE_DUE,
          version: 2,
          idempotencyKeyHash: expect.stringMatching(/^[a-f0-9]{64}$/)
        })
      ])
    );
    expect(JSON.stringify(auditEvents)).not.toContain(
      'termination-ack-valid-0001'
    );

    const badId = `exp_${'f'.repeat(40)}`;
    await db
      .collection(EXPORT_COLLECTIONS.jobs)
      .doc(badId)
      .set({
        schemaVersion: 1,
        exportId: badId,
        format: 'csv',
        sha256: 'not-a-hash',
        downloadCount: 1,
        revokedAt: null,
        purgeAt: new Date('2031-01-01T00:00:00.000Z')
      });
    const other = await legacyCase('d');
    await expect(
      terminations.acknowledge(
        acknowledgement(
          other,
          {
            idempotencyKey: 'termination-ack-badhash-00001',
            receiptKind: 'data_return',
            exportId: badId
          },
          NOTICE_DUE
        )
      )
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it('prevents one export receipt from being assigned to two termination cases', async () => {
    const job = await downloadedExport();
    const first = await terminations.create(createTerminationCommand());
    const second = await legacyCase('d');
    const request = {
      idempotencyKey: 'termination-ack-crosscase-001',
      receiptKind: 'data_return' as const,
      exportId: job.exportId
    };
    await terminations.acknowledge(
      acknowledgement(first.terminationId, request, NOTICE_DUE)
    );
    await expect(
      terminations.acknowledge(acknowledgement(second, request, NOTICE_DUE))
    ).rejects.toBeInstanceOf(ConflictError);
  });
});

describe('business termination data-return receipt coverage', () => {
  it('does not translate a Firestore read failure into a corrupt-export conflict', async () => {
    const created = await terminations.create(createTerminationCommand());
    const job = await downloadedExport();
    const before = await storedDeliveryState();
    const failure = new Error('synthetic Firestore getAll failure');
    const transaction = {
      getAll: vi.fn().mockRejectedValueOnce(failure),
      create: vi.fn(),
      update: vi.fn()
    };
    const failingDb = {
      collection: db.collection.bind(db),
      runTransaction: (
        operation: (value: typeof transaction) => Promise<unknown>
      ) => operation(transaction)
    } as unknown as Firestore;
    const failingRepository = new FirestoreBusinessTerminationRepository(
      failingDb
    );
    await expect(
      failingRepository.acknowledge(
        acknowledgement(
          created.terminationId,
          {
            idempotencyKey: 'termination-ack-read-failure',
            receiptKind: 'data_return',
            exportId: job.exportId
          },
          NOTICE_DUE
        )
      )
    ).rejects.toBe(failure);
    expect(transaction.getAll).toHaveBeenCalledTimes(1);
    expect(transaction.create).not.toHaveBeenCalled();
    expect(transaction.update).not.toHaveBeenCalled();
    expect(await storedDeliveryState()).toEqual(before);
  });

  it.each([
    ['excess download count', { downloadCount: 99 }],
    ['non-integer download count', { downloadCount: NaN }],
    ['unknown recorded policy', { policyVersion: 'synthetic_unknown' }],
    ['invalid range', { from: 'not-a-date' }],
    [
      'purge later than approved',
      { purgeAt: Timestamp.fromMillis(Date.parse(NOTICE_DUE) + 8 * 24 * HOUR) }
    ],
    ['different export identity', { exportId: `exp_${'f'.repeat(40)}` }]
  ])('refuses %s before any receipt, log or export write', async (_, patch) => {
    const created = await terminations.create(createTerminationCommand());
    const job = await downloadedExport();
    await db
      .collection(EXPORT_COLLECTIONS.jobs)
      .doc(job.exportId)
      .update(patch);
    const before = await storedDeliveryState();

    await expect(
      terminations.acknowledge(
        acknowledgement(
          created.terminationId,
          {
            idempotencyKey: 'termination-ack-corrupt-0001',
            receiptKind: 'data_return',
            exportId: job.exportId
          },
          NOTICE_DUE
        )
      )
    ).rejects.toBeInstanceOf(ConflictError);
    expect(await storedDeliveryState()).toEqual(before);
  });

  it.each([
    ['BD-POLICY-2026-09-29', 1],
    ['BD-POLICY-2026-09-29', 3],
    ['BD-POLICY-2026-11-24', 1],
    ['BD-POLICY-2026-11-24', 3]
  ] as const)(
    'accepts a %s export with %i download(s) after download expiry but before purge',
    async (policyVersion, count) => {
      const created = await terminations.create(createTerminationCommand());
      const job = await downloadedExport({
        policy: resolveApprovedBusinessDeliveryPolicy(
          policyVersion,
          'internal_synthetic'
        )
      });
      for (let i = 1; i < count; i++) {
        await exports.download(job.exportId, ACTOR, NOTICE_DUE, PASSED_CHECK);
      }
      const command = acknowledgement(
        created.terminationId,
        {
          idempotencyKey: 'termination-ack-expired-0001',
          receiptKind: 'data_return',
          exportId: job.exportId
        },
        at(NOTICE_DUE, 25 * HOUR)
      );
      const result = await terminations.acknowledge(command);
      expect(result).toMatchObject({
        state: 'controlled_retention',
        version: 2,
        receipts: [
          {
            receiptKind: 'data_return',
            exportId: job.exportId,
            sha256: job.sha256,
            from: job.from,
            to: job.to,
            rowCount: job.rowCount,
            byteLength: job.byteLength
          }
        ]
      });
      expect(
        await terminations.acknowledge({
          ...command,
          request: {
            ...command.request,
            idempotencyKey: 'termination-ack-duplicate-0001'
          }
        })
      ).toMatchObject({
        replayed: true,
        version: result.version,
        receipts: result.receipts
      });

      // Simulate the physical removal of the export chunks in the disposable
      // emulator. Exact acknowledgement replay must not require file contents
      // or another download and must not write again.
      for (const chunk of (await db.collection(EXPORT_COLLECTIONS.chunks).get())
        .docs) {
        await chunk.ref.delete();
      }
      const afterPurge = at(NOTICE_DUE, 8 * 24 * HOUR);
      expect((await exports.get(job.exportId, afterPurge))?.status).toBe(
        'purged'
      );
      const beforeReplay = await storedDeliveryState();
      expect(
        await terminations.acknowledge({ ...command, now: afterPurge })
      ).toEqual({ ...result, replayed: true });
      expect(await storedDeliveryState()).toEqual(beforeReplay);
      await expect(
        terminations.acknowledge({
          ...command,
          now: afterPurge,
          request: {
            ...command.request,
            idempotencyKey: 'termination-ack-new-key-0001'
          }
        })
      ).rejects.toBeInstanceOf(ConflictError);
      expect(await storedDeliveryState()).toEqual(beforeReplay);
    }
  );

  it('records the range, row count and byte length so a narrow or empty export is visible', async () => {
    const created = await terminations.create(createTerminationCommand());
    // A one-day export of an empty database is accepted (completeness is an
    // open owner decision), but the receipt must say exactly what it was.
    const job = await downloadedExport();
    expect(job).toMatchObject({
      from: NOTICE_DATE,
      to: NOTICE_DATE,
      rowCount: 0
    });
    expect(job.byteLength).toBeGreaterThan(0);

    const ack = await terminations.acknowledge(
      acknowledgement(
        created.terminationId,
        {
          idempotencyKey: 'termination-ack-coverage-001',
          receiptKind: 'data_return',
          exportId: job.exportId
        },
        NOTICE_DUE
      )
    );
    expect(ack.receipts).toEqual([
      {
        receiptKind: 'data_return',
        exportId: job.exportId,
        actorRef: ACTOR,
        acknowledgedAt: NOTICE_DUE,
        sha256: job.sha256,
        from: NOTICE_DATE,
        to: NOTICE_DATE,
        rowCount: 0,
        byteLength: job.byteLength
      }
    ]);
    const stored = await db
      .collection(TERMINATION_COLLECTIONS.records)
      .doc(created.terminationId)
      .get();
    expect(stored.data()?.['receipts']).toEqual(ack.receipts);
    const loaded = await terminations.get(
      created.terminationId,
      NOTICE_DUE,
      'internal_synthetic'
    );
    expect(loaded?.receipts).toEqual(ack.receipts);
  });

  it('still reads a receipt stored before the coverage fields existed', async () => {
    const created = await terminations.create(createTerminationCommand());
    const job = await downloadedExport();
    const ack = await terminations.acknowledge(
      acknowledgement(
        created.terminationId,
        {
          idempotencyKey: 'termination-ack-legacy-0001',
          receiptKind: 'data_return',
          exportId: job.exportId
        },
        NOTICE_DUE
      )
    );
    await db
      .collection(TERMINATION_COLLECTIONS.records)
      .doc(created.terminationId)
      .update({
        receipts: [
          {
            receiptKind: 'data_return',
            exportId: job.exportId,
            actorRef: ACTOR,
            acknowledgedAt: NOTICE_DUE,
            sha256: job.sha256
          }
        ]
      });
    const loaded = await terminations.get(
      created.terminationId,
      NOTICE_DUE,
      'internal_synthetic'
    );
    expect(loaded?.receipts).toEqual([
      {
        receiptKind: 'data_return',
        exportId: job.exportId,
        actorRef: ACTOR,
        acknowledgedAt: NOTICE_DUE,
        sha256: job.sha256
      }
    ]);
    expect(ack.version).toBe(2);
  });

  it('refuses an export job that does not record what it covered', async () => {
    const created = await terminations.create(createTerminationCommand());
    const exportId = `exp_${'e'.repeat(40)}`;
    await db
      .collection(EXPORT_COLLECTIONS.jobs)
      .doc(exportId)
      .set({
        schemaVersion: 1,
        exportId,
        format: 'csv',
        sha256: 'd'.repeat(64),
        downloadCount: 1,
        revokedAt: null,
        purgeAt: new Date('2031-01-01T00:00:00.000Z')
      });
    await expect(
      terminations.acknowledge(
        acknowledgement(
          created.terminationId,
          {
            idempotencyKey: 'termination-ack-nocoverage-01',
            receiptKind: 'data_return',
            exportId
          },
          NOTICE_DUE
        )
      )
    ).rejects.toBeInstanceOf(ConflictError);
  });
});

describe('business termination close review', () => {
  it('requires receipt, all checklist evidence, elapsed retention and the current version', async () => {
    const job = await downloadedExport();
    const created = await terminations.create(createTerminationCommand());
    const returned = await terminations.acknowledge(
      acknowledgement(
        created.terminationId,
        {
          idempotencyKey: 'termination-ack-close-0001',
          receiptKind: 'data_return',
          exportId: job.exportId
        },
        NOTICE_DUE
      )
    );
    const closeEarly = closeCommand(
      created.terminationId,
      returned.version,
      at(RETENTION_DUE, -1)
    );
    await expect(terminations.close(closeEarly)).rejects.toMatchObject({
      missingSteps: [
        'controlled_copy_retention',
        'backup_disposition',
        'audit_disposition',
        'access_revocation'
      ]
    });

    let current = returned;
    for (const [index, receiptKind] of (
      ['backup_disposition', 'audit_disposition'] as const
    ).entries()) {
      current = await terminations.acknowledge(
        acknowledgement(
          created.terminationId,
          {
            idempotencyKey: `termination-checklist-${String(index).padStart(4, '0')}`,
            receiptKind,
            evidenceRef: `evidence_${receiptKind}`
          },
          at(RETENTION_DUE, (index - 2) * HOUR)
        )
      );
    }
    expect(current.closeReadiness).toEqual({
      ready: false,
      missingSteps: ['controlled_copy_retention', 'access_revocation']
    });
    const atRetentionBoundary = await terminations.get(
      created.terminationId,
      RETENTION_DUE,
      'internal_synthetic'
    );
    expect(atRetentionBoundary?.closeReadiness).toEqual({
      ready: false,
      missingSteps: ['access_revocation']
    });
    await expect(
      terminations.close(
        closeCommand(created.terminationId, current.version, RETENTION_DUE)
      )
    ).rejects.toMatchObject({ missingSteps: ['access_revocation'] });
    current = await terminations.acknowledge(
      acknowledgement(
        created.terminationId,
        {
          idempotencyKey: 'termination-checklist-revoke-01',
          receiptKind: 'access_revocation',
          evidenceRef: 'evidence_access_revocation'
        },
        RETENTION_DUE
      )
    );
    expect(current.closeReadiness).toEqual({ ready: true, missingSteps: [] });

    await expect(
      terminations.close(
        closeCommand(created.terminationId, current.version - 1, RETENTION_DUE)
      )
    ).rejects.toBeInstanceOf(ConflictError);
    const competingCommands = [
      closeCommand(
        created.terminationId,
        current.version,
        RETENTION_DUE,
        'termination-close-race-0001'
      ),
      closeCommand(
        created.terminationId,
        current.version,
        RETENTION_DUE,
        'termination-close-race-0002'
      )
    ];
    const competing = await Promise.allSettled(
      competingCommands.map((command) => terminations.close(command))
    );
    const successes = competing.filter(
      (result): result is PromiseFulfilledResult<BusinessTerminationResponse> =>
        result.status === 'fulfilled'
    );
    const failures = competing.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected'
    );
    expect(successes).toHaveLength(1);
    expect(failures).toHaveLength(1);
    expect(failures[0]?.reason).toBeInstanceOf(ConflictError);
    const ready = successes[0]!.value;
    expect(ready).toMatchObject({
      state: 'manual_close_review',
      version: current.version + 1,
      closeReadiness: { ready: true, missingSteps: [] }
    });
    const replay = await terminations.close(
      competingCommands[competing[0]?.status === 'fulfilled' ? 0 : 1]!
    );
    expect(replay).toMatchObject({ replayed: true, version: ready.version });
    await expect(
      terminations.close({
        ...competingCommands[competing[0]?.status === 'fulfilled' ? 0 : 1]!,
        scope: 'production',
        policy: PRODUCTION_REPLAY_POLICY
      })
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it.each([
    'not-a-timestamp',
    '2030-12-19T04:00:00',
    '2030-12-19T12:00:00+08:00',
    '2030-02-30T04:00:00.000Z'
  ])(
    'refuses malformed stored retention %s without closing or logging',
    async (until) => {
      const job = await downloadedExport();
      const created = await terminations.create(createTerminationCommand());
      let current = await terminations.acknowledge(
        acknowledgement(
          created.terminationId,
          {
            idempotencyKey: 'synthetic-utc-data-return',
            receiptKind: 'data_return',
            exportId: job.exportId
          },
          NOTICE_DUE
        )
      );
      for (const receiptKind of [
        'backup_disposition',
        'audit_disposition',
        'access_revocation'
      ] as const) {
        current = await terminations.acknowledge(
          acknowledgement(
            created.terminationId,
            {
              idempotencyKey: `synthetic-utc-${receiptKind}`,
              receiptKind,
              evidenceRef: `synthetic_utc_${receiptKind}`
            },
            RETENTION_DUE
          )
        );
      }
      expect(current.closeReadiness.ready).toBe(true);
      const record = db
        .collection(TERMINATION_COLLECTIONS.records)
        .doc(created.terminationId);
      await record.update({ controlledRetentionUntil: until });
      const before = (await record.get()).data();
      const logsBefore = (
        await db.collection(TERMINATION_COLLECTIONS.log).get()
      ).size;

      await expect(
        terminations.get(
          created.terminationId,
          RETENTION_DUE,
          'internal_synthetic'
        )
      ).rejects.toBeInstanceOf(ConflictError);
      await expect(
        terminations.close(
          closeCommand(created.terminationId, current.version, RETENTION_DUE)
        )
      ).rejects.toBeInstanceOf(ConflictError);
      expect((await record.get()).data()).toEqual(before);
      expect(
        (await db.collection(TERMINATION_COLLECTIONS.log).get()).size
      ).toBe(logsBefore);
    }
  );

  it('lists every missing step and does not accept a client assertion of completion', async () => {
    const created = await terminations.create(createTerminationCommand());
    const readiness = await terminations.get(
      created.terminationId,
      NOTICE_AT,
      'internal_synthetic'
    );
    expect(readiness?.closeReadiness.missingSteps).toEqual([
      'data_return',
      'controlled_copy_retention',
      'backup_disposition',
      'audit_disposition',
      'access_revocation'
    ]);
    await expect(
      terminations.close({
        ...closeCommand(created.terminationId, 1, NOTICE_AT),
        complete: true
      } as CloseTerminationCommand)
    ).rejects.toMatchObject({
      missingSteps: readiness?.closeReadiness.missingSteps
    });
  });
});

describe('business termination list', () => {
  it('lists newest first, only the requested scope, without receipts', async () => {
    const older = await legacyCase('d');
    const newer = await legacyCase('e', { createdAt: at(NOTICE_AT, HOUR) });
    await terminations.create(
      createTerminationCommand({
        idempotencyKey: 'termination-list-000003',
        scope: 'production',
        policy: PRODUCTION_REPLAY_POLICY
      })
    );
    const listed = await terminations.list('internal_synthetic', 20);
    expect(listed.map((item) => item.terminationId)).toEqual([newer, older]);
    expect(Object.keys(listed[0]).sort()).toEqual([
      'noticeDate',
      'noticeDueAt',
      'state',
      'terminationId'
    ]);
    await expect(
      terminations.list('internal_synthetic', 1)
    ).resolves.toHaveLength(1);
  });
});

describe('one termination notice at a time', () => {
  const open = (
    idempotencyKey: string,
    overrides: Partial<CreateTerminationCommand> = {}
  ) =>
    terminations.create(
      createTerminationCommand({ idempotencyKey, ...overrides })
    );
  const alreadyOpen = {
    apiCode: 'CONFLICT',
    reason: 'TERMINATION_ALREADY_OPEN'
  };
  const returnReceipt = async (terminationId: string) => {
    const job = await downloadedExport();
    return acknowledgement(
      terminationId,
      {
        idempotencyKey: 'termination-ack-return-0001',
        receiptKind: 'data_return',
        exportId: job.exportId
      },
      NOTICE_DUE
    );
  };

  it('refuses a second notice in the same scope and writes nothing', async () => {
    await open('termination-single-000001');
    const before = await storedDeliveryState();
    await expect(open('termination-single-000002')).rejects.toMatchObject(
      alreadyOpen
    );
    expect(await storedDeliveryState()).toEqual(before);
    await expect(
      open('termination-single-000003', {
        scope: 'production',
        policy: PRODUCTION_REPLAY_POLICY
      })
    ).resolves.toMatchObject({ state: 'termination_pending' });
  });

  it('lets only one of several concurrent notices through', async () => {
    const results = await Promise.allSettled(
      ['1', '2', '3'].map((n) => open(`termination-race-00000${n}`))
    );
    expect(
      results.filter((result) => result.status === 'fulfilled')
    ).toHaveLength(1);
    for (const result of results)
      if (result.status === 'rejected')
        expect(result.reason).toMatchObject(alreadyOpen);
    expect(
      (await db.collection(TERMINATION_COLLECTIONS.records).get()).size
    ).toBe(1);
  });

  it('treats the same request sent twice at once as one notice', async () => {
    const results = await Promise.all([
      open('termination-double-000001'),
      open('termination-double-000001')
    ]);
    expect(results[0].terminationId).toBe(results[1].terminationId);
    expect(results.filter((result) => result.replayed)).toHaveLength(1);
  });

  it('reads two cases left open from before, changes neither, and opens no third', async () => {
    const first = await legacyCase('1');
    const second = await legacyCase('2', { createdAt: at(NOTICE_AT, HOUR) });
    const before = await storedDeliveryState();
    expect(
      (await terminations.list('internal_synthetic', 20)).map(
        ({ terminationId, state }) => [terminationId, state]
      )
    ).toEqual([
      [second, 'termination_pending'],
      [first, 'termination_pending']
    ]);
    for (const id of [first, second])
      await expect(
        terminations.get(id, NOTICE_AT, 'internal_synthetic')
      ).resolves.toMatchObject({ terminationId: id, version: 1 });
    await expect(open('termination-legacy-000001')).rejects.toMatchObject(
      alreadyOpen
    );
    expect(await storedDeliveryState()).toEqual(before);

    // Cancelling one leaves the other as it was, and it still counts.
    await terminations.cancel(cancelCommand(first));
    await expect(
      terminations.get(second, NOTICE_AT, 'internal_synthetic')
    ).resolves.toMatchObject({ state: 'termination_pending', version: 1 });
    await expect(open('termination-legacy-000001')).rejects.toMatchObject(
      alreadyOpen
    );
    await terminations.cancel(cancelCommand(second));
    await expect(open('termination-legacy-000001')).resolves.toMatchObject({
      state: 'termination_pending'
    });
  });

  it('counts controlled retention as in progress, and closure review as done', async () => {
    const created = await open('termination-states-000001');
    await terminations.acknowledge(await returnReceipt(created.terminationId));
    const later = { now: NOTICE_DUE, noticeDate: '2030-11-19' };
    await expect(
      open('termination-states-000002', later)
    ).rejects.toMatchObject(alreadyOpen);
    await db
      .collection(TERMINATION_COLLECTIONS.records)
      .doc(created.terminationId)
      .update({ state: 'manual_close_review' });
    await expect(
      open('termination-states-000002', later)
    ).resolves.toMatchObject({ state: 'termination_pending' });
  });

  it('cancels with a reason, keeps the case and logs who and when', async () => {
    const created = await open('termination-cancel-key-0001');
    const command = cancelCommand(created.terminationId);
    const cancelled = await terminations.cancel(command);
    expect(BusinessTerminationResponseSchema.parse(cancelled)).toMatchObject({
      state: 'cancelled',
      version: 2,
      noticeStartedAt: NOTICE_AT,
      cancellation: {
        cancelledAt: command.now,
        reasonCode: 'opened_by_mistake'
      }
    });
    const record = await db
      .collection(TERMINATION_COLLECTIONS.records)
      .doc(created.terminationId)
      .get();
    expect(record.data()).toMatchObject({
      state: 'cancelled',
      createdByRef: ACTOR,
      noticeStartedAt: NOTICE_AT,
      cancellation: {
        cancelledAt: command.now,
        cancelledByRef: command.actorRef,
        reasonCode: 'opened_by_mistake'
      }
    });
    const logs = await db
      .collection(TERMINATION_COLLECTIONS.log)
      .where('action', '==', 'cancelled')
      .get();
    expect(logs.docs.map((doc) => doc.data())).toEqual([
      expect.objectContaining({
        terminationId: created.terminationId,
        actorRef: command.actorRef,
        at: command.now,
        version: 2,
        result: cancelled
      })
    ]);

    const before = await storedDeliveryState();
    await expect(terminations.cancel(command)).resolves.toEqual({
      ...cancelled,
      replayed: true
    });
    for (const overrides of [
      { reasonCode: 'other' as const },
      { idempotencyKey: 'termination-cancel-0000002' },
      { idempotencyKey: 'termination-cancel-0000002', expectedVersion: 2 }
    ])
      await expect(
        terminations.cancel({ ...command, ...overrides })
      ).rejects.toBeInstanceOf(ConflictError);
    expect(await storedDeliveryState()).toEqual(before);
  });

  it('never continues a cancelled case, and allows a new notice', async () => {
    const created = await open('termination-after-0000001');
    await terminations.cancel(cancelCommand(created.terminationId));
    await expect(
      terminations.acknowledge(await returnReceipt(created.terminationId))
    ).rejects.toBeInstanceOf(ConflictError);
    await expect(
      terminations.close(closeCommand(created.terminationId, 2, RETENTION_DUE))
    ).rejects.toBeInstanceOf(ConflictError);
    const next = await open('termination-after-0000002');
    expect(next.terminationId).not.toBe(created.terminationId);
    expect(
      (await terminations.list('internal_synthetic', 20)).map(
        (item) => item.state
      )
    ).toEqual(expect.arrayContaining(['cancelled', 'termination_pending']));
  });

  it('answers a repeated opening request with the cancelled case, not the old success', async () => {
    const command = createTerminationCommand();
    const created = await terminations.create(command);
    await terminations.cancel(cancelCommand(created.terminationId));
    expect(await terminations.create(command)).toMatchObject({
      terminationId: created.terminationId,
      state: 'cancelled',
      version: 2,
      replayed: true
    });
    expect(
      (await db.collection(TERMINATION_COLLECTIONS.records).get()).size
    ).toBe(1);
  });

  it('refuses to cancel once the return started, whatever version was read', async () => {
    const created = await open('termination-started-000001');
    await terminations.acknowledge(await returnReceipt(created.terminationId));
    const before = await storedDeliveryState();
    for (const expectedVersion of [1, 2])
      await expect(
        terminations.cancel(
          cancelCommand(created.terminationId, {
            expectedVersion,
            now: NOTICE_DUE
          })
        )
      ).rejects.toMatchObject({
        apiCode: 'CONFLICT',
        reason: 'TERMINATION_NOT_CANCELLABLE'
      });
    expect(await storedDeliveryState()).toEqual(before);
  });

  it('refuses a stale version, another scope and an unknown case', async () => {
    const created = await open('termination-guarded-000001');
    const before = await storedDeliveryState();
    for (const overrides of [
      { expectedVersion: 2 },
      { scope: 'production' as const, policy: PRODUCTION_REPLAY_POLICY }
    ])
      await expect(
        terminations.cancel(cancelCommand(created.terminationId, overrides))
      ).rejects.toBeInstanceOf(ConflictError);
    for (const id of [`term_${'0'.repeat(40)}`, 'term_unknown'])
      await expect(
        terminations.cancel(cancelCommand(id))
      ).rejects.toMatchObject({ name: 'NotFoundException' });
    expect(await storedDeliveryState()).toEqual(before);
  });

  it('lets either the cancellation or the return win, never both', async () => {
    const created = await open('termination-versus-000001');
    const receipt = await returnReceipt(created.terminationId);
    const results = await Promise.allSettled([
      terminations.cancel(
        cancelCommand(created.terminationId, { now: NOTICE_DUE })
      ),
      terminations.acknowledge(receipt)
    ]);
    expect(
      results.filter((result) => result.status === 'fulfilled')
    ).toHaveLength(1);
    const stored = await terminations.get(
      created.terminationId,
      NOTICE_DUE,
      'internal_synthetic'
    );
    expect(stored?.version).toBe(2);
    expect(stored?.receipts).toHaveLength(
      stored?.state === 'cancelled' ? 0 : 1
    );
  });
});

describe('returning data in several exports', () => {
  const LATER = at(NOTICE_DUE, 48 * HOUR);
  const LATER_RETENTION_DUE = at(RETENTION_DUE, 48 * HOUR);
  const period = (from: string, to: string, key: string) =>
    downloadedExport({
      idempotencyKey: `termination-export-${key}`,
      from,
      to,
      startAt: new Date(`${from}T00:00:00+08:00`).toISOString(),
      endAt: at(new Date(`${to}T00:00:00+08:00`).toISOString(), 24 * HOUR)
    });
  const returnData = (
    terminationId: string,
    exportId: string,
    key: string,
    now = NOTICE_DUE
  ) =>
    terminations.acknowledge(
      acknowledgement(
        terminationId,
        {
          idempotencyKey: `termination-return-${key}`,
          receiptKind: 'data_return',
          exportId
        },
        now
      )
    );
  const checklist = async (terminationId: string, now: string) => {
    for (const receiptKind of [
      'backup_disposition',
      'audit_disposition',
      'access_revocation'
    ] as const)
      await terminations.acknowledge(
        acknowledgement(
          terminationId,
          {
            idempotencyKey: `termination-check-${receiptKind}`,
            receiptKind,
            evidenceRef: 'evidence_001'
          },
          now
        )
      );
  };

  it('keeps every receipt, restarts retention from the last and shows what is missing', async () => {
    const { terminationId } = await terminations.create(
      createTerminationCommand()
    );
    const first = await period('2029-01-01', '2029-12-31', 'year-2029');
    const second = await period('2030-02-01', '2030-10-20', 'year-2030');
    await returnData(terminationId, first.exportId, 'first-0001');
    await checklist(terminationId, NOTICE_DUE);
    const after = await returnData(
      terminationId,
      second.exportId,
      'second-0001',
      LATER
    );
    expect(after).toMatchObject({
      state: 'controlled_retention',
      version: 6,
      controlledRetentionUntil: LATER_RETENTION_DUE,
      closeReadiness: {
        ready: false,
        missingSteps: ['controlled_copy_retention']
      }
    });
    expect(
      after.receipts.flatMap((receipt) =>
        receipt.receiptKind === 'data_return'
          ? [[receipt.exportId, receipt.acknowledgedAt]]
          : []
      )
    ).toEqual([
      [first.exportId, NOTICE_DUE],
      [second.exportId, LATER]
    ]);
    const stored = await db
      .collection(TERMINATION_COLLECTIONS.records)
      .doc(terminationId)
      .get();
    expect(stored.data()).toMatchObject({
      returnManifestReference: second.exportId,
      returnCompletedAt: LATER,
      controlledRetentionUntil: LATER_RETENTION_DUE
    });
    for (const { exportId } of [first, second])
      expect(
        (
          await db
            .collection(TERMINATION_COLLECTIONS.exportReceipts)
            .doc(exportId)
            .get()
        ).get('terminationId')
      ).toBe(terminationId);

    const read = await terminations.get(
      terminationId,
      LATER,
      'internal_synthetic'
    );
    expect(
      BusinessTerminationResponseSchema.parse(read).returnCoverage
    ).toEqual({
      ranges: [
        { from: '2029-01-01', to: '2029-12-31' },
        { from: '2030-02-01', to: '2030-10-20' }
      ],
      gaps: [{ from: '2030-01-01', to: '2030-01-31' }],
      unknownCount: 0
    });

    // 第一份的 30 天到了還不能送審，要等最後一份。
    await expect(
      terminations.close(closeCommand(terminationId, 6, RETENTION_DUE))
    ).rejects.toBeInstanceOf(ConflictError);
    expect(
      await terminations.close(
        closeCommand(terminationId, 6, LATER_RETENTION_DUE)
      )
    ).toMatchObject({ state: 'manual_close_review' });
    // 送審以後不能再加。
    const third = await period('2030-01-01', '2030-01-31', 'gap-2030');
    const before = await storedDeliveryState();
    await expect(
      returnData(terminationId, third.exportId, 'third-0001', LATER)
    ).rejects.toBeInstanceOf(ConflictError);
    expect(await storedDeliveryState()).toEqual(before);
  });

  it('takes an export once: a repeat is the same receipt and does not restart retention', async () => {
    const { terminationId } = await terminations.create(
      createTerminationCommand()
    );
    const job = await downloadedExport();
    await returnData(terminationId, job.exportId, 'once-0001');
    expect(
      await returnData(terminationId, job.exportId, 'once-0002', LATER)
    ).toMatchObject({
      replayed: true,
      version: 2,
      controlledRetentionUntil: RETENTION_DUE,
      receipts: [{ exportId: job.exportId, acknowledgedAt: NOTICE_DUE }]
    });
  });

  it('keeps both receipts when two are sent at once', async () => {
    const { terminationId } = await terminations.create(
      createTerminationCommand()
    );
    const jobs = await Promise.all([
      period('2030-08-01', '2030-08-31', 'august-2030'),
      period('2030-09-01', '2030-09-30', 'september-2030'),
      period('2030-10-01', '2030-10-20', 'october-2030')
    ]);
    await returnData(terminationId, jobs[0].exportId, 'together-0000');
    await Promise.all(
      [jobs[1], jobs[2]].map((job, index) =>
        returnData(terminationId, job.exportId, `together-000${index + 1}`)
      )
    );
    const read = await terminations.get(
      terminationId,
      NOTICE_DUE,
      'internal_synthetic'
    );
    expect(read).toMatchObject({
      version: 4,
      returnCoverage: {
        ranges: [{ from: '2030-08-01', to: '2030-10-20' }],
        gaps: [],
        unknownCount: 0
      }
    });
    expect(read?.receipts).toHaveLength(3);
  });

  it('records one export sent twice at once as one receipt', async () => {
    const { terminationId } = await terminations.create(
      createTerminationCommand()
    );
    const first = await period('2030-09-01', '2030-09-30', 'september-2030');
    const second = await period('2030-10-01', '2030-10-20', 'october-2030');
    await returnData(terminationId, first.exportId, 'double-0000');
    const results = await Promise.all(
      ['double-0001', 'double-0002'].map((key) =>
        returnData(terminationId, second.exportId, key, LATER)
      )
    );
    expect(results.map((result) => result.version)).toEqual([3, 3]);
    expect(
      (await terminations.get(terminationId, LATER, 'internal_synthetic'))
        ?.receipts
    ).toHaveLength(2);
  });

  it('gives one export to only one of two cases, also as a second receipt', async () => {
    const { terminationId } = await terminations.create(
      createTerminationCommand()
    );
    const other = await legacyCase('d');
    const [mine, theirs, shared] = await Promise.all([
      period('2030-08-01', '2030-08-31', 'august-2030'),
      period('2030-09-01', '2030-09-30', 'september-2030'),
      period('2030-10-01', '2030-10-20', 'october-2030')
    ]);
    await returnData(terminationId, mine.exportId, 'mine-0001');
    await returnData(other, theirs.exportId, 'theirs-0001');
    const results = await Promise.allSettled([
      returnData(terminationId, shared.exportId, 'shared-0001'),
      returnData(other, shared.exportId, 'shared-0002')
    ]);
    expect(results.map((result) => result.status).sort()).toEqual([
      'fulfilled',
      'rejected'
    ]);
    expect(
      results.find((result) => result.status === 'rejected')?.reason
    ).toMatchObject({
      name: 'ConflictError',
      reason: 'TERMINATION_EXPORT_ALREADY_SIGNED'
    });
  });

  const refused = async (
    run: () => Promise<unknown>,
    reason: string | undefined
  ) => {
    const before = await storedDeliveryState();
    await expect(run()).rejects.toMatchObject({
      name: 'ConflictError',
      reason
    });
    expect(await storedDeliveryState()).toEqual(before);
  };

  it('names why an export cannot be signed for, as a first or a further receipt', async () => {
    const { terminationId } = await terminations.create(
      createTerminationCommand()
    );
    const missing = `exp_${'9'.repeat(40)}`;
    const unread = await exports.create(
      createExportCommand({ idempotencyKey: 'termination-export-unread02' })
    );
    const revoked = await period('2030-09-01', '2030-09-30', 'revoked-2031');
    await exports.revoke(
      revoked.exportId,
      'termination-revoke-0002',
      ACTOR,
      NOTICE_DUE
    );
    const kept = await period('2030-08-01', '2030-08-31', 'kept-2030');
    const purged = await period('2030-07-01', '2030-07-31', 'purged-2030');
    const afterPurge = at(NOTICE_DUE, 7 * 24 * HOUR);
    const refusals = [
      [missing, NOTICE_DUE, 'TERMINATION_EXPORT_NOT_FOUND'],
      ['not-an-export-id', NOTICE_DUE, 'TERMINATION_EXPORT_NOT_FOUND'],
      [unread.exportId, NOTICE_DUE, 'TERMINATION_EXPORT_NOT_DOWNLOADED'],
      [revoked.exportId, NOTICE_DUE, 'TERMINATION_EXPORT_REVOKED'],
      [purged.exportId, afterPurge, 'TERMINATION_EXPORT_PURGED'],
      // Downloading is no longer possible, so that is not the way out.
      [unread.exportId, afterPurge, 'TERMINATION_EXPORT_PURGED']
    ] as const;
    for (const key of ['first-0002', 'further-0002']) {
      for (const [exportId, now, reason] of refusals)
        await refused(
          () => returnData(terminationId, exportId, key, now),
          reason
        );
      if (key === 'first-0002')
        await returnData(terminationId, kept.exportId, 'kept-0001');
    }
  });

  it('says an export is already signed for on this case, not to export it again', async () => {
    const { terminationId } = await terminations.create(
      createTerminationCommand()
    );
    const job = await downloadedExport();
    await returnData(terminationId, job.exportId, 'signed-0001');
    await refused(
      () =>
        returnData(
          terminationId,
          job.exportId,
          'signed-0002',
          at(NOTICE_DUE, 7 * 24 * HOUR)
        ),
      'TERMINATION_EXPORT_ALREADY_SIGNED'
    );
  });

  it('names a receipt whose hash differs from the export, before anything staff could redo', async () => {
    const { terminationId } = await terminations.create(
      createTerminationCommand()
    );
    const job = await downloadedExport();
    await returnData(terminationId, job.exportId, 'mismatch-0001');
    await db
      .collection(EXPORT_COLLECTIONS.jobs)
      .doc(job.exportId)
      .update({ sha256: 'f'.repeat(64) });
    for (const now of [NOTICE_DUE, at(NOTICE_DUE, 7 * 24 * HOUR)])
      await refused(
        () => returnData(terminationId, job.exportId, 'mismatch-0002', now),
        'TERMINATION_EXPORT_MISMATCH'
      );
  });

  const otherItem = (
    terminationId: string,
    receiptKind: 'backup_disposition' | 'audit_disposition',
    evidenceRef: string,
    key: string,
    now: string
  ) =>
    terminations.acknowledge(
      acknowledgement(
        terminationId,
        { idempotencyKey: `termination-${key}`, receiptKind, evidenceRef },
        now
      )
    );

  it('names the day the notice ends, for every kind of acknowledgement', async () => {
    const good = await downloadedExport({ now: at(NOTICE_DUE, -HOUR) });
    const { terminationId } = await terminations.create(
      createTerminationCommand()
    );
    const early = at(NOTICE_DUE, -1);
    const notDue = {
      name: 'ConflictError',
      reason: 'TERMINATION_NOTICE_NOT_DUE',
      // The due time the case itself shows, in Taipei.
      detail:
        '通知期還沒滿，2030年11月19日 12:00 起才能登記。匯出檔要在匯出後 7 天內登記簽收，太早匯出的，期滿後請重新匯出一份。'
    };
    const before = await storedDeliveryState();
    // Another export would not help before the notice ends either.
    for (const exportId of [good.exportId, `exp_${'9'.repeat(40)}`])
      await expect(
        returnData(terminationId, exportId, 'early-0001', early)
      ).rejects.toMatchObject(notDue);
    await expect(
      otherItem(
        terminationId,
        'backup_disposition',
        'evidence_backup',
        'early-check-0001',
        early
      )
    ).rejects.toMatchObject(notDue);
    expect(await storedDeliveryState()).toEqual(before);
    await returnData(terminationId, good.exportId, 'due-0001', NOTICE_DUE);
  });

  it('asks for the data return before any other acknowledgement', async () => {
    const { terminationId } = await terminations.create(
      createTerminationCommand()
    );
    await refused(
      () =>
        otherItem(
          terminationId,
          'backup_disposition',
          'evidence_backup',
          'order-0001',
          NOTICE_DUE
        ),
      'TERMINATION_RETURN_REQUIRED'
    );
  });

  it('says an acknowledged item cannot be corrected', async () => {
    const { terminationId } = await terminations.create(
      createTerminationCommand()
    );
    const job = await downloadedExport();
    await returnData(terminationId, job.exportId, 'correct-0001');
    const record = (evidenceRef: string, key: string) =>
      otherItem(
        terminationId,
        'backup_disposition',
        evidenceRef,
        key,
        NOTICE_DUE
      );
    await record('evidence_backup', 'correct-0002');
    await refused(
      () => record('evidence_other', 'correct-0003'),
      'TERMINATION_RECEIPT_EXISTS'
    );
  });

  it('says a stored export that cannot be read needs the maintainer', async () => {
    const job = await downloadedExport();
    const { terminationId } = await terminations.create(
      createTerminationCommand()
    );
    const stored = db.collection(EXPORT_COLLECTIONS.jobs).doc(job.exportId);
    // One refused by the stored shape, one by the recorded policy.
    for (const damage of [
      { rowCount: 'many' },
      { rowCount: job.rowCount, policyVersion: 'BD-POLICY-UNKNOWN' }
    ]) {
      await stored.update(damage);
      for (const now of [NOTICE_DUE, at(NOTICE_DUE, -1)])
        await refused(
          () => returnData(terminationId, job.exportId, 'damaged-0001', now),
          'TERMINATION_EXPORT_UNREADABLE'
        );
    }
  });

  it('says a cancelled or submitted case takes nothing more, before any other reason', async () => {
    const good = await period('2030-08-01', '2030-08-31', 'good-2030');
    const damaged = await period('2030-07-01', '2030-07-31', 'damaged-2030');
    await db
      .collection(EXPORT_COLLECTIONS.jobs)
      .doc(damaged.exportId)
      .update({ rowCount: 'many' });
    const { terminationId } = await terminations.create(
      createTerminationCommand()
    );
    await terminations.cancel(cancelCommand(terminationId));
    const signed = await period('2030-06-01', '2030-06-30', 'signed-2030');
    const submitted = await legacyCase('7', {
      state: 'manual_close_review',
      returnManifestReference: signed.exportId,
      recipientConfirmationReference: 'receipt_synthetic',
      returnCompletedAt: NOTICE_DUE,
      controlledRetentionUntil: RETENTION_DUE,
      closeReviewRequestedAt: RETENTION_DUE,
      receipts: [
        {
          receiptKind: 'data_return',
          exportId: signed.exportId,
          actorRef: ACTOR,
          acknowledgedAt: NOTICE_DUE,
          sha256: signed.sha256
        },
        {
          receiptKind: 'backup_disposition',
          evidenceRef: 'evidence_backup',
          actorRef: ACTOR,
          acknowledgedAt: NOTICE_DUE
        }
      ]
    });
    for (const id of [terminationId, submitted]) {
      for (const exportId of [
        good.exportId,
        damaged.exportId,
        `exp_${'9'.repeat(40)}`
      ])
        await refused(
          () => returnData(id, exportId, 'closed-0001'),
          'TERMINATION_CASE_CLOSED'
        );
      await refused(
        () =>
          otherItem(
            id,
            'backup_disposition',
            'evidence_other',
            'closed-0002',
            NOTICE_DUE
          ),
        'TERMINATION_CASE_CLOSED'
      );
    }
    // The export already signed for is still answered from the receipt.
    expect(
      await returnData(submitted, signed.exportId, 'closed-0003')
    ).toMatchObject({ replayed: true, state: 'manual_close_review' });
  });

  it('keeps the generic refusal for a request or a version that no longer matches', async () => {
    const { terminationId } = await terminations.create(
      createTerminationCommand()
    );
    const jobs = [
      await period('2030-08-01', '2030-08-31', 'same-key-a'),
      await period('2030-09-01', '2030-09-30', 'same-key-b')
    ] as const;
    await returnData(terminationId, jobs[0].exportId, 'same-key-0001');
    await refused(
      () => returnData(terminationId, jobs[1].exportId, 'same-key-0001'),
      undefined
    );
    // Someone else recorded an item after this page was read.
    await refused(
      () => terminations.close(closeCommand(terminationId, 1, RETENTION_DUE)),
      undefined
    );
  });

  it('refuses an export that was not downloaded or was revoked, and writes nothing', async () => {
    const { terminationId } = await terminations.create(
      createTerminationCommand()
    );
    const first = await downloadedExport();
    await returnData(terminationId, first.exportId, 'valid-0001');
    const fresh = await exports.create(
      createExportCommand({ idempotencyKey: 'termination-export-unread01' })
    );
    const revoked = await period('2030-09-01', '2030-09-30', 'revoked-2030');
    await exports.revoke(
      revoked.exportId,
      'termination-revoke-0001',
      ACTOR,
      NOTICE_DUE
    );
    const before = await storedDeliveryState();
    for (const { exportId } of [fresh, revoked])
      await expect(
        returnData(terminationId, exportId, 'refused-0001', LATER)
      ).rejects.toBeInstanceOf(ConflictError);
    expect(await storedDeliveryState()).toEqual(before);
  });

  it('adds to a case whose only receipt predates the coverage fields', async () => {
    const oldExport = `exp_${'e'.repeat(40)}`;
    const receipt = {
      receiptKind: 'data_return',
      exportId: oldExport,
      actorRef: ACTOR,
      acknowledgedAt: NOTICE_DUE,
      sha256: 'c'.repeat(64)
    };
    const terminationId = await legacyCase('d', {
      state: 'controlled_retention',
      returnManifestReference: oldExport,
      recipientConfirmationReference: `receipt_${'a'.repeat(40)}`,
      returnCompletedAt: NOTICE_DUE,
      controlledRetentionUntil: RETENTION_DUE,
      receipts: [receipt],
      version: 2
    });
    expect(
      await terminations.get(terminationId, NOTICE_DUE, 'internal_synthetic')
    ).toMatchObject({
      receipts: [receipt],
      returnCoverage: { ranges: [], gaps: [], unknownCount: 1 }
    });
    const job = await downloadedExport();
    expect(
      await returnData(terminationId, job.exportId, 'legacy-0001', LATER)
    ).toMatchObject({
      version: 3,
      controlledRetentionUntil: LATER_RETENTION_DUE,
      receipts: [receipt, { exportId: job.exportId }]
    });
    expect(
      (await terminations.get(terminationId, LATER, 'internal_synthetic'))
        ?.returnCoverage
    ).toEqual({
      ranges: [{ from: NOTICE_DATE, to: NOTICE_DATE }],
      gaps: [],
      unknownCount: 1
    });
  });
});
