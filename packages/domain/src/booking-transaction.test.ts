import { describe, expect, it } from 'vitest';

import {
  parseSlotSnapshot,
  parsePatientBookingGuard,
  planBooking,
  type BookingRequest,
  type PatientBookingGuardSnapshot,
  type SlotSnapshot
} from './booking-transaction.js';
import {
  calendarEventIdForAppointment,
  fromCalendarEventId,
  isCalendarEventId
} from './calendar-event-id.js';
import { DomainError } from './errors.js';

const request: BookingRequest = {
  appointmentId: 'appointment_001',
  slotId: 'slot_20300102_1200',
  patientId: 'patient_001',
  bookingKind: 'initial',
  itemId: 'service_snoring',
  audit: {
    actorId: 'actor_front_desk_001',
    actorRole: 'test_front_desk',
    correlationId: 'corr_booking_001',
    source: 'api',
    reasonCode: null,
    policyVersion: null
  },
  requestedAt: '2029-12-15T09:00:00.000Z',
  idempotency: {
    actorId: 'actor_front_desk_001',
    scope: 'appointment:create',
    requestHash: 'a'.repeat(64),
    recordId: 'b'.repeat(64)
  }
};

const openSlot: SlotSnapshot = {
  id: 'slot_20300102_1200',
  kind: 'initial',
  startsAt: '2030-01-02T04:00:00.000Z'
};

const activeGuard: PatientBookingGuardSnapshot = {
  activeAppointmentIds: ['appointment_existing'],
  updatedAt: '2026-07-21T08:00:00.000Z'
};

const twoActiveGuard: PatientBookingGuardSnapshot = {
  activeAppointmentIds: ['appointment_existing', 'appointment_other'],
  updatedAt: '2026-07-21T08:00:00.000Z'
};

const codeOf = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    return error instanceof DomainError ? error.code : 'NOT_A_DOMAIN_ERROR';
  }
  return 'NO_ERROR';
};

describe('planBooking horizon by role', () => {
  // requestedAt is 2029-12-15 in Taipei: last bookable day 2030-03-15.
  const slotAt = (date: string): SlotSnapshot => ({
    id: `slot_${date.replaceAll('-', '')}_1200`,
    kind: 'initial',
    startsAt: `${date}T04:00:00.000Z`
  });
  const bookAs = (actorRole: string | undefined, date: string) =>
    planBooking(
      {
        ...request,
        slotId: slotAt(date).id,
        audit: { ...request.audit, actorRole: actorRole as string }
      },
      slotAt(date),
      undefined
    );

  it('keeps a customer to the last bookable day', () => {
    for (const role of ['patient', 'consultant', 'unknown_role', undefined]) {
      expect(() => bookAs(role, '2030-03-15')).not.toThrow();
      expect(codeOf(() => bookAs(role, '2030-03-16'))).toBe('SLOT_UNAVAILABLE');
    }
  });

  it('lets front desk, manager and system admin book any distance ahead', () => {
    for (const role of ['front_desk', 'manager', 'system_admin']) {
      expect(() => bookAs(role, '2030-03-16')).not.toThrow();
      expect(() => bookAs(role, '2031-06-10')).not.toThrow();
    }
  });
});

describe('planBooking', () => {
  it('records every selected item beside the primary one, and nothing when single', () => {
    const multi = planBooking(
      { ...request, itemIds: ['service_snoring', 'service_aesthetic'] },
      openSlot,
      undefined
    );
    expect(multi.appointment.itemId).toBe('service_snoring');
    expect(multi.appointment.itemIds).toEqual([
      'service_snoring',
      'service_aesthetic'
    ]);
    expect(
      planBooking(request, openSlot, undefined).appointment
    ).not.toHaveProperty('itemIds');
  });

  it('plans every write the transaction must apply', () => {
    const plan = planBooking(request, openSlot, undefined);

    expect(plan.appointment).toMatchObject({
      id: 'appointment_001',
      slotId: openSlot.id,
      startsAt: openSlot.startsAt,
      status: 'confirmed'
    });
    expect(plan.slotReservation).toEqual({
      slotId: openSlot.id,
      reservationId: 'appointment_001'
    });
    expect(plan.patientBookingGuard).toEqual({
      activeAppointmentIds: ['appointment_001'],
      updatedAt: request.requestedAt
    });
    expect(plan.auditEvent).toEqual({
      eventId: `audit_appointment_001_confirmed_${'b'.repeat(64)}`,
      occurredAt: request.requestedAt,
      actorId: 'actor_front_desk_001',
      actorRole: 'test_front_desk',
      action: 'appointment_confirmed',
      resourceType: 'appointment',
      resourceId: 'appointment_001',
      before: null,
      after: {
        status: 'confirmed',
        slotId: openSlot.id
      },
      reasonCode: null,
      result: 'succeeded',
      correlationId: 'corr_booking_001',
      source: 'api',
      policyVersion: null,
      schemaVersion: 2
    });
    expect(plan.outboxJob).toMatchObject({
      type: 'calendar_projection_requested',
      correlationId: 'corr_booking_001',
      causationId: `audit_appointment_001_confirmed_${'b'.repeat(64)}`,
      status: 'pending',
      attempts: 0
    });
    expect(plan.idempotencyRecord).toEqual({
      actorId: 'actor_front_desk_001',
      scope: 'appointment:create',
      requestHash: 'a'.repeat(64),
      responseReference: {
        resourceType: 'appointment',
        resourceId: 'appointment_001'
      },
      recordedAt: request.requestedAt,
      schemaVersion: 1
    });
  });

  it('keeps intake nationality on the appointment only, never in audit or outbox', () => {
    const plan = planBooking(
      { ...request, intakeNationality: 'foreign' },
      openSlot,
      undefined
    );
    expect(plan.appointment.intakeNationality).toBe('foreign');
    expect(JSON.stringify(plan.auditEvent)).not.toContain('foreign');
    expect(JSON.stringify(plan.outboxJob)).not.toContain('foreign');
  });

  it('keeps the booking note on the appointment only, never in audit or outbox', () => {
    const plan = planBooking(
      { ...request, patientNote: '合成備註：想先詢問流程' },
      openSlot,
      undefined
    );
    expect(plan.appointment.patientNote).toBe('合成備註：想先詢問流程');
    expect(JSON.stringify(plan.auditEvent)).not.toContain('合成備註');
    expect(JSON.stringify(plan.outboxJob)).not.toContain('合成備註');
    expect(
      'patientNote' in planBooking(request, openSlot, undefined).appointment
    ).toBe(false);
  });

  it('omits intake nationality when the request carries none', () => {
    const plan = planBooking(request, openSlot, undefined);
    expect('intakeNationality' in plan.appointment).toBe(false);
  });

  it('is a pure function of its inputs', () => {
    const first = planBooking(request, openSlot, undefined);
    const second = planBooking(request, openSlot, undefined);
    expect(second).toEqual(first);
    // The planner must not mutate what it was given, or a transaction retry
    // would run against altered inputs.
    expect(openSlot.reservationId).toBeUndefined();
  });

  it('derives outbox and audit ids from the appointment so a retry cannot duplicate them', () => {
    const plan = planBooking(request, openSlot, undefined);
    expect(plan.outboxJob.id).toContain('appointment_001');
    expect(plan.auditEvent.eventId).toContain('appointment_001');
    // 鍵是編碼後的 Calendar event ID；解回來才是可讀的邏輯鍵。
    expect(plan.outboxJob.idempotencyKey).toBe(
      calendarEventIdForAppointment('appointment_001')
    );
    expect(fromCalendarEventId(plan.outboxJob.idempotencyKey)).toBe(
      'calendar_appointment_001'
    );
    expect(isCalendarEventId(plan.outboxJob.idempotencyKey)).toBe(true);
  });

  it('rejects a missing slot', () => {
    expect(codeOf(() => planBooking(request, undefined, undefined))).toBe(
      'SLOT_UNAVAILABLE'
    );
  });

  it('rejects a slot sooner than now+2 hours', () => {
    const tooSoon: SlotSnapshot = {
      ...openSlot,
      startsAt: '2029-12-15T10:00:00.000Z'
    };
    expect(codeOf(() => planBooking(request, tooSoon, undefined))).toBe(
      'SLOT_UNAVAILABLE'
    );
  });

  it('lets front desk book a slot inside 2 hours but not a started one', () => {
    const staffRequest: BookingRequest = {
      ...request,
      audit: { ...request.audit, actorRole: 'front_desk' }
    };
    const oneHourOut: SlotSnapshot = {
      ...openSlot,
      startsAt: '2029-12-15T10:00:00.000Z'
    };
    expect(
      planBooking(staffRequest, oneHourOut, undefined).appointment.startsAt
    ).toBe(oneHourOut.startsAt);
    const started: SlotSnapshot = {
      ...openSlot,
      startsAt: '2029-12-15T08:00:00.000Z'
    };
    expect(codeOf(() => planBooking(staffRequest, started, undefined))).toBe(
      'SLOT_UNAVAILABLE'
    );
  });

  it('rejects a slot that has already started', () => {
    const past: SlotSnapshot = {
      ...openSlot,
      startsAt: '2029-12-15T08:00:00.000Z'
    };
    expect(codeOf(() => planBooking(request, past, undefined))).toBe(
      'SLOT_UNAVAILABLE'
    );
  });

  it('rejects a slot beyond the three-month Taipei booking horizon', () => {
    expect(
      codeOf(() =>
        planBooking(
          { ...request, requestedAt: '2026-07-21T09:00:00.000Z' },
          openSlot,
          undefined
        )
      )
    ).toBe('SLOT_UNAVAILABLE');
  });

  it('rejects an already reserved slot', () => {
    const taken = { ...openSlot, reservationId: 'appointment_000' };
    expect(codeOf(() => planBooking(request, taken, undefined))).toBe(
      'SLOT_UNAVAILABLE'
    );
  });

  it('rejects a slot belonging to the other booking grid', () => {
    const followUp: SlotSnapshot = { ...openSlot, kind: 'follow_up' };
    expect(codeOf(() => planBooking(request, followUp, undefined))).toBe(
      'BOOKING_KIND_MISMATCH'
    );
  });

  it('allows a second active booking and rejects a third', () => {
    const second = planBooking(request, openSlot, activeGuard);
    expect(second.patientBookingGuard).toEqual({
      activeAppointmentIds: ['appointment_existing', 'appointment_001'],
      updatedAt: request.requestedAt
    });
    expect(codeOf(() => planBooking(request, openSlot, twoActiveGuard))).toBe(
      'DUPLICATE_ACTIVE_BOOKING'
    );
  });

  it('does not add an appointment that is already in the guard', () => {
    expect(
      codeOf(() =>
        planBooking(request, openSlot, {
          activeAppointmentIds: ['appointment_001'],
          updatedAt: '2026-07-21T08:00:00.000Z'
        })
      )
    ).toBe('DUPLICATE_ACTIVE_BOOKING');
  });

  it('rejects malformed identifiers and timestamps', () => {
    expect(
      codeOf(() =>
        planBooking({ ...request, patientId: 'a b' }, openSlot, undefined)
      )
    ).toBe('INVALID_VALUE');
    expect(
      codeOf(() =>
        planBooking(
          { ...request, requestedAt: '2026-07-21T09:00:00+08:00' },
          openSlot,
          undefined
        )
      )
    ).toBe('INVALID_TIMESTAMP');
  });
});

describe('parseSlotSnapshot', () => {
  const id = 'slot_20300102_1200';
  const legacy = {
    kind: 'initial',
    startsAt: '2030-01-02T04:00:00.000Z',
    status: 'available'
  };

  it('reads the legacy shape without a schema version', () => {
    expect(parseSlotSnapshot(id, legacy)).toEqual({
      id,
      kind: 'initial',
      startsAt: '2030-01-02T04:00:00.000Z'
    });
  });

  it('reads schema version 1', () => {
    expect(parseSlotSnapshot(id, { ...legacy, schemaVersion: 1 })).toEqual({
      id,
      kind: 'initial',
      startsAt: '2030-01-02T04:00:00.000Z'
    });
  });

  it('treats a legacy null reservation as unoccupied', () => {
    expect(parseSlotSnapshot(id, { ...legacy, reservationId: null })).toEqual({
      id,
      kind: 'initial',
      startsAt: '2030-01-02T04:00:00.000Z'
    });
  });

  it('keeps an occupied reservation identifier', () => {
    expect(
      parseSlotSnapshot(id, { ...legacy, reservationId: 'appointment_001' })
    ).toEqual({
      id,
      kind: 'initial',
      startsAt: '2030-01-02T04:00:00.000Z',
      reservationId: 'appointment_001'
    });
  });

  it('rejects missing or unparsable startsAt', () => {
    expect(codeOf(() => parseSlotSnapshot(id, { kind: legacy.kind }))).toBe(
      'INVALID_VALUE'
    );
    expect(
      codeOf(() =>
        parseSlotSnapshot(id, {
          ...legacy,
          startsAt: '2030-02-31T04:00:00.000Z'
        })
      )
    ).toBe('INVALID_VALUE');
  });

  it('rejects a bad kind, an unknown schema version and non-objects', () => {
    expect(
      codeOf(() => parseSlotSnapshot(id, { ...legacy, kind: 'not_a_kind' }))
    ).toBe('INVALID_VALUE');
    expect(
      codeOf(() => parseSlotSnapshot(id, { ...legacy, schemaVersion: 2 }))
    ).toBe('INVALID_VALUE');
    expect(codeOf(() => parseSlotSnapshot(id, null))).toBe('INVALID_VALUE');
  });
});

describe('parsePatientBookingGuard', () => {
  it('reads the legacy single-id document', () => {
    expect(
      parsePatientBookingGuard({
        activeAppointmentId: 'appointment_legacy',
        status: 'confirmed',
        updatedAt: '2026-07-21T08:00:00.000Z'
      })
    ).toEqual({
      activeAppointmentIds: ['appointment_legacy'],
      updatedAt: '2026-07-21T08:00:00.000Z'
    });
  });

  it('reads the bounded-id document and prefers it over a leftover legacy field', () => {
    expect(
      parsePatientBookingGuard({
        activeAppointmentId: 'appointment_stale',
        activeAppointmentIds: ['appointment_a', 'appointment_b'],
        updatedAt: '2026-07-21T08:00:00.000Z'
      })
    ).toEqual({
      activeAppointmentIds: ['appointment_a', 'appointment_b'],
      updatedAt: '2026-07-21T08:00:00.000Z'
    });
  });

  it('rejects an unreadable or duplicate-id document', () => {
    expect(codeOf(() => parsePatientBookingGuard(undefined))).toBe(
      'INVALID_VALUE'
    );
    expect(
      codeOf(() =>
        parsePatientBookingGuard({
          activeAppointmentIds: ['appointment_a', 'appointment_a'],
          updatedAt: '2026-07-21T08:00:00.000Z'
        })
      )
    ).toBe('INVALID_VALUE');
  });
});
