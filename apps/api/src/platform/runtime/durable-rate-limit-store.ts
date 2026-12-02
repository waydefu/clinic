import {
  RateLimitedError,
  ServiceUnavailableError
} from '../errors/api-error.js';
import type { RateLimitPolicy } from '@beauessence/domain';

export interface DurableRateLimitRecord {
  count: number;
  windowStartMs: number;
  lockedUntilMs: number | null;
}

export interface DurableRateLimitConsumeResult {
  readonly allowed: boolean;
  readonly retryAfterSeconds?: number;
}

export interface DurableRateLimitStore {
  /** Read-only admission check; successes must never consume a failure bucket. */
  check(
    key: string,
    policy: RateLimitPolicy,
    nowMs: number
  ): Promise<DurableRateLimitConsumeResult>;

  consume(
    key: string,
    policy: RateLimitPolicy,
    nowMs: number
  ): Promise<DurableRateLimitConsumeResult>;
}

function retryAfterSeconds(
  record: DurableRateLimitRecord,
  policy: RateLimitPolicy,
  nowMs: number
): number {
  if (record.lockedUntilMs !== null && nowMs < record.lockedUntilMs) {
    return (record.lockedUntilMs - nowMs) / 1000;
  }
  return (record.windowStartMs + policy.windowMs - nowMs) / 1000;
}

export function planDurableRateLimit(
  current: DurableRateLimitRecord | undefined,
  policy: RateLimitPolicy,
  requestNowMs: number
): { record: DurableRateLimitRecord; result: DurableRateLimitConsumeResult } {
  if (
    !Number.isFinite(requestNowMs) ||
    requestNowMs < 0 ||
    (current !== undefined &&
      (!Number.isSafeInteger(current.count) ||
        current.count < 0 ||
        !Number.isFinite(current.windowStartMs) ||
        current.windowStartMs < 0 ||
        current.windowStartMs - requestNowMs >= policy.windowMs ||
        (current.lockedUntilMs !== null &&
          (!Number.isFinite(current.lockedUntilMs) ||
            current.lockedUntilMs < 0))))
  ) {
    throw new ServiceUnavailableError();
  }
  // nowMs is captured before the transaction. A concurrent request (or a
  // slightly skewed instance) may already have opened a window that starts a
  // little later; count against that window instead of failing with 503.
  const nowMs = Math.max(requestNowMs, current?.windowStartMs ?? 0);
  if (
    current?.lockedUntilMs !== undefined &&
    current.lockedUntilMs !== null &&
    nowMs < current.lockedUntilMs
  ) {
    return {
      record: current,
      result: {
        allowed: false,
        retryAfterSeconds: retryAfterSeconds(current, policy, nowMs)
      }
    };
  }
  const expired =
    current === undefined || nowMs - current.windowStartMs >= policy.windowMs;
  const nextCount = expired ? 1 : current.count + 1;
  const windowStartMs = expired ? nowMs : current.windowStartMs;
  if (nextCount > policy.limit) {
    const lockedUntilMs =
      policy.lockMs > 0
        ? nowMs + policy.lockMs
        : windowStartMs + policy.windowMs;
    const locked = {
      count: policy.limit,
      windowStartMs,
      lockedUntilMs
    };
    return {
      record: locked,
      result: {
        allowed: false,
        retryAfterSeconds: retryAfterSeconds(locked, policy, nowMs)
      }
    };
  }
  const lockedUntilMs =
    policy.lockMs > 0 && nextCount >= policy.limit
      ? nowMs + policy.lockMs
      : null;
  return {
    record: {
      count: nextCount,
      windowStartMs,
      lockedUntilMs
    },
    result: { allowed: true }
  };
}

export class InMemoryDurableRateLimitStore implements DurableRateLimitStore {
  public constructor(
    private readonly records: Map<string, DurableRateLimitRecord> = new Map()
  ) {}

  public check(
    key: string,
    policy: RateLimitPolicy,
    nowMs: number
  ): Promise<DurableRateLimitConsumeResult> {
    return Promise.resolve(
      planDurableRateLimit(this.records.get(key), policy, nowMs).result
    );
  }

  public consume(
    key: string,
    policy: RateLimitPolicy,
    nowMs: number
  ): Promise<DurableRateLimitConsumeResult> {
    const planned = planDurableRateLimit(this.records.get(key), policy, nowMs);
    this.records.set(key, { ...planned.record });
    return Promise.resolve(planned.result);
  }
}

export async function consumeDurableRateLimit(
  store: DurableRateLimitStore,
  policy: RateLimitPolicy,
  key: string,
  nowMs: number
): Promise<void> {
  const result = await store.consume(key, policy, nowMs);
  if (!result.allowed) {
    throw new RateLimitedError(result.retryAfterSeconds);
  }
}
