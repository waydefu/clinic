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
  /** Window the consumed slot was counted in; pass it back to `release`. */
  readonly windowStartMs?: number;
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

  /**
   * Returns one slot consumed in `windowStartMs`. A no-op once that window has
   * been replaced; never goes below zero and never clears a `lockMs` lock.
   */
  release(
    key: string,
    policy: RateLimitPolicy,
    nowMs: number,
    windowStartMs: number
  ): Promise<void>;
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
    result: { allowed: true, windowStartMs }
  };
}

/** The record after returning one slot, or undefined when nothing changes. */
export function planDurableRateLimitRelease(
  current: DurableRateLimitRecord | undefined,
  policy: RateLimitPolicy,
  windowStartMs: number
): DurableRateLimitRecord | undefined {
  if (
    current === undefined ||
    current.windowStartMs !== windowStartMs ||
    !Number.isSafeInteger(current.count) ||
    current.count <= 0
  ) {
    return undefined;
  }
  const count = current.count - 1;
  // With lockMs 0 the only lock is the "window full" marker a rejected consume
  // sets at the window end; once a slot is free again it no longer applies.
  const windowFull =
    policy.lockMs === 0 &&
    current.lockedUntilMs === current.windowStartMs + policy.windowMs;
  return {
    count,
    windowStartMs: current.windowStartMs,
    lockedUntilMs:
      windowFull && count < policy.limit ? null : current.lockedUntilMs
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

  public release(
    key: string,
    policy: RateLimitPolicy,
    _nowMs: number,
    windowStartMs: number
  ): Promise<void> {
    const next = planDurableRateLimitRelease(
      this.records.get(key),
      policy,
      windowStartMs
    );
    if (next !== undefined) this.records.set(key, next);
    return Promise.resolve();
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
