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
  type CloseTerminationCommand,
  type CreateTerminationCommand
} from '../../apps/api/src/firestore/business-delivery-termination.repository.js';
import { ConflictError } from '../../apps/api/src/platform/errors/api-error.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';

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
    ...overrides
  };
}

async function downloadedExport(overrides: Partial<CreateExportCommand> = {}) {
  const command = createExportCommand(overrides);
  const job = await exports.create(command);
  const downloaded = await exports.download(job.exportId, ACTOR, command.now);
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
    policy: POLICY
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
    policy: POLICY
  };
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
    const other = await terminations.create(
      createTerminationCommand({ idempotencyKey: 'termination-key-00000002' })
    );
    await expect(
      terminations.acknowledge(
        acknowledgement(
          other.terminationId,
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
    const second = await terminations.create(
      createTerminationCommand({ idempotencyKey: 'termination-key-00000002' })
    );
    const request = {
      idempotencyKey: 'termination-ack-crosscase-001',
      receiptKind: 'data_return' as const,
      exportId: job.exportId
    };
    await terminations.acknowledge(
      acknowledgement(first.terminationId, request, NOTICE_DUE)
    );
    await expect(
      terminations.acknowledge(
        acknowledgement(second.terminationId, request, NOTICE_DUE)
      )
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
        await exports.download(job.exportId, ACTOR, NOTICE_DUE);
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
    const older = await terminations.create(
      createTerminationCommand({ idempotencyKey: 'termination-list-000001' })
    );
    const newer = await terminations.create(
      createTerminationCommand({
        idempotencyKey: 'termination-list-000002',
        now: at(NOTICE_AT, HOUR)
      })
    );
    await terminations.create(
      createTerminationCommand({
        idempotencyKey: 'termination-list-000003',
        scope: 'production',
        policy: PRODUCTION_REPLAY_POLICY
      })
    );
    const listed = await terminations.list('internal_synthetic', 20);
    expect(listed.map((item) => item.terminationId)).toEqual([
      newer.terminationId,
      older.terminationId
    ]);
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
