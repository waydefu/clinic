import { describe, expect, it } from 'vitest';

import { planReschedule } from './appointment-transition.js';
import {
  assertCanReviewCalendarCandidate,
  canReviewCalendarCandidate,
  planCalendarCandidateReview,
  planCalendarInboundDetection,
  type ClinicAppointmentLiveSnapshot,
  type ClinicCalendarCandidateSnapshot
} from './calendar-inbound-review.js';
import { OPERATIONAL_ROLES, SYSTEM_ROLES, type Role } from './roles.js';

const APPOINTMENT: ClinicAppointmentLiveSnapshot = {
  appointmentId: 'appointment_001',
  bookingKind: 'follow_up',
  status: 'confirmed',
  startsAt: '2030-01-02T06:15:00.000Z',
  slotId: 'slot_follow_up_0615',
  version: 3
};

const PENDING: ClinicCalendarCandidateSnapshot = {
  candidateId: 'candidate_001',
  status: 'pending',
  changeType: 'reschedule',
  appointmentId: 'appointment_001',
  expectedStartsAt: '2030-01-02T06:15:00.000Z',
  expectedStatus: 'confirmed',
  proposedStartsAt: '2030-01-02T06:45:00.000Z',
  changedFields: ['startsAt', 'endsAt'],
  expectedVersion: 1
};

describe('calendar inbound review RBAC', () => {
  // MAINTAINER-ROLE-2026-12-15: the maintainer reviews alongside staff.
  it('allows only manager, front_desk and system_admin', () => {
    const reviewers: readonly Role[] = [
      'manager',
      'front_desk',
      'system_admin'
    ];
    for (const role of reviewers) {
      expect(canReviewCalendarCandidate(role)).toBe(true);
    }
    for (const role of [...OPERATIONAL_ROLES, ...SYSTEM_ROLES]) {
      if (reviewers.includes(role)) continue;
      expect(canReviewCalendarCandidate(role)).toBe(false);
    }
    expect(() => assertCanReviewCalendarCandidate('patient')).toThrow(
      /not authorized/
    );
  });
});

describe('calendar inbound detection', () => {
  it('does not open a review candidate for a self-projected echo', () => {
    expect(
      planCalendarInboundDetection({
        selfProjectedEcho: true,
        appointmentId: 'appointment_001',
        logicalKind: 'appointment',
        eventCancelled: false,
        liveAppointment: APPOINTMENT,
        proposedStartsAt: APPOINTMENT.startsAt
      })
    ).toEqual({ action: 'skip_echo' });
  });

  // r1-calendar-6: an all-day event has `start.date` and no `start.dateTime`,
  // so the worker reads no time from it.
  it.each(['confirmed', 'arrived', 'completed'] as const)(
    'opens a candidate without a time when a %s booking is turned into an all-day event',
    (status) => {
      expect(
        planCalendarInboundDetection({
          selfProjectedEcho: false,
          appointmentId: 'appointment_001',
          logicalKind: 'appointment',
          eventCancelled: false,
          liveAppointment: { ...APPOINTMENT, status }
        })
      ).toEqual({
        action: 'candidate',
        status: 'pending',
        changeType: 'reschedule',
        appointmentId: 'appointment_001',
        changedFields: ['startsAt', 'endsAt']
      });
    }
  );

  it('opens nothing for an all-day event of a cancelled or no-show booking', () => {
    for (const status of ['cancelled', 'no_show'] as const)
      expect(
        planCalendarInboundDetection({
          selfProjectedEcho: false,
          appointmentId: 'appointment_001',
          logicalKind: 'appointment',
          eventCancelled: false,
          liveAppointment: { ...APPOINTMENT, status }
        })
      ).toEqual({ action: 'skip_echo' });
  });

  it('keeps unmatched Calendar events out of automatic appointment creation', () => {
    expect(
      planCalendarInboundDetection({
        selfProjectedEcho: false,
        eventCancelled: false,
        proposedStartsAt: '2030-01-02T06:00:00.000Z'
      })
    ).toEqual({
      action: 'candidate',
      status: 'unmatched',
      changeType: 'unmatched',
      changedFields: []
    });
  });

  it('turns a manual Calendar delete into a pending candidate without implying DB deletion', () => {
    expect(
      planCalendarInboundDetection({
        selfProjectedEcho: false,
        appointmentId: 'appointment_001',
        logicalKind: 'appointment',
        eventCancelled: true,
        liveAppointment: APPOINTMENT
      })
    ).toMatchObject({
      action: 'candidate',
      status: 'pending',
      changeType: 'delete',
      appointmentId: 'appointment_001'
    });
  });

  // worker-calendar-sync-1-1 / F-1201-04: a deleted event can keep the
  // projected markers of a still-open booking; a delete is never an echo then.
  it('opens a delete candidate for a deleted event even when its markers still match the open booking', () => {
    expect(
      planCalendarInboundDetection({
        selfProjectedEcho: true,
        appointmentId: 'appointment_001',
        logicalKind: 'appointment',
        eventCancelled: true,
        liveAppointment: APPOINTMENT
      })
    ).toMatchObject({
      action: 'candidate',
      status: 'pending',
      changeType: 'delete',
      appointmentId: 'appointment_001'
    });
  });

  // worker-calendar-sync-1-2 / domain-calendar-auth-1: the clinic's own
  // cancel, no-show and appointment removal delete the event.
  it.each(['cancelled', 'no_show'] as const)(
    'treats the delete of a %s appointment as the clinic projection, not a candidate',
    (status) => {
      for (const selfProjectedEcho of [false, true])
        expect(
          planCalendarInboundDetection({
            selfProjectedEcho,
            appointmentId: 'appointment_001',
            logicalKind: 'appointment',
            eventCancelled: true,
            liveAppointment: { ...APPOINTMENT, status }
          })
        ).toEqual({ action: 'skip_echo' });
    }
  );

  it('treats the delete of an appointment that no longer exists as the clinic projection', () => {
    expect(
      planCalendarInboundDetection({
        selfProjectedEcho: false,
        appointmentId: 'appointment_001',
        logicalKind: 'appointment',
        eventCancelled: true
      })
    ).toEqual({ action: 'skip_echo' });
  });

  // F-W12-03 / PHASE1-AUDIT-GOVERNANCE-2026-12-07: a finished visit losing its
  // event is recorded on the mirror only; it never becomes a cancel candidate.
  it('opens no delete candidate when a completed visit loses its event', () => {
    for (const selfProjectedEcho of [false, true])
      expect(
        planCalendarInboundDetection({
          selfProjectedEcho,
          appointmentId: 'appointment_001',
          logicalKind: 'appointment',
          eventCancelled: true,
          liveAppointment: { ...APPOINTMENT, status: 'completed' }
        })
      ).toEqual({ action: 'skip_echo' });
  });

  it.each(['confirmed', 'arrived', 'cancellation_requested'] as const)(
    'still opens a delete candidate when a %s booking loses its event',
    (status) => {
      expect(
        planCalendarInboundDetection({
          selfProjectedEcho: false,
          appointmentId: 'appointment_001',
          logicalKind: 'appointment',
          eventCancelled: true,
          liveAppointment: { ...APPOINTMENT, status }
        })
      ).toMatchObject({ action: 'candidate', changeType: 'delete' });
    }
  );

  // The clinic takes the events of an archived patient away itself. One that
  // somebody moved is a question all the same: refusing it removes the event.
  it.each(['confirmed', 'arrived', 'cancellation_requested'] as const)(
    'asks about a moved event of the %s booking of an archived patient, and about no deleted one',
    (status) => {
      const detect = (event: {
        readonly eventCancelled: boolean;
        readonly proposedStartsAt?: string;
      }) =>
        planCalendarInboundDetection({
          selfProjectedEcho: false,
          appointmentId: 'appointment_001',
          logicalKind: 'appointment',
          liveAppointment: { ...APPOINTMENT, status, isArchived: true },
          ...event
        });
      expect(detect({ eventCancelled: true })).toEqual({ action: 'skip_echo' });
      expect(
        detect({
          eventCancelled: false,
          proposedStartsAt: '2030-01-02T09:00:00.000Z'
        })
      ).toMatchObject({ action: 'candidate', changeType: 'reschedule' });
    }
  );

  // domain-calendar-auth-2: reminders have no reviewable action, and the
  // worker deletes them itself when the follow-up is booked or dropped.
  it('does not open a candidate for a self-projected or deleted follow-up reminder', () => {
    for (const [selfProjectedEcho, eventCancelled] of [
      [true, false],
      [false, true]
    ] as const)
      expect(
        planCalendarInboundDetection({
          selfProjectedEcho,
          logicalKind: 'follow_up_reminder',
          eventCancelled
        })
      ).toEqual({ action: 'skip_echo' });
  });
});

describe('calendar candidate approve and reject', () => {
  it('lets manager, front_desk and system_admin approve a valid published follow_up slot through domain reschedule', () => {
    const plan = planCalendarCandidateReview({
      role: 'manager',
      action: 'accept',
      candidate: PENDING,
      liveAppointment: APPOINTMENT,
      targetSlot: {
        id: 'slot_follow_up_0645',
        kind: 'follow_up',
        startsAt: '2030-01-02T06:45:00.000Z'
      }
    });
    expect(plan).toMatchObject({
      outcome: 'apply',
      command: 'reschedule',
      targetSlotId: 'slot_follow_up_0645',
      mutateAppointment: true,
      nextStatus: 'accepted'
    });
    for (const role of ['front_desk', 'system_admin'] as const) {
      expect(
        planCalendarCandidateReview({
          role,
          action: 'accept',
          candidate: PENDING,
          liveAppointment: APPOINTMENT,
          targetSlot: {
            id: 'slot_follow_up_0645',
            kind: 'follow_up',
            startsAt: '2030-01-02T06:45:00.000Z'
          }
        }).outcome
      ).toBe('apply');
    }
  });

  it('denies a patient approve and leaves the appointment untouched', () => {
    expect(
      planCalendarCandidateReview({
        role: 'patient',
        action: 'accept',
        candidate: PENDING,
        liveAppointment: APPOINTMENT
      })
    ).toEqual({ outcome: 'denied', reason: 'role' });
  });

  it.each(['cancelled', 'no_show'] as const)(
    'keeps nothing of a booking that is %s by now',
    (status) => {
      expect(
        planCalendarCandidateReview({
          role: 'manager',
          action: 'reject',
          candidate: PENDING,
          liveAppointment: { ...APPOINTMENT, status }
        })
      ).toMatchObject({
        outcome: 'conflict',
        nextStatus: 'superseded',
        mutateAppointment: false
      });
    }
  );

  it.each(['arrived', 'completed'] as const)(
    'still puts the event of a booking that is %s back',
    (status) => {
      expect(
        planCalendarCandidateReview({
          role: 'manager',
          action: 'reject',
          candidate: PENDING,
          liveAppointment: { ...APPOINTMENT, status }
        })
      ).toMatchObject({ nextStatus: 'rejected', restoreCalendar: true });
    }
  );

  it('still settles a card without a booking when the one it names has ended', () => {
    expect(
      planCalendarCandidateReview({
        role: 'manager',
        action: 'reject',
        candidate: { ...PENDING, status: 'unmatched', changeType: 'unmatched' },
        liveAppointment: { ...APPOINTMENT, status: 'cancelled' }
      })
    ).toMatchObject({ nextStatus: 'rejected', restoreCalendar: false });
  });

  it('rejects without mutating the appointment and asks to restore Calendar', () => {
    expect(
      planCalendarCandidateReview({
        role: 'manager',
        action: 'reject',
        candidate: PENDING,
        liveAppointment: APPOINTMENT
      })
    ).toMatchObject({
      outcome: 'noop',
      nextStatus: 'rejected',
      restoreCalendar: true,
      mutateAppointment: false
    });
  });

  it('leaves Calendar alone when an unmatched card is dismissed', () => {
    expect(
      planCalendarCandidateReview({
        role: 'manager',
        action: 'reject',
        candidate: {
          ...PENDING,
          status: 'unmatched',
          changeType: 'unmatched'
        },
        liveAppointment: APPOINTMENT
      })
    ).toMatchObject({
      outcome: 'noop',
      nextStatus: 'rejected',
      restoreCalendar: false
    });
  });

  it('detects a stale candidate when the workbench moved the slot first', () => {
    expect(
      planCalendarCandidateReview({
        role: 'manager',
        action: 'accept',
        candidate: PENDING,
        liveAppointment: {
          ...APPOINTMENT,
          startsAt: '2030-01-02T06:45:00.000Z',
          slotId: 'slot_follow_up_0645'
        },
        targetSlot: {
          id: 'slot_follow_up_0745',
          kind: 'follow_up',
          startsAt: '2030-01-02T07:45:00.000Z'
        }
      })
    ).toMatchObject({
      outcome: 'conflict',
      nextStatus: 'superseded',
      reason: 'stale',
      mutateAppointment: false
    });
  });

  it('refuses follow_up moved onto a :30 initial grid point', () => {
    expect(
      planCalendarCandidateReview({
        role: 'manager',
        action: 'accept',
        candidate: {
          ...PENDING,
          proposedStartsAt: '2030-01-02T06:30:00.000Z'
        },
        liveAppointment: APPOINTMENT,
        targetSlot: {
          id: 'slot_initial_0630',
          kind: 'initial',
          startsAt: '2030-01-02T06:30:00.000Z'
        }
      })
    ).toMatchObject({
      outcome: 'conflict',
      reason: 'off_grid',
      mutateAppointment: false
    });
  });

  it('does not invent an appointment from an unmatched Calendar event', () => {
    expect(
      planCalendarCandidateReview({
        role: 'manager',
        action: 'accept',
        candidate: {
          candidateId: 'candidate_unmatched',
          status: 'unmatched',
          changeType: 'unmatched',
          changedFields: [],
          expectedVersion: 0
        }
      })
    ).toMatchObject({
      outcome: 'conflict',
      reason: 'unmatched',
      mutateAppointment: false
    });
  });
});

describe('calendar candidate review and the appointment status since detection', () => {
  const TARGET = {
    id: 'slot_follow_up_0645',
    kind: 'follow_up' as const,
    startsAt: '2030-01-02T06:45:00.000Z'
  };
  const plan = (
    liveStatus: ClinicAppointmentLiveSnapshot['status'],
    candidate: ClinicCalendarCandidateSnapshot
  ) =>
    planCalendarCandidateReview({
      role: 'manager',
      action: 'accept',
      candidate,
      liveAppointment: { ...APPOINTMENT, status: liveStatus },
      targetSlot: TARGET
    });
  const withoutRecordedStatus = (
    candidate: ClinicCalendarCandidateSnapshot
  ): ClinicCalendarCandidateSnapshot => {
    const { expectedStatus: _recorded, ...rest } = candidate;
    return rest;
  };
  const DELETE: ClinicCalendarCandidateSnapshot = {
    ...PENDING,
    changeType: 'delete',
    changedFields: []
  };

  it.each(['arrived', 'cancelled', 'completed', 'no_show'] as const)(
    'supersedes a candidate that saw a confirmed appointment once it is %s',
    (status) => {
      for (const candidate of [PENDING, DELETE])
        expect(plan(status, candidate)).toMatchObject({
          outcome: 'conflict',
          nextStatus: 'superseded',
          reason: 'stale',
          mutateAppointment: false
        });
    }
  );

  it('still applies a candidate whose appointment kept the recorded status', () => {
    expect(plan('confirmed', PENDING)).toMatchObject({
      outcome: 'apply',
      command: 'reschedule'
    });
    expect(plan('confirmed', DELETE)).toMatchObject({
      outcome: 'apply',
      command: 'cancel'
    });
  });

  it('compares with the recorded status even when the live one is open', () => {
    expect(
      plan('arrived', { ...PENDING, expectedStatus: 'confirmed' }).outcome
    ).toBe('conflict');
    expect(
      plan('arrived', { ...DELETE, expectedStatus: 'arrived' }).outcome
    ).toBe('apply');
  });

  describe('a candidate that recorded no status', () => {
    it.each(['cancelled', 'completed', 'no_show'] as const)(
      'fails closed when the appointment is %s',
      (status) => {
        for (const candidate of [PENDING, DELETE])
          expect(plan(status, withoutRecordedStatus(candidate))).toMatchObject({
            outcome: 'conflict',
            nextStatus: 'superseded',
            reason: 'stale',
            mutateAppointment: false
          });
      }
    );

    it.each(['confirmed', 'arrived', 'cancellation_requested'] as const)(
      'stays approvable as a cancel while the appointment is %s',
      (status) => {
        expect(plan(status, withoutRecordedStatus(DELETE)).outcome).toBe(
          'apply'
        );
      }
    );

    it('stays approvable as a move only while the booking can be rescheduled', () => {
      const move = withoutRecordedStatus(PENDING);
      expect(plan('confirmed', move).outcome).toBe('apply');
      expect(plan('cancellation_requested', move).outcome).toBe('apply');
      expect(plan('arrived', move)).toMatchObject({
        outcome: 'conflict',
        nextStatus: 'conflict',
        reason: 'status_not_changeable'
      });
    });
  });

  // domain-calendar-auth-1: a recorded terminal status equals itself, so the
  // equality check alone would plan cancel/reschedule on a finished booking.
  it.each(['cancelled', 'completed', 'no_show'] as const)(
    'never applies a candidate that recorded the %s status it still has, and keeps the card open',
    (status) => {
      for (const candidate of [PENDING, DELETE])
        expect(
          plan(status, { ...candidate, expectedStatus: status })
        ).toMatchObject({
          outcome: 'conflict',
          nextStatus: 'conflict',
          reason: 'status_not_changeable',
          mutateAppointment: false
        });
    }
  );

  // calendar-api-3: the plan and the command behind it must agree, or pressing
  // "adopt" fails with a conflict no retry can solve.
  it.each([
    'confirmed',
    'arrived',
    'cancellation_requested',
    'cancelled',
    'completed',
    'no_show'
  ] as const)(
    'applies a move of a %s booking only when planReschedule accepts it',
    (status) => {
      const reschedule = () =>
        planReschedule(
          {
            appointmentId: 'appointment_001',
            targetSlotId: TARGET.id,
            requestedAt: '2030-01-01T00:00:00.000Z',
            audit: {
              actorId: 'manager_001',
              actorRole: 'manager',
              correlationId: 'corr_review_001',
              source: 'api',
              reasonCode: null,
              policyVersion: null
            },
            idempotency: {
              actorId: 'manager_001',
              scope: 'appointment:appointment_001:reschedule',
              requestHash: 'a'.repeat(64),
              recordId: 'b'.repeat(64)
            }
          },
          {
            id: 'appointment_001',
            patientId: 'patient_001',
            slotId: APPOINTMENT.slotId,
            bookingKind: 'follow_up',
            status,
            startsAt: APPOINTMENT.startsAt
          },
          TARGET,
          {
            activeAppointmentIds: ['appointment_001'],
            updatedAt: '2030-01-01T00:00:00.000Z'
          }
        );
      if (
        plan(status, { ...PENDING, expectedStatus: status }).outcome === 'apply'
      )
        expect(reschedule).not.toThrow();
      else expect(reschedule).toThrow();
    }
  );

  it('does not let the status check change a rejection while the booking stands', () => {
    expect(
      planCalendarCandidateReview({
        role: 'manager',
        action: 'reject',
        candidate: PENDING,
        liveAppointment: { ...APPOINTMENT, status: 'arrived' }
      })
    ).toMatchObject({ outcome: 'noop', nextStatus: 'rejected' });
  });
});

describe('calendar review ignores the event length (F-W12-35-a)', () => {
  const START = '2030-01-02T09:00:00.000Z';
  const plansFor = (minutes: number) => {
    // The worker passes only range.startsAt; the end never reaches the rules.
    const endsAt = new Date(Date.parse(START) + minutes * 60_000).toISOString();
    const detection = planCalendarInboundDetection({
      selfProjectedEcho: false,
      appointmentId: 'appointment_001',
      logicalKind: 'appointment',
      eventCancelled: false,
      liveAppointment: APPOINTMENT,
      proposedStartsAt: START
    });
    const review = planCalendarCandidateReview({
      role: 'manager',
      action: 'accept',
      candidate: {
        ...PENDING,
        proposedStartsAt: START,
        changedFields: ['startsAt', 'endsAt']
      },
      liveAppointment: APPOINTMENT,
      targetSlot: { id: 'slot_x', kind: 'follow_up', startsAt: START }
    });
    return { endsAt, detection, review };
  };

  it('gives the same outcome for 30, 60 and 90 minute events', () => {
    const [a, b, c] = [30, 60, 90].map(plansFor);
    expect(b?.detection).toEqual(a?.detection);
    expect(c?.detection).toEqual(a?.detection);
    expect(b?.review).toEqual(a?.review);
    expect(c?.review).toEqual(a?.review);
  });
});
