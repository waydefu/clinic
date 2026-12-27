import { createHash } from 'node:crypto';

import { resolveApprovedBusinessDeliveryPolicy } from '@beauessence/domain';
import { describe, expect, it, vi } from 'vitest';

import { ConflictError } from '../platform/errors/api-error.js';
import { FirestoreBusinessRetentionRepository } from './business-delivery-retention.repository.js';
import { PASSED_CHECK } from '../../../../tests/helpers/passed-check.js';

// A replayed retention log is read through the contract schema: a damaged log
// is refused before any patient read or write, with none of its values leaked.
const NOW = '2030-10-20T00:00:00.000Z';
const LEAK = 'synthetic-leak-marker';
const HASH = createHash('sha256')
  .update(JSON.stringify(['archive', 'synthetic_patient']))
  .digest('hex');
const LOG = {
  schemaVersion: 1,
  action: 'archive',
  patientId: 'synthetic_patient',
  actorRef: 'a'.repeat(64),
  at: NOW,
  requestHash: HASH,
  result: { replayedMarker: true }
};

function setup(log: unknown) {
  const get = vi.fn((target: { name: string }) =>
    Promise.resolve(
      target.name === 'bd_retention_log'
        ? { exists: true, data: () => log }
        : { exists: false, docs: [], size: 0 }
    )
  );
  const transaction = {
    get,
    create: vi.fn(),
    set: vi.fn(),
    update: vi.fn(),
    delete: vi.fn()
  };
  const ref = (name: string) => ({
    where: () => ({ name }),
    doc: () => ({ name })
  });
  const db = {
    collection: (name: string) => ref(name),
    runTransaction: (run: (tx: typeof transaction) => Promise<unknown>) =>
      run(transaction)
  };
  return {
    transaction,
    repository: new FirestoreBusinessRetentionRepository(db as never)
  };
}

const command = {
  idempotencyKey: 'synthetic_key_000001',
  patientId: 'synthetic_patient',
  actorRef: 'a'.repeat(64),
  now: NOW,
  scope: 'internal_synthetic' as const,
  policy: resolveApprovedBusinessDeliveryPolicy(
    'BD-POLICY-2026-09-29',
    'internal_synthetic'
  ),
  check: PASSED_CHECK
};

describe('retention log read boundary', () => {
  it.each([
    ['current', LOG],
    ['without schemaVersion', { ...LOG, schemaVersion: undefined }]
  ])('replays a %s log', async (_, log) => {
    const { repository, transaction } = setup(log);
    await expect(repository.archive(command)).resolves.toEqual({
      replayedMarker: true
    });
    expect(transaction.create).not.toHaveBeenCalled();
  });

  it.each([
    ['wrong type', { ...LOG, at: LEAK }],
    ['missing field', { ...LOG, requestHash: undefined, extra: LEAK }],
    ['unknown schemaVersion', { ...LOG, schemaVersion: 2, extra: LEAK }],
    ['unknown reason', { ...LOG, reasonCode: LEAK }]
  ])('refuses a log with a %s and writes nothing', async (_, log) => {
    const { repository, transaction } = setup(log);
    const error: unknown = await repository
      .archive(command)
      .catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(ConflictError);
    expect(JSON.stringify(error)).not.toContain(LEAK);
    expect((error as Error).message).not.toContain('synthetic_patient');
    expect(transaction.get).toHaveBeenCalledTimes(1);
    for (const write of ['create', 'set', 'update', 'delete'] as const)
      expect(transaction[write]).not.toHaveBeenCalled();
  });
});
