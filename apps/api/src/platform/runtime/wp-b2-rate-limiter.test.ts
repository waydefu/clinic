import { describe, expect, it, vi } from 'vitest';
import {
  IDENTIFIED_READ_LIMIT,
  IDENTIFIED_WRITE_LIMIT,
  LOOKUP_FAILURE_THRESHOLD,
  LOOKUP_IDENTITY_LIMIT,
  LOOKUP_IDENTITY_WINDOW_MS,
  LOOKUP_LOCK_MS,
  UNAUTHENTICATED_GENERAL_LIMIT
} from '@beauessence/domain';

import {
  AuthenticationRequiredError,
  DisabledAccountError,
  RateLimitedError,
  ServiceUnavailableError
} from '../errors/api-error.js';
import { InMemoryDurableRateLimitStore } from './durable-rate-limit-store.js';
import { WpB2RateLimiter } from './wp-b2-rate-limiter.js';

describe('WpB2RateLimiter', () => {
  it('allows unauthenticated traffic below the IP threshold and 429s with Retry-After at the limit', async () => {
    const now = 1_000;
    const limiter = new WpB2RateLimiter(new InMemoryDurableRateLimitStore(), {
      now: () => now
    });
    for (let i = 0; i < UNAUTHENTICATED_GENERAL_LIMIT; i += 1) {
      await limiter.assertUnauthenticatedIp('198.51.100.10');
    }
    await expect(
      limiter.assertUnauthenticatedIp('198.51.100.10')
    ).rejects.toBeInstanceOf(RateLimitedError);
    try {
      await limiter.assertUnauthenticatedIp('198.51.100.10');
    } catch (error) {
      expect(error).toBeInstanceOf(RateLimitedError);
      expect((error as RateLimitedError).retryAfterSeconds).toBeGreaterThan(0);
    }
    await limiter.assertUnauthenticatedIp('198.51.100.11');
  });

  it('tracks identified writers separately from each other and from IPs', async () => {
    const limiter = new WpB2RateLimiter(new InMemoryDurableRateLimitStore(), {
      now: () => 1_000
    });
    for (let i = 0; i < IDENTIFIED_WRITE_LIMIT; i += 1) {
      await limiter.assertIdentifiedWrite('staff_001');
    }
    await expect(
      limiter.assertIdentifiedWrite('staff_001')
    ).rejects.toBeInstanceOf(RateLimitedError);
    await limiter.assertIdentifiedWrite('staff_002');
    await limiter.assertUnauthenticatedIp('198.51.100.10');
  });

  describe('assertRequest staff read quota', () => {
    const ip = '198.51.100.10';
    const make = () =>
      new WpB2RateLimiter(new InMemoryDurableRateLimitStore(), {
        now: () => 1_000
      });

    it('lets staff reads succeed after the shared IP quota is exhausted', async () => {
      const limiter = make();
      for (let i = 0; i < UNAUTHENTICATED_GENERAL_LIMIT; i += 1) {
        await limiter.assertUnauthenticatedIp(ip);
      }
      await expect(limiter.assertUnauthenticatedIp(ip)).rejects.toBeInstanceOf(
        RateLimitedError
      );
      for (const actorRole of ['manager', 'front_desk', 'system_admin']) {
        await limiter.assertRequest({
          ip,
          actorId: `staff_${actorRole}`,
          actorRole,
          write: false
        });
      }
    });

    it('429s the 61st staff read per actor without affecting another staff member', async () => {
      const limiter = make();
      const read = (actorId: string) =>
        limiter.assertRequest({
          ip,
          actorId,
          actorRole: 'front_desk',
          write: false
        });
      for (let i = 0; i < IDENTIFIED_READ_LIMIT; i += 1) {
        await read('staff_a');
      }
      await expect(read('staff_a')).rejects.toBeInstanceOf(RateLimitedError);
      await read('staff_b');
      await limiter.assertUnauthenticatedIp(ip);
    });

    it('keeps patient and anonymous reads on the IP quota', async () => {
      const limiter = make();
      for (let i = 0; i < UNAUTHENTICATED_GENERAL_LIMIT; i += 1) {
        await limiter.assertRequest({
          ip,
          actorId: 'patient_1',
          actorRole: 'patient',
          write: false
        });
      }
      await expect(
        limiter.assertRequest({
          ip,
          actorId: 'patient_1',
          actorRole: 'patient',
          write: false
        })
      ).rejects.toBeInstanceOf(RateLimitedError);
      await expect(
        limiter.assertRequest({ ip, actorId: 'anonymous', write: false })
      ).rejects.toBeInstanceOf(RateLimitedError);
      await expect(
        limiter.assertRequest({
          ip,
          actorId: 'anonymous',
          actorRole: 'manager',
          write: false
        })
      ).rejects.toBeInstanceOf(RateLimitedError);
    });

    it('keeps staff writes on identified_write', async () => {
      const limiter = make();
      for (let i = 0; i < IDENTIFIED_WRITE_LIMIT; i += 1) {
        await limiter.assertRequest({
          ip,
          actorId: 'staff_w',
          actorRole: 'manager',
          write: true
        });
      }
      await expect(
        limiter.assertRequest({
          ip,
          actorId: 'staff_w',
          actorRole: 'manager',
          write: true
        })
      ).rejects.toBeInstanceOf(RateLimitedError);
      // The read quota for the same actor is a separate bucket.
      await limiter.assertRequest({
        ip,
        actorId: 'staff_w',
        actorRole: 'manager',
        write: false
      });
    });
  });

  it('locks lookup failures for 15 minutes and keeps the lock across a new limiter instance', async () => {
    let now = 5_000;
    const shared = new Map();
    const store = new InMemoryDurableRateLimitStore(shared);
    const first = new WpB2RateLimiter(store, { now: () => now });
    for (let i = 0; i < LOOKUP_FAILURE_THRESHOLD; i += 1) {
      await first.assertLookupFailure('rlk_synthetic_001', '198.51.100.10');
    }
    await expect(
      first.assertLookupFailure('rlk_synthetic_001', '198.51.100.10')
    ).rejects.toBeInstanceOf(RateLimitedError);

    const restarted = new WpB2RateLimiter(
      new InMemoryDurableRateLimitStore(shared),
      { now: () => now }
    );
    await expect(
      restarted.assertLookupFailure('rlk_synthetic_001', '198.51.100.10')
    ).rejects.toBeInstanceOf(RateLimitedError);

    now += LOOKUP_LOCK_MS;
    await restarted.assertLookupFailure('rlk_synthetic_001', '198.51.100.10');
    await restarted.assertLookupFailure('rlk_synthetic_002', '198.51.100.10');
  });

  it('caps one phone across rotating source IPs until its window ends', async () => {
    let now = 5_000;
    const limiter = new WpB2RateLimiter(new InMemoryDurableRateLimitStore(), {
      now: () => now
    });
    for (let i = 0; i < LOOKUP_IDENTITY_LIMIT; i += 1) {
      await limiter.assertLookupAllowed(
        'rlk_synthetic_001',
        `198.51.100.${i}`,
        'rlp_synthetic_001'
      );
    }
    const blocked = limiter.assertLookupAllowed(
      'rlk_synthetic_001',
      '198.51.100.200',
      'rlp_synthetic_001'
    );
    await expect(blocked).rejects.toBeInstanceOf(RateLimitedError);
    await blocked.catch((error: RateLimitedError) => {
      expect(error.retryAfterSeconds).toBeGreaterThan(0);
    });
    await limiter.assertLookupAllowed(
      'rlk_synthetic_002',
      '198.51.100.201',
      'rlp_synthetic_002'
    );

    now += LOOKUP_IDENTITY_WINDOW_MS;
    await limiter.assertLookupAllowed(
      'rlk_synthetic_001',
      '198.51.100.202',
      'rlp_synthetic_001'
    );
  });

  it('counts every anonymous intake per phone and never releases', async () => {
    const limiter = new WpB2RateLimiter(new InMemoryDurableRateLimitStore(), {
      now: () => 5_000
    });
    for (let i = 0; i < LOOKUP_IDENTITY_LIMIT; i += 1)
      await limiter.assertAnonymousIntakeAllowed('rlp_synthetic_001');
    const blocked = limiter.assertAnonymousIntakeAllowed('rlp_synthetic_001');
    await expect(blocked).rejects.toBeInstanceOf(RateLimitedError);
    await limiter.assertAnonymousIntakeAllowed('rlp_synthetic_002');
    // A separate counter from return lookup.
    await limiter.assertLookupAllowed(
      'rlk_synthetic_001',
      '198.51.100.1',
      'rlp_synthetic_001'
    );
  });

  it('counts one phone across different birth dates and IPs (WP-B2B)', async () => {
    const limiter = new WpB2RateLimiter(new InMemoryDurableRateLimitStore(), {
      now: () => 5_000
    });
    for (let i = 0; i < LOOKUP_IDENTITY_LIMIT; i += 1) {
      await limiter.assertLookupAllowed(
        `rlk_synthetic_${i}`,
        `198.51.100.${i}`,
        'rlp_synthetic_001'
      );
      await limiter.assertLookupFailure(
        `rlk_synthetic_${i}`,
        `198.51.100.${i}`
      );
    }
    await expect(
      limiter.assertLookupAllowed(
        'rlk_synthetic_other',
        '198.51.100.98',
        'rlp_synthetic_001'
      )
    ).rejects.toBeInstanceOf(RateLimitedError);
    await limiter.assertLookupAllowed(
      'rlk_synthetic_new',
      '198.51.100.99',
      'rlp_synthetic_002'
    );
  });

  it('reserves phone slots atomically and frees a slot when its release runs', async () => {
    const limiter = new WpB2RateLimiter(new InMemoryDurableRateLimitStore(), {
      now: () => 5_000
    });
    const attempts = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) =>
        limiter.assertLookupAllowed(
          `rlk_synthetic_${i}`,
          '198.51.100.10',
          'rlp_synthetic_001'
        )
      )
    );
    const reserved = attempts.flatMap((attempt) =>
      attempt.status === 'fulfilled' ? [attempt.value] : []
    );
    expect(reserved).toHaveLength(LOOKUP_IDENTITY_LIMIT);
    for (const attempt of attempts) {
      if (attempt.status === 'rejected')
        expect(attempt.reason).toBeInstanceOf(RateLimitedError);
    }
    // The rejected attempts marked the window full; every release reopens it.
    for (const release of reserved) await release();
    for (let i = 0; i < LOOKUP_IDENTITY_LIMIT; i += 1) {
      await limiter.assertLookupAllowed(
        'rlk_synthetic_again',
        '198.51.100.10',
        'rlp_synthetic_001'
      );
    }
    await expect(
      limiter.assertLookupAllowed(
        'rlk_synthetic_again',
        '198.51.100.10',
        'rlp_synthetic_001'
      )
    ).rejects.toBeInstanceOf(RateLimitedError);
  });

  it('checks auth failure locks before verification; successes do not consume the failure bucket', async () => {
    let now = 1000;
    const shared = new Map();
    const input = { ip: '198.51.100.10', identity: 'synthetic_digest' };
    const store = new InMemoryDurableRateLimitStore(shared);
    const limiter = new WpB2RateLimiter(store, { now: () => now });
    const success = vi.fn(() => Promise.resolve('verified'));
    for (let i = 0; i < LOOKUP_FAILURE_THRESHOLD + 1; i++) {
      await expect(limiter.authenticateAttempt(input, success)).resolves.toBe(
        'verified'
      );
    }
    expect(shared.size).toBe(0);

    const verify = vi.fn(() => Promise.reject(new DisabledAccountError()));
    for (let i = 0; i < LOOKUP_FAILURE_THRESHOLD; i++) {
      await expect(
        limiter.authenticateAttempt(input, verify)
      ).rejects.toBeInstanceOf(AuthenticationRequiredError);
    }
    const restarted = new WpB2RateLimiter(store, { now: () => now });
    await expect(
      restarted.authenticateAttempt(input, success)
    ).rejects.toMatchObject({ retryAfterSeconds: LOOKUP_LOCK_MS / 1000 });
    expect(success).toHaveBeenCalledTimes(LOOKUP_FAILURE_THRESHOLD + 1);
    expect(verify).toHaveBeenCalledTimes(LOOKUP_FAILURE_THRESHOLD);
    expect(shared.get('unauthenticated_general:ip:198.51.100.10')?.count).toBe(
      LOOKUP_FAILURE_THRESHOLD
    );
    now += LOOKUP_LOCK_MS;
    await expect(restarted.authenticateAttempt(input, success)).resolves.toBe(
      'verified'
    );
  });

  it('does not block a verified credential on an exhausted shared IP quota, but still counts failures and honours identity locks', async () => {
    const shared = new Map();
    const ip = '198.51.100.12';
    const limiter = new WpB2RateLimiter(
      new InMemoryDurableRateLimitStore(shared),
      { now: () => 1000 }
    );
    for (let i = 0; i < UNAUTHENTICATED_GENERAL_LIMIT; i += 1) {
      await limiter.assertUnauthenticatedIp(ip);
    }
    const overLimit = limiter.assertUnauthenticatedIp(ip);
    await expect(overLimit).rejects.toBeInstanceOf(RateLimitedError);
    const valid = vi.fn(() => Promise.resolve('verified'));
    const fail = () => Promise.reject(new AuthenticationRequiredError());
    const ok = limiter.authenticateAttempt({ ip, identity: 'ok' }, valid);
    await expect(ok).resolves.toBe('verified');
    const bad = limiter.authenticateAttempt({ ip, identity: 'bad' }, fail);
    await expect(bad).rejects.toBeInstanceOf(RateLimitedError);
    const anon = limiter.authenticateAttempt({ ip }, valid);
    await expect(anon).rejects.toBeInstanceOf(RateLimitedError);
    expect(valid).toHaveBeenCalledTimes(1);

    const locked = { ip: '198.51.100.13', identity: 'locked_digest' };
    const verify = vi.fn(fail);
    for (let i = 0; i < LOOKUP_FAILURE_THRESHOLD; i += 1) {
      const attempt = limiter.authenticateAttempt(locked, verify);
      await expect(attempt).rejects.toBeInstanceOf(AuthenticationRequiredError);
    }
    const blocked = limiter.authenticateAttempt(locked, verify);
    await expect(blocked).rejects.toBeInstanceOf(RateLimitedError);
    expect(verify).toHaveBeenCalledTimes(LOOKUP_FAILURE_THRESHOLD);
  });

  it('does not re-consume the IP quota for a session exchange which counted the request already', async () => {
    const shared = new Map();
    const ip = '198.51.100.11';
    const limiter = new WpB2RateLimiter(
      new InMemoryDurableRateLimitStore(shared),
      { now: () => 1000 }
    );
    await limiter.assertUnauthenticatedIp(ip);
    await expect(
      limiter.authenticateAttempt(
        { ip, identity: 'synthetic_digest', ipAlreadyCounted: true },
        () => Promise.reject(new AuthenticationRequiredError())
      )
    ).rejects.toBeInstanceOf(AuthenticationRequiredError);
    expect(shared.get('unauthenticated_general:ip:198.51.100.11')?.count).toBe(
      1
    );
  });

  it('serializes concurrent consumes so the durable counter is not under-counted', async () => {
    const store = new InMemoryDurableRateLimitStore();
    const limiter = new WpB2RateLimiter(store, { now: () => 1_000 });
    const attempts = UNAUTHENTICATED_GENERAL_LIMIT + 8;
    const results = await Promise.allSettled(
      Array.from({ length: attempts }, () =>
        limiter.assertUnauthenticatedIp('198.51.100.20')
      )
    );
    expect(
      results.filter((result) => result.status === 'fulfilled')
    ).toHaveLength(UNAUTHENTICATED_GENERAL_LIMIT);
    expect(
      results.filter((result) => result.status === 'rejected')
    ).toHaveLength(8);
  });

  it('fails closed with 503 when the durable store cannot persist', async () => {
    const limiter = new WpB2RateLimiter(
      {
        check: () => Promise.reject(new Error('unavailable')),
        consume: () =>
          Promise.reject(new Error('Could not load the default credentials.')),
        release: () => Promise.reject(new Error('unavailable'))
      },
      { now: () => 1_000 }
    );
    await expect(
      limiter.assertUnauthenticatedIp('198.51.100.10')
    ).rejects.toBeInstanceOf(ServiceUnavailableError);
    const verify = vi.fn(() => Promise.resolve('verified'));
    await expect(
      limiter.authenticateAttempt(
        { ip: '198.51.100.10', identity: 'synthetic' },
        verify
      )
    ).rejects.toBeInstanceOf(ServiceUnavailableError);
    await expect(
      limiter.assertLookupAllowed(
        'rlk_synthetic_001',
        '198.51.100.10',
        'rlp_synthetic_001'
      )
    ).rejects.toBeInstanceOf(ServiceUnavailableError);
    expect(verify).not.toHaveBeenCalled();
  });
});
