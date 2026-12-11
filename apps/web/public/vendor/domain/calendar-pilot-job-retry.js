import { assertUtcTimestamp } from './timestamp.js';
import { MAX_ATTEMPTS, backoffSeconds } from './outbox.js';
import { DomainError } from './errors.js';
export function decideCalendarPilotJobRetry(input) {
    const { attempts, failureClass, now } = input;
    if (!Number.isInteger(attempts) || attempts < 1)
        throw new DomainError('INVALID_VALUE', 'attempts must be a positive integer.');
    assertUtcTimestamp(now, 'now');
    // Fail closed: any class other than the two known retry-safe ones
    // (including outcome_unknown and an unrecognised runtime value) is held
    // for reconciliation, never retried.
    if (failureClass !== 'transient' && failureClass !== 'permanent')
        return { status: 'failed', attempts, failureCode: 'needs_reconcile' };
    if (failureClass === 'permanent' || attempts >= MAX_ATTEMPTS)
        return { status: 'dead_letter', attempts };
    return {
        status: 'pending',
        attempts,
        nextAttemptAt: new Date(Date.parse(now) + backoffSeconds(attempts) * 1000).toISOString()
    };
}
