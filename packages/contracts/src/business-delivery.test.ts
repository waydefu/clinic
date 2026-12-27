import { describe, expect, it } from 'vitest';
import type { z } from 'zod';

import {
  BusinessExportJobSchema,
  BusinessExportListQuerySchema,
  BusinessExportListResponseSchema,
  BusinessTerminationAcknowledgementRequestSchema,
  BusinessTerminationResponseSchema,
  MilestoneAcknowledgementResponseSchema,
  PatientArchivedResponseSchema,
  PatientIdentityCandidatesResponseSchema,
  PatientIdentityConfirmedResponseSchema,
  PatientIdentityReviewsResponseSchema,
  PatientLegalHoldResponseSchema,
  PatientPermanentlyDeletedResponseSchema,
  PatientRestoredResponseSchema,
  PatientSearchResponseSchema,
  PendingPatientDeletionResponseSchema,
  BusinessTerminationReceiptSchema,
  BusinessMilestonesResponseSchema,
  CloseBusinessTerminationRequestSchema,
  CreateBusinessExportRequestSchema,
  CreateBusinessTerminationRequestSchema,
  MAX_BUSINESS_EXPORT_RANGE_DAYS,
  MilestoneAcknowledgementRequestSchema,
  MonthlyUsageQuerySchema,
  MonthlyUsageResponseSchema
} from './business-delivery.js';

describe('MonthlyUsageQuerySchema', () => {
  it('accepts only a strict YYYY-MM month', () => {
    expect(MonthlyUsageQuerySchema.parse({ month: '2030-10' })).toEqual({
      month: '2030-10'
    });
    for (const month of ['2030-13', '2030-1', '203010', '']) {
      expect(() => MonthlyUsageQuerySchema.parse({ month })).toThrow();
    }
  });

  it('rejects extra query fields such as a client-chosen scope', () => {
    expect(() =>
      MonthlyUsageQuerySchema.parse({ month: '2030-10', scope: 'production' })
    ).toThrow();
  });
});

describe('MilestoneAcknowledgementRequestSchema', () => {
  const base = {
    idempotencyKey: 'ack-key-0000000001',
    expectedVersion: 0,
    evidenceRef: 'evidence_ref_01'
  };

  it('never accepts a client-supplied actor or timestamp', () => {
    expect(() =>
      MilestoneAcknowledgementRequestSchema.parse({
        ...base,
        acknowledgedBy: 'someone'
      })
    ).toThrow();
    expect(() =>
      MilestoneAcknowledgementRequestSchema.parse({
        ...base,
        acknowledgedAt: '2030-10-01T00:00:00.000Z'
      })
    ).toThrow();
  });

  it('requires an opaque evidence reference', () => {
    expect(() =>
      MilestoneAcknowledgementRequestSchema.parse({
        ...base,
        evidenceRef: 'free text with spaces'
      })
    ).toThrow();
  });

  it('accepts a real launch date and rejects an impossible one', () => {
    expect(
      MilestoneAcknowledgementRequestSchema.parse({
        ...base,
        launchDate: '2030-10-15'
      }).launchDate
    ).toBe('2030-10-15');
    expect(() =>
      MilestoneAcknowledgementRequestSchema.parse({
        ...base,
        launchDate: '2030-02-30'
      })
    ).toThrow();
  });
});

describe('CP-07 termination contracts', () => {
  const terminationKey = 'termination-key-00001';
  const exportId = `exp_${'a'.repeat(40)}`;

  it('accepts a local notice date and rejects client-selected notice evidence', () => {
    expect(
      CreateBusinessTerminationRequestSchema.parse({
        idempotencyKey: terminationKey,
        noticeDate: '2030-10-20'
      })
    ).toEqual({
      idempotencyKey: terminationKey,
      noticeDate: '2030-10-20'
    });
    expect(() =>
      CreateBusinessTerminationRequestSchema.parse({
        idempotencyKey: terminationKey,
        noticeDate: '2030-02-30'
      })
    ).toThrow();
  });

  it('takes a data-return export ID but never accepts a client hash or actor/time', () => {
    expect(
      BusinessTerminationAcknowledgementRequestSchema.parse({
        idempotencyKey: terminationKey,
        receiptKind: 'data_return',
        exportId
      })
    ).toEqual({
      idempotencyKey: terminationKey,
      receiptKind: 'data_return',
      exportId
    });
    for (const extra of [
      { sha256: 'a'.repeat(64) },
      { actorRef: 'b'.repeat(64) },
      { acknowledgedAt: '2030-10-20T00:00:00.000Z' },
      { complete: true }
    ]) {
      expect(() =>
        BusinessTerminationAcknowledgementRequestSchema.parse({
          idempotencyKey: terminationKey,
          receiptKind: 'data_return',
          exportId,
          ...extra
        })
      ).toThrow();
    }
  });

  it('accepts only the three evidence-backed checklist receipts', () => {
    for (const receiptKind of [
      'backup_disposition',
      'audit_disposition',
      'access_revocation'
    ] as const) {
      expect(
        BusinessTerminationAcknowledgementRequestSchema.parse({
          idempotencyKey: terminationKey,
          receiptKind,
          evidenceRef: 'evidence_ref_1'
        })
      ).toMatchObject({ receiptKind, evidenceRef: 'evidence_ref_1' });
    }
    expect(() =>
      BusinessTerminationAcknowledgementRequestSchema.parse({
        idempotencyKey: terminationKey,
        receiptKind: 'permission_revoke_everything',
        evidenceRef: 'evidence_ref_1'
      })
    ).toThrow();
  });

  it('requires an expected version and rejects a caller-supplied close result', () => {
    expect(
      CloseBusinessTerminationRequestSchema.parse({
        idempotencyKey: terminationKey,
        expectedVersion: 3
      })
    ).toEqual({ idempotencyKey: terminationKey, expectedVersion: 3 });
    expect(() =>
      CloseBusinessTerminationRequestSchema.parse({
        idempotencyKey: terminationKey,
        expectedVersion: 3,
        complete: true
      })
    ).toThrow();
  });
});

describe('BusinessTerminationReceiptSchema data_return', () => {
  const receipt = {
    receiptKind: 'data_return' as const,
    exportId: 'exp_' + 'a'.repeat(40),
    actorRef: 'b'.repeat(64),
    acknowledgedAt: '2030-11-19T04:00:00.000Z',
    sha256: 'c'.repeat(64)
  };

  it('records what the returned export covered', () => {
    const withCoverage = {
      ...receipt,
      from: '2030-01-01',
      to: '2030-10-20',
      rowCount: 0,
      byteLength: 128
    };
    expect(BusinessTerminationReceiptSchema.parse(withCoverage)).toEqual(
      withCoverage
    );
  });

  it('still accepts a receipt stored before coverage was recorded', () => {
    expect(BusinessTerminationReceiptSchema.parse(receipt)).toEqual(receipt);
  });

  it('rejects malformed coverage values', () => {
    for (const extra of [
      { from: '2030-02-30' },
      { to: 'yesterday' },
      { rowCount: -1 },
      { rowCount: 1.5 },
      { byteLength: -1 }
    ]) {
      expect(() =>
        BusinessTerminationReceiptSchema.parse({ ...receipt, ...extra })
      ).toThrow();
    }
  });
});

describe('response schemas', () => {
  it('reject any extra field so no event or identity can leak', () => {
    const report = {
      policyVersion: 'BD-POLICY-2026-09-29',
      scope: 'internal_synthetic',
      month: '2030-10',
      timeZone: 'Asia/Taipei',
      completeness: 'complete',
      lockedAt: '2030-11-05T16:00:00.000Z',
      uniqueStaffUsers: 1,
      bookingCreatedCount: 2,
      usageClassification: 'used',
      maintenanceFeeTwd: 1800
    };
    expect(MonthlyUsageResponseSchema.parse(report)).toEqual(report);
    expect(() =>
      MonthlyUsageResponseSchema.parse({ ...report, actorIds: ['a'] })
    ).toThrow();
  });

  it('describes the not-started milestone view', () => {
    expect(
      BusinessMilestonesResponseSchema.parse({
        policyVersion: 'BD-POLICY-2026-09-29',
        scope: 'internal_synthetic',
        revision: 0,
        trial: { status: 'not_started' },
        formalLaunch: { status: 'awaiting_acknowledgement' },
        formalOperation: { status: 'not_started' },
        finalPayment: { status: 'blocked' },
        maintenance: { status: 'not_started' }
      }).finalPayment
    ).toEqual({ status: 'blocked' });
  });
});

describe('CreateBusinessExportRequestSchema (B-38)', () => {
  const exportKey = 'export-key-0000000001';

  it('accepts same-day and 366-day leap-year bounds', () => {
    expect(MAX_BUSINESS_EXPORT_RANGE_DAYS).toBe(366);
    for (const [from, to] of [
      ['2030-05-01', '2030-05-01'],
      ['2032-01-01', '2032-12-31']
    ]) {
      expect(
        CreateBusinessExportRequestSchema.parse({
          idempotencyKey: exportKey,
          format: 'csv',
          from,
          to
        })
      ).toEqual({ idempotencyKey: exportKey, format: 'csv', from, to });
    }
  });

  it('rejects reversed or over-366-day export ranges', () => {
    for (const [from, to] of [
      ['2030-11-01', '2030-10-01'],
      ['2032-01-01', '2033-01-01'],
      ['2030-01-01', '2031-01-02']
    ]) {
      expect(
        CreateBusinessExportRequestSchema.safeParse({
          idempotencyKey: exportKey,
          format: 'csv',
          from,
          to
        }).success
      ).toBe(false);
    }
  });
});

describe('lists that may not show everything (OWNER-ANSWERS-2026-12-27)', () => {
  const row = { patientId: 'patient_synthetic_01', label: 'a', detail: 'b' };

  it.each([
    ['PatientSearchResponse', PatientSearchResponseSchema],
    ['PatientIdentityReviewsResponse', PatientIdentityReviewsResponseSchema]
  ])('%s may say whether there are more', (_name, schema) => {
    // Without the field: the answer an older server gives.
    for (const body of [
      { patients: [row] },
      { patients: [row], hasMore: true },
      { patients: [row], hasMore: false }
    ])
      expect(schema.parse(body)).toEqual(body);
    expect(schema.safeParse({ patients: [row], hasMore: 'yes' }).success).toBe(
      false
    );
  });

  it('an export list may carry the cursor of the next page', () => {
    const exports = [{ exportId: 'exp_synthetic_01', label: 'a' }];
    for (const body of [{ exports }, { exports, nextCursor: 'abc_-1' }])
      expect(BusinessExportListResponseSchema.parse(body)).toEqual(body);
  });

  it.each([
    [{}, true],
    [{ cursor: 'abc_-1' }, true],
    [{ cursor: '' }, false],
    [{ cursor: 'a=b' }, false],
    [{ cursor: 'a'.repeat(257) }, false],
    [{ limit: '20' }, false]
  ])('export list query %j: %s', (query, accepted) => {
    expect(BusinessExportListQuerySchema.safeParse(query).success).toBe(
      accepted
    );
  });
});

describe('business-delivery response schemas (H1-6)', () => {
  const sha = 'b'.repeat(64);
  const samples: ReadonlyArray<readonly [string, z.ZodType, unknown]> = [
    [
      'MilestoneAcknowledgementResponse',
      MilestoneAcknowledgementResponseSchema,
      { milestoneId: 'formal_launch', revision: 1, replayed: false }
    ],
    [
      'BusinessExportJob',
      BusinessExportJobSchema,
      {
        exportId: 'exp_synthetic_01',
        status: 'ready',
        format: 'csv',
        from: '2030-10-01',
        to: '2030-10-31',
        rowCount: 3,
        byteLength: 120,
        sha256: sha,
        createdAt: '2030-11-01T00:00:00.000Z',
        downloadExpiresAt: '2030-11-02T00:00:00.000Z',
        downloadsRemaining: 2,
        purgeAt: '2030-11-08T00:00:00.000Z'
      }
    ],
    [
      'BusinessExportListResponse',
      BusinessExportListResponseSchema,
      { exports: [{ exportId: 'exp_synthetic_01', label: 'synthetic label' }] }
    ],
    [
      'BusinessTerminationResponse',
      BusinessTerminationResponseSchema,
      {
        terminationId: 'term_synthetic_01',
        state: 'termination_pending',
        noticeDate: '2030-11-01',
        noticeStartedAt: '2030-11-01T00:00:00.000Z',
        noticeDueAt: '2030-12-01T00:00:00.000Z',
        controlledRetentionUntil: null,
        version: 1,
        receipts: [],
        closeReadiness: { ready: false, missingSteps: ['data_return'] }
      }
    ],
    [
      'PatientArchivedResponse',
      PatientArchivedResponseSchema,
      {
        patientId: 'patient_synthetic_01',
        state: 'archived',
        restorableUntil: '2030-12-01T00:00:00.000Z'
      }
    ],
    [
      'PatientRestoredResponse',
      PatientRestoredResponseSchema,
      { patientId: 'patient_synthetic_01', state: 'active' }
    ],
    [
      'PatientSearchResponse',
      PatientSearchResponseSchema,
      {
        patients: [
          {
            patientId: 'patient_synthetic_01',
            label: 'label',
            detail: 'detail'
          }
        ]
      }
    ],
    [
      'PatientIdentityReviewsResponse',
      PatientIdentityReviewsResponseSchema,
      {
        patients: [
          {
            patientId: 'patient_synthetic_01',
            label: 'label',
            detail: 'detail'
          }
        ]
      }
    ],
    [
      'PatientIdentityCandidatesResponse',
      PatientIdentityCandidatesResponseSchema,
      {
        patientId: 'patient_synthetic_01',
        candidates: [
          {
            patientId: 'patient_synthetic_02',
            archivedAt: '2030-10-01T00:00:00.000Z',
            legalHold: false
          }
        ]
      }
    ],
    [
      'PatientIdentityConfirmedResponse',
      PatientIdentityConfirmedResponseSchema,
      {
        patientId: 'patient_synthetic_02',
        provisionalPatientId: 'patient_synthetic_01',
        state: 'active'
      }
    ],
    [
      'PatientPermanentlyDeletedResponse',
      PatientPermanentlyDeletedResponseSchema,
      {
        patientId: 'patient_synthetic_01',
        state: 'deleted',
        layers: {
          patients: 1,
          appointments: 2,
          patient_booking_guards: 1,
          patient_follow_up_states: 0,
          return_sessions: 0,
          follow_ups: 0,
          patient_lookup_index_v2: 1
        }
      }
    ],
    [
      'PatientLegalHoldResponse',
      PatientLegalHoldResponseSchema,
      { patientId: 'patient_synthetic_01', legalHold: true }
    ],
    [
      'PendingPatientDeletionResponse',
      PendingPatientDeletionResponseSchema,
      {
        patients: [
          {
            patientId: 'patient_synthetic_01',
            archivedAt: '2030-10-01T00:00:00.000Z',
            restorableUntil: '2030-12-01T00:00:00.000Z',
            legalHold: false
          }
        ]
      }
    ]
  ];

  it.each(samples)('%s accepts a synthetic sample', (_name, schema, sample) => {
    expect(schema.safeParse(sample).success).toBe(true);
  });

  it.each(samples)(
    '%s rejects an extra top-level field',
    (_name, schema, sample) => {
      expect(
        schema.safeParse({ ...(sample as object), extra: 'synthetic' }).success
      ).toBe(false);
    }
  );
});
