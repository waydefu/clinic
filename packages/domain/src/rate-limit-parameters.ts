/**
 * WP-B2-2026-09-15 owner-signed API limiter parameters.
 *
 * Architecture B: Firestore durable limiter plus process-local burst.
 * D-006 authorization-code lock (5 / 15 min) is a different control; these
 * numbers must not lower it. Phone / DOB / tokens never appear in keys.
 */

export const UNAUTHENTICATED_GENERAL_LIMIT = 60;
export const UNAUTHENTICATED_GENERAL_WINDOW_MS = 60_000;

export const IDENTIFIED_WRITE_LIMIT = 30;
export const IDENTIFIED_WRITE_WINDOW_MS = 60_000;

/**
 * STAFF-READ-QUOTA-2026-11-30: verified staff reads use their own per-actor
 * quota, not the shared clinic IP quota. Patients and anonymous are unchanged.
 */
export const IDENTIFIED_READ_LIMIT = 60;
export const IDENTIFIED_READ_WINDOW_MS = 60_000;

export const LOOKUP_FAILURE_THRESHOLD = 5;
export const LOOKUP_FAILURE_WINDOW_MS = 15 * 60 * 1000;
export const LOOKUP_LOCK_MS = 15 * 60 * 1000;

/**
 * WP-B2A-2026-09-26: a second lookup-failure bucket, so rotating a spoofed
 * source IP cannot reset the count. WP-B2B-2026-12-08: keyed by the phone
 * only (not phone + birth date), so each birth-date guess still counts,
 * at 3 failures / 30 minutes.
 * No extended lock: the window alone bounds how long a third party can
 * block one phone's lookup.
 */
export const LOOKUP_IDENTITY_LIMIT = 3;
export const LOOKUP_IDENTITY_WINDOW_MS = 30 * 60 * 1000;

export type RateLimitPolicyName =
  | 'unauthenticated_general'
  | 'identified_write'
  | 'identified_read'
  | 'lookup_or_auth_failure'
  | 'lookup_identity_failure';

export interface RateLimitPolicy {
  readonly name: RateLimitPolicyName;
  readonly limit: number;
  readonly windowMs: number;
  readonly lockMs: number;
}

export const RATE_LIMIT_POLICIES: Record<RateLimitPolicyName, RateLimitPolicy> =
  {
    unauthenticated_general: {
      name: 'unauthenticated_general',
      limit: UNAUTHENTICATED_GENERAL_LIMIT,
      windowMs: UNAUTHENTICATED_GENERAL_WINDOW_MS,
      lockMs: 0
    },
    identified_write: {
      name: 'identified_write',
      limit: IDENTIFIED_WRITE_LIMIT,
      windowMs: IDENTIFIED_WRITE_WINDOW_MS,
      lockMs: 0
    },
    identified_read: {
      name: 'identified_read',
      limit: IDENTIFIED_READ_LIMIT,
      windowMs: IDENTIFIED_READ_WINDOW_MS,
      lockMs: 0
    },
    lookup_or_auth_failure: {
      name: 'lookup_or_auth_failure',
      limit: LOOKUP_FAILURE_THRESHOLD,
      windowMs: LOOKUP_FAILURE_WINDOW_MS,
      lockMs: LOOKUP_LOCK_MS
    },
    lookup_identity_failure: {
      name: 'lookup_identity_failure',
      limit: LOOKUP_IDENTITY_LIMIT,
      windowMs: LOOKUP_IDENTITY_WINDOW_MS,
      lockMs: 0
    }
  };
