/**
 * SOL-NOTIFICATION / B-08: source-only consumer decision for the
 * `c1-application-alerts` Pub/Sub topic.
 * Design: docs/plans/2026-10-30-sol-notification-design.md.
 *
 * Pure decision plus ports. No Pub/Sub client, no provider SDK, no timers:
 * real delivery and the subscription wiring stay external and unapproved.
 * Tests use fakes only.
 */

export type AlertState = 'open' | 'closed';

/** The only fields that may leave this module. Nothing free-text, nothing PII. */
export interface AlertNotice {
  readonly incidentId: string;
  readonly state: AlertState;
  /** Display name of the WP-B4 policy; allowlisted, never message text. */
  readonly policy: string;
}

export interface AlertSenderPort {
  /** Throws on failure; AlertSendError(false) is dead-lettered at once. */
  send(notice: AlertNotice, dedupeKey: string): Promise<void>;
}

/**
 * How long one delivery may keep an alert to itself. The transport must end a
 * send within this time. Longer than the 30-second ack deadline, and short
 * enough to expire before the subscription runs out of delivery attempts.
 */
export const ALERT_CLAIM_SECONDS = 60;

export type AlertClaim =
  /** This delivery sends. `claimId` tells its claim from any other. */
  | { readonly state: 'claimed'; readonly claimId: string }
  /** Another delivery's claim has not expired: it may or may not succeed. */
  | { readonly state: 'held' }
  | { readonly state: 'sent' };

/**
 * An alert is first claimed, then sent. A process that stops in between leaves
 * a claim that expires, and the next delivery sends the alert. The cost: if it
 * stopped after the send but before `markSent`, the alert goes out twice. For
 * an alert that is better than not at all.
 */
export interface AlertDedupePort {
  /** Atomic, with expiry judged by the store's own clock. */
  claim(dedupeKey: string, claimSeconds: number): Promise<AlertClaim>;
  /** Final for the key, also when the claim has expired meanwhile. */
  markSent(dedupeKey: string): Promise<void>;
  /**
   * Called when send fails so a redelivery may try again. Does nothing unless
   * `claimId` is still the current claim.
   */
  release(dedupeKey: string, claimId: string): Promise<void>;
}

export class AlertSendError extends Error {
  constructor(readonly retryable: boolean) {
    super('alert send failed');
  }
}

/** Matches the policy display names in infra/terraform/wp-b4-alerting/main.tf. */
export const ALERT_POLICY_ALLOWLIST: ReadonlySet<string> = new Set([
  'WP-B4 API 5xx burst',
  'WP-B4 durable booking write failure',
  'WP-B4 Firestore transaction failure',
  'WP-B4 backup failure',
  'WP-B4 outbox dead-letter',
  'WP-B4 auth failure spike',
  'WP-B4 authorization denial spike',
  'WP-B4 excessive outbox age',
  'WP-B4 outbox worker silent',
  'WP-B4 IAM SetIamPolicy'
]);

/**
 * Outcomes are decisions only: this module never acknowledges a message.
 * Permanent/malformed failures require durable quarantine before an adapter
 * may acknowledge; otherwise nack and let the bounded broker DLQ policy act.
 */
export type ConsumeOutcome =
  'sent' | 'duplicate' | 'rejected_malformed' | 'retry' | 'dead_letter';

/** Pure transport proposal; no ack/nack, DLQ write, provider or runtime wiring. */
export function alertAckDecision(
  outcome: ConsumeOutcome,
  quarantineRecorded = false
): 'ack' | 'nack' {
  if (outcome === 'sent' || outcome === 'duplicate') return 'ack';
  if (
    (outcome === 'dead_letter' || outcome === 'rejected_malformed') &&
    quarantineRecorded === true
  ) {
    return 'ack';
  }
  return 'nack';
}

const ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Allowlist projection of a Cloud Monitoring Pub/Sub payload. Every other
 * field (summary, resource labels, documentation, URLs) is dropped, so a
 * stray label can never reach a sender. Returns null on any shape surprise.
 */
export function projectAlert(raw: string): AlertNotice | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const incident = (parsed as { incident?: unknown } | null)?.incident;
  if (incident === null || typeof incident !== 'object') return null;
  const { incident_id, policy_name, state } = incident as Record<
    string,
    unknown
  >;
  if (typeof incident_id !== 'string' || !ID_PATTERN.test(incident_id))
    return null;
  if (
    typeof policy_name !== 'string' ||
    !ALERT_POLICY_ALLOWLIST.has(policy_name)
  )
    return null;
  if (state !== 'open' && state !== 'closed') return null;
  return { incidentId: incident_id, state, policy: policy_name };
}

/** One delivery per incident transition; redelivery of the same pair is a duplicate. */
export function alertDedupeKey(notice: AlertNotice): string {
  return `${notice.incidentId}:${notice.state}`;
}

export async function consumeAlertMessage(
  raw: string,
  sender: AlertSenderPort,
  dedupe: AlertDedupePort
): Promise<ConsumeOutcome> {
  const notice = projectAlert(raw);
  // Malformed never succeeds on retry: do not loop.
  if (notice === null) return 'rejected_malformed';
  const key = alertDedupeKey(notice);
  const claim = await dedupe.claim(key, ALERT_CLAIM_SECONDS);
  if (claim.state === 'sent') return 'duplicate';
  // Not done yet: this message is the only one left if that delivery stopped.
  if (claim.state === 'held') return 'retry';
  try {
    await sender.send(notice, key);
  } catch (error) {
    // A claim that cannot be released expires by itself.
    await dedupe.release(key, claim.claimId).catch(() => undefined);
    return error instanceof AlertSendError && !error.retryable
      ? 'dead_letter'
      : 'retry';
  }
  // The alert is out; failing to record that must not send it again now.
  await dedupe.markSent(key).catch(() => undefined);
  return 'sent';
}
