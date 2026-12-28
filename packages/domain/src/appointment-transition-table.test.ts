import { describe, expect, it } from 'vitest';

import {
  assertTransitionAllowed,
  type AppointmentStatusValue,
  type AppointmentTransition
} from './appointment-rules.js';
import { DomainError } from './errors.js';

// Hand-written full table, pinned to the current rules (appointment-rules.ts
// ALLOWED_FROM): every (transition, status) cell. A deliberate rule change
// must update this table too.
const ALLOWED: Record<
  AppointmentTransition,
  readonly AppointmentStatusValue[]
> = {
  request_cancellation: ['confirmed'],
  // 以前留下的「取消待確認」：卡片當成已約，人來了就要能標到診。
  arrive: ['confirmed', 'cancellation_requested'],
  complete: ['arrived'],
  cancel: ['confirmed', 'arrived', 'cancellation_requested'],
  no_show: ['confirmed', 'cancellation_requested']
};
const STATUSES: readonly AppointmentStatusValue[] = [
  'confirmed',
  'arrived',
  'cancellation_requested',
  'cancelled',
  'completed',
  'no_show'
];

const cells = (Object.keys(ALLOWED) as AppointmentTransition[]).flatMap(
  (transition) =>
    STATUSES.map((status) => ({
      transition,
      status,
      allowed: ALLOWED[transition].includes(status)
    }))
);

describe('appointment transition table', () => {
  it('covers 5 transitions x 6 statuses', () => {
    expect(cells).toHaveLength(30);
  });

  it.each(cells)(
    '$transition from $status: allowed=$allowed',
    ({ transition, status, allowed }) => {
      if (allowed) {
        expect(() => assertTransitionAllowed(transition, status)).not.toThrow();
        return;
      }
      try {
        assertTransitionAllowed(transition, status);
        expect.unreachable('transition should be refused');
      } catch (error) {
        expect(error).toBeInstanceOf(DomainError);
        expect((error as DomainError).code).toBe('TRANSITION_NOT_ALLOWED');
      }
    }
  );
});
