import { createHash } from 'node:crypto';

import { RATE_LIMIT_POLICIES } from '@beauessence/domain';
import { describe, expect, it, vi } from 'vitest';

import { ServiceUnavailableError } from '../platform/errors/api-error.js';
import { FirestoreDurableRateLimitStore } from './rate-limit.repository.js';

// A rate-limit row of the wrong shape gets the same 503 an implausible value
// already gets (never an allow or a reset), and a release leaves it alone.
const POLICY = RATE_LIMIT_POLICIES.lookup_or_auth_failure;
const KEY = 'synthetic-key';
const ID = `v2.${createHash('sha256').update(KEY).digest('hex')}`;
const NOW = 1_900_000_000_000;

function setup(row: Record<string, unknown> | undefined) {
  const set = vi.fn();
  const transaction = {
    get: vi.fn((ref: { id: string }) =>
      Promise.resolve({
        exists: ref.id === ID && row !== undefined,
        data: () => (ref.id === ID ? row : undefined)
      })
    ),
    set
  };
  const db = {
    collection: () => ({ doc: (id: string) => ({ id }) }),
    runTransaction: (run: (tx: typeof transaction) => Promise<unknown>) =>
      run(transaction)
  };
  return { store: new FirestoreDurableRateLimitStore(db as never), set };
}

const current = { count: 1, windowStartMs: NOW - 1000, lockedUntilMs: null };

describe('rate-limit stored read boundary', () => {
  it('still counts against a current row and one without lockedUntilMs', async () => {
    for (const row of [current, { count: 1, windowStartMs: NOW - 1000 }]) {
      const { store, set } = setup(row);
      await expect(store.consume(KEY, POLICY, NOW)).resolves.toMatchObject({
        allowed: true
      });
      expect(set).toHaveBeenCalledTimes(1);
    }
  });

  it.each([
    ['count as text', { ...current, count: '1' }],
    ['no count', { windowStartMs: current.windowStartMs }],
    ['window as text', { ...current, windowStartMs: String(NOW) }],
    ['lock as text', { ...current, lockedUntilMs: '9' }],
    ['a schemaVersion no writer used', { ...current, schemaVersion: 2 }],
    ['an implausible count', { ...current, count: -1 }]
  ])('answers 503 for a row with %s and writes nothing', async (_, row) => {
    const { store, set } = setup(row);
    await expect(store.consume(KEY, POLICY, NOW)).rejects.toBeInstanceOf(
      ServiceUnavailableError
    );
    await expect(store.check(KEY, POLICY, NOW)).rejects.toBeInstanceOf(
      ServiceUnavailableError
    );
    expect(set).not.toHaveBeenCalled();
  });

  it('leaves a malformed row alone on release', async () => {
    const { store, set } = setup({ ...current, count: '1' });
    await expect(
      store.release(KEY, POLICY, NOW, current.windowStartMs)
    ).resolves.toBeUndefined();
    expect(set).not.toHaveBeenCalled();
  });
});
