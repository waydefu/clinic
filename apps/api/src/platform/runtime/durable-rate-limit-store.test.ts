import { describe, expect, it } from 'vitest';
import { RATE_LIMIT_POLICIES } from '@beauessence/domain';

import {
  InMemoryDurableRateLimitStore,
  type DurableRateLimitRecord
} from './durable-rate-limit-store.js';

const phone = RATE_LIMIT_POLICIES.lookup_identity_failure;
const pair = RATE_LIMIT_POLICIES.lookup_or_auth_failure;
const NOW = 5_000;

function store() {
  const records = new Map<string, DurableRateLimitRecord>();
  return { records, store: new InMemoryDurableRateLimitStore(records) };
}

describe('InMemoryDurableRateLimitStore.release', () => {
  it('returns one slot in the window it was consumed in', async () => {
    const { records, store: s } = store();
    const first = await s.consume('k', phone, NOW);
    await s.consume('k', phone, NOW + 1);
    expect(first).toEqual({ allowed: true, windowStartMs: NOW });
    await s.release('k', phone, NOW + 2, NOW);
    expect(records.get('k')).toEqual({
      count: 1,
      windowStartMs: NOW,
      lockedUntilMs: null
    });
  });

  it('never goes below zero', async () => {
    const { records, store: s } = store();
    await s.consume('k', phone, NOW);
    await s.release('k', phone, NOW, NOW);
    await s.release('k', phone, NOW, NOW);
    expect(records.get('k')?.count).toBe(0);
  });

  it('is a no-op once a new window has started or for an unknown key', async () => {
    const { records, store: s } = store();
    await s.consume('k', phone, NOW);
    const later = NOW + phone.windowMs;
    await s.consume('k', phone, later);
    await s.release('k', phone, later, NOW);
    await s.release('missing', phone, later, NOW);
    expect(records.get('k')).toEqual({
      count: 1,
      windowStartMs: later,
      lockedUntilMs: null
    });
    expect(records.has('missing')).toBe(false);
  });

  it('reopens a full window but keeps a lockMs lock', async () => {
    const { records, store: s } = store();
    for (let i = 0; i < phone.limit; i += 1) await s.consume('p', phone, NOW);
    expect((await s.consume('p', phone, NOW)).allowed).toBe(false);
    await s.release('p', phone, NOW, NOW);
    expect(records.get('p')?.lockedUntilMs).toBeNull();
    expect((await s.consume('p', phone, NOW)).allowed).toBe(true);

    for (let i = 0; i < pair.limit; i += 1) await s.consume('a', pair, NOW);
    const locked = records.get('a')?.lockedUntilMs;
    expect(locked).toBe(NOW + pair.lockMs);
    await s.release('a', pair, NOW, NOW);
    expect(records.get('a')).toEqual({
      count: pair.limit - 1,
      windowStartMs: NOW,
      lockedUntilMs: locked
    });
    expect((await s.consume('a', pair, NOW)).allowed).toBe(false);
  });
});
