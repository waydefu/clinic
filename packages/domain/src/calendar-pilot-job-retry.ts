import { assertUtcTimestamp } from './timestamp.js';
import { MAX_ATTEMPTS, backoffSeconds } from './outbox.js';
import { DomainError } from './errors.js';

/**
 * Retry decision for a failed calendar pilot job, as a pure function.
 *
 * Reuses the outbox policy (MAX_ATTEMPTS, backoffSeconds); no numbers are
 * defined here. `outcome_unknown` means a provider write may already have
 * taken effect, so it is never retried (a retry could double-write to Google
 * Calendar) and is left `failed` + `needs_reconcile` for reconciliation.
 */

export type CalendarPilotFailureClass =
  | 'transient'
  | 'permanent'
  | 'outcome_unknown';

export interface CalendarPilotJobRetryInput {
  /** Failed attempts so far, including the one that just failed (>= 1). */
  readonly attempts: number;
  readonly failureClass: CalendarPilotFailureClass;
  /** Current time, UTC ISO-8601. */
  readonly now: string;
}

export type CalendarPilotJobRetryDecision =
  | {
      readonly status: 'pending';
      readonly attempts: number;
      readonly nextAttemptAt: string;
    }
  | { readonly status: 'dead_letter'; readonly attempts: number }
  | {
      readonly status: 'failed';
      readonly attempts: number;
      readonly failureCode: 'needs_reconcile';
    };

export function decideCalendarPilotJobRetry(
  input: CalendarPilotJobRetryInput
): CalendarPilotJobRetryDecision {
  const { attempts, failureClass, now } = input;
  if (!Number.isInteger(attempts) || attempts < 1)
    throw new DomainError(
      'INVALID_VALUE',
      'attempts must be a positive integer.'
    );
  assertUtcTimestamp(now, 'now');

  if (failureClass === 'outcome_unknown')
    return { status: 'failed', attempts, failureCode: 'needs_reconcile' };
  if (failureClass === 'permanent' || attempts >= MAX_ATTEMPTS)
    return { status: 'dead_letter', attempts };
  return {
    status: 'pending',
    attempts,
    nextAttemptAt: new Date(
      Date.parse(now) + backoffSeconds(attempts) * 1000
    ).toISOString()
  };
}
