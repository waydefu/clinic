import { describe, expect, it } from 'vitest';

import {
  parseAppointmentSnapshot,
  planDeletion,
  planReschedule,
  planRescheduleHistory,
  type AppointmentSnapshot
} from './appointment-transition.js';
import type {
  PatientBookingGuardSnapshot,
  SlotSnapshot
} from './booking-transaction.js';
import { planRetentionCalendarProjections } from './business-delivery-retention.js';
import {
  CALENDAR_RESCHEDULE_HISTORY_MAX,
  calendarEventIdForAppointment,
  calendarEventIdForRescheduled,
  fromCalendarEventId,
  isCalendarEventId
} from './calendar-event-id.js';
import { planCalendarInboundDetection } from './calendar-inbound-review.js';
import {
  buildClinicCalendarEventBody,
  buildClinicRescheduledEventBody,
  calendarTransparencyForStatus,
  FREE_PROJECTED_STATUSES,
  formatClinicCalendarSummary,
  isRescheduleHistoryEvent,
  resolveCalendarEventIdentity
} from './calendar-projection.js';
import { parseOutboxSnapshot } from './outbox.js';

const FIRST = '2030-01-02T04:00:00.000Z';
const SECOND = '2030-01-02T05:00:00.000Z';
const THIRD = '2030-01-02T06:00:00.000Z';
const BODY_BASE = {
  eventId: calendarEventIdForAppointment('appointment_alpha'),
  appointmentId: 'appointment_alpha',
  bookingKind: 'initial',
  startsAt: FIRST,
  endsAt: SECOND,
  colorId: '10',
  clinicName: '一森渼診所',
  clinicAddress: '合成地址',
  correlationId: 'corr_alpha'
} as const;

describe('free events kept for cancelled and no-show bookings', () => {
  it('writes the status word at the start of the title, with or without a patient title', () => {
    const summaries = (status: string, title?: string) =>
      buildClinicCalendarEventBody({
        ...BODY_BASE,
        appointmentStatus: status,
        ...(title === undefined ? {} : { title })
      }).summary;
    expect(summaries('cancelled', '止鼾初診/合成患者')).toBe(
      '取消｜止鼾初診/合成患者'
    );
    expect(summaries('no_show', '止鼾初診/合成患者')).toBe(
      '未到｜止鼾初診/合成患者'
    );
    expect(summaries('completed', '止鼾初診/合成患者')).toBe(
      '已到診｜止鼾初診/合成患者'
    );
    expect(summaries('arrived', '止鼾初診/合成患者')).toBe(
      '✅到診｜止鼾初診/合成患者'
    );
    expect(summaries('confirmed', '止鼾初診/合成患者')).toBe(
      '止鼾初診/合成患者'
    );
    // The minimal title has the status word too.
    expect(summaries('cancelled')).toBe('取消｜一森渼診所｜初診');
    expect(summaries('no_show')).toBe('未到｜一森渼診所｜初診');
    expect(summaries('completed')).toBe('已到診｜一森渼診所｜初診');
    expect(
      formatClinicCalendarSummary({
        clinicName: '一森渼診所',
        bookingKind: 'follow_up',
        appointmentStatus: 'cancelled'
      })
    ).toBe('取消｜一森渼診所｜回診');
  });

  it('always sends transparency: free for cancelled and no-show, busy otherwise', () => {
    expect(FREE_PROJECTED_STATUSES).toEqual(['cancelled', 'no_show']);
    for (const status of [
      'confirmed',
      'arrived',
      'completed',
      'cancellation_requested'
    ])
      expect(
        buildClinicCalendarEventBody({
          ...BODY_BASE,
          appointmentStatus: status
        }).transparency
      ).toBe('opaque');
    for (const status of FREE_PROJECTED_STATUSES)
      expect(
        buildClinicCalendarEventBody({
          ...BODY_BASE,
          appointmentStatus: status
        }).transparency
      ).toBe('transparent');
    expect(calendarTransparencyForStatus('cancelled')).toBe('transparent');
    expect(calendarTransparencyForStatus('confirmed')).toBe('opaque');
  });

  it('a correction back to confirmed drops the prefix and the free mark', () => {
    const cancelled = buildClinicCalendarEventBody({
      ...BODY_BASE,
      appointmentStatus: 'no_show',
      title: '止鼾初診/合成患者'
    });
    const corrected = buildClinicCalendarEventBody({
      ...BODY_BASE,
      appointmentStatus: 'confirmed',
      title: '止鼾初診/合成患者'
    });
    expect(cancelled.summary.startsWith('未到')).toBe(true);
    expect(corrected.summary).toBe('止鼾初診/合成患者');
    expect(corrected.transparency).toBe('opaque');
  });
});

describe('the free "改期" event', () => {
  it('has a fixed id from the booking id and the original start', () => {
    const id = calendarEventIdForRescheduled('appointment_alpha', FIRST);
    expect(isCalendarEventId(id)).toBe(true);
    expect(id).toBe(calendarEventIdForRescheduled('appointment_alpha', FIRST));
    expect(id).not.toBe(
      calendarEventIdForRescheduled('appointment_alpha', SECOND)
    );
    expect(id).not.toBe(
      calendarEventIdForRescheduled('appointment_beta', FIRST)
    );
    expect(id).not.toBe(calendarEventIdForAppointment('appointment_alpha'));
    expect(fromCalendarEventId(id)).toBe(
      `calendar_history_appointment_alpha_${FIRST}`
    );
  });

  it('is free, titled 改期 + the original title, and linked to no booking', () => {
    const body = buildClinicRescheduledEventBody({
      ...BODY_BASE,
      eventId: calendarEventIdForRescheduled('appointment_alpha', FIRST),
      title: '止鼾初診/合成患者'
    });
    expect(body.summary).toBe('改期｜止鼾初診/合成患者');
    expect(body.transparency).toBe('transparent');
    expect(body.extendedProperties.private).not.toHaveProperty(
      'beauessenceLinkId'
    );
    expect(body.extendedProperties.private).toMatchObject({
      beauessenceRole: 'history'
    });
    expect(
      buildClinicRescheduledEventBody({
        ...BODY_BASE,
        eventId: calendarEventIdForRescheduled('appointment_alpha', FIRST)
      }).summary
    ).toBe('改期｜一森渼診所｜初診');
  });

  it('is told apart by its id, or by its role marker when the id is new', () => {
    const id = calendarEventIdForRescheduled('appointment_alpha', FIRST);
    expect(resolveCalendarEventIdentity({ id })).toEqual({
      logicalKind: 'reschedule_history'
    });
    expect(isRescheduleHistoryEvent({ id })).toBe(true);
    // Markers stripped: the id still says so.
    expect(isRescheduleHistoryEvent({ id, extendedProperties: {} })).toBe(true);
    // A copy that got a new id keeps the role marker.
    expect(
      isRescheduleHistoryEvent({
        id: 'abcdefgh',
        extendedProperties: { private: { beauessenceRole: 'history' } }
      })
    ).toBe(true);
    expect(
      isRescheduleHistoryEvent({
        id: calendarEventIdForAppointment('appointment_alpha')
      })
    ).toBe(false);
  });
});

describe('the inbound planner and kept events', () => {
  const live = (status: string) => ({
    appointmentId: 'appointment_alpha',
    status,
    startsAt: FIRST
  });
  const moved = {
    selfProjectedEcho: false,
    appointmentId: 'appointment_alpha',
    logicalKind: 'appointment' as const,
    eventCancelled: false,
    proposedStartsAt: SECOND
  };

  it('offers nothing when staff move or delete the kept event of a cancelled or no-show booking', () => {
    for (const status of FREE_PROJECTED_STATUSES) {
      expect(
        planCalendarInboundDetection({
          ...moved,
          liveAppointment: live(status)
        })
      ).toEqual({ action: 'skip_echo' });
      expect(
        planCalendarInboundDetection({
          ...moved,
          eventCancelled: true,
          liveAppointment: live(status)
        })
      ).toEqual({ action: 'skip_echo' });
    }
    // The same edit of an open booking still opens a candidate.
    expect(
      planCalendarInboundDetection({
        ...moved,
        liveAppointment: live('confirmed')
      })
    ).toMatchObject({ action: 'candidate', changeType: 'reschedule' });
  });

  it('offers nothing for the 改期 event, moved, renamed or deleted', () => {
    for (const eventCancelled of [false, true])
      expect(
        planCalendarInboundDetection({
          selfProjectedEcho: false,
          logicalKind: 'reschedule_history',
          eventCancelled,
          proposedStartsAt: SECOND
        })
      ).toEqual({ action: 'skip_echo' });
  });
});

describe('which starts may have a 改期 event', () => {
  it('adds the original time of every move', () => {
    let list: readonly string[] = [];
    const starts = [FIRST, SECOND, THIRD, '2030-01-02T07:00:00.000Z'];
    for (let index = 0; index < 3; index += 1)
      list = planRescheduleHistory(list, starts[index], starts[index + 1]!);
    expect(list).toEqual([FIRST, SECOND, THIRD]);
  });

  it('never forgets a time, even one the booking moves back to', () => {
    // Its event may still be on the calendar: only a delivered job removes it.
    expect(planRescheduleHistory([FIRST], SECOND, FIRST)).toEqual([
      FIRST,
      SECOND
    ]);
    expect(planRescheduleHistory([FIRST, SECOND], FIRST, SECOND)).toEqual([
      FIRST,
      SECOND
    ]);
  });

  it('adds nothing for a move that keeps the time, or without an old time', () => {
    expect(planRescheduleHistory([], FIRST, FIRST)).toEqual([]);
    expect(planRescheduleHistory([], undefined, FIRST)).toEqual([]);
  });

  it('stops adding at the cap but keeps every earlier one findable', () => {
    const full = Array.from(
      { length: CALENDAR_RESCHEDULE_HISTORY_MAX },
      (_, index) =>
        `2031-01-${String(index + 1).padStart(2, '0')}T04:00:00.000Z`
    );
    expect(planRescheduleHistory(full, FIRST, SECOND)).toEqual(full);
  });
});

describe('plans carry the 改期 bookkeeping', () => {
  const appointment: AppointmentSnapshot = {
    id: 'appointment_alpha',
    slotId: 'slot_alpha',
    patientId: 'patient_alpha',
    bookingKind: 'initial',
    status: 'confirmed',
    startsAt: '2030-01-02T04:00:00.000Z'
  };
  const guard: PatientBookingGuardSnapshot = {
    activeAppointmentIds: [appointment.id],
    updatedAt: '2029-12-01T00:00:00.000Z'
  };
  const audit = {
    actorId: 'actor_alpha',
    actorRole: 'test_front_desk',
    correlationId: 'corr_alpha',
    source: 'api' as const,
    reasonCode: 'test_operator_action',
    policyVersion: null
  };
  const idempotency = {
    actorId: audit.actorId,
    scope: 'appointment:appointment_alpha:reschedule',
    requestHash: 'a'.repeat(64),
    recordId: 'b'.repeat(64)
  };
  const move = (startsAt: string, from: AppointmentSnapshot) => {
    const target: SlotSnapshot = {
      id: 'slot_target',
      kind: 'initial',
      startsAt
    };
    return planReschedule(
      {
        appointmentId: from.id,
        targetSlotId: target.id,
        audit,
        requestedAt: '2029-12-15T09:00:00.000Z',
        idempotency
      },
      from,
      target,
      guard
    );
  };

  it('a reschedule records the original time on the booking and on its job', () => {
    const plan = move('2030-01-02T04:30:00.000Z', appointment);
    expect(plan.calendarRescheduledFrom).toEqual([FIRST]);
    expect(plan.outboxJob.historyStartsAt).toEqual([FIRST]);
    // The job still names the same booking event.
    expect(plan.outboxJob.idempotencyKey).toBe(
      calendarEventIdForAppointment('appointment_alpha')
    );
  });

  it('moving back keeps both times on the booking and on the job', () => {
    const away = move('2030-01-02T04:30:00.000Z', appointment);
    const back = move(FIRST, {
      ...appointment,
      startsAt: '2030-01-02T04:30:00.000Z',
      calendarRescheduledFrom: away.calendarRescheduledFrom
    });
    const both = [FIRST, '2030-01-02T04:30:00.000Z'];
    expect(back.calendarRescheduledFrom).toEqual(both);
    expect(back.outboxJob.historyStartsAt).toEqual(both);
  });

  it('a deletion job carries the list because the record is gone by then', () => {
    const plan = planDeletion(
      {
        appointmentId: appointment.id,
        audit,
        requestedAt: '2029-12-15T09:00:00.000Z',
        idempotency: { ...idempotency, scope: 'appointment:delete' }
      },
      { ...appointment, calendarRescheduledFrom: [SECOND, THIRD] },
      guard
    );
    expect(plan.outboxJob.appointmentStatus).toBe('deleted');
    expect(plan.outboxJob.historyStartsAt).toEqual([SECOND, THIRD]);
  });

  it('reads the list off a stored appointment and drops unreadable entries', () => {
    const stored = {
      slotId: 'slot_alpha',
      patientId: 'patient_alpha',
      bookingKind: 'initial',
      status: 'confirmed',
      startsAt: FIRST
    };
    expect(
      parseAppointmentSnapshot('appointment_alpha', {
        ...stored,
        calendarRescheduledFrom: [SECOND, 'not a time', 3]
      }).calendarRescheduledFrom
    ).toEqual([SECOND]);
    expect(
      parseAppointmentSnapshot('appointment_alpha', stored)
        .calendarRescheduledFrom
    ).toBeUndefined();
  });

  it('retention delete and archive jobs carry the list; restore does not', () => {
    const appointments = [
      {
        id: 'appointment_alpha',
        status: 'confirmed',
        startsAt: THIRD,
        calendarRescheduledFrom: [FIRST, SECOND]
      }
    ];
    const plan = (operation: 'permanent_delete' | 'archive' | 'restore') =>
      planRetentionCalendarProjections({
        operation,
        requestId: 'request_alpha',
        at: '2029-12-15T09:00:00.000Z',
        ...(operation === 'archive'
          ? { archivedAt: '2029-12-15T09:00:00.000Z' }
          : {}),
        appointments,
        followUps: []
      })[0];
    expect(plan('permanent_delete')?.historyStartsAt).toEqual([FIRST, SECOND]);
    expect(plan('archive')?.historyStartsAt).toEqual([FIRST, SECOND]);
    expect(plan('restore')?.historyStartsAt).toBeUndefined();
  });

  it('a job keeps its 改期 fields through the outbox reader', () => {
    const job = parseOutboxSnapshot('job_alpha', {
      appointmentId: 'appointment_alpha',
      idempotencyKey: calendarEventIdForAppointment('appointment_alpha'),
      status: 'pending',
      attempts: 0,
      correlationId: 'corr_alpha',
      causationId: 'cause_alpha',
      historyStartsAt: [SECOND]
    });
    expect(job.historyStartsAt).toEqual([SECOND]);
    // A list longer than the writer's cap is still read: refusing the job
    // would leave the booking's own event behind as well.
    const long = Array.from(
      { length: CALENDAR_RESCHEDULE_HISTORY_MAX + 1 },
      (_, index) =>
        `2031-01-${String(index + 1).padStart(2, '0')}T04:00:00.000Z`
    );
    expect(
      parseOutboxSnapshot('job_alpha', {
        appointmentId: 'appointment_alpha',
        idempotencyKey: 'abcdefgh',
        status: 'pending',
        attempts: 0,
        correlationId: 'corr_alpha',
        causationId: 'cause_alpha',
        historyStartsAt: long
      }).historyStartsAt
    ).toEqual(long);
    expect(() =>
      parseOutboxSnapshot('job_alpha', {
        appointmentId: 'appointment_alpha',
        idempotencyKey: 'abcdefgh',
        status: 'pending',
        attempts: 0,
        correlationId: 'corr_alpha',
        causationId: 'cause_alpha',
        historyStartsAt: ['not a time']
      })
    ).toThrow();
  });
});
