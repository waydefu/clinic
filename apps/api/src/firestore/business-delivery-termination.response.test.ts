import 'reflect-metadata';

import {
  resolveApprovedBusinessDeliveryPolicy,
  type Role
} from '@beauessence/domain';
import { describe, expect, it } from 'vitest';

import {
  MemoryFirestore,
  type MemoryDocument
} from '../../../../tests/helpers/memory-firestore.js';
import { BusinessTerminationApplicationService } from '../business-delivery/business-termination.application-service.js';
import { BusinessTerminationController } from '../business-delivery/business-termination.controller.js';
import {
  FirestoreBusinessTerminationRepository,
  TERMINATION_COLLECTIONS
} from './business-delivery-termination.repository.js';
import { PASSED_CHECK } from '../../../../tests/helpers/passed-check.js';

// GET business-delivery/terminations from stored documents: the real
// controller (which admits the body through its response schema), application
// service and Firestore mapping. Only the database is a double.

const NOW = '2030-10-20T00:00:00.000Z';
const SCOPE = 'internal_synthetic';
const MANAGER: Role = 'manager';
const REQUEST = {
  calendarPilotAuthentication: {
    actorId: 'staff_synthetic_001',
    actorRole: MANAGER
  }
};
const ACTOR_REF = 'a'.repeat(64);
const id = (index: number) => `term_${index.toString(16).padStart(40, '0')}`;

/** A whole stored case, as `create` and `acknowledge` leave it. */
function storedCase(index: number, over: MemoryDocument = {}): MemoryDocument {
  return {
    schemaVersion: 1,
    terminationId: id(index),
    state: 'termination_pending',
    noticeDate: '2030-09-01',
    noticeStartedAt: '2030-09-01T01:00:00.000Z',
    noticeDueAt: '2030-10-01T01:00:00.000Z',
    noticeExceptionReference: null,
    returnManifestReference: null,
    recipientConfirmationReference: null,
    returnCompletedAt: null,
    controlledRetentionUntil: null,
    receipts: [],
    version: 1,
    createdAt: new Date(
      Date.parse('2030-09-01T01:00:00.000Z') + index * 1000
    ).toISOString(),
    createdByRef: ACTOR_REF,
    updatedAt: '2030-09-01T01:00:00.000Z',
    closeReviewRequestedAt: null,
    policyVersion: 'BD-POLICY-2026-09-29',
    scope: SCOPE,
    ...over
  };
}
/** The same case after the data return, with every nullable field filled. */
const RETURNED: MemoryDocument = {
  returnManifestReference: `exp_${'b'.repeat(40)}`,
  recipientConfirmationReference: `receipt_${'c'.repeat(40)}`,
  returnCompletedAt: '2030-09-10T01:00:00.000Z',
  controlledRetentionUntil: '2030-12-09T01:00:00.000Z',
  receipts: [
    {
      receiptKind: 'data_return',
      exportId: `exp_${'b'.repeat(40)}`,
      actorRef: ACTOR_REF,
      acknowledgedAt: '2030-09-10T01:00:00.000Z',
      sha256: 'd'.repeat(64)
    }
  ],
  version: 2
};

function harness(cases: readonly MemoryDocument[]) {
  const db = new MemoryFirestore({
    [TERMINATION_COLLECTIONS.records]: Object.fromEntries(
      cases.map((item) => [item['terminationId'] as string, item])
    )
  });
  return new BusinessTerminationController(
    new BusinessTerminationApplicationService(
      {
        enabled: true,
        policy: resolveApprovedBusinessDeliveryPolicy(
          'BD-POLICY-2026-09-29',
          SCOPE
        ),
        scope: SCOPE,
        observedSince: '2030-09-01T00:00:00.000Z'
      },
      new FirestoreBusinessTerminationRepository(db.asFirestore()),
      {
        assertFresh: () => Promise.resolve(PASSED_CHECK),
        assertServerStepUp: () => Promise.resolve(PASSED_CHECK)
      },
      () => NOW
    )
  );
}

describe('termination list response from stored documents', () => {
  it('maps every stored state to a contract row, with and without return evidence', async () => {
    const row = (index: number, state: string) => ({
      terminationId: id(index),
      state,
      noticeDate: '2030-09-01',
      noticeDueAt: '2030-10-01T01:00:00.000Z'
    });
    await expect(
      harness([
        storedCase(1),
        storedCase(2, { ...RETURNED, state: 'controlled_retention' }),
        storedCase(3, {
          ...RETURNED,
          state: 'manual_close_review',
          closeReviewRequestedAt: NOW
        }),
        storedCase(4, { scope: 'production' })
      ]).list(REQUEST)
    ).resolves.toEqual({
      terminations: [
        row(3, 'manual_close_review'),
        row(2, 'controlled_retention'),
        row(1, 'termination_pending')
      ]
    });
  });

  it('lists a case that the repository itself stored', async () => {
    const controller = harness([]);
    const created = await controller.create(
      { idempotencyKey: 'termination_response_0001', noticeDate: '2030-10-20' },
      'synthetic-reauthentication',
      REQUEST
    );
    await expect(controller.list(REQUEST)).resolves.toEqual({
      terminations: [
        {
          terminationId: created.terminationId,
          state: 'termination_pending',
          noticeDate: '2030-10-20',
          noticeDueAt: created.noticeDueAt
        }
      ]
    });
  });

  it('stays within the contract maximum when more cases are stored', async () => {
    const response = await harness(
      Array.from({ length: 25 }, (_, index) => storedCase(index + 1))
    ).list(REQUEST);
    expect(response.terminations).toHaveLength(20);
    expect(response.terminations[0]?.terminationId).toBe(id(25));
  });
});
