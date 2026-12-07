import { describe, expect, it } from 'vitest';

import {
  assertTransitionAllowed,
  type AppointmentStatusValue,
  type AppointmentTransition
} from './appointment-rules.js';
import { DomainError } from './errors.js';

// Independent, hand-written full table: every (transition, status) cell.
const ALLOWED: Record<
  AppointmentTransition,
  readonly AppointmentStatusValue[]
> = {
  request_cancellation: ['confirmed'],
  arrive: ['confirmed'],
  complete: ['arrived'],
  cancel: ['confirmed', 'arrived', 'cancellation_requested'],
  no_show: ['confirmed', 'arrived', 'cancellation_requested']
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
