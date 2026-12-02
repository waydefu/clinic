import { describe, expect, it } from 'vitest';

import type { AppointmentTransition } from './appointment-rules.js';
import {
  assertVisitTransitionTimely,
  isVisitTransitionDue
} from './appointment-visit-timing.js';
import { DomainError } from './errors.js';

// 12:00 Asia/Taipei on 2030-01-02; that Taipei day starts at 2030-01-01T16:00Z.
const STARTS_AT = '2030-01-02T04:00:00.000Z';
const at = (iso: string) => Date.parse(iso);

describe('isVisitTransitionDue', () => {
  it('makes a no-show due exactly from the start', () => {
    expect(
      isVisitTransitionDue('no_show', STARTS_AT, at('2030-01-02T03:59:59.999Z'))
    ).toBe(false);
    expect(isVisitTransitionDue('no_show', STARTS_AT, at(STARTS_AT))).toBe(
      true
    );
    expect(
      isVisitTransitionDue('no_show', STARTS_AT, at('2030-01-03T04:00:00.000Z'))
    ).toBe(true);
  });

  it('makes an arrival due from the start of the Taipei visit day', () => {
    expect(
      isVisitTransitionDue('arrive', STARTS_AT, at('2030-01-01T15:59:59.999Z'))
    ).toBe(false);
    expect(
      isVisitTransitionDue('arrive', STARTS_AT, at('2030-01-01T16:00:00.000Z'))
    ).toBe(true);
    expect(
      isVisitTransitionDue('arrive', STARTS_AT, at('2030-01-05T09:00:00.000Z'))
    ).toBe(true);
  });

  it('fails closed without a valid start or clock', () => {
    for (const transition of ['no_show', 'arrive'] as const) {
      const now = at('2030-01-03T00:00:00.000Z');
      expect(isVisitTransitionDue(transition, undefined, now)).toBe(false);
      expect(isVisitTransitionDue(transition, 'not-a-time', now)).toBe(false);
      expect(isVisitTransitionDue(transition, STARTS_AT, Number.NaN)).toBe(
        false
      );
    }
  });

  it('fails closed, without throwing, for a finite clock outside the Date range', () => {
    for (const transition of ['no_show', 'arrive'] as const) {
      for (const now of [9e15, -9e15]) {
        expect(isVisitTransitionDue(transition, STARTS_AT, now)).toBe(false);
      }
    }
    // Inside the Date range but past year 9999 the ISO form is not a plain
    // UTC timestamp any more; arrival still fails closed instead of throwing.
    expect(isVisitTransitionDue('arrive', STARTS_AT, 3e14)).toBe(false);
  });

  it('puts no time rule on the other transitions', () => {
    const others: AppointmentTransition[] = [
      'cancel',
      'request_cancellation',
      'complete'
    ];
    for (const transition of others) {
      expect(
        isVisitTransitionDue(transition, undefined, at('2026-07-21T09:00:00Z'))
      ).toBe(true);
    }
  });
});

describe('assertVisitTransitionTimely', () => {
  it('throws TRANSITION_NOT_ALLOWED when not due and returns when due', () => {
    const early = () =>
      assertVisitTransitionTimely(
        'no_show',
        STARTS_AT,
        '2030-01-02T03:00:00.000Z'
      );
    expect(early).toThrow(DomainError);
    expect(early).toThrow(
      expect.objectContaining({ code: 'TRANSITION_NOT_ALLOWED' })
    );
    expect(() =>
      assertVisitTransitionTimely(
        'arrive',
        STARTS_AT,
        '2030-01-02T01:00:00.000Z'
      )
    ).not.toThrow();
  });

  it('fails closed for an unparseable request time', () => {
    expect(() =>
      assertVisitTransitionTimely('no_show', STARTS_AT, 'not-a-time')
    ).toThrow(expect.objectContaining({ code: 'TRANSITION_NOT_ALLOWED' }));
  });
});
