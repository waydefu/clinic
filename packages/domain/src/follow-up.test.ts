import { describe, expect, it } from 'vitest';

import type { AuditContext } from './audit.js';
import { fromCalendarEventId, isCalendarEventId } from './calendar-event-id.js';
import { DomainError } from './errors.js';
import type { IdempotencyContext } from './idempotency.js';
import {
  followUpSourceRefusal,
  mayBecomeFollowUpSource,
  planFollowUpDecision,
  resolveEffectiveFollowUpState,
  followUpActivePointerId,
  taipeiInstant,
  type FollowUpSourceSnapshot
} from './follow-up.js';
import { TAIPEI_TIME_ZONE, type Schedule } from './schedule.js';

const NOW = '2026-07-24T09:00:00.000Z';

const schedule: Schedule = {
  timeZone: TAIPEI_TIME_ZONE,
  weeklyAvailability: [
    {
      weekday: 3,
      intervals: [{ startLocalTime: '12:00', endLocalTime: '20:30' }]
    }
  ],
  dateExceptions: [],
  blockedTimes: { initial: ['13:00'], follow_up: ['13:15'] }
};

const appointment: FollowUpSourceSnapshot = {
  id: 'appointment_001',
  patientId: 'patient_001',
  status: 'completed'
};

const audit: AuditContext = {
  actorId: 'actor_admin_001',
  actorRole: 'test_admin',
  correlationId: 'corr_follow_up_001',
  source: 'api',
  reasonCode: null,
  policyVersion: null
};

const idempotency = {
  actorId: audit.actorId,
  scope: 'appointment:appointment_001:follow-up',
  requestHash: 'a'.repeat(64),
  recordId: 'b'.repeat(64)
};

const codeOf = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    return error instanceof DomainError ? error.code : 'NOT_A_DOMAIN_ERROR';
  }
  return 'NO_ERROR';
};

const decide = (
  request: {
    decision: 'required' | 'not_required';
    dueDate?: string;
    dueTime?: string;
  },
  source: FollowUpSourceSnapshot | undefined = appointment,
  existing?: { decision: 'required' | 'not_required'; dueAt: string | null },
  requestIdempotency: IdempotencyContext = idempotency
) =>
  planFollowUpDecision(
    {
      appointmentId: appointment.id,
      ...request,
      audit,
      requestedAt: NOW,
      idempotency: requestIdempotency
    },
    source,
    schedule,
    existing
  );

describe('planFollowUpDecision', () => {
  it('accepts required without a target even when no schedule is published', () => {
    const plan = planFollowUpDecision(
      {
        appointmentId: appointment.id,
        decision: 'required',
        audit,
        requestedAt: NOW,
        idempotency
      },
      appointment,
      undefined
    );

    expect(plan.dueAt).toBeNull();
    expect(plan.outboxJob).not.toHaveProperty('startsAt');
    expect(plan.outboxJob.appointmentStatus).toBe('follow_up_required');
  });

  it('accepts required without a target and does not invent a reminder instant', () => {
    const plan = decide({ decision: 'required' });

    expect(plan.dueAt).toBeNull();
    expect(plan.decision).toBe('required');
    expect(plan.patientId).toBe('patient_001');
    expect(plan.outboxJob).toMatchObject({
      appointmentStatus: 'follow_up_required',
      followUpSourceId: appointment.id,
      status: 'pending'
    });
    expect(plan.outboxJob).not.toHaveProperty('startsAt');
    expect(plan.auditEvent.after).toEqual({
      followUpStatus: 'required',
      dueAt: null
    });
  });

  it('resolves the Taipei target onto a UTC instant and plans the reminder', () => {
    // 2030-01-02 是週三；12:15 是當天第一個回診格。
    const plan = decide({
      decision: 'required',
      dueDate: '2030-01-02',
      dueTime: '12:15'
    });

    expect(plan.dueAt).toBe('2030-01-02T04:15:00.000Z');
    expect(plan.patientId).toBe('patient_001');
    expect(plan.outboxJob).toMatchObject({
      appointmentStatus: 'follow_up_required',
      followUpSourceId: appointment.id,
      startsAt: '2030-01-02T04:15:00.000Z',
      status: 'pending',
      attempts: 0
    });
  });

  // 回診提醒是與原就診分開的日曆事件，因此必須是另一把鑰匙——否則提醒會覆蓋
  // 掉就診本身的事件。
  it('keys the reminder to its own calendar event', () => {
    const key = decide({
      decision: 'required',
      dueDate: '2030-01-02',
      dueTime: '12:15'
    }).outboxJob.idempotencyKey;

    expect(isCalendarEventId(key)).toBe(true);
    expect(fromCalendarEventId(key)).toBe('calendar_followup_appointment_001');
  });

  // 改成「不需要」時，只刪掉本機紀錄不會讓日曆那一側的事件消失。
  it('cancels the reminder through the same key when it is no longer required', () => {
    const plan = decide({ decision: 'not_required' }, appointment, {
      decision: 'required',
      dueAt: '2030-01-02T04:15:00.000Z'
    });

    expect(plan.dueAt).toBeNull();
    expect(plan.outboxJob.appointmentStatus).toBe('follow_up_not_required');
    expect(plan.outboxJob.startsAt).toBeUndefined();
    expect(fromCalendarEventId(plan.outboxJob.idempotencyKey)).toBe(
      'calendar_followup_appointment_001'
    );
    expect(plan.auditEvent).toMatchObject({
      action: 'follow_up_decided',
      resourceType: 'appointment',
      before: { followUpStatus: 'required', dueAt: '2030-01-02T04:15:00.000Z' },
      after: { followUpStatus: 'not_required', dueAt: null }
    });
  });

  it('uses command-unique audit and outbox IDs while retaining one calendar event', () => {
    const first = decide({
      decision: 'required',
      dueDate: '2030-01-02',
      dueTime: '12:15'
    });
    const secondIdempotency = {
      ...idempotency,
      requestHash: 'c'.repeat(64),
      recordId: 'd'.repeat(64)
    };
    const second = decide(
      {
        decision: 'required',
        dueDate: '2030-01-02',
        dueTime: '12:45'
      },
      appointment,
      { decision: first.decision, dueAt: first.dueAt },
      secondIdempotency
    );

    expect(second.auditEvent.eventId).not.toBe(first.auditEvent.eventId);
    expect(second.outboxJob.id).not.toBe(first.outboxJob.id);
    expect(second.outboxJob.idempotencyKey).toBe(
      first.outboxJob.idempotencyKey
    );
    expect(
      decide(
        {
          decision: 'required',
          dueDate: '2030-01-02',
          dueTime: '12:45'
        },
        appointment,
        { decision: first.decision, dueAt: first.dueAt },
        secondIdempotency
      ).auditEvent.eventId
    ).toBe(second.auditEvent.eventId);
  });

  // 決定回診是「這次看完之後」的判斷；還沒到診就先決定等於在結果出來前寫結論。
  it('refuses a decision on a visit that has not completed', () => {
    for (const status of [
      'confirmed',
      'cancellation_requested',
      'cancelled',
      'no_show'
    ])
      expect(
        codeOf(() =>
          decide(
            { decision: 'required', dueDate: '2030-01-02', dueTime: '12:15' },
            { ...appointment, status }
          )
        )
      ).toBe('FOLLOW_UP_NOT_DECIDABLE');
    // 直接呼叫：`decide` 的預設參數會把顯式的 undefined 換成既有的預約。
    expect(
      codeOf(() =>
        planFollowUpDecision(
          {
            appointmentId: 'appointment_404',
            decision: 'not_required',
            audit,
            requestedAt: NOW,
            idempotency
          },
          undefined,
          schedule
        )
      )
    ).toBe('APPOINTMENT_NOT_FOUND');
  });

  // 目標時間必須是患者真的約得到的一格，否則提醒會落在休診時間。
  it('refuses a target the clinic could not actually book', () => {
    // 2030-01-06 是週日，未營業。
    expect(
      codeOf(() =>
        decide({
          decision: 'required',
          dueDate: '2030-01-06',
          dueTime: '12:15'
        })
      )
    ).toBe('FOLLOW_UP_DAY_CLOSED');
    // 13:15 是固定不開放；12:00 屬於初診網格，不是回診格。
    for (const dueTime of ['13:15', '12:00'])
      expect(
        codeOf(() =>
          decide({ decision: 'required', dueDate: '2030-01-02', dueTime })
        )
      ).toBe('FOLLOW_UP_TIME_OFF_GRID');
  });

  it('requires a complete target pair, or none, and none at all when not required', () => {
    expect(
      codeOf(() => decide({ decision: 'required', dueDate: '2030-01-02' }))
    ).toBe('INVALID_VALUE');
    expect(
      codeOf(() => decide({ decision: 'required', dueTime: '12:15' }))
    ).toBe('INVALID_VALUE');
    expect(codeOf(() => decide({ decision: 'required' }))).toBe('NO_ERROR');
    expect(
      codeOf(() => decide({ decision: 'not_required', dueDate: '2030-01-02' }))
    ).toBe('INVALID_VALUE');
    expect(
      codeOf(() => decide({ decision: 'not_required', dueTime: '12:15' }))
    ).toBe('INVALID_VALUE');
    expect(
      codeOf(() =>
        decide({
          decision: 'not_required',
          dueDate: '2030-01-02',
          dueTime: '12:15'
        })
      )
    ).toBe('INVALID_VALUE');
    expect(
      codeOf(() =>
        decide({
          decision: 'required',
          dueDate: '2030-02-30',
          dueTime: '12:15'
        })
      )
    ).toBe('INVALID_VALUE');
  });

  it('converts Taipei wall-clock time without a daylight-saving shift', () => {
    // 台灣自 1979 年起無日光節約時間，夏冬都是 +08:00。
    expect(taipeiInstant('2030-01-02', '12:15')).toBe(
      '2030-01-02T04:15:00.000Z'
    );
    expect(taipeiInstant('2030-07-02', '12:15')).toBe(
      '2030-07-02T04:15:00.000Z'
    );
    expect(codeOf(() => taipeiInstant('2030-02-30', '12:15'))).toBe(
      'INVALID_VALUE'
    );
  });
});

describe('effective follow-up state', () => {
  const patientId = 'patient_opaque';
  const activeId = 'appointment_active';
  const sourceId = 'appointment_source';
  const state = {
    required: true,
    sourceAppointmentId: sourceId,
    activeFollowUpAppointmentId: activeId
  };
  const row = {
    patientId,
    bookingKind: 'follow_up',
    sourceAppointmentId: sourceId,
    status: 'confirmed'
  };
  it.each(['confirmed', 'arrived', 'cancellation_requested'])(
    'retains a valid %s booking, regardless of new instructions',
    (status) => {
      expect(
        resolveEffectiveFollowUpState(
          { ...state, required: false },
          patientId,
          { ...row, status }
        )
      ).toEqual({ kind: 'resolved', state: { ...state, required: false } });
    }
  );
  it.each(['cancelled', 'no_show'])(
    'releases a stale %s pointer without consuming the entitlement',
    (status) => {
      expect(
        resolveEffectiveFollowUpState(state, patientId, { ...row, status })
      ).toEqual({
        kind: 'resolved',
        state: { required: true, sourceAppointmentId: sourceId }
      });
    }
  );
  it('releases a removed valid pointer, allows optional legacy source, and distinguishes absent state', () => {
    expect(resolveEffectiveFollowUpState(state, patientId, undefined)).toEqual({
      kind: 'resolved',
      state: { required: true, sourceAppointmentId: sourceId }
    });
    expect(
      resolveEffectiveFollowUpState(
        { required: true, activeFollowUpAppointmentId: null },
        patientId,
        undefined
      )
    ).toEqual({ kind: 'resolved', state: { required: true } });
    expect(
      resolveEffectiveFollowUpState(undefined, patientId, undefined)
    ).toEqual({ kind: 'absent' });
  });
  it('consumes a completed old-round pointer and keeps a decision for a new round from that visit', () => {
    const completed = { ...row, status: 'completed' };
    expect(resolveEffectiveFollowUpState(state, patientId, completed)).toEqual({
      kind: 'resolved',
      state: { required: false, sourceAppointmentId: sourceId }
    });
    expect(
      resolveEffectiveFollowUpState(
        { ...state, sourceAppointmentId: activeId },
        patientId,
        completed
      )
    ).toEqual({
      kind: 'resolved',
      state: { required: true, sourceAppointmentId: activeId }
    });
  });
  it.each([
    { ...row, patientId: 'patient_other' },
    { ...row, bookingKind: 'initial' },
    { ...row, status: 'unknown_status' },
    { ...row, sourceAppointmentId: 'other_source' },
    { ...row, sourceAppointmentId: 'other_source', status: 'completed' },
    null
  ])('rejects a corrupted or foreign pointer target (%o)', (target) => {
    expect(resolveEffectiveFollowUpState(state, patientId, target)).toEqual({
      kind: 'invalid'
    });
  });
  it.each([
    { ...state, activeFollowUpAppointmentId: 'a/b' },
    { ...state, activeFollowUpAppointmentId: 123 },
    { ...state, sourceAppointmentId: 'bad/source' },
    { ...state, required: 'true' },
    null
  ])('rejects malformed stored state before exposing it (%o)', (corrupt) => {
    expect(resolveEffectiveFollowUpState(corrupt, patientId, row)).toEqual({
      kind: 'invalid'
    });
  });
  it('admits only canonical opaque document IDs before any storage read', () => {
    expect(followUpActivePointerId(state)).toBe(activeId);
    for (const value of ['bad/path', 'x'.repeat(129), null, 123, '']) {
      expect(
        followUpActivePointerId({
          ...state,
          activeFollowUpAppointmentId: value
        })
      ).toBeUndefined();
    }
  });
});

describe('mayBecomeFollowUpSource', () => {
  const visit = {
    id: 'visit_later',
    patientId: 'patient_a',
    startsAt: '2026-07-10T04:00:00.000Z'
  };
  const earlier = {
    patientId: 'patient_a',
    startsAt: '2026-07-01T04:00:00.000Z'
  };
  const round = { required: true, sourceAppointmentId: 'visit_source' };

  it('accepts a first decision and a change to the current source', () => {
    expect(mayBecomeFollowUpSource(visit, undefined, undefined)).toBe(true);
    expect(mayBecomeFollowUpSource(visit, { required: false }, undefined)).toBe(
      true
    );
    expect(
      mayBecomeFollowUpSource(
        visit,
        { required: true, sourceAppointmentId: visit.id },
        visit
      )
    ).toBe(true);
  });

  it('accepts only a later visit of the same patient over another source', () => {
    expect(mayBecomeFollowUpSource(visit, round, earlier)).toBe(true);
    // The source row was deleted: nothing to compare with.
    expect(mayBecomeFollowUpSource(visit, round, undefined)).toBe(true);
    for (const source of [
      { ...earlier, startsAt: visit.startsAt },
      { ...earlier, startsAt: '2026-07-20T04:00:00.000Z' },
      { ...earlier, startsAt: undefined },
      { ...earlier, patientId: 'patient_b' }
    ])
      expect(mayBecomeFollowUpSource(visit, round, source)).toBe(false);
    expect(
      mayBecomeFollowUpSource(
        { ...visit, startsAt: undefined },
        round,
        undefined
      )
    ).toBe(false);
  });

  it('never displaces a live follow-up of another round', () => {
    expect(
      mayBecomeFollowUpSource(
        visit,
        { ...round, activeFollowUpAppointmentId: 'visit_booked' },
        earlier
      )
    ).toBe(false);
    expect(
      mayBecomeFollowUpSource(
        visit,
        { ...round, activeFollowUpAppointmentId: visit.id },
        earlier
      )
    ).toBe(true);
  });
});

// OWNER-ANSWERS-2026-12-28：上線前的老客人，回診沒有來源。
describe('followUpSourceRefusal for a follow-up without a source', () => {
  const visit = {
    id: 'visit_done',
    patientId: 'patient_001',
    startsAt: '2030-01-02T04:00:00.000Z'
  };
  it.each([
    [true, 'follow_up_open', 'open_follow_up'],
    [false, 'follow_up_open', 'open_follow_up'],
    [true, undefined, undefined],
    [true, 'visit_done', undefined]
  ])(
    'required %s, booked %s: %s',
    (required, activeFollowUpAppointmentId, refusal) => {
      expect(
        followUpSourceRefusal(
          visit,
          {
            required,
            ...(activeFollowUpAppointmentId === undefined
              ? {}
              : { activeFollowUpAppointmentId })
          },
          undefined
        )
      ).toBe(refusal);
    }
  );
});

describe('followUpSourceRefusal', () => {
  const visit = {
    id: 'visit_later',
    patientId: 'patient_a',
    startsAt: '2026-07-10T04:00:00.000Z'
  };
  const earlier = {
    patientId: 'patient_a',
    startsAt: '2026-07-01T04:00:00.000Z'
  };
  const newer = { ...earlier, startsAt: '2026-07-20T04:00:00.000Z' };
  const round = { required: true, sourceAppointmentId: 'visit_source' };
  const booked = { ...round, activeFollowUpAppointmentId: 'visit_booked' };

  it('names an open return visit of the earlier round', () => {
    expect(followUpSourceRefusal(visit, booked, earlier)).toBe(
      'open_follow_up'
    );
    expect(followUpSourceRefusal(visit, booked, undefined)).toBe(
      'open_follow_up'
    );
    expect(followUpSourceRefusal(visit, round, earlier)).toBeUndefined();
  });

  it('names a later visit first: settling the return visit would not help', () => {
    for (const state of [round, booked]) {
      expect(followUpSourceRefusal(visit, state, newer)).toBe('newer_visit');
      expect(
        followUpSourceRefusal(visit, state, {
          ...earlier,
          startsAt: visit.startsAt
        })
      ).toBe('newer_visit');
    }
  });

  it('names records that cannot be compared', () => {
    for (const state of [round, booked]) {
      for (const source of [
        { ...earlier, startsAt: undefined },
        { ...earlier, startsAt: 'not-a-time' },
        { ...earlier, patientId: 'patient_b' }
      ])
        expect(followUpSourceRefusal(visit, state, source)).toBe('unreadable');
      expect(
        followUpSourceRefusal({ ...visit, startsAt: undefined }, state, earlier)
      ).toBe('unreadable');
    }
  });
});
