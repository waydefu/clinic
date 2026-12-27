import { resolveApprovedBusinessDeliveryPolicy } from '@beauessence/domain';
import { describe, expect, it } from 'vitest';

import { MemoryFirestore } from '../../../../tests/helpers/memory-firestore.js';
import { ConflictError } from '../platform/errors/api-error.js';
import { FirestoreBusinessDeliveryRepository } from './business-delivery.repository.js';
import { PASSED_CHECK } from '../../../../tests/helpers/passed-check.js';

// bd_milestones documents are read through the contract schema: a damaged
// one is refused and the acknowledgement transaction writes nothing.
const NOW = '2030-10-20T00:00:00.000Z';
const LEAK = 'synthetic-leak-marker';
const entry = {
  evidenceRef: 'synthetic_evidence',
  launchDate: '2030-10-01',
  acknowledgedAt: NOW,
  actorRef: 'a'.repeat(64),
  idempotencyKey: 'synthetic_key_000001',
  requestHash: 'b'.repeat(64),
  policyVersion: 'BD-POLICY-2026-09-29'
};
const CURRENT = { schemaVersion: 1, revision: 1, formal_launch: entry };

function setup(
  acknowledgements: Record<string, unknown>,
  firstUse?: Record<string, unknown>
) {
  const db = new MemoryFirestore({
    bd_milestones: {
      acknowledgements,
      ...(firstUse === undefined ? {} : { first_eligible_use: firstUse })
    },
    bd_milestone_acknowledgement_log: {}
  });
  const before = structuredClone(db.collections);
  return {
    repository: new FirestoreBusinessDeliveryRepository(db.asFirestore()),
    unchanged: () => expect(db.collections).toEqual(before)
  };
}

const command = {
  milestoneId: 'final_payment' as const,
  idempotencyKey: 'synthetic_key_000002',
  expectedVersion: 1,
  evidenceRef: 'synthetic_evidence',
  actorRef: 'a'.repeat(64),
  now: NOW,
  policy: resolveApprovedBusinessDeliveryPolicy(
    'BD-POLICY-2026-09-29',
    'internal_synthetic'
  ),
  check: PASSED_CHECK
};

describe('milestone stored read boundary', () => {
  it('reads a current and a schemaVersion-less document', async () => {
    for (const doc of [CURRENT, { revision: 1, formal_launch: entry }]) {
      const { repository } = setup(doc, { occurredAt: NOW });
      await expect(repository.milestoneState()).resolves.toMatchObject({
        revision: 1,
        firstEligibleUseAt: NOW,
        acknowledgements: { formalLaunch: { launchDate: '2030-10-01' } }
      });
    }
  });

  it.each([
    ['wrong type', { ...CURRENT, revision: LEAK }],
    [
      'bad timestamp',
      { ...CURRENT, formal_launch: { ...entry, acknowledgedAt: LEAK } }
    ],
    ['missing field', { schemaVersion: 1, extra: LEAK }],
    ['unknown schemaVersion', { ...CURRENT, schemaVersion: 2, extra: LEAK }]
  ])('refuses a document with a %s, state and acknowledge', async (_, doc) => {
    const { repository, unchanged } = setup(doc);
    for (const run of [
      () => repository.milestoneState(),
      () => repository.acknowledge(command)
    ]) {
      const error: unknown = await run().catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(ConflictError);
      expect(JSON.stringify(error)).not.toContain(LEAK);
    }
    unchanged();
  });

  it('refuses a damaged first-use document', async () => {
    const { repository } = setup(CURRENT, { occurredAt: LEAK });
    await expect(repository.milestoneState()).rejects.toBeInstanceOf(
      ConflictError
    );
  });
});
