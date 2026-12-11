import { describe, expect, it } from 'vitest';
import { MAX_ATTEMPTS, MAX_BACKOFF_SECONDS } from './outbox.js';
import { decideCalendarPilotJobRetry } from './calendar-pilot-job-retry.js';

const now = '2026-12-09T00:00:00.000Z';
const secs = (s: number) => new Date(Date.parse(now) + s * 1000).toISOString();

describe('decideCalendarPilotJobRetry', () => {
  it('transient failure goes back to pending with nextAttemptAt', () => {
    expect(
      decideCalendarPilotJobRetry({
        attempts: 1,
        failureClass: 'transient',
        now
      })
    ).toEqual({ status: 'pending', attempts: 1, nextAttemptAt: secs(30) });
  });

  it('backoff doubles per attempt up to 480 s at attempt 5', () => {
    const at = (n: number) =>
      decideCalendarPilotJobRetry({
        attempts: n,
        failureClass: 'transient',
        now
      });
    expect(at(2)).toMatchObject({ nextAttemptAt: secs(60) });
    expect(at(5)).toMatchObject({ nextAttemptAt: secs(480) });
    // Attempt MAX_ATTEMPTS - 1 is the last one that still retries, so
    // 480 s is the largest reachable backoff; the next failure dead-letters.
    expect(at(MAX_ATTEMPTS - 1)).toMatchObject({
      status: 'pending',
      nextAttemptAt: secs(480)
    });
    expect(at(MAX_ATTEMPTS)).toEqual({
      status: 'dead_letter',
      attempts: MAX_ATTEMPTS
    });
    // Policy numbers are reused from outbox.ts, not redefined.
    expect(MAX_ATTEMPTS).toBe(6);
    expect(MAX_BACKOFF_SECONDS).toBe(3600);
  });

  it('the 6th failed attempt dead-letters', () => {
    expect(
      decideCalendarPilotJobRetry({
        attempts: 6,
        failureClass: 'transient',
        now
      })
    ).toEqual({ status: 'dead_letter', attempts: 6 });
  });

  it('permanent failure dead-letters immediately', () => {
    expect(
      decideCalendarPilotJobRetry({
        attempts: 1,
        failureClass: 'permanent',
        now
      })
    ).toEqual({ status: 'dead_letter', attempts: 1 });
  });

  it('outcome-unknown is never retried', () => {
    for (let n = 1; n <= 8; n += 1) {
      expect(
        decideCalendarPilotJobRetry({
          attempts: n,
          failureClass: 'outcome_unknown',
          now
        })
      ).toEqual({
        status: 'failed',
        attempts: n,
        failureCode: 'needs_reconcile'
      });
    }
  });

  it('an unrecognised failure class fails closed to needs_reconcile', () => {
    for (const failureClass of ['unknown' as never, undefined as never]) {
      expect(
        decideCalendarPilotJobRetry({ attempts: 1, failureClass, now })
      ).toEqual({
        status: 'failed',
        attempts: 1,
        failureCode: 'needs_reconcile'
      });
    }
  });

  it('rejects non-UTC time', () => {
    expect(() =>
      decideCalendarPilotJobRetry({
        attempts: 1,
        failureClass: 'transient',
        now: '2026-12-09T08:00:00+08:00'
      })
    ).toThrow();
  });
});
