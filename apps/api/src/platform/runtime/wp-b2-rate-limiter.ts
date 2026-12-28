import {
  RATE_LIMIT_POLICIES,
  type RateLimitPolicyName
} from '@beauessence/domain';

import {
  AuthenticationRequiredError,
  RateLimitedError,
  ServiceUnavailableError
} from '../errors/api-error.js';
import { FixedWindowRateLimiter, type Clock } from './rate-limiter.js';
import {
  consumeDurableRateLimit,
  type DurableRateLimitStore
} from './durable-rate-limit-store.js';

const ANONYMOUS_ACTORS = new Set(['anonymous', 'unauthenticated']);
// Verified staff roles only; patients keep the shared IP quota for reads.
const STAFF_ROLES = new Set(['manager', 'front_desk', 'system_admin']);

export const RATE_LIMIT_STORE = 'DurableRateLimitStore';
export const WP_B2_RATE_LIMITER = 'WpB2RateLimiter';

export class WpB2RateLimiter {
  private readonly burst = new Map<
    RateLimitPolicyName,
    FixedWindowRateLimiter
  >();

  public constructor(
    private readonly store: DurableRateLimitStore,
    private readonly clock: Clock = { now: () => Date.now() }
  ) {}

  private burstLimiter(name: RateLimitPolicyName): FixedWindowRateLimiter {
    const existing = this.burst.get(name);
    if (existing !== undefined) return existing;
    const policy = RATE_LIMIT_POLICIES[name];
    const limiter = new FixedWindowRateLimiter(
      policy.limit,
      policy.windowMs,
      this.clock
    );
    this.burst.set(name, limiter);
    return limiter;
  }

  public async assertPolicy(
    name: RateLimitPolicyName,
    key: string
  ): Promise<void> {
    const policy = RATE_LIMIT_POLICIES[name];
    this.burstLimiter(name).assertWithinLimit(key);
    try {
      await consumeDurableRateLimit(
        this.store,
        policy,
        `${name}:${key}`,
        this.clock.now()
      );
    } catch (error) {
      if (error instanceof RateLimitedError) throw error;
      throw new ServiceUnavailableError(undefined, { cause: error });
    }
  }

  private async assertAvailable(
    name: RateLimitPolicyName,
    key: string
  ): Promise<void> {
    try {
      const result = await this.store.check(
        `${name}:${key}`,
        RATE_LIMIT_POLICIES[name],
        this.clock.now()
      );
      if (!result.allowed) throw new RateLimitedError(result.retryAfterSeconds);
    } catch (error) {
      if (error instanceof RateLimitedError) throw error;
      throw new ServiceUnavailableError(undefined, { cause: error });
    }
  }

  /**
   * Verify credentials only after checking existing failure locks.
   * Failed verification also consumes the unauthenticated IP quota, limiting
   * attackers rotating credentials to evade the per-identity failure lock.
   */
  public async authenticateAttempt<T>(
    input: {
      readonly ip: string;
      readonly identity?: string;
      readonly ipAlreadyCounted?: boolean;
    },
    verify: () => Promise<T>
  ): Promise<T> {
    const key = `auth:${input.identity ?? 'missing'}:${input.ip}`;
    // A presented credential is not charged to the shared IP quota up front, so
    // a valid staff session behind a shared IP is never blocked by it; failures
    // still consume the quota below. Requests with no credential keep the check.
    if (!input.ipAlreadyCounted && input.identity === undefined) {
      await this.assertAvailable('unauthenticated_general', `ip:${input.ip}`);
    }
    if (input.identity !== undefined) {
      await this.assertAvailable('lookup_or_auth_failure', key);
    }
    try {
      return await verify();
    } catch (error) {
      if (error instanceof AuthenticationRequiredError) {
        if (!input.ipAlreadyCounted)
          await this.assertUnauthenticatedIp(input.ip);
        await this.assertPolicy('lookup_or_auth_failure', key);
      }
      throw error;
    }
  }

  /**
   * Checks the pair + IP failure lock, then reserves one slot of the
   * phone-only failure bucket before the directory lookup. The caller runs the
   * returned release after a successful lookup, so only failures stay counted.
   */
  public async assertLookupAllowed(
    lookupIdentity: string,
    ip: string,
    phoneIdentity: string
  ): Promise<() => Promise<void>> {
    await this.assertAvailable(
      'lookup_or_auth_failure',
      `lookup:${lookupIdentity}:${ip}`
    );
    const policy = RATE_LIMIT_POLICIES.lookup_identity_failure;
    const key = `lookup_identity_failure:lookup-phone:${phoneIdentity}`;
    let windowStartMs: number | undefined;
    try {
      const result = await this.store.consume(key, policy, this.clock.now());
      if (!result.allowed) throw new RateLimitedError(result.retryAfterSeconds);
      windowStartMs = result.windowStartMs;
    } catch (error) {
      if (error instanceof RateLimitedError) throw error;
      throw new ServiceUnavailableError(undefined, { cause: error });
    }
    return async () => {
      if (windowStartMs === undefined) return;
      await this.store.release(key, policy, this.clock.now(), windowStartMs);
    };
  }

  /**
   * Counts one anonymous initial booking against its phone (3 / 30 min). Every
   * attempt counts, success or failure, and nothing is released: the phone is
   * the only thing an outsider must already know to probe a birthday.
   */
  public async assertAnonymousIntakeAllowed(
    phoneIdentity: string
  ): Promise<void> {
    try {
      const result = await this.store.consume(
        `anonymous_intake:phone:${phoneIdentity}`,
        RATE_LIMIT_POLICIES.lookup_identity_failure,
        this.clock.now()
      );
      if (!result.allowed) throw new RateLimitedError(result.retryAfterSeconds);
    } catch (error) {
      if (error instanceof RateLimitedError) throw error;
      throw new ServiceUnavailableError(undefined, { cause: error });
    }
  }

  public async assertUnauthenticatedIp(ip: string): Promise<void> {
    await this.assertPolicy('unauthenticated_general', `ip:${ip}`);
  }

  public async assertIdentifiedWrite(actorId: string): Promise<void> {
    await this.assertPolicy('identified_write', `actor:${actorId}`);
  }

  public async assertIdentifiedRead(actorId: string): Promise<void> {
    await this.assertPolicy('identified_read', `actor:${actorId}`);
  }

  /** Counts a not-found lookup; the phone slot was reserved before it. */
  public async assertLookupFailure(
    lookupIdentity: string,
    ip: string
  ): Promise<void> {
    await this.assertPolicy(
      'lookup_or_auth_failure',
      `lookup:${lookupIdentity}:${ip}`
    );
  }

  public async assertRequest(input: {
    readonly ip: string;
    readonly actorId?: string;
    /** Role from the verified authentication context, never from the request. */
    readonly actorRole?: string;
    readonly write: boolean;
  }): Promise<void> {
    const actorId = input.actorId;
    const identified =
      actorId !== undefined && actorId !== '' && !ANONYMOUS_ACTORS.has(actorId);
    if (identified && input.write) {
      await this.assertIdentifiedWrite(actorId);
      return;
    }
    if (
      identified &&
      input.actorRole !== undefined &&
      STAFF_ROLES.has(input.actorRole)
    ) {
      await this.assertIdentifiedRead(actorId);
      return;
    }
    await this.assertUnauthenticatedIp(input.ip);
  }
}

export function retryAfterFrom(error: unknown): number | undefined {
  return error instanceof RateLimitedError
    ? error.retryAfterSeconds
    : undefined;
}
