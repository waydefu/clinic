import { describe, expect, it } from 'vitest';

import { bookingCreatedUsageEvent } from './usage-events.js';

const base = {
  appointmentId: 'appointment_usage_001',
  occurredAt: '2030-09-01T00:00:00.000Z'
};

describe('bookingCreatedUsageEvent', () => {
  it.each(['manager', 'front_desk', 'patient', 'test_front_desk'])(
    'counts a booking by %s as clinic use',
    (actorRole) => {
      expect(bookingCreatedUsageEvent({ ...base, actorRole })).toMatchObject({
        kind: 'booking_created',
        eventClass: 'runtime'
      });
    }
  );

  it('records a maintainer booking as maintenance', () => {
    expect(
      bookingCreatedUsageEvent({ ...base, actorRole: 'system_admin' })
    ).toMatchObject({ kind: 'booking_created', eventClass: 'maintenance' });
  });

  it.each<[string, 'maintenance' | 'runtime' | undefined, string]>([
    ['manager', 'maintenance', 'maintenance'],
    ['front_desk', 'maintenance', 'maintenance'],
    ['system_admin', 'maintenance', 'maintenance'],
    ['manager', 'runtime', 'runtime'],
    ['front_desk', 'runtime', 'runtime'],
    ['system_admin', 'runtime', 'maintenance'],
    ['manager', undefined, 'runtime'],
    ['system_admin', undefined, 'maintenance'],
    ['patient', undefined, 'runtime']
  ])(
    'classifies a %s booking with session class %s as %s (MAINTAINER-USAGE-2026-12-15)',
    (actorRole, usageClass, eventClass) => {
      expect(
        bookingCreatedUsageEvent({
          ...base,
          actorRole,
          ...(usageClass === undefined ? {} : { usageClass })
        })
      ).toMatchObject({ kind: 'booking_created', eventClass });
    }
  );

  it('keeps one deterministic event id whatever the session usage class', () => {
    expect(
      bookingCreatedUsageEvent({
        ...base,
        actorRole: 'manager',
        usageClass: 'maintenance'
      }).eventId
    ).toBe(bookingCreatedUsageEvent({ ...base, actorRole: 'manager' }).eventId);
  });

  it('keeps one deterministic event id per appointment whatever the role', () => {
    expect(
      bookingCreatedUsageEvent({ ...base, actorRole: 'system_admin' }).eventId
    ).toBe(bookingCreatedUsageEvent({ ...base, actorRole: 'manager' }).eventId);
  });
});
