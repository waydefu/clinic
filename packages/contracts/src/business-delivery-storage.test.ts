import { describe, expect, it } from 'vitest';

import {
  BusinessExportChunkRecordSchema,
  BusinessFirstEligibleUseRecordSchema,
  BusinessMilestoneRecordSchema,
  BusinessRetentionLogRecordSchema,
  BusinessTerminationOperationLogRecordSchema,
  BusinessTerminationRecordSchema,
  RateLimitStateRecordSchema
} from './business-delivery-storage.js';

const NOW = '2030-10-20T00:00:00.000Z';
const HASH = 'a'.repeat(64);
const ACTOR = 'b'.repeat(64);

const entry = {
  evidenceRef: 'synthetic_evidence',
  acknowledgedAt: NOW,
  actorRef: ACTOR,
  idempotencyKey: 'synthetic_key_000001',
  requestHash: HASH,
  policyVersion: 'BD-POLICY-2026-09-29'
};
const termination = {
  schemaVersion: 1,
  terminationId: `term_${'c'.repeat(40)}`,
  state: 'controlled_retention',
  noticeDate: '2030-10-20',
  noticeStartedAt: NOW,
  noticeDueAt: '2030-11-20T00:00:00.000Z',
  noticeExceptionReference: null,
  returnManifestReference: `exp_${'d'.repeat(40)}`,
  recipientConfirmationReference: 'receipt_synthetic',
  returnCompletedAt: NOW,
  controlledRetentionUntil: '2031-01-20T00:00:00.000Z',
  receipts: [
    {
      receiptKind: 'data_return',
      exportId: `exp_${'d'.repeat(40)}`,
      actorRef: ACTOR,
      acknowledgedAt: NOW,
      sha256: HASH
    },
    {
      receiptKind: 'backup_disposition',
      evidenceRef: 'synthetic_evidence',
      actorRef: ACTOR,
      acknowledgedAt: NOW
    }
  ],
  version: 2,
  createdAt: NOW,
  createdByRef: ACTOR,
  updatedAt: NOW,
  closeReviewRequestedAt: null,
  policyVersion: 'BD-POLICY-2026-09-29',
  scope: 'internal_synthetic'
};
const response = {
  terminationId: termination.terminationId,
  state: 'controlled_retention',
  noticeDate: '2030-10-20',
  noticeStartedAt: NOW,
  noticeDueAt: '2030-11-20T00:00:00.000Z',
  controlledRetentionUntil: '2031-01-20T00:00:00.000Z',
  version: 2,
  receipts: [],
  closeReadiness: { ready: false, missingSteps: ['data_return'] }
};
const operationLog = {
  schemaVersion: 1,
  terminationId: termination.terminationId,
  action: 'created',
  actorRef: ACTOR,
  at: NOW,
  idempotencyKeyHash: HASH,
  version: 1,
  requestHash: HASH,
  result: response
};

type Case = {
  readonly name: string;
  readonly schema: {
    safeParse: (value: unknown) => { success: boolean };
  };
  readonly valid: Record<string, unknown>;
  /** True when the first writer already stamped schemaVersion 1. */
  readonly versioned: boolean;
  readonly missing: string;
  readonly wrongType: readonly [string, unknown];
};

const cases: readonly Case[] = [
  {
    name: 'milestone acknowledgements',
    schema: BusinessMilestoneRecordSchema,
    valid: { schemaVersion: 1, revision: 1, formal_launch: entry },
    versioned: true,
    missing: 'revision',
    wrongType: ['revision', '1']
  },
  {
    name: 'first eligible use',
    schema: BusinessFirstEligibleUseRecordSchema,
    valid: { schemaVersion: 1, occurredAt: NOW, eventId: 'synthetic_event' },
    versioned: true,
    missing: 'occurredAt',
    wrongType: ['occurredAt', 20301020]
  },
  {
    name: 'export chunk',
    schema: BusinessExportChunkRecordSchema,
    valid: { exportId: `exp_${'d'.repeat(40)}`, index: 0, content: 'x\n' },
    versioned: false,
    missing: 'content',
    wrongType: ['index', '0']
  },
  {
    name: 'retention log',
    schema: BusinessRetentionLogRecordSchema,
    valid: {
      schemaVersion: 1,
      action: 'archive',
      patientId: 'synthetic_patient',
      actorRef: ACTOR,
      at: NOW,
      requestHash: HASH,
      result: { archived: true },
      reasonCode: 'other'
    },
    versioned: true,
    missing: 'requestHash',
    wrongType: ['at', 1]
  },
  {
    name: 'termination record',
    schema: BusinessTerminationRecordSchema,
    valid: termination,
    versioned: true,
    missing: 'scope',
    wrongType: ['version', 'two']
  },
  {
    name: 'termination operation log',
    schema: BusinessTerminationOperationLogRecordSchema,
    valid: operationLog,
    versioned: true,
    missing: 'requestHash',
    wrongType: ['action', 'deleted']
  },
  {
    name: 'rate limit state',
    schema: RateLimitStateRecordSchema,
    valid: { count: 1, windowStartMs: 1000, lockedUntilMs: null },
    versioned: false,
    missing: 'windowStartMs',
    wrongType: ['count', '1']
  }
];

describe.each(cases)('$name storage record', (c) => {
  it('reads a current document, keeping unknown fields', () => {
    const parsed = c.schema.safeParse({ ...c.valid, extra: 'kept' });
    expect(parsed.success).toBe(true);
    expect((parsed as unknown as { data: object }).data).toMatchObject({
      extra: 'kept'
    });
  });

  it('reads an older document without schemaVersion', () => {
    const { schemaVersion: _omitted, ...legacy } = c.valid;
    expect(c.schema.safeParse(legacy).success).toBe(true);
  });

  it('rejects a missing required field', () => {
    const { [c.missing]: _omitted, ...rest } = c.valid;
    expect(c.schema.safeParse(rest).success).toBe(false);
  });

  it('rejects a field of the wrong type', () => {
    expect(
      c.schema.safeParse({ ...c.valid, [c.wrongType[0]]: c.wrongType[1] })
        .success
    ).toBe(false);
  });

  it('rejects a schemaVersion it does not know', () => {
    expect(c.schema.safeParse({ ...c.valid, schemaVersion: 2 }).success).toBe(
      false
    );
    expect(c.schema.safeParse({ ...c.valid, schemaVersion: '1' }).success).toBe(
      false
    );
  });

  it('rejects a non-object', () => {
    expect(c.schema.safeParse(null).success).toBe(false);
    expect(c.schema.safeParse('text').success).toBe(false);
  });
});

describe('field details', () => {
  it('reads a data-return receipt stored before coverage fields existed', () => {
    expect(BusinessTerminationRecordSchema.safeParse(termination).success).toBe(
      true
    );
    const covered = {
      ...termination,
      receipts: [
        {
          ...termination.receipts[0],
          from: '2030-10-01',
          to: '2030-10-31',
          rowCount: 3,
          byteLength: 10
        }
      ]
    };
    expect(BusinessTerminationRecordSchema.safeParse(covered).success).toBe(
      true
    );
  });

  it('rejects a receipt without its proof field', () => {
    const { sha256: _omitted, ...receipt } = termination.receipts[0]!;
    expect(
      BusinessTerminationRecordSchema.safeParse({
        ...termination,
        receipts: [receipt]
      }).success
    ).toBe(false);
  });

  it('rejects a non-UTC timestamp', () => {
    expect(
      BusinessTerminationRecordSchema.safeParse({
        ...termination,
        updatedAt: '2030-10-20T08:00:00+08:00'
      }).success
    ).toBe(false);
  });

  it('accepts a missing lockedUntilMs and leaves ranges to the planner', () => {
    expect(
      RateLimitStateRecordSchema.safeParse({ count: -5, windowStartMs: 1 })
        .success
    ).toBe(true);
    expect(
      RateLimitStateRecordSchema.safeParse({
        count: 1,
        windowStartMs: 1,
        lockedUntilMs: '9'
      }).success
    ).toBe(false);
  });
});

describe('launch date corrections', () => {
  const correction = {
    launchDate: '2030-10-12',
    previousLaunchDate: '2030-10-15',
    reasonCode: 'wrong_date',
    correctedAt: NOW,
    actorRef: ACTOR,
    idempotencyKey: 'synthetic_key_000002',
    requestHash: HASH,
    policyVersion: 'BD-POLICY-2026-11-24'
  };
  const record = { schemaVersion: 1, revision: 2, formal_launch: entry };

  it('reads a record with and without corrections', () => {
    for (const value of [
      record,
      { ...record, launch_corrections: [correction] }
    ])
      expect(BusinessMilestoneRecordSchema.safeParse(value).success).toBe(true);
  });

  it('refuses a correction without its reason or previous date', () => {
    for (const patch of [
      { reasonCode: undefined },
      { previousLaunchDate: undefined }
    ])
      expect(
        BusinessMilestoneRecordSchema.safeParse({
          ...record,
          launch_corrections: [{ ...correction, ...patch }]
        }).success
      ).toBe(false);
  });
});

describe('cancelled termination', () => {
  const cancellation = {
    cancelledAt: NOW,
    cancelledByRef: ACTOR,
    reasonCode: 'opened_by_mistake'
  };

  it('reads a cancelled case and refuses one without its reason', () => {
    const cancelled = { ...termination, state: 'cancelled', cancellation };
    expect(BusinessTerminationRecordSchema.safeParse(cancelled).success).toBe(
      true
    );
    expect(
      BusinessTerminationRecordSchema.safeParse({
        ...cancelled,
        cancellation: { ...cancellation, reasonCode: undefined }
      }).success
    ).toBe(false);
  });
});

describe('several data-return receipts', () => {
  it('reads old receipts without a period beside new ones', () => {
    const receipt = {
      receiptKind: 'data_return',
      actorRef: ACTOR,
      acknowledgedAt: NOW,
      exportId: 'export_001',
      sha256: 'c'.repeat(64)
    };
    expect(
      BusinessTerminationRecordSchema.safeParse({
        ...termination,
        state: 'controlled_retention',
        receipts: [
          receipt,
          {
            ...receipt,
            exportId: 'export_002',
            from: '2030-01-01',
            to: '2030-12-31',
            rowCount: 3,
            byteLength: 120
          }
        ]
      }).success
    ).toBe(true);
  });
});

// OWNER-ANSWERS-2026-12-28：只記姓名有換；別的值當成壞資料。
it('reads only true as "the name was replaced"', () => {
  const entry = {
    schemaVersion: 1,
    action: 'confirm_identity',
    patientId: 'synthetic_patient',
    actorRef: ACTOR,
    at: NOW,
    requestHash: HASH,
    result: {}
  };
  const ok = (more: object) =>
    BusinessRetentionLogRecordSchema.safeParse({ ...entry, ...more }).success;
  expect([ok({}), ok({ nameReplaced: true })]).toEqual([true, true]);
  for (const nameReplaced of [false, 'true', '合成患者', null])
    expect(ok({ nameReplaced })).toBe(false);
});
