import { createHash } from 'node:crypto';
import type { RateLimitPolicy } from '@beauessence/domain';
import { Timestamp, type Firestore } from 'firebase-admin/firestore';

import {
  planDurableRateLimit,
  planDurableRateLimitRelease,
  type DurableRateLimitRecord,
  type DurableRateLimitConsumeResult,
  type DurableRateLimitStore
} from '../platform/runtime/durable-rate-limit-store.js';

export const RATE_LIMIT_COLLECTION = 'rate_limit_state';

function legacyDocumentId(key: string): string {
  return key.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 128);
}

function documentId(key: string): string {
  // A dot cannot appear in a sanitized legacy alias, including a crafted key.
  return `v2.${createHash('sha256').update(key).digest('hex')}`;
}

export class FirestoreDurableRateLimitStore implements DurableRateLimitStore {
  public constructor(private readonly db: Firestore) {}

  public check(
    key: string,
    policy: RateLimitPolicy,
    nowMs: number
  ): Promise<DurableRateLimitConsumeResult> {
    return this.evaluate(key, policy, nowMs, false);
  }

  public consume(
    key: string,
    policy: RateLimitPolicy,
    nowMs: number
  ): Promise<DurableRateLimitConsumeResult> {
    return this.evaluate(key, policy, nowMs, true);
  }

  public async release(
    key: string,
    policy: RateLimitPolicy,
    nowMs: number,
    windowStartMs: number
  ): Promise<void> {
    await this.db.runTransaction(async (transaction) => {
      const ref = this.db
        .collection(RATE_LIMIT_COLLECTION)
        .doc(documentId(key));
      // Only the current-version row holds a reservation; legacy rows are
      // never written.
      const snapshot = await transaction.get(ref);
      const data = snapshot.exists
        ? (snapshot.data() as Record<string, unknown> | undefined)
        : undefined;
      const next = planDurableRateLimitRelease(
        data === undefined
          ? undefined
          : ({
              count: data['count'],
              windowStartMs: data['windowStartMs'],
              lockedUntilMs: data['lockedUntilMs'] ?? null
            } as DurableRateLimitRecord),
        policy,
        windowStartMs
      );
      if (next === undefined) return;
      transaction.set(ref, this.row(next, policy, nowMs));
    });
  }

  private row(
    record: DurableRateLimitRecord,
    policy: RateLimitPolicy,
    nowMs: number
  ): Record<string, unknown> {
    return {
      count: record.count,
      windowStartMs: record.windowStartMs,
      lockedUntilMs: record.lockedUntilMs,
      updatedAt: new Date(nowMs).toISOString(),
      // B-04: the typed field a Firestore TTL policy would act on. Enforcement
      // above reads the counters, never this; it is never earlier than the end
      // of the active window or lock, so purging it cannot free a live lock.
      purgeAt: Timestamp.fromMillis(
        Math.max(
          record.windowStartMs + policy.windowMs,
          record.lockedUntilMs ?? 0
        )
      )
    };
  }

  private async evaluate(
    key: string,
    policy: RateLimitPolicy,
    nowMs: number,
    consume: boolean
  ): Promise<DurableRateLimitConsumeResult> {
    return this.db.runTransaction(async (transaction) => {
      const ref = this.db
        .collection(RATE_LIMIT_COLLECTION)
        .doc(documentId(key));
      const snapshot = await transaction.get(ref);
      // Carry forward an existing lock/counter once, without changing or
      // deleting the old record. New-version writers have independent keys.
      const legacy = snapshot.exists
        ? undefined
        : await transaction.get(
            this.db.collection(RATE_LIMIT_COLLECTION).doc(legacyDocumentId(key))
          );
      const data = (snapshot.exists ? snapshot.data() : legacy?.data()) as
        Record<string, unknown> | undefined;
      const current =
        data === undefined
          ? undefined
          : {
              count: data['count'],
              windowStartMs: data['windowStartMs'],
              lockedUntilMs: data['lockedUntilMs'] ?? null
            };
      const planned = planDurableRateLimit(
        current as Parameters<typeof planDurableRateLimit>[0],
        policy,
        nowMs
      );
      if (!consume) return planned.result;
      transaction.set(ref, this.row(planned.record, policy, nowMs));
      return planned.result;
    });
  }
}
