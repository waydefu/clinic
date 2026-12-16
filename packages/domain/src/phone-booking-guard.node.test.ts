import { describe, expect, it } from 'vitest';

import { patientPhoneDigits } from './patient-identity.js';
import {
  occupiesPhone,
  opaquePhoneBookingGuardKey,
  planPhoneBookingGuard,
  releasePhoneBookingGuard
} from './phone-booking-guard.node.js';

const NOW = '2026-12-10T02:00:00.000Z';
const FUTURE = '2026-12-12T02:00:00.000Z';
const PAST = '2026-12-09T02:00:00.000Z';
const plan = (
  guard: unknown,
  appointments: Parameters<typeof planPhoneBookingGuard>[0]['appointments']
) =>
  planPhoneBookingGuard({
    guard,
    appointments,
    newAppointmentId: 'new',
    requestedAt: NOW
  });
const appt = (
  id: string,
  status:
    | 'confirmed'
    | 'cancellation_requested'
    | 'arrived'
    | 'cancelled'
    | 'no_show'
    | 'completed',
  startsAt = FUTURE
) => ({ id, status, startsAt });

describe('OR-22 phone booking guard', () => {
  it('OR22-T01 first booking allowed, second rejected', () => {
    const first = plan(undefined, []);
    expect(first).toEqual({
      kind: 'allow',
      next: { pendingAppointmentIds: ['new'] }
    });
    expect(
      plan({ pendingAppointmentIds: ['a1'] }, [appt('a1', 'confirmed')])
    ).toEqual({
      kind: 'reject',
      reason: 'PHONE_ACTIVE_BOOKING_LIMIT'
    });
  });

  it('OR22-T03 formatting variants share one key; different digits differ', () => {
    const a = opaquePhoneBookingGuardKey(patientPhoneDigits('0900-000-001'));
    expect(a).toBe(
      opaquePhoneBookingGuardKey(patientPhoneDigits('0900000001'))
    );
    expect(a).toMatch(/^pbg1_[0-9a-f]{32}$/);
    expect(a).not.toBe(opaquePhoneBookingGuardKey('0900000002'));
    expect(() => opaquePhoneBookingGuardKey('')).toThrow();
    expect(() => opaquePhoneBookingGuardKey('0900-000-001')).toThrow();
  });

  it('OR22-T05 cancellation_requested in the future still occupies', () => {
    expect(
      plan({ pendingAppointmentIds: ['a1'] }, [
        appt('a1', 'cancellation_requested')
      ])
    ).toEqual({ kind: 'reject', reason: 'PHONE_ACTIVE_BOOKING_LIMIT' });
  });

  it('OR22-T06 arrived is pruned and does not block', () => {
    expect(
      plan({ pendingAppointmentIds: ['a1'] }, [appt('a1', 'arrived')])
    ).toEqual({
      kind: 'allow',
      next: { pendingAppointmentIds: ['new'] }
    });
  });

  it.each(['cancelled', 'no_show', 'completed'] as const)(
    'OR22-T07 terminal %s is pruned',
    (status) => {
      expect(
        plan({ pendingAppointmentIds: ['a1'] }, [appt('a1', status)])
      ).toEqual({
        kind: 'allow',
        next: { pendingAppointmentIds: ['new'] }
      });
    }
  );

  it('OR22-T07 past (O8) confirmed is pruned', () => {
    expect(
      plan({ pendingAppointmentIds: ['a1'] }, [appt('a1', 'confirmed', PAST)])
        .kind
    ).toBe('allow');
  });

  it('OR22-T10 different phones use independent guards', () => {
    expect(opaquePhoneBookingGuardKey('0900000001')).not.toBe(
      opaquePhoneBookingGuardKey('0900000003')
    );
    expect(plan(undefined, []).kind).toBe('allow');
  });

  it('OR22-T11 follow_up under the same phone is limited the same way', () => {
    // The planner is kind-agnostic: a second booking of any kind is rejected.
    expect(
      plan({ pendingAppointmentIds: ['initial'] }, [
        appt('initial', 'confirmed')
      ])
    ).toEqual({
      kind: 'reject',
      reason: 'PHONE_ACTIVE_BOOKING_LIMIT'
    });
  });

  it('OR22-T12 corrupt guard fails closed', () => {
    for (const bad of [
      null,
      'x',
      5,
      {},
      { pendingAppointmentIds: 'a' },
      { pendingAppointmentIds: [1] }
    ]) {
      expect(plan(bad, [])).toEqual({
        kind: 'reject',
        reason: 'PHONE_GUARD_UNVERIFIABLE'
      });
    }
    expect(plan(undefined, [appt('x', 'confirmed', 'not-a-date')]).kind).toBe(
      'reject'
    );
  });

  it('OR22-T12 no guard but existing future confirmed rejects', () => {
    expect(plan(undefined, [appt('a1', 'confirmed')])).toEqual({
      kind: 'reject',
      reason: 'PHONE_ACTIVE_BOOKING_LIMIT'
    });
  });

  it('OR22-T12 dangling guard pointer is unverifiable', () => {
    expect(plan({ pendingAppointmentIds: ['gone'] }, [])).toEqual({
      kind: 'reject',
      reason: 'PHONE_GUARD_UNVERIFIABLE'
    });
  });

  it('OR22-T12 unknown status is unverifiable', () => {
    const odd = { id: 'a1', status: 'weird', startsAt: FUTURE };
    expect(
      plan(undefined, [odd as unknown as ReturnType<typeof appt>])
    ).toEqual({ kind: 'reject', reason: 'PHONE_GUARD_UNVERIFIABLE' });
  });

  it('OR22-T12 startsAt === requestedAt is not counted', () => {
    expect(plan(undefined, [appt('a1', 'confirmed', NOW)]).kind).toBe('allow');
  });

  it('OR22-T12 malformed requestedAt is unverifiable', () => {
    expect(
      planPhoneBookingGuard({
        guard: undefined,
        appointments: [],
        newAppointmentId: 'new',
        requestedAt: 'nope'
      })
    ).toEqual({ kind: 'reject', reason: 'PHONE_GUARD_UNVERIFIABLE' });
  });

  it('OR22-T12 retry with new id already in guard dedups', () => {
    expect(plan({ pendingAppointmentIds: ['new'] }, [])).toEqual({
      kind: 'allow',
      next: { pendingAppointmentIds: ['new'] }
    });
    expect(
      plan({ pendingAppointmentIds: ['new'] }, [appt('new', 'confirmed')])
    ).toEqual({ kind: 'allow', next: { pendingAppointmentIds: ['new'] } });
  });

  it('O8 a status takes the phone only while the start is ahead', () => {
    const at = (status: string, startsAt: string) =>
      occupiesPhone({ status, startsAt } as never, NOW);
    for (const status of ['confirmed', 'cancellation_requested']) {
      expect(at(status, FUTURE)).toBe(true);
      for (const startsAt of [NOW, PAST, ''])
        expect(at(status, startsAt)).toBe(false);
    }
    for (const status of ['arrived', 'completed', 'cancelled', 'no_show'])
      expect(at(status, FUTURE)).toBe(false);
  });

  it('releasePhoneBookingGuard returns remaining ids or undefined', () => {
    expect(
      releasePhoneBookingGuard({ pendingAppointmentIds: ['a'] }, 'a')
    ).toBeUndefined();
    expect(
      releasePhoneBookingGuard({ pendingAppointmentIds: ['a', 'b'] }, 'a')
    ).toEqual(['b']);
  });
});
