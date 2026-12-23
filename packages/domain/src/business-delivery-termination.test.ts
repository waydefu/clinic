import { describe, expect, it } from 'vitest';

import { DomainError } from './errors.js';
import {
  BUSINESS_TERMINATION_IN_PROGRESS_STATES,
  planBusinessTerminationOperation,
  summarizeBusinessReturnCoverage
} from './business-delivery-termination.js';

const policy = {
  minimumNoticeDays: 30,
  controlledCopyRetentionDays: 30
} as const;

const proof = {
  scopeId: 'scope_c1',
  requestId: 'request_001',
  authorizationReference: 'auth_001',
  reauthenticationReference: 'reauth_001',
  authorized: true,
  reauthenticated: true
} as const;

function openNotice() {
  return planBusinessTerminationOperation({
    operation: 'open_notice',
    terminationId: 'termination_001',
    requestId: 'request_001',
    state: 'active',
    nowAt: '2030-01-01T00:00:00.000Z',
    policy,
    proof
  });
}

describe('planBusinessTerminationOperation', () => {
  it('opens a notice with injected policy boundaries and separate treatments', () => {
    expect(openNotice()).toEqual({
      operation: 'open_notice',
      terminationId: 'termination_001',
      requestId: 'request_001',
      resultingState: 'termination_pending',
      noticeStartedAt: '2030-01-01T00:00:00.000Z',
      noticeDueAt: '2030-01-31T00:00:00.000Z',
      noticeExceptionReference: null,
      returnManifestReference: null,
      recipientConfirmationReference: null,
      returnCompletedAt: null,
      controlledRetentionUntil: null,
      activeDataTreatment: 'return_once',
      controlledCopyTreatment: 'retain_until_policy_expiry',
      backupTreatment: 'unchanged_separate_process',
      auditTreatment: 'retain_separate_policy',
      deletion: 'manual_review_only',
      idempotency: 'new_operation'
    });
  });

  it('keeps the original notice boundary on repeated requests', () => {
    expect(
      planBusinessTerminationOperation({
        operation: 'open_notice',
        terminationId: 'termination_001',
        requestId: 'request_002',
        state: 'termination_pending',
        nowAt: '2030-01-10T00:00:00.000Z',
        noticeStartedAt: '2030-01-01T00:00:00.000Z',
        noticeDueAt: '2030-01-31T00:00:00.000Z',
        policy,
        proof: { ...proof, requestId: 'request_002' }
      })
    ).toMatchObject({
      noticeStartedAt: '2030-01-01T00:00:00.000Z',
      noticeDueAt: '2030-01-31T00:00:00.000Z',
      idempotency: 'already_applied'
    });
  });

  it('requires complete return evidence and respects the notice boundary', () => {
    const common = {
      operation: 'record_return' as const,
      terminationId: 'termination_001',
      requestId: 'request_003',
      state: 'termination_pending' as const,
      nowAt: '2030-01-30T00:00:00.000Z',
      noticeStartedAt: '2030-01-01T00:00:00.000Z',
      noticeDueAt: '2030-01-31T00:00:00.000Z',
      policy
    };
    expect(() =>
      planBusinessTerminationOperation({
        ...common,
        proof: { ...proof, requestId: 'request_003' },
        returnManifestReference: 'manifest_003',
        recipientConfirmationReference: 'recipient_003'
      })
    ).toThrow(/notice period/);
    expect(
      planBusinessTerminationOperation({
        ...common,
        requestId: 'request_004',
        nowAt: '2030-01-30T00:00:00.000Z',
        noticeExceptionReference: 'exception_004',
        returnManifestReference: 'manifest_004',
        recipientConfirmationReference: 'recipient_004',
        proof: { ...proof, requestId: 'request_004' }
      })
    ).toMatchObject({
      resultingState: 'returned',
      returnCompletedAt: '2030-01-30T00:00:00.000Z'
    });
  });

  // D-36: a return cannot be recorded as completed after the server time that
  // records it. No skew has been approved, so none is allowed; nothing here
  // approves a backdating window either.
  it('refuses a returnCompletedAt later than the server time and accepts one at or before it', () => {
    const input = {
      operation: 'record_return' as const,
      terminationId: 'termination_001',
      requestId: 'request_030',
      state: 'termination_pending' as const,
      nowAt: '2030-02-01T00:00:00.000Z',
      noticeStartedAt: '2030-01-01T00:00:00.000Z',
      noticeDueAt: '2030-01-31T00:00:00.000Z',
      returnManifestReference: 'manifest_030',
      recipientConfirmationReference: 'recipient_030',
      policy,
      proof: { ...proof, requestId: 'request_030' }
    };
    for (const returnCompletedAt of [
      '2030-02-01T00:00:00.001Z',
      '2030-02-02T00:00:00.000Z',
      '2031-01-01T00:00:00.000Z'
    ])
      expect(() =>
        planBusinessTerminationOperation({ ...input, returnCompletedAt })
      ).toThrow(
        expect.objectContaining({
          code: 'INVALID_TIMESTAMP',
          message: expect.stringMatching(/later than/)
        })
      );
    for (const returnCompletedAt of [
      '2030-02-01T00:00:00.000Z',
      '2030-01-31T12:00:00.000Z',
      undefined
    ])
      expect(
        planBusinessTerminationOperation({
          ...input,
          ...(returnCompletedAt === undefined ? {} : { returnCompletedAt })
        })
      ).toMatchObject({
        resultingState: 'returned',
        returnCompletedAt: returnCompletedAt ?? '2030-02-01T00:00:00.000Z'
      });
  });

  it('starts controlled retention once and never moves the original expiry', () => {
    const input = {
      operation: 'start_controlled_retention' as const,
      terminationId: 'termination_001',
      requestId: 'request_005',
      state: 'returned' as const,
      nowAt: '2030-02-01T00:00:00.000Z',
      noticeStartedAt: '2030-01-01T00:00:00.000Z',
      noticeDueAt: '2030-01-31T00:00:00.000Z',
      returnManifestReference: 'manifest_005',
      recipientConfirmationReference: 'recipient_005',
      returnCompletedAt: '2030-01-31T00:00:00.000Z',
      policy,
      proof: { ...proof, requestId: 'request_005' }
    };
    expect(planBusinessTerminationOperation(input)).toMatchObject({
      resultingState: 'controlled_retention',
      controlledRetentionUntil: '2030-03-02T00:00:00.000Z',
      deletion: 'manual_review_only'
    });
    expect(() =>
      planBusinessTerminationOperation({
        ...input,
        requestId: 'request_006',
        state: 'controlled_retention',
        nowAt: '2030-02-10T00:00:00.000Z',
        controlledRetentionUntil: '2030-03-12T00:00:00.000Z',
        proof: { ...proof, requestId: 'request_006' }
      })
    ).toThrow(/original retention boundary/);
  });

  it('requires backup and audit evidence before manual closure review', () => {
    const common = {
      operation: 'request_manual_close_review' as const,
      terminationId: 'termination_001',
      state: 'controlled_retention' as const,
      nowAt: '2030-03-02T00:00:00.000Z',
      noticeStartedAt: '2030-01-01T00:00:00.000Z',
      noticeDueAt: '2030-01-31T00:00:00.000Z',
      returnManifestReference: 'manifest_007',
      recipientConfirmationReference: 'recipient_007',
      returnCompletedAt: '2030-01-31T00:00:00.000Z',
      controlledRetentionUntil: '2030-03-02T00:00:00.000Z',
      policy
    };
    expect(() =>
      planBusinessTerminationOperation({
        ...common,
        requestId: 'request_007',
        proof: { ...proof, requestId: 'request_007' }
      })
    ).toThrow(/backup and audit/);
    expect(
      planBusinessTerminationOperation({
        ...common,
        requestId: 'request_008',
        backupDispositionConfirmed: true,
        auditDispositionConfirmed: true,
        proof: { ...proof, requestId: 'request_008' }
      })
    ).toMatchObject({
      resultingState: 'manual_close_review',
      backupTreatment: 'unchanged_separate_process',
      auditTreatment: 'retain_separate_policy',
      deletion: 'manual_review_only'
    });
    expect(
      planBusinessTerminationOperation({
        ...common,
        state: 'manual_close_review',
        requestId: 'request_009',
        backupDispositionConfirmed: true,
        auditDispositionConfirmed: true,
        proof: { ...proof, requestId: 'request_009' }
      })
    ).toMatchObject({
      resultingState: 'manual_close_review',
      idempotency: 'already_applied'
    });
  });

  it('fails closed for missing authorization and opaque references', () => {
    expect(() =>
      planBusinessTerminationOperation({
        operation: 'open_notice',
        terminationId: 'termination_001',
        requestId: 'request_010',
        state: 'active',
        nowAt: '2030-01-01T00:00:00.000Z',
        policy,
        proof: { ...proof, requestId: 'request_010', authorized: false }
      })
    ).toThrow(DomainError);
    expect(() =>
      planBusinessTerminationOperation({
        operation: 'open_notice',
        terminationId: 'contains patient data',
        requestId: 'request_011',
        state: 'active',
        nowAt: '2030-01-01T00:00:00.000Z',
        policy,
        proof: { ...proof, requestId: 'request_011' }
      })
    ).toThrow(/opaque/);
  });
});

describe('cancelling a termination notice', () => {
  const step = (
    operation: Parameters<
      typeof planBusinessTerminationOperation
    >[0]['operation'],
    state: Parameters<typeof planBusinessTerminationOperation>[0]['state']
  ) =>
    planBusinessTerminationOperation({
      operation,
      terminationId: 'termination_001',
      requestId: 'request_001',
      state,
      nowAt: '2030-01-05T00:00:00.000Z',
      noticeStartedAt: '2030-01-01T00:00:00.000Z',
      noticeDueAt: '2030-01-31T00:00:00.000Z',
      policy,
      proof
    });

  it('cancels a pending notice and keeps its original boundaries', () => {
    expect(step('cancel_notice', 'termination_pending')).toMatchObject({
      operation: 'cancel_notice',
      resultingState: 'cancelled',
      noticeStartedAt: '2030-01-01T00:00:00.000Z',
      noticeDueAt: '2030-01-31T00:00:00.000Z',
      idempotency: 'new_operation'
    });
  });

  it.each([
    'active',
    'returned',
    'controlled_retention',
    'manual_close_review',
    'cancelled'
  ] as const)('cannot cancel from %s', (state) => {
    expect(() => step('cancel_notice', state)).toThrow(DomainError);
  });

  it.each([
    'open_notice',
    'record_return',
    'start_controlled_retention',
    'request_manual_close_review'
  ] as const)('%s cannot follow a cancellation', (operation) => {
    expect(() => step(operation, 'cancelled')).toThrow(DomainError);
  });

  it('counts only unfinished cases as in progress', () => {
    expect(BUSINESS_TERMINATION_IN_PROGRESS_STATES).toEqual([
      'termination_pending',
      'returned',
      'controlled_retention'
    ]);
  });
});

describe('returning data in several exports', () => {
  const further = (
    overrides: Partial<
      Parameters<typeof planBusinessTerminationOperation>[0]
    > = {}
  ) =>
    planBusinessTerminationOperation({
      operation: 'record_additional_return',
      terminationId: 'termination_001',
      requestId: 'request_001',
      state: 'controlled_retention',
      nowAt: '2030-02-10T00:00:00.000Z',
      noticeStartedAt: '2030-01-01T00:00:00.000Z',
      noticeDueAt: '2030-01-31T00:00:00.000Z',
      returnManifestReference: 'export_002',
      recipientConfirmationReference: 'receipt_002',
      returnCompletedAt: '2030-01-31T00:00:00.000Z',
      controlledRetentionUntil: '2030-03-02T00:00:00.000Z',
      policy,
      proof,
      ...overrides
    });

  it('counts controlled retention from the latest return', () => {
    expect(further()).toMatchObject({
      resultingState: 'controlled_retention',
      returnManifestReference: 'export_002',
      returnCompletedAt: '2030-02-10T00:00:00.000Z',
      controlledRetentionUntil: '2030-03-12T00:00:00.000Z',
      idempotency: 'new_operation'
    });
  });

  it.each([
    'active',
    'termination_pending',
    'returned',
    'manual_close_review',
    'cancelled'
  ] as const)('refuses a further return from %s', (state) => {
    expect(() => further({ state })).toThrow(DomainError);
  });

  it('refuses a clock that runs backwards or a tampered boundary', () => {
    expect(() => further({ nowAt: '2030-01-30T00:00:00.000Z' })).toThrow(
      DomainError
    );
    expect(() =>
      further({ controlledRetentionUntil: '2030-03-01T00:00:00.000Z' })
    ).toThrow(DomainError);
  });

  it('merges touching and overlapping periods and names the dates between', () => {
    expect(
      summarizeBusinessReturnCoverage([
        { from: '2030-03-10', to: '2030-03-31' },
        { from: '2029-01-01', to: '2029-12-31' },
        { from: '2030-01-01', to: '2030-02-27' },
        { from: '2030-02-01', to: '2030-02-10' },
        { from: '2030-04-02', to: '2030-04-02' }
      ])
    ).toEqual({
      ranges: [
        { from: '2029-01-01', to: '2030-02-27' },
        { from: '2030-03-10', to: '2030-03-31' },
        { from: '2030-04-02', to: '2030-04-02' }
      ],
      gaps: [
        { from: '2030-02-28', to: '2030-03-09' },
        { from: '2030-04-01', to: '2030-04-01' }
      ],
      unknownCount: 0
    });
  });

  it('counts receipts without a period instead of guessing', () => {
    expect(
      summarizeBusinessReturnCoverage([
        {},
        { from: '2030-01-01', to: '2030-01-31' }
      ])
    ).toEqual({
      ranges: [{ from: '2030-01-01', to: '2030-01-31' }],
      gaps: [],
      unknownCount: 1
    });
    expect(summarizeBusinessReturnCoverage([])).toEqual({
      ranges: [],
      gaps: [],
      unknownCount: 0
    });
  });
});
