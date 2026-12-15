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

  it('keeps one deterministic event id per appointment whatever the role', () => {
    expect(
      bookingCreatedUsageEvent({ ...base, actorRole: 'system_admin' }).eventId
    ).toBe(bookingCreatedUsageEvent({ ...base, actorRole: 'manager' }).eventId);
  });
});
