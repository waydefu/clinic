import { describe, expect, it } from 'vitest';

import {
  EMPTY_STEP_UP_ATTEMPTS,
  STEP_UP_FAILURE_MEMORY_MS,
  base32Encode,
  checkTotp,
  isStepUpLocked,
  recordStepUpFailure,
  stepUpAttemptsAt,
  totpCode,
  type StepUpAttemptState
} from './step-up.node.js';

// RFC 6238 appendix B shared secret, built rather than written out.
const RFC_SECRET = Buffer.from('1234567890'.repeat(2), 'ascii');
const MINUTE = 60_000;

describe('totpCode (RFC 6238 appendix B, SHA-1, last six digits)', () => {
  it.each([
    [59, '287082'],
    [1111111109, '081804'],
    [1111111111, '050471'],
    [1234567890, '005924'],
    [2000000000, '279037'],
    [20000000000, '353130']
  ])('gives the vector for time %i', (seconds, expected) => {
    expect(totpCode(RFC_SECRET, Math.floor(seconds / 30))).toBe(expected);
  });

  it('encodes the RFC secret as base32', () => {
    expect(base32Encode(RFC_SECRET)).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  });
});

describe('checkTotp', () => {
  const nowMs = 1111111111 * 1000;
  const counter = Math.floor(nowMs / 30000);
  const at = (c: number) => totpCode(RFC_SECRET, c);
  const check = (code: string, lastCounter: number | null = null) =>
    checkTotp({ secret: RFC_SECRET, code, nowMs, lastCounter });

  it('accepts the previous, current and next step only', () => {
    expect(check(at(counter - 1))).toEqual({
      kind: 'match',
      counter: counter - 1
    });
    expect(check(at(counter))).toEqual({ kind: 'match', counter });
    expect(check(at(counter + 1))).toEqual({
      kind: 'match',
      counter: counter + 1
    });
    expect(check(at(counter - 2))).toEqual({ kind: 'invalid' });
    expect(check(at(counter + 2))).toEqual({ kind: 'invalid' });
  });

  it('rejects anything but six digits', () => {
    for (const code of ['', '12345', '1234567', ' 050471', '05047a', '٠٥٠٤٧١'])
      expect(check(code)).toEqual({ kind: 'invalid' });
  });

  it('refuses a step that is not newer than the last accepted one', () => {
    expect(check(at(counter), counter)).toEqual({ kind: 'replayed', counter });
    expect(check(at(counter - 1), counter)).toEqual({
      kind: 'replayed',
      counter: counter - 1
    });
    expect(check(at(counter + 1), counter)).toEqual({
      kind: 'match',
      counter: counter + 1
    });
  });
});

describe('step-up lock rules', () => {
  const fail = (state: StepUpAttemptState, nowMs: number, times: number) => {
    let next = state;
    for (let i = 0; i < times; i += 1) next = recordStepUpFailure(next, nowMs);
    return next;
  };

  it('locks on the fifth miss for 15 minutes, then doubles up to four hours', () => {
    let now = 0;
    let state = fail(EMPTY_STEP_UP_ATTEMPTS, now, 4);
    expect(isStepUpLocked(state, now)).toBe(false);
    state = fail(state, now, 1);
    expect(state.lockedUntilMs).toBe(15 * MINUTE);
    expect(state.consecutiveFailures).toBe(0);
    const expected = [30, 60, 120, 240, 240];
    for (const minutes of expected) {
      now = (state.lockedUntilMs as number) + 1;
      state = fail(state, now, 5);
      expect((state.lockedUntilMs as number) - now).toBe(minutes * MINUTE);
    }
  });

  it('does not add failures while locked', () => {
    const locked = fail(EMPTY_STEP_UP_ATTEMPTS, 0, 5);
    expect(recordStepUpFailure(locked, MINUTE)).toBe(locked);
  });

  it('forgets the history after a day without a failure', () => {
    const state = fail(EMPTY_STEP_UP_ATTEMPTS, 0, 5);
    expect(stepUpAttemptsAt(state, STEP_UP_FAILURE_MEMORY_MS - 1)).toBe(state);
    expect(stepUpAttemptsAt(state, STEP_UP_FAILURE_MEMORY_MS)).toBe(
      EMPTY_STEP_UP_ATTEMPTS
    );
    const afterwards = recordStepUpFailure(state, STEP_UP_FAILURE_MEMORY_MS);
    expect(afterwards.lockCycle).toBe(0);
    expect(afterwards.consecutiveFailures).toBe(1);
  });
});
