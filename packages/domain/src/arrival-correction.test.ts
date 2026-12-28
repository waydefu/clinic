import { describe, expect, it } from 'vitest';

import type { AppointmentSnapshot } from './appointment-transition.js';
import {
  isArrivalCorrectionDue,
  planArrivalCorrection
} from './arrival-correction.js';
import {
  planAppointmentContact,
  reopenContactAfterArrival,
  type ContactRecord
} from './contact-list.js';
import { DomainError } from './errors.js';

// 12:00 Taipei on 2030-01-02.
const STARTS_AT = '2030-01-02T04:00:00.000Z';
const SAME_DAY = '2030-01-02T10:00:00.000Z';
const arrived: AppointmentSnapshot = {
  id: 'appointment_a',
  slotId: 'slot_a',
  patientId: 'patient_a',
  bookingKind: 'initial',
  status: 'arrived',
  startsAt: STARTS_AT
};

const plan = (
  patch: {
    appointment?: AppointmentSnapshot | undefined;
    requestedAt?: string;
    reasonCode?: string | null;
  } = {}
) =>
  planArrivalCorrection(
    {
      appointmentId: arrived.id,
      requestedAt: patch.requestedAt ?? SAME_DAY,
      audit: {
        actorId: 'actor_manager',
        actorRole: 'manager',
        correlationId: 'corr_arrival',
        source: 'api',
        reasonCode:
          patch.reasonCode === undefined
            ? 'arrival_wrong_patient'
            : patch.reasonCode,
        policyVersion: null
      },
      idempotency: {
        actorId: 'actor_manager',
        scope: `appointment:${arrived.id}:correct-arrival`,
        requestHash: 'a'.repeat(64),
        recordId: 'b'.repeat(64)
      }
    },
    'appointment' in patch ? patch.appointment : arrived
  );

const codeOf = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    return error instanceof DomainError ? error.code : 'NOT_A_DOMAIN_ERROR';
  }
  return 'NO_ERROR';
};

describe('isArrivalCorrectionDue', () => {
  const at = (iso: string) => Date.parse(iso);
  it('is true only on the appointment Taipei day', () => {
    expect(isArrivalCorrectionDue(STARTS_AT, at(SAME_DAY))).toBe(true);
    // 00:00 Taipei on the day, and 23:59 Taipei on the day.
    expect(
      isArrivalCorrectionDue(STARTS_AT, at('2030-01-01T16:00:00.000Z'))
    ).toBe(true);
    expect(
      isArrivalCorrectionDue(STARTS_AT, at('2030-01-02T15:59:59.999Z'))
    ).toBe(true);
    // The day before (Taipei 23:59) and the next day (Taipei 00:00).
    expect(
      isArrivalCorrectionDue(STARTS_AT, at('2030-01-01T15:59:59.999Z'))
    ).toBe(false);
    expect(
      isArrivalCorrectionDue(STARTS_AT, at('2030-01-02T16:00:00.000Z'))
    ).toBe(false);
  });

  it('fails closed on a missing start or a bad clock', () => {
    expect(isArrivalCorrectionDue(undefined, at(SAME_DAY))).toBe(false);
    expect(isArrivalCorrectionDue('not a time', at(SAME_DAY))).toBe(false);
    expect(isArrivalCorrectionDue(STARTS_AT, Number.NaN)).toBe(false);
    expect(isArrivalCorrectionDue(STARTS_AT, 8.64e15 + 1)).toBe(false);
  });
});

describe('planArrivalCorrection', () => {
  it('takes an arrival back to confirmed and records it without personal data', () => {
    const planned = plan();
    expect(planned.nextStatus).toBe('confirmed');
    expect(planned.auditEvent).toMatchObject({
      action: 'appointment_arrival_corrected',
      reasonCode: 'arrival_wrong_patient',
      before: { status: 'arrived', slotId: 'slot_a' },
      after: { status: 'confirmed', slotId: 'slot_a' }
    });
    expect(planned.outboxJob.appointmentStatus).toBe('confirmed');
    // Not the label of a booking's first job: the event is already there.
    expect(planned.outboxJob.id).toContain('_arrival_corrected_');
    expect(JSON.stringify(planned.auditEvent)).not.toContain('patient_a');
  });

  it('accepts both closed reasons', () => {
    for (const reasonCode of [
      'arrival_wrong_patient',
      'arrival_not_yet_here'
    ]) {
      expect(plan({ reasonCode }).auditEvent.reasonCode).toBe(reasonCode);
    }
  });

  it.each([
    ['confirmed', 'confirmed' as const],
    ['completed', 'completed' as const],
    ['no_show', 'no_show' as const],
    ['cancelled', 'cancelled' as const],
    ['cancellation_requested', 'cancellation_requested' as const]
  ])('rejects a %s appointment', (_name, status) => {
    expect(codeOf(() => plan({ appointment: { ...arrived, status } }))).toBe(
      'TRANSITION_NOT_ALLOWED'
    );
  });

  it.each([
    ['the day before', '2030-01-01T15:59:59.000Z'],
    ['the next day', '2030-01-02T16:00:00.000Z']
  ])('rejects %s', (_name, requestedAt) => {
    expect(codeOf(() => plan({ requestedAt }))).toBe('TRANSITION_NOT_ALLOWED');
  });

  it('rejects a missing appointment, a missing start and a bad reason', () => {
    expect(codeOf(() => plan({ appointment: undefined }))).toBe(
      'APPOINTMENT_NOT_FOUND'
    );
    expect(
      codeOf(() => plan({ appointment: { ...arrived, startsAt: undefined } }))
    ).toBe('TRANSITION_NOT_ALLOWED');
    for (const reasonCode of [null, 'other', 'oops I pressed it']) {
      expect(codeOf(() => plan({ reasonCode }))).toBe('INVALID_VALUE');
    }
  });
});

describe('reopenContactAfterArrival', () => {
  const MOVED_AT = '2029-12-20T09:00:00.000Z';
  const KNOWN = '2030-01-09T04:00:00.000Z';
  const ARRIVED_AT = '2030-01-02T03:50:00.000Z';
  const open = planAppointmentContact({
    existing: undefined,
    change: 'reschedule',
    requestedBy: 'clinic',
    now: MOVED_AT,
    previousStartsAt: KNOWN,
    startsAt: STARTS_AT
  })!;
  const closed = planAppointmentContact({
    existing: open,
    change: 'visit',
    requestedBy: 'clinic',
    now: ARRIVED_AT
  })!;
  const reopen = (
    patch: {
      existing?: ContactRecord;
      arrivedAt?: string;
      now?: string;
    } = {}
  ) =>
    reopenContactAfterArrival({
      existing: closed,
      arrivedAt: ARRIVED_AT,
      startsAt: STARTS_AT,
      now: SAME_DAY,
      ...patch
    });

  it('gives back the open contact the arrival closed', () => {
    expect(reopen()).toEqual({ ...open, revision: 3 });
  });

  it('gives back one that was kept for a promised call after the visit', () => {
    const existing = { ...closed, nextCallOn: '2030-01-20' };
    expect(reopen({ existing })?.openUntil).toBe('2030-01-20T16:00:00.000Z');
  });

  it.each([
    ['closed at another time', { arrivedAt: SAME_DAY }],
    ['still open', { existing: open }],
    [
      'closed by a call result at that instant',
      {
        existing: {
          ...closed,
          lastOutcome: 'reached' as const,
          lastOutcomeAt: ARRIVED_AT
        }
      }
    ],
    // Both times are behind: it would have ended by itself.
    ['past its end', { now: KNOWN }]
  ])('leaves a record %s alone', (_name, patch) => {
    expect(reopen(patch)).toBeUndefined();
  });
});
