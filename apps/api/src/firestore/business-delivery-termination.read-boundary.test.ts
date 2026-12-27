import { createHash } from 'node:crypto';

import { resolveApprovedBusinessDeliveryPolicy } from '@beauessence/domain';
import { describe, expect, it } from 'vitest';

import { MemoryFirestore } from '../../../../tests/helpers/memory-firestore.js';
import { ConflictError } from '../platform/errors/api-error.js';
import {
  FirestoreBusinessTerminationRepository,
  TERMINATION_COLLECTIONS
} from './business-delivery-termination.repository.js';
import { PASSED_CHECK } from '../../../../tests/helpers/passed-check.js';

// Stored termination cases and operation logs are read through the contract
// schema: a damaged document is refused, nothing is written, and the error
// carries none of the stored values.
const NOW = '2030-10-20T00:00:00.000Z';
const SCOPE = 'internal_synthetic';
const POLICY = resolveApprovedBusinessDeliveryPolicy(
  'BD-POLICY-2026-09-29',
  SCOPE
);
const ID = `term_${'a'.repeat(40)}`;
const ACTOR = 'b'.repeat(64);
const LEAK = 'synthetic-leak-marker';

const stored = {
  schemaVersion: 1,
  terminationId: ID,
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
  createdAt: '2030-09-01T01:00:00.000Z',
  createdByRef: ACTOR,
  updatedAt: '2030-09-01T01:00:00.000Z',
  closeReviewRequestedAt: null,
  policyVersion: 'BD-POLICY-2026-09-29',
  scope: SCOPE
};

// Each damaged form carries a marker that must never reach the error.
const DAMAGED: readonly [string, Record<string, unknown>][] = [
  ['wrong type', { ...stored, version: LEAK }],
  ['missing field', { ...stored, noticeDueAt: undefined, extra: LEAK }],
  ['unknown schemaVersion', { ...stored, schemaVersion: 2, extra: LEAK }],
  ['bad timestamp', { ...stored, updatedAt: LEAK }]
];

function sha(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 40);
}

function setup(
  record: Record<string, unknown>,
  log?: Record<string, unknown>,
  recordId = ID,
  logId = 'unused_log'
) {
  const records = { [recordId]: record };
  const logs = log === undefined ? {} : { [logId]: log };
  const db = new MemoryFirestore({
    [TERMINATION_COLLECTIONS.records]: records,
    [TERMINATION_COLLECTIONS.log]: logs
  });
  const before = structuredClone(db.collections);
  return {
    repository: new FirestoreBusinessTerminationRepository(db.asFirestore()),
    unchanged: () => expect(db.collections).toEqual(before)
  };
}

async function refused(run: () => Promise<unknown>) {
  const error = await run().then(
    () => undefined,
    (reason: unknown) => reason
  );
  expect(error).toBeInstanceOf(ConflictError);
  expect(JSON.stringify(error)).not.toContain(LEAK);
  expect((error as Error).message).not.toContain(LEAK);
  expect((error as Error).message).not.toContain(ID);
}

describe('termination stored read boundary', () => {
  it('still reads a current and a schemaVersion-less case', async () => {
    const { schemaVersion: _omitted, ...legacy } = stored;
    for (const record of [stored, legacy]) {
      const { repository } = setup(record);
      await expect(repository.get(ID, NOW, SCOPE)).resolves.toMatchObject({
        terminationId: ID,
        state: 'termination_pending'
      });
    }
  });

  describe.each(DAMAGED)('a case with a %s', (_name, record) => {
    it('is refused by get, list, acknowledge and close without a write', async () => {
      const { repository, unchanged } = setup(record);
      await refused(() => repository.get(ID, NOW, SCOPE));
      await refused(() => repository.list(SCOPE, 5));
      await refused(() =>
        repository.acknowledge({
          check: PASSED_CHECK,
          terminationId: ID,
          request: {
            idempotencyKey: 'synthetic_ack_request_one',
            receiptKind: 'backup_disposition',
            evidenceRef: 'synthetic_evidence'
          },
          actorRef: ACTOR,
          now: NOW,
          scope: SCOPE,
          policy: POLICY
        })
      );
      await refused(() =>
        repository.close({
          check: PASSED_CHECK,
          terminationId: ID,
          idempotencyKey: 'synthetic_close_request_one',
          expectedVersion: 1,
          actorRef: ACTOR,
          now: NOW,
          scope: SCOPE,
          policy: POLICY
        })
      );
      unchanged();
    });
  });

  it('refuses a damaged existing case on create without a write', async () => {
    const key = 'synthetic_create_request_one';
    const id = `term_${sha(`bd-termination:${key}`)}`;
    const { repository, unchanged } = setup(
      {
        ...stored,
        terminationId: id,
        version: LEAK
      },
      undefined,
      id
    );
    await refused(() =>
      repository.create({
        check: PASSED_CHECK,
        idempotencyKey: key,
        noticeDate: '2030-10-20',
        actorRef: ACTOR,
        now: NOW,
        scope: SCOPE,
        policy: POLICY
      })
    );
    unchanged();
  });

  it('refuses a damaged operation log on replay without a write', async () => {
    const key = 'synthetic_close_request_one';
    const logId = `close_${sha(`${ID}:${key}`)}`;
    const { repository, unchanged } = setup(
      stored,
      {
        schemaVersion: 1,
        requestHash: LEAK
      },
      ID,
      logId
    );
    await refused(() =>
      repository.close({
        check: PASSED_CHECK,
        terminationId: ID,
        idempotencyKey: key,
        expectedVersion: 1,
        actorRef: ACTOR,
        now: NOW,
        scope: SCOPE,
        policy: POLICY
      })
    );
    unchanged();
  });
});
