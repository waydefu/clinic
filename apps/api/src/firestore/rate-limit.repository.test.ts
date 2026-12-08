import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { RATE_LIMIT_POLICIES } from '@beauessence/domain';
import { Timestamp } from 'firebase-admin/firestore';
import {
  mapErrorToApiResponse,
  ServiceUnavailableError
} from '../platform/errors/api-error.js';
import { WpB2RateLimiter } from '../platform/runtime/wp-b2-rate-limiter.js';
import {
  planDurableRateLimit,
  type DurableRateLimitRecord
} from '../platform/runtime/durable-rate-limit-store.js';
import { FirestoreDurableRateLimitStore } from './rate-limit.repository.js';

// Serial transaction seam with rollback and read-before-write checks. This is
// deterministic contention evidence, not a Firestore emulator/provider test.
function database() {
  const rows = new Map<string, Record<string, unknown>>();
  let queue = Promise.resolve();
  let abortNextCommit = false;
  const db = {
    collection: () => ({ doc: (id: string) => ({ id }) }),
    runTransaction: <T>(work: (tx: unknown) => Promise<T>): Promise<T> => {
      const result = queue.then(async () => {
        const pending = new Map<string, Record<string, unknown>>();
        const value = await work({
          get: async (ref: { id: string }) => {
            if (pending.size > 0)
              return Promise.reject(new Error('read_after_write'));
            return Promise.resolve({
              exists: rows.has(ref.id),
              data: () => rows.get(ref.id)
            });
          },
          set: (ref: { id: string }, data: Record<string, unknown>) => {
            pending.set(ref.id, data);
          }
        });
        if (abortNextCommit) {
          abortNextCommit = false;
          throw new Error('synthetic Firestore ABORTED');
        }
        for (const [id, row] of pending) rows.set(id, row);
        return value;
      });
      queue = result.then(
        () => undefined,
        () => undefined
      );
      return result;
    }
  };
  return {
    rows,
    db,
    store: new FirestoreDurableRateLimitStore(db as never),
    abortNextCommit: () => {
      abortNextCommit = true;
    }
  };
}
const policy = RATE_LIMIT_POLICIES.lookup_or_auth_failure;
const NOW = 1_790_812_800_000;
const legacy = (key: string) =>
  key.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 128);
const hashed = (key: string) =>
  `v2.${createHash('sha256').update(key).digest('hex')}`;

describe('durable full-key quota and conservative legacy cutover', () => {
  it.each([
    ['opaque:a', 'opaque/a'],
    [`opaque_${'a'.repeat(160)}_x`, `opaque_${'a'.repeat(160)}_y`]
  ])('keeps distinct full keys independent: %s', async (a, b) => {
    const { store, rows } = database();
    for (let n = 0; n < policy.limit; n++) {
      expect((await store.consume(a, policy, NOW)).allowed).toBe(true);
    }
    expect((await store.consume(a, policy, NOW)).allowed).toBe(false);
    expect((await store.consume(b, policy, NOW)).allowed).toBe(true);
    expect(rows.has(hashed(a))).toBe(true);
    expect(rows.has(hashed(b))).toBe(true);
  });

  it('checks existing and legacy locks without changing counters or TTL', async () => {
    const { store, rows } = database();
    const key = 'opaque:read-only';
    expect((await store.check(key, policy, NOW)).allowed).toBe(true);
    expect(rows.size).toBe(0);
    const old = {
      count: policy.limit,
      windowStartMs: NOW,
      lockedUntilMs: NOW + policy.lockMs
    };
    rows.set(legacy(key), old);
    expect(await store.check(key, policy, NOW + 1000)).toEqual({
      allowed: false,
      retryAfterSeconds: (policy.lockMs - 1000) / 1000
    });
    expect(rows.size).toBe(1);
    expect(rows.get(legacy(key))).toEqual(old);
    await store.consume(key, policy, NOW + policy.lockMs);
    const before = rows.get(hashed(key));
    expect(
      (await store.check(key, policy, NOW + policy.lockMs + 1000)).allowed
    ).toBe(true);
    expect(rows.get(hashed(key))).toEqual(before);
  });

  it('inherits a colliding legacy lock conservatively without sharing new rows', async () => {
    const { store, rows } = database();
    const a = `opaque_${'a'.repeat(160)}_x`;
    const b = `opaque_${'a'.repeat(160)}_y`;
    expect(legacy(a)).toBe(legacy(b));
    rows.set(legacy(a), {
      count: policy.limit,
      windowStartMs: NOW,
      lockedUntilMs: NOW + policy.lockMs
    });
    expect((await store.consume(a, policy, NOW)).allowed).toBe(false);
    expect((await store.consume(b, policy, NOW)).allowed).toBe(false);
    expect(hashed(a)).not.toBe(hashed(b));
    expect(rows.has(hashed(a))).toBe(true);
    expect(rows.has(hashed(b))).toBe(true);
    const afterExpiry = NOW + Math.max(policy.windowMs, policy.lockMs) + 1;
    expect((await store.consume(a, policy, afterExpiry)).allowed).toBe(true);
    expect((await store.consume(b, policy, afterExpiry)).allowed).toBe(true);
  });

  it('preserves active legacy counters, locks, restart and natural expiry', async () => {
    const { store, rows, db } = database();
    const key = 'opaque:legacy';
    const old = {
      count: policy.limit - 1,
      windowStartMs: NOW,
      lockedUntilMs: null
    };
    rows.set(legacy(key), old);
    expect((await store.consume(key, policy, NOW)).allowed).toBe(true);
    const restarted = new FirestoreDurableRateLimitStore(db as never);
    expect((await restarted.consume(key, policy, NOW + 1)).allowed).toBe(false);
    expect(rows.get(legacy(key))).toEqual(old);
    expect(
      (
        await restarted.consume(
          key,
          policy,
          NOW + policy.windowMs + policy.lockMs
        )
      ).allowed
    ).toBe(true);
    const lockedKey = 'opaque:locked';
    rows.set(legacy(lockedKey), { ...old, lockedUntilMs: NOW + policy.lockMs });
    expect((await restarted.consume(lockedKey, policy, NOW)).allowed).toBe(
      false
    );
  });

  it.each([NaN, -1, 1.5, Infinity])(
    'denies corrupt legacy count %s without reset',
    async (count) => {
      const { store, rows } = database();
      rows.set(legacy('opaque:corrupt'), {
        count,
        windowStartMs: NOW,
        lockedUntilMs: null
      });
      await expect(
        store.consume('opaque:corrupt', policy, NOW)
      ).rejects.toThrow();
      expect(rows.has(hashed('opaque:corrupt'))).toBe(false);
    }
  );

  it('keeps the new namespace disjoint from every sanitized legacy alias', async () => {
    const { store, rows } = database();
    const first = 'opaque:namespace';
    const alias = hashed(first);
    await store.consume(first, policy, NOW);
    await store.consume(alias, policy, NOW);
    expect(hashed(first)).not.toBe(legacy(alias));
    expect(rows.get(hashed(first))?.count).toBe(1);
    expect(rows.get(hashed(alias))?.count).toBe(1);
  });

  it('returns 503 for exhausted contention and 429 only for an exhausted quota', async () => {
    const { store, rows, abortNextCommit } = database();
    const key = 'lookup:synthetic:192.0.2.1';
    const id = hashed(policy.name + ':' + key);
    // A new limiter models independent instances sharing the Firestore bucket.
    const consume = () =>
      new WpB2RateLimiter(store, { now: () => NOW }).assertPolicy(
        policy.name,
        key
      );
    const response = (error: unknown) =>
      mapErrorToApiResponse(error, 'synthetic-contention');

    for (let n = 1; n < policy.limit; n++) await consume();
    abortNextCommit();
    await expect(consume().catch(response)).resolves.toMatchObject({
      status: 503,
      headers: {},
      body: { error: { code: 'SERVICE_UNAVAILABLE' } }
    });
    expect(rows.get(id)?.['count']).toBe(policy.limit - 1);
    await expect(consume()).resolves.toBeUndefined();
    await expect(consume().catch(response)).resolves.toMatchObject({
      status: 429,
      headers: { 'Retry-After': String(policy.lockMs / 1000) },
      body: { error: { code: 'RATE_LIMITED' } }
    });
  });

  it('counts a request whose clock is behind a concurrent window opener', async () => {
    const { store, rows } = database();
    const key = 'opaque:skew';
    // B captured T+3 and committed first; A captured T and commits second.
    const opened = { allowed: true, windowStartMs: NOW + 3 };
    await expect(store.consume(key, policy, NOW + 3)).resolves.toEqual(opened);
    await expect(store.check(key, policy, NOW)).resolves.toEqual(opened);
    await expect(store.consume(key, policy, NOW)).resolves.toEqual(opened);
    expect(rows.get(hashed(key))).toMatchObject({
      count: 2,
      windowStartMs: NOW + 3
    });
    // The skewed requests still share one quota; no window is reopened.
    for (let n = 2; n < policy.limit; n++) {
      expect((await store.consume(key, policy, NOW)).allowed).toBe(true);
    }
    expect((await store.consume(key, policy, NOW)).allowed).toBe(false);
  });

  it('still refuses a window that starts implausibly far in the future', () => {
    expect(() =>
      planDurableRateLimit(
        { count: 1, windowStartMs: NOW + policy.windowMs, lockedUntilMs: null },
        policy,
        NOW
      )
    ).toThrow(ServiceUnavailableError);
  });

  it('releases one slot in its own window inside a transaction and never writes a legacy row', async () => {
    const phone = RATE_LIMIT_POLICIES.lookup_identity_failure;
    const { store, rows } = database();
    const key = 'opaque:release';
    for (let n = 0; n < phone.limit; n++) await store.consume(key, phone, NOW);
    expect((await store.consume(key, phone, NOW)).allowed).toBe(false);
    await store.release(key, phone, NOW + 1, NOW);
    expect(rows.get(hashed(key))).toMatchObject({
      count: phone.limit - 1,
      windowStartMs: NOW,
      lockedUntilMs: null
    });
    expect(
      (rows.get(hashed(key))?.['purgeAt'] as Timestamp).toMillis()
    ).toBeGreaterThanOrEqual(NOW + phone.windowMs);
    await store.release(key, phone, NOW + 1, NOW - 1);
    expect(rows.get(hashed(key))?.['count']).toBe(phone.limit - 1);

    const legacyKey = 'opaque:release-legacy';
    const old = { count: 2, windowStartMs: NOW, lockedUntilMs: null };
    rows.set(legacy(legacyKey), old);
    await store.release(legacyKey, phone, NOW, NOW);
    expect(rows.get(legacy(legacyKey))).toEqual(old);
    expect(rows.has(hashed(legacyKey))).toBe(false);
  });

  it('serializes competing consumers without exceeding quota and survives restart', async () => {
    const { store, db } = database();
    const results = await Promise.all(
      Array.from({ length: policy.limit + 3 }, () =>
        store.consume('opaque:race', policy, NOW)
      )
    );
    expect(results.filter((result) => result.allowed)).toHaveLength(
      policy.limit
    );
    expect(
      (
        await new FirestoreDurableRateLimitStore(db as never).consume(
          'opaque:race',
          policy,
          NOW
        )
      ).allowed
    ).toBe(false);
  });
});

// B-04 (SOL-TTL): each limiter document carries a Timestamp `purgeAt` that is
// never earlier than the end of its active window or lock, so a TTL policy on
// that field can never purge a live lock. Enforcement still reads the stored
// counters, never the TTL, so 429 timing is unchanged.
describe('rate limiter documents carry a typed purgeAt (B-04)', () => {
  it('writes a Timestamp purgeAt at or after the window end', async () => {
    const { store, rows } = database();

    await store.consume('opaque:ttl-window', policy, NOW);

    const purgeAt = rows.get(hashed('opaque:ttl-window'))?.['purgeAt'];
    expect(purgeAt).toBeInstanceOf(Timestamp);
    expect((purgeAt as Timestamp).toMillis()).toBeGreaterThanOrEqual(
      NOW + policy.windowMs
    );
  });

  it('never sets purgeAt before an active lock ends', async () => {
    const { store, rows } = database();
    const key = 'opaque:ttl-lock';

    for (let call = 0; call <= policy.limit; call += 1)
      await store.consume(key, policy, NOW + call);

    const row = rows.get(hashed(key));
    const lockedUntilMs = row?.['lockedUntilMs'] as number;
    expect(lockedUntilMs).toBeGreaterThanOrEqual(NOW + policy.windowMs);
    expect((row?.['purgeAt'] as Timestamp).toMillis()).toBeGreaterThanOrEqual(
      lockedUntilMs
    );
  });

  it('keeps the allow/deny decisions and retry timing the pure plan gives', async () => {
    const { store } = database();
    let planned: DurableRateLimitRecord | undefined;
    const offsets = [
      0,
      1_000,
      ...Array.from({ length: policy.limit }, (_, index) => 2_000 + index),
      policy.windowMs + policy.lockMs + 1
    ];
    for (const offset of offsets) {
      const expected = planDurableRateLimit(planned, policy, NOW + offset);
      planned = expected.record;
      await expect(
        store.consume('opaque:ttl-timing', policy, NOW + offset)
      ).resolves.toEqual(expected.result);
    }
  });

  it('allows the same new window whether an eligible row was purged or retained', async () => {
    const { store, rows } = database();
    const keys = ['opaque:ttl-purged', 'opaque:ttl-retained'];
    const expiry = NOW + policy.limit - 1 + policy.lockMs;
    for (const key of keys) {
      for (let n = 0; n < policy.limit; n++)
        await store.consume(key, policy, NOW + n);
      const purgeAt = rows.get(hashed(key))?.['purgeAt'] as Timestamp;
      expect(purgeAt.toMillis()).toBe(expiry);
      expect((await store.consume(key, policy, expiry - 1)).allowed).toBe(
        false
      );
    }

    rows.delete(hashed(keys[0]));
    for (const key of keys) {
      await expect(store.consume(key, policy, expiry)).resolves.toEqual({
        allowed: true,
        windowStartMs: expiry
      });
      expect(rows.get(hashed(key))).toMatchObject({
        count: 1,
        windowStartMs: expiry
      });
    }
  });

  it('leaves a legacy row untouched and writes purgeAt only on the new document', async () => {
    const { store, rows } = database();
    const key = 'opaque:ttl-legacy';
    const old = { count: 1, windowStartMs: NOW, lockedUntilMs: null };
    rows.set(legacy(key), old);

    await store.consume(key, policy, NOW + 1);

    expect(rows.get(legacy(key))).toEqual(old);
    expect(rows.get(legacy(key))).not.toHaveProperty('purgeAt');
    expect(rows.get(hashed(key))?.['purgeAt']).toBeInstanceOf(Timestamp);
  });
});
