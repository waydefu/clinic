import { describe, expect, it, vi } from 'vitest';
import type { ReviewCalendarCandidateResponse } from '@beauessence/contracts';
import { assertSlotWithinHorizonFor, DomainError } from '@beauessence/domain';

import {
  AuthorizationDeniedError,
  ConflictError,
  ServiceUnavailableError
} from '../platform/errors/api-error.js';
import {
  ClinicCalendarReviewApplicationService,
  type ClinicCalendarCandidateRecord,
  type ClinicCalendarCandidateStore,
  type ClinicCalendarReviewCommand,
  type ClinicCalendarReviewDecider,
  type ClinicCalendarReviewDecision
} from './clinic-calendar-review.application-service.js';
import type { AppointmentRecord } from '../appointments/appointment.repository-port.js';

const NOW = '2030-01-02T00:00:00.000Z';

const live: AppointmentRecord = {
  appointmentId: 'appointment_001',
  patientId: 'patient_001',
  slotId: 'slot_follow_up_0615',
  bookingKind: 'follow_up',
  status: 'confirmed',
  startsAt: '2030-01-02T06:15:00.000Z'
};

const pending: ClinicCalendarCandidateRecord = {
  candidateId: 'candidate_001',
  status: 'pending',
  kind: 'update_appointment',
  displayLabel: '回診改期',
  startsAt: '2030-01-02T06:45:00.000Z',
  endsAt: '2030-01-02T07:15:00.000Z',
  sourceVersion: 1,
  expectedVersion: 1,
  validationErrors: [],
  createdAt: NOW,
  before: {
    kind: 'appointment',
    displayLabel: '回診',
    startsAt: '2030-01-02T06:15:00.000Z',
    endsAt: '2030-01-02T06:45:00.000Z'
  },
  appointmentId: 'appointment_001',
  localRecordId: 'appointment_001'
};

/**
 * Stands in for the Firestore store. Like the real one it runs the decision
 * against one candidate/appointment/idempotency state, then applies the whole
 * decision or none of it, so the application service is tested for the order of
 * its checks and for what it asks the store to commit together.
 */
function harness(
  overrides: {
    readonly live?: AppointmentRecord | undefined;
    readonly candidate?: ClinicCalendarCandidateRecord;
    readonly assertBookingWritable?: (nowUtc: string) => void;
  } = {}
) {
  const appointment = 'live' in overrides ? overrides.live : live;
  let stored = { ...(overrides.candidate ?? pending) };
  const idempotency = new Map<
    string,
    {
      readonly fingerprint: string;
      readonly response: ReviewCalendarCandidateResponse;
    }
  >();
  const reschedule = vi.fn();
  const transition = vi.fn();
  const readAppointment = vi.fn().mockResolvedValue(appointment);
  const findSlot = vi.fn().mockResolvedValue({
    id: 'slot_follow_up_0645',
    kind: 'follow_up',
    startsAt: '2030-01-02T06:45:00.000Z'
  });
  const replay = vi.fn();
  const committed = vi.fn();

  const review = vi
    .fn()
    .mockImplementation(
      async (
        command: ClinicCalendarReviewCommand,
        decide: ClinicCalendarReviewDecider
      ): Promise<ReviewCalendarCandidateResponse | undefined> => {
        const key = `${command.actorId}:${command.idempotencyKey}`;
        const fingerprint = JSON.stringify({
          candidateId: command.candidateId,
          action: command.action,
          expectedVersion: command.expectedVersion
        });
        const decision: ClinicCalendarReviewDecision = await decide(stored, {
          readAppointment,
          findSlot,
          replay: () => {
            replay();
            const recorded = idempotency.get(key);
            if (recorded === undefined) return Promise.resolve(undefined);
            if (recorded.fingerprint !== fingerprint) throw new ConflictError();
            return Promise.resolve(recorded.response);
          }
        });
        if (decision.kind === 'defer') return undefined;
        if (decision.kind === 'replay') return decision.response;
        if (decision.change?.command === 'reschedule')
          reschedule(decision.change.request);
        if (decision.change?.command === 'cancel')
          transition(decision.change.request);
        committed(decision);
        stored = {
          ...stored,
          status: decision.status,
          expectedVersion: stored.expectedVersion + 1
        };
        const response: ReviewCalendarCandidateResponse = {
          candidate: {
            candidateId: stored.candidateId,
            kind: stored.kind,
            status: decision.status,
            displayLabel: stored.displayLabel,
            startsAt: stored.startsAt,
            endsAt: stored.endsAt,
            sourceVersion: stored.sourceVersion,
            expectedVersion: stored.expectedVersion,
            validationErrors: stored.validationErrors,
            createdAt: stored.createdAt,
            before: stored.before,
            ...(stored.appointmentId === undefined
              ? {}
              : { appointmentId: stored.appointmentId })
          },
          projection: null,
          ...(decision.refusalReason === undefined
            ? {}
            : { refusalReason: decision.refusalReason })
        };
        idempotency.set(key, { fingerprint, response });
        return response;
      }
    );
  const candidates: ClinicCalendarCandidateStore = { review };
  const service = new ClinicCalendarReviewApplicationService(
    candidates,
    () => NOW,
    overrides.assertBookingWritable ?? (() => undefined)
  );
  return {
    service,
    review,
    reschedule,
    transition,
    committed,
    readAppointment,
    findSlot,
    replay
  };
}

describe('ClinicCalendarReviewApplicationService', () => {
  it('approves a valid follow_up slot through domain reschedule and leaves reject off that path', async () => {
    const { service, reschedule, transition } = harness();
    const accepted = await service.tryReview({
      candidateId: 'candidate_001',
      action: 'accept',
      command: {
        idempotencyKey: 'calendar_candidate_0001',
        expectedVersion: 1
      },
      authentication: { actorId: 'manager_001', actorRole: 'manager' }
    });
    expect(accepted?.candidate.status).toBe('accepted');
    expect(reschedule).toHaveBeenCalledOnce();
    expect(reschedule).toHaveBeenCalledWith(
      expect.objectContaining({
        appointmentId: 'appointment_001',
        targetSlotId: 'slot_follow_up_0645',
        requestedAt: NOW
      })
    );
    expect(transition).not.toHaveBeenCalled();
  });

  // BOOKING-HORIZON-2026-12-17: adopting a Google time is a staff action, so
  // the reschedule it makes carries the verified staff role and is unlimited.
  it.each(['manager', 'front_desk', 'system_admin'] as const)(
    'adopts a time months ahead as %s without the customer horizon',
    async (role) => {
      const { service, reschedule } = harness();
      await service.tryReview({
        candidateId: 'candidate_001',
        action: 'accept',
        command: {
          idempotencyKey: 'calendar_candidate_0001',
          expectedVersion: 1
        },
        authentication: { actorId: 'staff_001', actorRole: role }
      });
      const request = reschedule.mock.calls[0]?.[0] as {
        audit: { actorRole: string };
        requestedAt: string;
      };
      expect(request.audit.actorRole).toBe(role);
      expect(() =>
        assertSlotWithinHorizonFor(
          '2030-09-02T06:45:00.000Z',
          request.requestedAt,
          request.audit.actorRole
        )
      ).not.toThrow();
    }
  );

  it('refuses a Calendar approval when the booking window is closed', async () => {
    const { service, reschedule, committed } = harness({
      assertBookingWritable: () => {
        throw new ServiceUnavailableError();
      }
    });
    await expect(
      service.tryReview({
        candidateId: 'candidate_001',
        action: 'accept',
        command: {
          idempotencyKey: 'closed_booking_gate_0001',
          expectedVersion: 1
        },
        authentication: { actorId: 'manager_001', actorRole: 'manager' }
      })
    ).rejects.toBeInstanceOf(ServiceUnavailableError);
    expect(reschedule).not.toHaveBeenCalled();
    expect(committed).not.toHaveBeenCalled();
  });

  it('commits the appointment change and the candidate decision as one store request', async () => {
    const { service, review, committed } = harness();
    await service.tryReview({
      candidateId: 'candidate_001',
      action: 'accept',
      command: {
        idempotencyKey: 'calendar_candidate_0012',
        expectedVersion: 1
      },
      authentication: { actorId: 'manager_001', actorRole: 'manager' }
    });
    // One request carries the whole decision; there is no second step a
    // concurrent review could slip between.
    expect(review).toHaveBeenCalledOnce();
    expect(committed).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'accepted',
        change: expect.objectContaining({ command: 'reschedule' })
      })
    );
  });

  it('approves a Calendar delete through the domain cancel transition', async () => {
    const { service, reschedule, transition } = harness({
      candidate: { ...pending, kind: 'cancel_appointment', startsAt: null }
    });
    const accepted = await service.tryReview({
      candidateId: 'candidate_001',
      action: 'accept',
      command: {
        idempotencyKey: 'calendar_candidate_0013',
        expectedVersion: 1
      },
      authentication: { actorId: 'manager_001', actorRole: 'manager' }
    });
    expect(accepted?.candidate.status).toBe('accepted');
    expect(transition).toHaveBeenCalledOnce();
    expect(transition).toHaveBeenCalledWith(
      expect.objectContaining({
        appointmentId: 'appointment_001',
        transition: 'cancel'
      })
    );
    expect(reschedule).not.toHaveBeenCalled();
  });

  it("plans an approved Calendar change as the clinic's own, so it opens a contact", async () => {
    const reschedule = harness();
    await reschedule.service.tryReview({
      candidateId: 'candidate_001',
      action: 'accept',
      command: {
        idempotencyKey: 'calendar_candidate_0014',
        expectedVersion: 1
      },
      authentication: { actorId: 'manager_001', actorRole: 'manager' }
    });
    const cancel = harness({
      candidate: { ...pending, kind: 'cancel_appointment', startsAt: null }
    });
    await cancel.service.tryReview({
      candidateId: 'candidate_001',
      action: 'accept',
      command: {
        idempotencyKey: 'calendar_candidate_0015',
        expectedVersion: 1
      },
      authentication: { actorId: 'manager_001', actorRole: 'manager' }
    });
    const guard = {
      appointmentId: 'appointment_001',
      patientBookingGuard: {
        activeAppointmentIds: ['appointment_001'],
        updatedAt: NOW
      }
    };
    const moved = reschedule.reschedule.mock.calls[0]?.[0];
    const cancelled = cancel.transition.mock.calls[0]?.[0];
    // No verified patient and no declared requester: the domain decides "clinic".
    for (const request of [moved, cancelled]) {
      expect(request).not.toHaveProperty('expectedPatientId');
      expect(request).not.toHaveProperty('changeRequestedBy');
    }
    const { planReschedule, planTransition } =
      await import('@beauessence/domain');
    const snapshot = {
      id: guard.appointmentId,
      slotId: 'slot_old',
      patientId: 'patient_001',
      bookingKind: 'follow_up' as const,
      status: 'confirmed' as const,
      startsAt: '2030-01-02T06:15:00.000Z'
    };
    expect(
      planTransition(
        { ...cancelled!, requestedAt: NOW },
        snapshot,
        guard.patientBookingGuard
      ).changeRequestedBy
    ).toBe('clinic');
    expect(
      planReschedule(
        { ...moved!, requestedAt: NOW },
        snapshot,
        {
          id: 'slot_new',
          kind: 'follow_up',
          startsAt: '2030-01-02T06:45:00.000Z'
        },
        guard.patientBookingGuard
      ).changeRequestedBy
    ).toBe('clinic');
  });

  it('lets front_desk approve and denies a patient', async () => {
    const allowed = harness();
    await expect(
      allowed.service.tryReview({
        candidateId: 'candidate_001',
        action: 'accept',
        command: {
          idempotencyKey: 'calendar_candidate_0002',
          expectedVersion: 1
        },
        authentication: { actorId: 'front_001', actorRole: 'front_desk' }
      })
    ).resolves.toMatchObject({ candidate: { status: 'accepted' } });

    const denied = harness();
    await expect(
      denied.service.tryReview({
        candidateId: 'candidate_001',
        action: 'accept',
        command: {
          idempotencyKey: 'calendar_candidate_0003',
          expectedVersion: 1
        },
        authentication: { actorId: 'patient_001', actorRole: 'patient' }
      })
    ).rejects.toBeInstanceOf(AuthorizationDeniedError);
    expect(denied.review).not.toHaveBeenCalled();
    expect(denied.reschedule).not.toHaveBeenCalled();
  });

  it('lets system_admin (the maintainer) review and resolve, and still denies a patient', async () => {
    const maintainer = {
      actorId: 'maintainer_001',
      actorRole: 'system_admin' as const
    };
    const reviewed = harness();
    await expect(
      reviewed.service.tryReview({
        candidateId: 'candidate_001',
        action: 'accept',
        command: {
          idempotencyKey: 'calendar_candidate_0004',
          expectedVersion: 1
        },
        authentication: maintainer
      })
    ).resolves.toMatchObject({ candidate: { status: 'accepted' } });

    const resolved = harness({ candidate: { ...pending, status: 'conflict' } });
    await expect(
      resolved.service.tryResolve({
        candidateId: 'candidate_001',
        resolution: 'system',
        command: {
          idempotencyKey: 'calendar_candidate_0005',
          expectedVersion: 1
        },
        authentication: maintainer
      })
    ).resolves.toMatchObject({ candidate: { status: 'rejected' } });

    const denied = harness({ candidate: { ...pending, status: 'conflict' } });
    await expect(
      denied.service.tryResolve({
        candidateId: 'candidate_001',
        resolution: 'system',
        command: {
          idempotencyKey: 'calendar_candidate_0006',
          expectedVersion: 1
        },
        authentication: { actorId: 'patient_001', actorRole: 'patient' }
      })
    ).rejects.toBeInstanceOf(AuthorizationDeniedError);
    expect(denied.review).not.toHaveBeenCalled();
  });

  it('rejects without mutating the appointment', async () => {
    const { service, reschedule, committed } = harness();
    const rejected = await service.tryReview({
      candidateId: 'candidate_001',
      action: 'reject',
      command: {
        idempotencyKey: 'calendar_candidate_0004',
        expectedVersion: 1
      },
      authentication: { actorId: 'manager_001', actorRole: 'manager' }
    });
    expect(rejected?.candidate.status).toBe('rejected');
    expect(reschedule).not.toHaveBeenCalled();
    expect(committed).toHaveBeenCalledWith(
      expect.objectContaining({ restoreCalendar: true, status: 'rejected' })
    );
  });

  it('does not overwrite when the DB moved before approval', async () => {
    const { service, reschedule } = harness({
      live: {
        ...live,
        startsAt: '2030-01-02T06:45:00.000Z',
        slotId: 'slot_follow_up_0645'
      }
    });
    const result = await service.tryReview({
      candidateId: 'candidate_001',
      action: 'accept',
      command: {
        idempotencyKey: 'calendar_candidate_0005',
        expectedVersion: 1
      },
      authentication: { actorId: 'manager_001', actorRole: 'manager' }
    });
    expect(result?.candidate.status).toBe('superseded');
    expect(reschedule).not.toHaveBeenCalled();
  });

  it('refuses follow_up moved to a :30 slot', async () => {
    const { service, reschedule, findSlot } = harness({
      candidate: {
        ...pending,
        startsAt: '2030-01-02T06:30:00.000Z',
        endsAt: '2030-01-02T07:00:00.000Z'
      }
    });
    findSlot.mockResolvedValue({
      id: 'slot_initial_0630',
      kind: 'initial',
      startsAt: '2030-01-02T06:30:00.000Z'
    });
    const result = await service.tryReview({
      candidateId: 'candidate_001',
      action: 'accept',
      command: {
        idempotencyKey: 'calendar_candidate_0006',
        expectedVersion: 1
      },
      authentication: { actorId: 'manager_001', actorRole: 'manager' }
    });
    expect(result?.candidate.status).toBe('conflict');
    expect(reschedule).not.toHaveBeenCalled();
  });

  it('ignores candidates that are not clinic appointments', async () => {
    const { service, replay } = harness({
      candidate: { ...pending, appointmentId: null, localRecordId: undefined }
    });
    await expect(
      service.tryReview({
        candidateId: 'candidate_001',
        action: 'accept',
        command: {
          idempotencyKey: 'calendar_candidate_0007',
          expectedVersion: 1
        },
        authentication: { actorId: 'manager_001', actorRole: 'manager' }
      })
    ).resolves.toBeUndefined();
    expect(replay).not.toHaveBeenCalled();
  });

  it.each(['accept', 'reject'] as const)(
    'closes the card of a clinic booking that was deleted since: %s, and once more',
    async (action) => {
      const { service, committed, reschedule, transition } = harness({
        live: undefined,
        candidate: { ...pending, appointmentStatusAtDetection: 'confirmed' }
      });
      const press = () =>
        service.tryReview({
          candidateId: 'candidate_001',
          action,
          command: {
            idempotencyKey: 'calendar_candidate_0021',
            expectedVersion: 1
          },
          authentication: { actorId: 'manager_001', actorRole: 'manager' }
        });
      const first = await press();
      expect(first).toMatchObject({ candidate: { status: 'superseded' } });
      expect(first).not.toHaveProperty('refusalReason');
      await expect(press()).resolves.toEqual(first);
      expect(committed).toHaveBeenCalledTimes(1);
      expect(committed.mock.calls[0]?.[0]).toMatchObject({
        restoreCalendar: false
      });
      expect(reschedule).not.toHaveBeenCalled();
      expect(transition).not.toHaveBeenCalled();
    }
  );

  it('defers a replayed review of a non-clinic appointment so the CAL-PILOT idempotency record answers it', async () => {
    const { service, committed, replay } = harness({
      live: undefined,
      candidate: {
        ...pending,
        status: 'rejected',
        expectedVersion: 2,
        appointmentId: undefined,
        localRecordId: 'c1_synthetic_appointment_001'
      }
    });
    await expect(
      service.tryReview({
        candidateId: 'candidate_001',
        action: 'reject',
        command: {
          idempotencyKey: 'calendar_candidate_0011',
          expectedVersion: 1
        },
        authentication: { actorId: 'manager_001', actorRole: 'manager' }
      })
    ).resolves.toBeUndefined();
    expect(committed).not.toHaveBeenCalled();
    expect(replay).not.toHaveBeenCalled();
  });

  it('fails closed on a stale expectedVersion', async () => {
    const { service, committed } = harness();
    await expect(
      service.tryReview({
        candidateId: 'candidate_001',
        action: 'accept',
        command: {
          idempotencyKey: 'calendar_candidate_0008',
          expectedVersion: 9
        },
        authentication: { actorId: 'manager_001', actorRole: 'manager' }
      })
    ).rejects.toBeInstanceOf(ConflictError);
    expect(committed).not.toHaveBeenCalled();
  });

  it('rejects unmatched Calendar events without creating an appointment', async () => {
    const { service, reschedule, committed } = harness({
      candidate: {
        ...pending,
        kind: 'unmatched',
        status: 'unmatched',
        appointmentId: null,
        localRecordId: undefined,
        startsAt: null,
        endsAt: null,
        before: null
      }
    });
    const rejected = await service.tryReview({
      candidateId: 'candidate_001',
      action: 'reject',
      command: {
        idempotencyKey: 'calendar_candidate_0009',
        expectedVersion: 1
      },
      authentication: { actorId: 'manager_001', actorRole: 'manager' }
    });
    expect(rejected?.candidate.status).toBe('rejected');
    expect(reschedule).not.toHaveBeenCalled();
    expect(committed).toHaveBeenCalledWith(
      expect.objectContaining({ restoreCalendar: false, status: 'rejected' })
    );

    const denied = harness({
      candidate: {
        ...pending,
        kind: 'unmatched',
        status: 'unmatched',
        appointmentId: null,
        localRecordId: undefined
      }
    });
    const accepted = await denied.service.tryReview({
      candidateId: 'candidate_001',
      action: 'accept',
      command: {
        idempotencyKey: 'calendar_candidate_0010',
        expectedVersion: 1
      },
      authentication: { actorId: 'manager_001', actorRole: 'manager' }
    });
    expect(accepted?.candidate.status).toBe('conflict');
    expect(denied.reschedule).not.toHaveBeenCalled();
  });

  const unreadable = () =>
    Promise.reject(
      new DomainError('INVALID_VALUE', 'The appointment is unreadable.')
    );
  const reject = {
    candidateId: 'candidate_001',
    action: 'reject' as const,
    command: {
      idempotencyKey: 'calendar_candidate_0011',
      expectedVersion: 1
    },
    authentication: { actorId: 'manager_001', actorRole: 'manager' as const }
  };

  it('closes an unmatched card while its booking still cannot be read', async () => {
    const { service, committed, readAppointment } = harness({
      candidate: { ...pending, kind: 'unmatched', status: 'unmatched' }
    });
    readAppointment.mockImplementation(unreadable);
    const rejected = await service.tryReview(reject);
    expect(rejected?.candidate.status).toBe('rejected');
    expect(committed).toHaveBeenCalledWith(
      expect.objectContaining({ restoreCalendar: false, status: 'rejected' })
    );
  });

  it('does not take a failed read for an unreadable booking', async () => {
    const { service, committed, readAppointment } = harness({
      candidate: { ...pending, kind: 'unmatched', status: 'unmatched' }
    });
    const timeout = new Error('Synthetic deadline.');
    readAppointment.mockRejectedValue(timeout);
    await expect(service.tryReview(reject)).rejects.toBe(timeout);
    expect(committed).not.toHaveBeenCalled();
  });

  it('still refuses to judge a time change on a booking it cannot read', async () => {
    const { service, committed, readAppointment } = harness();
    readAppointment.mockImplementation(unreadable);
    await expect(service.tryReview(reject)).rejects.toBeInstanceOf(DomainError);
    expect(committed).not.toHaveBeenCalled();
  });
});

describe('ClinicCalendarReviewApplicationService idempotent retries', () => {
  const approve = (idempotencyKey: string, expectedVersion = 1) => ({
    candidateId: 'candidate_001',
    action: 'accept' as const,
    command: { idempotencyKey, expectedVersion },
    authentication: { actorId: 'manager_001', actorRole: 'manager' as const }
  });

  it('answers a retry of a decided request with the first result, before any version or state check', async () => {
    const { service, reschedule, committed } = harness();
    const first = await service.tryReview(approve('calendar_candidate_0020'));
    // The candidate is now at version 2 and the appointment has moved, so both
    // the version and the state checks would refuse this retry.
    const retry = await service.tryReview(approve('calendar_candidate_0020'));

    expect(first?.candidate).toMatchObject({
      status: 'accepted',
      expectedVersion: 2
    });
    expect(retry).toEqual(first);
    expect(reschedule).toHaveBeenCalledOnce();
    expect(committed).toHaveBeenCalledOnce();
  });

  it.each(['accepted', 'rejected', 'superseded'] as const)(
    'cannot change a %s candidate even with a fresh key and current version',
    async (status) => {
      const { service, committed, reschedule } = harness({
        candidate: { ...pending, status, expectedVersion: 2 }
      });
      for (const action of ['accept', 'reject'] as const) {
        await expect(
          service.tryReview({
            ...approve('calendar_candidate_terminal_' + action, 2),
            action
          })
        ).rejects.toBeInstanceOf(ConflictError);
      }
      expect(committed).not.toHaveBeenCalled();
      expect(reschedule).not.toHaveBeenCalled();
    }
  );

  it('replays a rejection and an unmatched rejection the same way', async () => {
    const rejecting = harness();
    const firstReject = await rejecting.service.tryReview({
      ...approve('calendar_candidate_0021'),
      action: 'reject'
    });
    await expect(
      rejecting.service.tryReview({
        ...approve('calendar_candidate_0021'),
        action: 'reject'
      })
    ).resolves.toEqual(firstReject);
    expect(rejecting.committed).toHaveBeenCalledOnce();

    const unmatched = harness({
      candidate: {
        ...pending,
        kind: 'unmatched',
        status: 'unmatched',
        appointmentId: null,
        localRecordId: undefined,
        startsAt: null,
        endsAt: null,
        before: null
      }
    });
    const firstUnmatched = await unmatched.service.tryReview({
      ...approve('calendar_candidate_0022'),
      action: 'reject'
    });
    await expect(
      unmatched.service.tryReview({
        ...approve('calendar_candidate_0022'),
        action: 'reject'
      })
    ).resolves.toEqual(firstUnmatched);
    expect(unmatched.committed).toHaveBeenCalledOnce();
  });

  it('refuses the same key reused for different content', async () => {
    const { service, committed } = harness();
    await service.tryReview(approve('calendar_candidate_0023'));

    await expect(
      service.tryReview({
        ...approve('calendar_candidate_0023'),
        action: 'reject'
      })
    ).rejects.toBeInstanceOf(ConflictError);
    await expect(
      service.tryReview(approve('calendar_candidate_0023', 2))
    ).rejects.toBeInstanceOf(ConflictError);
    await expect(
      service.tryReview({
        ...approve('calendar_candidate_0023'),
        candidateId: 'candidate_002'
      })
    ).rejects.toBeInstanceOf(ConflictError);
    expect(committed).toHaveBeenCalledOnce();
  });

  it('still refuses a new key against a version that is genuinely stale', async () => {
    const { service, committed } = harness();
    await service.tryReview(approve('calendar_candidate_0024'));

    await expect(
      service.tryReview(approve('calendar_candidate_0025'))
    ).rejects.toBeInstanceOf(ConflictError);
    // Another actor holding the same key string is not a retry either.
    await expect(
      service.tryReview({
        ...approve('calendar_candidate_0024'),
        authentication: { actorId: 'front_001', actorRole: 'front_desk' }
      })
    ).rejects.toBeInstanceOf(ConflictError);
    expect(committed).toHaveBeenCalledOnce();
  });
});

describe('ClinicCalendarReviewApplicationService appointment status drift', () => {
  const approve = (idempotencyKey: string) => ({
    candidateId: 'candidate_001',
    action: 'accept' as const,
    command: { idempotencyKey, expectedVersion: 1 },
    authentication: { actorId: 'manager_001', actorRole: 'manager' as const }
  });
  const recorded: ClinicCalendarCandidateRecord = {
    ...pending,
    appointmentStatusAtDetection: 'confirmed'
  };
  const cancelCandidate: ClinicCalendarCandidateRecord = {
    ...recorded,
    kind: 'cancel_appointment',
    startsAt: null
  };

  it.each(['cancelled', 'arrived', 'completed', 'no_show'] as const)(
    'supersedes a reschedule candidate when the appointment became %s after detection',
    async (status) => {
      const { service, reschedule, transition, committed } = harness({
        live: { ...live, status },
        candidate: recorded
      });
      const result = await service.tryReview(
        approve('calendar_candidate_0040')
      );
      expect(result?.candidate.status).toBe('superseded');
      expect(reschedule).not.toHaveBeenCalled();
      expect(transition).not.toHaveBeenCalled();
      expect(committed).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'superseded' })
      );
      expect(committed).not.toHaveBeenCalledWith(
        expect.objectContaining({ change: expect.anything() })
      );
    }
  );

  it('supersedes a Calendar delete candidate when the appointment was already cancelled', async () => {
    const { service, reschedule, transition } = harness({
      live: { ...live, status: 'cancelled' },
      candidate: cancelCandidate
    });
    const result = await service.tryReview(approve('calendar_candidate_0041'));
    expect(result?.candidate.status).toBe('superseded');
    expect(transition).not.toHaveBeenCalled();
    expect(reschedule).not.toHaveBeenCalled();
  });

  it('still approves when the appointment is in the status the candidate recorded', async () => {
    const { service, reschedule } = harness({ candidate: recorded });
    const result = await service.tryReview(approve('calendar_candidate_0042'));
    expect(result?.candidate.status).toBe('accepted');
    expect(reschedule).toHaveBeenCalledOnce();
  });

  it('compares against the recorded status, not the live one, for any recorded value', async () => {
    const { service, reschedule } = harness({
      live: { ...live, status: 'arrived' },
      candidate: { ...recorded, appointmentStatusAtDetection: 'confirmed' }
    });
    const result = await service.tryReview(approve('calendar_candidate_0043'));
    expect(result?.candidate.status).toBe('superseded');
    expect(reschedule).not.toHaveBeenCalled();
  });

  // calendar-api-2, calendar-api-3: nothing changed in the clinic, so the card
  // stays and "keep the clinic's time" puts the Google event back.
  it.each(['arrived', 'completed'] as const)(
    'keeps the card of an already %s visit open, and keeping the clinic time restores Google',
    async (status) => {
      const { service, reschedule, committed } = harness({
        live: { ...live, status },
        candidate: { ...recorded, appointmentStatusAtDetection: status }
      });
      const refused = await service.tryReview(
        approve('calendar_candidate_0047')
      );
      expect(refused?.candidate.status).toBe('conflict');
      expect(refused?.refusalReason).toBeUndefined();
      expect(reschedule).not.toHaveBeenCalled();

      const kept = await service.tryResolve({
        candidateId: 'candidate_001',
        resolution: 'system',
        command: {
          idempotencyKey: 'calendar_candidate_0048',
          expectedVersion: 2
        },
        authentication: { actorId: 'manager_001', actorRole: 'manager' }
      });
      expect(kept?.candidate.status).toBe('rejected');
      expect(committed).toHaveBeenLastCalledWith(
        expect.objectContaining({ restoreCalendar: true, status: 'rejected' })
      );
    }
  );

  it('keeps the card open when the event no longer has a time', async () => {
    const { service, reschedule, findSlot } = harness({
      candidate: { ...recorded, startsAt: null, endsAt: null }
    });
    const result = await service.tryReview(approve('calendar_candidate_0049'));
    expect(result?.candidate.status).toBe('conflict');
    expect(findSlot).not.toHaveBeenCalled();
    expect(reschedule).not.toHaveBeenCalled();
  });

  describe('a candidate that recorded no status (written before the field existed)', () => {
    it.each(['cancelled', 'completed', 'no_show'] as const)(
      'fails closed when the appointment is %s',
      async (status) => {
        const { service, reschedule, transition } = harness({
          live: { ...live, status },
          candidate: pending
        });
        const result = await service.tryReview(
          approve('calendar_candidate_0044')
        );
        expect(result?.candidate.status).toBe('superseded');
        expect(reschedule).not.toHaveBeenCalled();
        expect(transition).not.toHaveBeenCalled();
      }
    );

    it.each(['confirmed', 'cancellation_requested'] as const)(
      'may still be approved while the appointment is %s, the statuses reschedule accepts',
      async (status) => {
        const { service, reschedule } = harness({
          live: { ...live, status },
          candidate: pending
        });
        const result = await service.tryReview(
          approve('calendar_candidate_0045')
        );
        expect(result?.candidate.status).toBe('accepted');
        expect(reschedule).toHaveBeenCalledOnce();
      }
    );

    it('treats an unreadable recorded status like a missing one', async () => {
      const { service, reschedule } = harness({
        live: { ...live, status: 'cancelled' },
        candidate: { ...pending, appointmentStatusAtDetection: 'not_a_status' }
      });
      const result = await service.tryReview(
        approve('calendar_candidate_0046')
      );
      expect(result?.candidate.status).toBe('superseded');
      expect(reschedule).not.toHaveBeenCalled();
    });
  });
});

describe('ClinicCalendarReviewApplicationService appointment start drift', () => {
  const approve = (idempotencyKey: string) => ({
    candidateId: 'candidate_001',
    action: 'accept' as const,
    command: { idempotencyKey, expectedVersion: 1 },
    authentication: { actorId: 'manager_001', actorRole: 'manager' as const }
  });
  // The appointment moved in the app after the candidate was created.
  const movedInApp: AppointmentRecord = {
    ...live,
    startsAt: '2030-01-02T07:00:00.000Z',
    slotId: 'slot_follow_up_0700'
  };
  // A candidate created from an event the worker had never seen before: there
  // is no earlier Calendar entry to compare with, so the only baseline for the
  // appointment's start is the one recorded when the change was detected.
  const firstSeen: ClinicCalendarCandidateRecord = {
    ...pending,
    before: null,
    appointmentStartsAtAtDetection: live.startsAt ?? ''
  };

  it('supersedes a first-seen reschedule candidate when the appointment was moved after detection', async () => {
    const { service, reschedule, transition, committed } = harness({
      live: movedInApp,
      candidate: firstSeen
    });
    const result = await service.tryReview(approve('calendar_candidate_0050'));
    expect(result?.candidate.status).toBe('superseded');
    expect(reschedule).not.toHaveBeenCalled();
    expect(transition).not.toHaveBeenCalled();
    expect(committed).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'superseded' })
    );
    expect(committed).not.toHaveBeenCalledWith(
      expect.objectContaining({ change: expect.anything() })
    );
  });

  it('supersedes a first-seen Calendar delete candidate when the appointment was moved after detection', async () => {
    const { service, reschedule, transition } = harness({
      live: movedInApp,
      candidate: { ...firstSeen, kind: 'cancel_appointment', startsAt: null }
    });
    const result = await service.tryReview(approve('calendar_candidate_0051'));
    expect(result?.candidate.status).toBe('superseded');
    expect(transition).not.toHaveBeenCalled();
    expect(reschedule).not.toHaveBeenCalled();
  });

  it('still approves a first-seen candidate whose appointment kept the recorded start', async () => {
    const { service, reschedule } = harness({ candidate: firstSeen });
    const result = await service.tryReview(approve('calendar_candidate_0052'));
    expect(result?.candidate.status).toBe('accepted');
    expect(reschedule).toHaveBeenCalledOnce();
  });

  it('uses the actual Firestore baseline rather than a previous external edit', async () => {
    const accepted = harness({
      candidate: {
        ...pending,
        before: { ...pending.before!, startsAt: '2030-01-02T05:00:00.000Z' },
        appointmentStartsAtAtDetection: live.startsAt
      }
    });
    await expect(
      accepted.service.tryReview(approve('calendar_candidate_0053'))
    ).resolves.toMatchObject({ candidate: { status: 'accepted' } });
    expect(accepted.reschedule).toHaveBeenCalledOnce();

    // The previous external edit is not the current SoT snapshot.
    const superseded = harness({
      candidate: {
        ...pending,
        appointmentStartsAtAtDetection: '2030-01-02T05:00:00.000Z'
      }
    });
    await expect(
      superseded.service.tryReview(approve('calendar_candidate_0054'))
    ).resolves.toMatchObject({ candidate: { status: 'superseded' } });
    expect(superseded.reschedule).not.toHaveBeenCalled();

    // Legacy candidates without a recorded start still compare their earlier
    // Calendar entry, exactly as before.
    const legacy = harness({ live: movedInApp, candidate: pending });
    await expect(
      legacy.service.tryReview(approve('calendar_candidate_legacy_baseline'))
    ).resolves.toMatchObject({ candidate: { status: 'superseded' } });
    expect(legacy.reschedule).not.toHaveBeenCalled();
  });

  describe('a first-seen candidate that recorded no start (written before the field existed)', () => {
    const legacyFirstSeen: ClinicCalendarCandidateRecord = {
      ...pending,
      before: null
    };

    // Not failed closed here: with nothing recorded there is no baseline to
    // compare, so the candidate is judged as it was before the start was
    // recorded. The status check still applies to it.
    it('is judged as before, because it has no baseline to show a change', async () => {
      const { service, reschedule } = harness({
        live: movedInApp,
        candidate: legacyFirstSeen
      });
      const result = await service.tryReview(
        approve('calendar_candidate_0055')
      );
      expect(result?.candidate.status).toBe('accepted');
      expect(reschedule).toHaveBeenCalledOnce();
    });

    it('treats an unreadable recorded start like a missing one', async () => {
      const { service, reschedule } = harness({
        live: movedInApp,
        candidate: {
          ...legacyFirstSeen,
          appointmentStartsAtAtDetection: 42 as unknown as string
        }
      });
      const result = await service.tryReview(
        approve('calendar_candidate_0056')
      );
      expect(result?.candidate.status).toBe('accepted');
      expect(reschedule).toHaveBeenCalledOnce();
    });
  });
});

describe('ClinicCalendarReviewApplicationService resolve (api-calendar-1)', () => {
  const conflicted: ClinicCalendarCandidateRecord = {
    ...pending,
    status: 'conflict'
  };
  const resolve = (resolution: 'system' | 'google') => ({
    candidateId: 'candidate_001',
    resolution,
    command: { idempotencyKey: 'calendar_candidate_0090', expectedVersion: 1 },
    authentication: { actorId: 'manager_001', actorRole: 'manager' as const }
  });

  it('keeps the system time of a clinic conflict by rejecting with a Calendar restore', async () => {
    const { service, review, reschedule, committed } = harness({
      candidate: conflicted
    });
    const result = await service.tryResolve(resolve('system'));
    expect(result?.candidate.status).toBe('rejected');
    expect(reschedule).not.toHaveBeenCalled();
    expect(committed).toHaveBeenCalledWith(
      expect.objectContaining({ restoreCalendar: true, status: 'rejected' })
    );
    expect(review.mock.calls[0]?.[0]).toMatchObject({
      action: 'resolve_system'
    });
  });

  it.each([
    ['google', conflicted],
    ['system', pending],
    ['system', { ...pending, status: 'unmatched', kind: 'unmatched' }],
    ['system', { ...conflicted, localRecordId: undefined }],
    [
      'system',
      {
        ...pending,
        kind: 'unmatched',
        status: 'conflict',
        appointmentId: null,
        localRecordId: undefined
      }
    ]
  ] as const)(
    'refuses resolve %s on a clinic candidate it cannot restore and commits nothing',
    async (resolution, candidate) => {
      const { service, committed } = harness({ candidate });
      await expect(
        service.tryResolve(resolve(resolution))
      ).rejects.toBeInstanceOf(ConflictError);
      expect(committed).not.toHaveBeenCalled();
    }
  );

  it('leaves a candidate that is not a clinic appointment to CAL-PILOT', async () => {
    const { service, committed } = harness({
      candidate: {
        ...conflicted,
        kind: 'conflict',
        appointmentId: null,
        localRecordId: undefined
      }
    });
    await expect(
      service.tryResolve(resolve('system'))
    ).resolves.toBeUndefined();
    expect(committed).not.toHaveBeenCalled();
  });
});

describe('ClinicCalendarReviewApplicationService refusalReason (F-W12-35-b)', () => {
  const approve = (idempotencyKey: string) => ({
    candidateId: 'candidate_001',
    action: 'accept' as const,
    command: { idempotencyKey, expectedVersion: 1 },
    authentication: { actorId: 'manager_001', actorRole: 'manager' as const }
  });

  it('says wrong_minute when the Google start is off the booking-kind grid', async () => {
    const { service } = harness({
      candidate: { ...pending, startsAt: '2030-01-02T06:30:00.000Z' }
    });
    const result = await service.tryReview(approve('calendar_candidate_0200'));
    expect(result?.candidate.status).toBe('conflict');
    expect(result?.refusalReason).toBe('wrong_minute');
  });

  it('says slot_closed when the minute is fine but no open slot exists', async () => {
    const { service, findSlot } = harness();
    findSlot.mockResolvedValue(undefined);
    const result = await service.tryReview(approve('calendar_candidate_0201'));
    expect(result?.candidate.status).toBe('conflict');
    expect(result?.refusalReason).toBe('slot_closed');
  });

  it('says slot_occupied when another booking holds the slot', async () => {
    const { service, findSlot } = harness();
    findSlot.mockResolvedValue({
      id: 'slot_follow_up_0645',
      kind: 'follow_up',
      startsAt: '2030-01-02T06:45:00.000Z',
      reservationId: 'appointment_other'
    });
    const result = await service.tryReview(approve('calendar_candidate_0202'));
    expect(result?.candidate.status).toBe('conflict');
    expect(result?.refusalReason).toBe('slot_occupied');
  });

  it('says appointment_changed when the appointment moved after detection', async () => {
    const { service } = harness({
      live: {
        ...live,
        startsAt: '2030-01-02T06:45:00.000Z',
        slotId: 'slot_follow_up_0645'
      }
    });
    const result = await service.tryReview(approve('calendar_candidate_0203'));
    expect(result?.candidate.status).toBe('superseded');
    expect(result?.refusalReason).toBe('appointment_changed');
  });

  it('gives no reason for a successful approval, and replays the same reason', async () => {
    const ok = harness();
    const accepted = await ok.service.tryReview(
      approve('calendar_candidate_0204')
    );
    expect(accepted?.refusalReason).toBeUndefined();
    const { service } = harness({
      candidate: { ...pending, startsAt: '2030-01-02T06:30:00.000Z' }
    });
    const first = await service.tryReview(approve('calendar_candidate_0205'));
    const again = await service.tryReview(approve('calendar_candidate_0205'));
    expect(again?.refusalReason).toBe(first?.refusalReason);
  });
});
