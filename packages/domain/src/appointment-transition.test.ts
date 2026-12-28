import { describe, expect, it } from 'vitest';

import {
  parseAppointmentSnapshot,
  planDeletion,
  planReschedule,
  planTransition,
  type AppointmentSnapshot,
  type AppointmentStatusValue,
  type AppointmentTransition
} from './appointment-transition.js';
import { planNoShowCorrection } from './no-show-correction.js';
import type { AuditContext } from './audit.js';
import type { SlotSnapshot } from './booking-transaction.js';
import type { PatientBookingGuardSnapshot } from './booking-transaction.js';
import { fromCalendarEventId, isCalendarEventId } from './calendar-event-id.js';
import { DomainError } from './errors.js';

const NOW = '2026-07-21T09:00:00.000Z';
const WITHIN_HORIZON_AT = '2029-12-15T09:00:00.000Z';

const appointment: AppointmentSnapshot = {
  id: 'appointment_001',
  slotId: 'slot_20300102_1200',
  patientId: 'patient_001',
  bookingKind: 'initial',
  status: 'confirmed',
  // 12:00 Taipei on NOW's day, so a staff no-show or arrival at NOW is timely.
  startsAt: '2026-07-21T04:00:00.000Z'
};

const patientBookingGuard: PatientBookingGuardSnapshot = {
  activeAppointmentIds: [appointment.id],
  updatedAt: '2026-07-21T08:00:00.000Z'
};

const twoActiveGuard: PatientBookingGuardSnapshot = {
  activeAppointmentIds: [appointment.id, 'appointment_other'],
  updatedAt: '2026-07-21T08:00:00.000Z'
};

const audit = {
  actorId: 'actor_front_desk_001',
  actorRole: 'test_front_desk',
  correlationId: 'corr_transition_001',
  source: 'api' as const,
  reasonCode: 'test_operator_action',
  policyVersion: null
};

const idempotencyFor = (actorId = audit.actorId) => ({
  actorId,
  scope: `appointment:${appointment.id}:transition`,
  requestHash: 'a'.repeat(64),
  recordId: 'b'.repeat(64)
});

const request = (
  transition: AppointmentTransition,
  overrides: Partial<AppointmentSnapshot> = {}
) =>
  ({
    plan: () =>
      planTransition(
        {
          appointmentId: 'appointment_001',
          transition,
          audit,
          requestedAt: NOW,
          idempotency: idempotencyFor()
        },
        { ...appointment, ...overrides },
        patientBookingGuard
      )
  }) as const;

const codeOf = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    return error instanceof DomainError ? error.code : 'NOT_A_DOMAIN_ERROR';
  }
  return 'NO_ERROR';
};

describe('parseAppointmentSnapshot', () => {
  const id = 'appointment_001';
  const legacy = {
    slotId: 'slot_20300102_1200',
    patientId: 'patient_001',
    bookingKind: 'initial',
    status: 'confirmed',
    startsAt: NOW,
    createdAt: NOW,
    updatedAt: NOW
  };

  it('reads the legacy shape without a schema version', () => {
    expect(parseAppointmentSnapshot(id, legacy)).toEqual({
      id,
      slotId: 'slot_20300102_1200',
      patientId: 'patient_001',
      bookingKind: 'initial',
      status: 'confirmed',
      startsAt: NOW
    });
  });

  it('reads schema version 1', () => {
    expect(
      parseAppointmentSnapshot(id, { ...legacy, schemaVersion: 1 })
    ).toEqual({
      id,
      slotId: 'slot_20300102_1200',
      patientId: 'patient_001',
      bookingKind: 'initial',
      status: 'confirmed',
      startsAt: NOW
    });
  });

  it('rejects an unknown status and schema version', () => {
    expect(
      codeOf(() =>
        parseAppointmentSnapshot(id, { ...legacy, status: 'unknown' })
      )
    ).toBe('INVALID_VALUE');
    expect(
      codeOf(() =>
        parseAppointmentSnapshot(id, { ...legacy, schemaVersion: 2 })
      )
    ).toBe('INVALID_VALUE');
  });

  it('rejects an appointment without a slot identifier', () => {
    expect(
      codeOf(() =>
        parseAppointmentSnapshot(id, { ...legacy, slotId: undefined })
      )
    ).toBe('INVALID_VALUE');
  });

  it.each([
    'Jul 25 2026 Z',
    '2026-02-30T00:00:00Z',
    '2026-02-29T00:00:00Z',
    '2026-02-28T24:00:00Z',
    '2026-02-28T00:00:00',
    '2026-02-28T08:00:00+08:00',
    '',
    null,
    0
  ])(
    'rejects invalid startsAt %j for legacy and schema version 1',
    (startsAt) => {
      expect(
        codeOf(() => parseAppointmentSnapshot(id, { ...legacy, startsAt }))
      ).toBe('INVALID_VALUE');
      expect(
        codeOf(() =>
          parseAppointmentSnapshot(id, {
            ...legacy,
            schemaVersion: 1,
            startsAt
          })
        )
      ).toBe('INVALID_VALUE');
    }
  );

  it.each([
    '2028-02-29T00:00:00Z',
    '2028-02-29T00:00:00.123Z',
    '2028-02-29T00:00:00.123456Z',
    '2028-02-29T00:00:00.123456789Z'
  ])(
    'preserves valid leap-day startsAt %s for legacy and schema version 1',
    (startsAt) => {
      expect(
        parseAppointmentSnapshot(id, { ...legacy, startsAt }).startsAt
      ).toBe(startsAt);
      expect(
        parseAppointmentSnapshot(id, { ...legacy, schemaVersion: 1, startsAt })
          .startsAt
      ).toBe(startsAt);
    }
  );

  it('omits startsAt when absent from the legacy shape', () => {
    const parsed = parseAppointmentSnapshot(id, {
      ...legacy,
      startsAt: undefined
    });
    expect(parsed).not.toHaveProperty('startsAt');
  });
});

describe('planTransition', () => {
  it('maps each transition to its status and audit action', () => {
    const cases: [
      AppointmentTransition,
      AppointmentStatusValue,
      string,
      AppointmentStatusValue
    ][] = [
      [
        'request_cancellation',
        'cancellation_requested',
        'cancellation_requested',
        'confirmed'
      ],
      ['cancel', 'cancelled', 'appointment_cancelled', 'confirmed'],
      ['arrive', 'arrived', 'appointment_arrived', 'confirmed'],
      ['complete', 'completed', 'appointment_completed', 'arrived'],
      ['no_show', 'no_show', 'appointment_no_show', 'confirmed']
    ];
    for (const [transition, status, action, from] of cases) {
      const plan = request(transition, { status: from }).plan();
      expect(plan.nextStatus).toBe(status);
      expect(plan.auditEvent).toMatchObject({
        action,
        actorId: audit.actorId,
        actorRole: audit.actorRole,
        resourceType: 'appointment',
        resourceId: appointment.id,
        before: {
          status: from,
          slotId: appointment.slotId
        },
        reasonCode: audit.reasonCode,
        result: 'succeeded',
        correlationId: audit.correlationId,
        source: audit.source,
        policyVersion: null,
        schemaVersion: 2
      });
      expect(plan.outboxJob).toMatchObject({
        correlationId: audit.correlationId,
        causationId: plan.auditEvent.eventId
      });
    }
  });

  // 取消與未到把時段還給其他患者；提出取消只是等櫃台確認，完成到診是已經
  // 發生的事實，兩者都不釋出。
  it('releases the slot only for cancel and no_show', () => {
    expect(request('cancel').plan().releaseSlotId).toBe(appointment.slotId);
    expect(request('no_show').plan().releaseSlotId).toBe(appointment.slotId);
    expect(
      request('complete', { status: 'arrived' }).plan().releaseSlotId
    ).toBeUndefined();
    expect(request('arrive').plan().releaseSlotId).toBeUndefined();
    expect(
      request('request_cancellation').plan().releaseSlotId
    ).toBeUndefined();
  });

  it('records completedAt only when completing', () => {
    expect(request('complete', { status: 'arrived' }).plan().completedAt).toBe(
      NOW
    );
    expect(request('arrive').plan().completedAt).toBeUndefined();
    expect(request('cancel').plan().completedAt).toBeUndefined();
  });

  it('retains the guard for a cancellation request and releases it for terminal states', () => {
    expect(request('request_cancellation').plan().patientBookingGuard).toEqual({
      action: 'retain',
      guard: {
        activeAppointmentIds: [appointment.id],
        updatedAt: NOW
      }
    });
    expect(request('arrive').plan().patientBookingGuard).toEqual({
      action: 'retain',
      guard: {
        activeAppointmentIds: [appointment.id],
        updatedAt: NOW
      }
    });
    for (const transition of ['cancel', 'no_show'] as const) {
      expect(request(transition).plan().patientBookingGuard).toEqual({
        action: 'release',
        activeAppointmentId: appointment.id
      });
    }
    expect(
      request('complete', { status: 'arrived' }).plan().patientBookingGuard
    ).toEqual({
      action: 'release',
      activeAppointmentId: appointment.id
    });
  });

  it('releases only one allowance when another appointment remains active', () => {
    const plan = planTransition(
      {
        appointmentId: appointment.id,
        transition: 'complete',
        audit,
        requestedAt: NOW,
        idempotency: idempotencyFor()
      },
      { ...appointment, status: 'arrived' },
      twoActiveGuard
    );
    expect(plan.patientBookingGuard).toEqual({
      action: 'release',
      activeAppointmentId: appointment.id,
      remainingGuard: {
        activeAppointmentIds: ['appointment_other'],
        updatedAt: NOW
      }
    });
  });

  it('keeps both active appointments when cancellation is only requested', () => {
    const plan = planTransition(
      {
        appointmentId: appointment.id,
        transition: 'request_cancellation',
        audit,
        requestedAt: NOW,
        idempotency: idempotencyFor()
      },
      appointment,
      twoActiveGuard
    );
    expect(plan.patientBookingGuard).toEqual({
      action: 'retain',
      guard: {
        activeAppointmentIds: [appointment.id, 'appointment_other'],
        updatedAt: NOW
      }
    });
  });

  // 一筆預約 = 日曆上一個事件。每個狀態各自一個 ID 會讓改期留下殘影、
  // 到診多開一格，而取消去刪一個從未建立過的 ID（2026-07-22 解法 A）。
  it('keys every status to the same calendar event', () => {
    const keys = (
      [
        'request_cancellation',
        'cancel',
        'arrive',
        'no_show'
      ] as AppointmentTransition[]
    )
      .map((transition) => request(transition).plan().outboxJob.idempotencyKey)
      .concat(
        request('complete', { status: 'arrived' }).plan().outboxJob
          .idempotencyKey
      );

    expect(new Set(keys).size).toBe(1);
    expect(isCalendarEventId(keys[0])).toBe(true);
    // 鍵是編碼後的 Calendar event ID；解回來才是可讀的邏輯鍵。
    expect(fromCalendarEventId(keys[0] as string)).toBe(
      'calendar_appointment_001'
    );
  });

  it('allows cancel and no_show from a pending cancellation', () => {
    for (const transition of ['cancel', 'no_show'] as const) {
      expect(() =>
        request(transition, { status: 'cancellation_requested' }).plan()
      ).not.toThrow();
    }
  });

  it('refuses to complete from confirmed and refuses arrive once already arrived', () => {
    expect(codeOf(() => request('complete').plan())).toBe(
      'TRANSITION_NOT_ALLOWED'
    );
    expect(codeOf(() => request('arrive', { status: 'arrived' }).plan())).toBe(
      'TRANSITION_NOT_ALLOWED'
    );
    expect(() =>
      request('complete', { status: 'arrived' }).plan()
    ).not.toThrow();
  });

  it('completes only an arrived appointment in the generated browser module too', async () => {
    const browser =
      await import('../../../apps/web/public/vendor/domain/index.js');
    const complete = (status: AppointmentStatusValue): unknown =>
      browser.planTransition(
        {
          appointmentId: appointment.id,
          transition: 'complete',
          audit,
          requestedAt: NOW,
          idempotency: idempotencyFor()
        },
        { ...appointment, status },
        patientBookingGuard
      );
    expect(complete('arrived')).toEqual(
      request('complete', { status: 'arrived' }).plan()
    );
    // The browser copy has its own DomainError class, so match the code only.
    expect(() => complete('confirmed')).toThrow(
      expect.objectContaining({ code: 'TRANSITION_NOT_ALLOWED' })
    );
  });

  it('refuses to complete, arrive, or re-request cancellation once it is pending', () => {
    for (const transition of [
      'complete',
      'arrive',
      'request_cancellation'
    ] as const) {
      expect(
        codeOf(() =>
          request(transition, { status: 'cancellation_requested' }).plan()
        )
      ).toBe('TRANSITION_NOT_ALLOWED');
    }
  });

  it('refuses every transition once the appointment has finished', () => {
    const finished: AppointmentStatusValue[] = [
      'cancelled',
      'completed',
      'no_show'
    ];
    const transitions: AppointmentTransition[] = [
      'request_cancellation',
      'cancel',
      'arrive',
      'complete',
      'no_show'
    ];
    for (const status of finished)
      for (const transition of transitions)
        expect(codeOf(() => request(transition, { status }).plan())).toBe(
          'TRANSITION_NOT_ALLOWED'
        );
  });

  it('rejects an unknown appointment', () => {
    expect(
      codeOf(() =>
        planTransition(
          {
            appointmentId: 'appointment_404',
            transition: 'cancel',
            audit: { ...audit, actorId: 'a' },
            requestedAt: NOW,
            idempotency: idempotencyFor('a')
          },
          undefined,
          undefined
        )
      )
    ).toBe('APPOINTMENT_NOT_FOUND');
  });
});

describe('planDeletion', () => {
  const remove = (
    patch: Partial<AppointmentSnapshot> = {},
    auditPatch: Partial<AuditContext> = {},
    guard: PatientBookingGuardSnapshot | null = patientBookingGuard
  ) =>
    planDeletion(
      {
        appointmentId: appointment.id,
        audit: { ...audit, reasonCode: 'duplicate_record', ...auditPatch },
        requestedAt: NOW,
        idempotency: {
          ...idempotencyFor(),
          scope: `appointment:${appointment.id}:delete`
        }
      },
      { ...appointment, ...patch },
      guard ?? undefined
    );

  it('records the pre-delete state and no post state', () => {
    const plan = remove();
    expect(plan.deletedAt).toBe(NOW);
    expect(plan.auditEvent).toMatchObject({
      action: 'appointment_deleted',
      resourceId: appointment.id,
      before: { status: 'confirmed', slotId: appointment.slotId },
      after: null,
      reasonCode: 'duplicate_record',
      result: 'succeeded',
      schemaVersion: 2
    });
  });

  // 刪除不是生命週期的一步，而是清掉本來就不該存在的紀錄，因此任何狀態都
  // 可以刪——包含 planTransition 一律拒絕的三個終局狀態。
  it('deletes from every status, including the ones no transition can leave', () => {
    for (const status of [
      'confirmed',
      'arrived',
      'cancellation_requested',
      'cancelled',
      'completed',
      'no_show'
    ] as AppointmentStatusValue[]) {
      const guard = ['confirmed', 'arrived', 'cancellation_requested'].includes(
        status
      )
        ? patientBookingGuard
        : null;
      expect(() => remove({ status }, {}, guard)).not.toThrow();
    }
  });

  // 取消與未到早就把時段還出去了；完成到診沒有還，刪除時才還。
  it('releases the slot only while the appointment still holds one', () => {
    expect(remove().releaseSlotId).toBe(appointment.slotId);
    expect(remove({ status: 'arrived' }).releaseSlotId).toBe(
      appointment.slotId
    );
    expect(remove({ status: 'cancellation_requested' }).releaseSlotId).toBe(
      appointment.slotId
    );
    expect(remove({ status: 'completed' }, {}, null).releaseSlotId).toBe(
      appointment.slotId
    );
    for (const status of ['cancelled', 'no_show'] as const)
      expect(remove({ status }).releaseSlotId).toBeUndefined();
  });

  it('always releases the patient booking guard', () => {
    expect(remove().patientBookingGuard).toEqual({
      action: 'release',
      activeAppointmentId: appointment.id
    });
  });

  it('keeps a sibling active appointment when deleting one open booking', () => {
    expect(remove({}, {}, twoActiveGuard).patientBookingGuard).toEqual({
      action: 'release',
      activeAppointmentId: appointment.id,
      remainingGuard: {
        activeAppointmentIds: ['appointment_other'],
        updatedAt: NOW
      }
    });
  });

  // 紀錄消失後稽核事件是唯一證據，沒有理由的刪除等於無法複核。
  it('refuses a deletion with no reason code', () => {
    expect(codeOf(() => remove({}, { reasonCode: null }))).toBe(
      'INVALID_VALUE'
    );
  });

  it('cancels the same calendar event the appointment always used', () => {
    const plan = remove();
    expect(plan.outboxJob.appointmentStatus).toBe('deleted');
    expect(isCalendarEventId(plan.outboxJob.idempotencyKey)).toBe(true);
    expect(fromCalendarEventId(plan.outboxJob.idempotencyKey)).toBe(
      'calendar_appointment_001'
    );
    expect(plan.outboxJob.causationId).toBe(plan.auditEvent.eventId);
  });

  it('rejects an unknown appointment or an open appointment with the wrong guard', () => {
    expect(
      codeOf(() =>
        planDeletion(
          {
            appointmentId: 'appointment_404',
            audit: { ...audit, reasonCode: 'duplicate_record' },
            requestedAt: NOW,
            idempotency: idempotencyFor()
          },
          undefined,
          undefined
        )
      )
    ).toBe('APPOINTMENT_NOT_FOUND');
    expect(
      codeOf(() =>
        remove(
          {},
          {},
          { ...patientBookingGuard, activeAppointmentIds: ['other'] }
        )
      )
    ).toBe('PATIENT_BOOKING_GUARD_MISMATCH');
    expect(codeOf(() => remove({}, {}, null))).toBe(
      'PATIENT_BOOKING_GUARD_MISMATCH'
    );
  });

  it('does not require or release a newer guard when deleting a closed appointment', () => {
    const plan = remove(
      { status: 'completed' },
      {},
      { ...patientBookingGuard, activeAppointmentIds: ['appointment_newer'] }
    );

    expect(plan.patientBookingGuard).toEqual({
      action: 'release',
      activeAppointmentId: appointment.id
    });
  });
});

describe('lifecycle state matrix', () => {
  // 已到診的不能標爽約，可以取消（OWNER-ANSWERS-2026-12-28）；取消見下方。
  const cases = [
    { status: 'confirmed', allowed: true },
    { status: 'arrived', allowed: false },
    { status: 'cancellation_requested', allowed: true },
    { status: 'cancelled', allowed: false },
    { status: 'completed', allowed: false },
    { status: 'no_show', allowed: false }
  ] as const;

  it.each(cases)(
    'no_show from $status has allowed=$allowed without mutating inputs',
    ({ status, allowed }) => {
      const stored = { ...appointment, status };
      const guard = structuredClone(patientBookingGuard);
      const before = structuredClone([stored, guard]);
      const run = () =>
        planTransition(
          {
            appointmentId: stored.id,
            transition: 'no_show',
            audit,
            requestedAt: NOW,
            idempotency: idempotencyFor()
          },
          stored,
          guard
        );

      if (allowed) {
        const plan = run();
        expect(plan.nextStatus).toBe('no_show');
        expect(plan.releaseSlotId).toBe(stored.slotId);
        expect(fromCalendarEventId(plan.outboxJob.idempotencyKey)).toBe(
          'calendar_appointment_001'
        );
      } else {
        expect(codeOf(run)).toBe('TRANSITION_NOT_ALLOWED');
      }
      expect([stored, guard]).toEqual(before);
    }
  );

  // 已到診改期會把狀態寫回 confirmed，所以 arrived 不可改期。
  const rescheduleCases = cases.map((item) =>
    item.status === 'arrived' ? { ...item, allowed: false } : item
  );

  it.each(rescheduleCases)(
    'reschedule from $status has allowed=$allowed without mutating inputs',
    ({ status, allowed }) => {
      const stored = { ...appointment, status };
      const guard = structuredClone(patientBookingGuard);
      const target: SlotSnapshot = {
        id: 'slot_20300102_1230',
        kind: 'initial',
        startsAt: '2030-01-02T04:30:00.000Z'
      };
      const before = structuredClone([stored, guard, target]);
      const run = () =>
        planReschedule(
          {
            appointmentId: stored.id,
            targetSlotId: target.id,
            audit,
            requestedAt: WITHIN_HORIZON_AT,
            idempotency: {
              ...idempotencyFor(),
              scope: `appointment:${stored.id}:reschedule`
            }
          },
          stored,
          target,
          guard
        );

      if (allowed) {
        const plan = run();
        expect(plan.nextStatus).toBe('confirmed');
        expect(plan.releaseSlotId).toBe(stored.slotId);
        expect(plan.reserveSlotId).toBe(target.id);
        expect(plan.patientBookingGuard.action).toBe('retain');
        expect(fromCalendarEventId(plan.outboxJob.idempotencyKey)).toBe(
          'calendar_appointment_001'
        );
      } else {
        expect(codeOf(run)).toBe('TRANSITION_NOT_ALLOWED');
      }
      expect([stored, guard, target]).toEqual(before);
    }
  );
});

describe('planReschedule', () => {
  const target: SlotSnapshot = {
    id: 'slot_20300102_1230',
    kind: 'initial',
    startsAt: '2030-01-02T04:30:00.000Z'
  };
  const reschedule = (
    slot: SlotSnapshot | undefined,
    patch: Partial<AppointmentSnapshot> = {}
  ) =>
    planReschedule(
      {
        appointmentId: 'appointment_001',
        targetSlotId: slot?.id ?? 'missing',
        audit,
        requestedAt: WITHIN_HORIZON_AT,
        idempotency: {
          ...idempotencyFor(),
          scope: `appointment:${appointment.id}:reschedule`
        }
      },
      { ...appointment, ...patch },
      slot,
      patientBookingGuard
    );

  it('swaps the slots and returns to confirmed', () => {
    const plan = reschedule(target);
    expect(plan.releaseSlotId).toBe(appointment.slotId);
    expect(plan.reserveSlotId).toBe(target.id);
    expect(plan.startsAt).toBe(target.startsAt);
    expect(plan.nextStatus).toBe('confirmed');
    expect(plan.outboxJob).toMatchObject({
      correlationId: audit.correlationId,
      causationId: plan.auditEvent.eventId
    });
    expect(plan.patientBookingGuard).toEqual({
      action: 'retain',
      guard: {
        activeAppointmentIds: [appointment.id],
        updatedAt: WITHIN_HORIZON_AT
      }
    });
  });

  it('lets a manager reschedule inside 2 hours but a patient-like role cannot', () => {
    const soon: SlotSnapshot = {
      ...target,
      startsAt: '2029-12-15T10:00:00.000Z'
    };
    const as = (actorRole: string) => () =>
      planReschedule(
        {
          appointmentId: 'appointment_001',
          targetSlotId: soon.id,
          audit: { ...audit, actorRole },
          requestedAt: '2029-12-15T09:00:00.000Z',
          idempotency: {
            ...idempotencyFor(),
            scope: `appointment:${appointment.id}:reschedule`
          }
        },
        appointment,
        soon,
        patientBookingGuard
      );
    expect(as('manager')().startsAt).toBe(soon.startsAt);
    expect(() => as('patient')()).toThrow(
      expect.objectContaining({ code: 'SLOT_UNAVAILABLE' })
    );
  });

  it('keeps a sibling active appointment while rescheduling', () => {
    const plan = planReschedule(
      {
        appointmentId: appointment.id,
        targetSlotId: target.id,
        audit,
        requestedAt: WITHIN_HORIZON_AT,
        idempotency: {
          ...idempotencyFor(),
          scope: `appointment:${appointment.id}:reschedule`
        }
      },
      appointment,
      target,
      twoActiveGuard
    );
    expect(plan.patientBookingGuard).toEqual({
      action: 'retain',
      guard: {
        activeAppointmentIds: [appointment.id, 'appointment_other'],
        updatedAt: WITHIN_HORIZON_AT
      }
    });
  });

  // 工作要能與原本的成立工作區分，否則會被當成同一筆而覆蓋；但日曆事件是
  // 同一個——改期是把事件搬到新時間，不是再開一格。
  it('keys the job to the request but the calendar event to the appointment', () => {
    const plan = reschedule(target);
    expect(plan.outboxJob.id).toBe(
      `outbox_${appointment.id}_rescheduled_${'b'.repeat(64)}`
    );
    expect(fromCalendarEventId(plan.outboxJob.idempotencyKey)).toBe(
      'calendar_appointment_001'
    );
    expect(isCalendarEventId(plan.outboxJob.idempotencyKey)).toBe(true);
  });

  it('rejects a taken, missing, same, or too-soon slot', () => {
    expect(
      codeOf(() => reschedule({ ...target, reservationId: 'appointment_002' }))
    ).toBe('SLOT_UNAVAILABLE');
    expect(codeOf(() => reschedule(undefined))).toBe('SLOT_UNAVAILABLE');
    expect(
      codeOf(() => reschedule({ ...target, id: appointment.slotId }))
    ).toBe('INVALID_VALUE');
    expect(
      codeOf(() =>
        reschedule({ ...target, startsAt: '2029-12-15T10:00:00.000Z' })
      )
    ).toBe('SLOT_UNAVAILABLE');
  });

  it('rejects a past slot and a slot beyond the three-month horizon', () => {
    expect(
      codeOf(() =>
        reschedule({ ...target, startsAt: '2029-12-15T08:00:00.000Z' })
      )
    ).toBe('SLOT_UNAVAILABLE');
    expect(
      codeOf(() =>
        planReschedule(
          {
            appointmentId: appointment.id,
            targetSlotId: target.id,
            audit,
            requestedAt: NOW,
            idempotency: {
              ...idempotencyFor(),
              scope: `appointment:${appointment.id}:reschedule`
            }
          },
          appointment,
          target,
          patientBookingGuard
        )
      )
    ).toBe('SLOT_UNAVAILABLE');
  });

  it('treats a verified-patient mismatch as not found', () => {
    expect(
      codeOf(() =>
        planReschedule(
          {
            appointmentId: appointment.id,
            targetSlotId: target.id,
            expectedPatientId: 'patient_other',
            audit,
            requestedAt: WITHIN_HORIZON_AT,
            idempotency: {
              ...idempotencyFor(),
              scope: `appointment:${appointment.id}:reschedule`
            }
          },
          appointment,
          target,
          patientBookingGuard
        )
      )
    ).toBe('APPOINTMENT_NOT_FOUND');
  });

  it('refuses to move an initial visit onto a follow-up slot', () => {
    expect(codeOf(() => reschedule({ ...target, kind: 'follow_up' }))).toBe(
      'BOOKING_KIND_MISMATCH'
    );
  });

  it('refuses to reschedule a finished appointment', () => {
    for (const status of ['cancelled', 'completed', 'no_show'] as const)
      expect(codeOf(() => reschedule(target, { status }))).toBe(
        'TRANSITION_NOT_ALLOWED'
      );
  });

  // 到診後改期會把狀態寫回 confirmed，等於把已到診的人退回尚未到診。
  it('refuses to reschedule an arrived appointment but allows a pending cancellation', () => {
    expect(codeOf(() => reschedule(target, { status: 'arrived' }))).toBe(
      'TRANSITION_NOT_ALLOWED'
    );
    expect(
      reschedule(target, { status: 'cancellation_requested' }).nextStatus
    ).toBe('confirmed');
  });

  it('rejects a missing or mismatched patient booking guard', () => {
    const requestInput = {
      appointmentId: appointment.id,
      transition: 'cancel' as const,
      audit,
      requestedAt: NOW,
      idempotency: idempotencyFor()
    };

    expect(
      codeOf(() => planTransition(requestInput, appointment, undefined))
    ).toBe('PATIENT_BOOKING_GUARD_MISMATCH');
    expect(
      codeOf(() =>
        planTransition(requestInput, appointment, {
          ...patientBookingGuard,
          activeAppointmentIds: ['appointment_other']
        })
      )
    ).toBe('PATIENT_BOOKING_GUARD_MISMATCH');
  });
});

// The patient self-service window is judged here, after an idempotent replay
// has been answered by the caller, and against the appointment as the
// transaction reads it (a same-key retry of a move that put the appointment
// past the cutoff must reach the replay, not this rule).
describe('planReschedule booking horizon by role', () => {
  // WITHIN_HORIZON_AT is 2029-12-15 in Taipei: last bookable day 2030-03-15.
  const slotAt = (date: string): SlotSnapshot => ({
    id: `slot_${date.replaceAll('-', '')}_1230`,
    kind: 'initial',
    startsAt: `${date}T04:30:00.000Z`
  });
  const rescheduleAs = (actorRole: string | undefined, date: string) =>
    planReschedule(
      {
        appointmentId: 'appointment_001',
        targetSlotId: slotAt(date).id,
        audit: { ...audit, actorRole: actorRole as string },
        requestedAt: WITHIN_HORIZON_AT,
        idempotency: {
          ...idempotencyFor(),
          scope: `appointment:${appointment.id}:reschedule`
        }
      },
      appointment,
      slotAt(date),
      patientBookingGuard
    );

  it('keeps a customer to the last bookable day', () => {
    for (const role of ['patient', 'consultant', 'unknown_role', undefined]) {
      expect(() => rescheduleAs(role, '2030-03-15')).not.toThrow();
      expect(codeOf(() => rescheduleAs(role, '2030-03-16'))).toBe(
        'SLOT_UNAVAILABLE'
      );
    }
  });

  it('lets front desk, manager and system admin move it any distance', () => {
    for (const role of ['front_desk', 'manager', 'system_admin']) {
      expect(() => rescheduleAs(role, '2030-03-16')).not.toThrow();
      expect(() => rescheduleAs(role, '2031-06-10')).not.toThrow();
    }
  });
});

describe('planReschedule patient self-service window', () => {
  // 12:00 in Taipei on 2030-01-02; that day's 10:00 cutoff is 02:00 UTC.
  const startsAt = '2030-01-02T04:00:00.000Z';
  const target: SlotSnapshot = {
    id: 'slot_20300102_1230',
    kind: 'initial',
    startsAt: '2030-01-02T04:30:00.000Z'
  };
  const BEFORE_CUTOFF = '2030-01-02T01:59:00.000Z';
  const AT_CUTOFF = '2030-01-02T02:00:00.000Z';
  const request = (
    requestedAt: string,
    overrides: {
      readonly expectedPatientId?: string;
      readonly changeRequestedBy?: 'patient' | 'clinic';
    } = {}
  ) => ({
    appointmentId: appointment.id,
    targetSlotId: target.id,
    ...overrides,
    audit,
    requestedAt,
    idempotency: {
      ...idempotencyFor(),
      scope: `appointment:${appointment.id}:reschedule`
    }
  });
  const plan = (
    requestedAt: string,
    overrides: {
      readonly expectedPatientId?: string;
      readonly changeRequestedBy?: 'patient' | 'clinic';
    } = {},
    patch: Partial<AppointmentSnapshot> = {}
  ) =>
    planReschedule(
      request(requestedAt, overrides),
      { ...appointment, startsAt, ...patch },
      target,
      patientBookingGuard
    );

  it('records patientRescheduledAt and who asked from the verified identity', () => {
    const own = plan(BEFORE_CUTOFF, { expectedPatientId: 'patient_001' });
    expect(own.patientRescheduledAt).toBe(BEFORE_CUTOFF);
    expect(own.changeRequestedBy).toBe('patient');
    const staff = plan(BEFORE_CUTOFF);
    expect(staff).not.toHaveProperty('patientRescheduledAt');
    expect(staff.changeRequestedBy).toBe('clinic');
    expect(
      plan(BEFORE_CUTOFF, { changeRequestedBy: 'patient' }).changeRequestedBy
    ).toBe('patient');
  });

  it('lets the owning patient move an appointment strictly before the cutoff', () => {
    expect(
      plan(BEFORE_CUTOFF, { expectedPatientId: 'patient_001' }).reserveSlotId
    ).toBe(target.id);
  });

  it('refuses the owning patient at and after the cutoff', () => {
    for (const requestedAt of [AT_CUTOFF, '2030-01-02T02:30:00.000Z'])
      expect(
        codeOf(() => plan(requestedAt, { expectedPatientId: 'patient_001' }))
      ).toBe('CANCELLATION_WINDOW_CLOSED');
  });

  it('fails closed for a patient when the appointment has no start time', () => {
    const { startsAt: _omitted, ...withoutStart } = appointment;
    expect(
      codeOf(() =>
        planReschedule(
          request(BEFORE_CUTOFF, { expectedPatientId: 'patient_001' }),
          withoutStart,
          target,
          patientBookingGuard
        )
      )
    ).toBe('CANCELLATION_WINDOW_CLOSED');
  });

  it('does not apply the patient window to a request that is not patient self-service', () => {
    expect(plan(AT_CUTOFF).reserveSlotId).toBe(target.id);
    expect(plan('2030-01-02T02:30:00.000Z').reserveSlotId).toBe(target.id);
  });

  it('reports another patient’s appointment as not found, never as a closed window', () => {
    expect(
      codeOf(() => plan(AT_CUTOFF, { expectedPatientId: 'patient_other' }))
    ).toBe('APPOINTMENT_NOT_FOUND');
  });

  it('judges the window before the target slot, as the caller did before the move into the transaction', () => {
    expect(
      codeOf(() =>
        planReschedule(
          request(AT_CUTOFF, { expectedPatientId: 'patient_001' }),
          { ...appointment, startsAt },
          undefined,
          patientBookingGuard
        )
      )
    ).toBe('CANCELLATION_WINDOW_CLOSED');
  });
});

// The patient self-service window is judged here for a transition that carries
// the verified patient id, after an idempotent replay has been answered by the
// caller and against the appointment as the transaction reads it (a same-key
// retry of a cancel sent after the cutoff must reach the replay, not this rule).
describe('planTransition patient self-service window', () => {
  // 12:00 in Taipei on 2030-01-02; that day's 10:00 cutoff is 02:00 UTC.
  const startsAt = '2030-01-02T04:00:00.000Z';
  const BEFORE_CUTOFF = '2030-01-02T01:59:00.000Z';
  const AT_CUTOFF = '2030-01-02T02:00:00.000Z';
  const plan = (
    transition: AppointmentTransition,
    requestedAt: string,
    overrides: {
      readonly expectedPatientId?: string;
      readonly changeRequestedBy?: 'patient' | 'clinic';
    } = {},
    patch: Partial<AppointmentSnapshot> = {}
  ) =>
    planTransition(
      {
        appointmentId: appointment.id,
        transition,
        ...overrides,
        audit,
        requestedAt,
        idempotency: idempotencyFor()
      },
      { ...appointment, startsAt, ...patch },
      patientBookingGuard
    );

  it('lets the owning patient cancel strictly before the cutoff', () => {
    expect(
      plan('cancel', BEFORE_CUTOFF, { expectedPatientId: 'patient_001' })
        .nextStatus
    ).toBe('cancelled');
  });

  // 人到了又走，由櫃台取消；客人自己在網路上不能（OWNER-ANSWERS-2026-12-28）。
  it('lets only staff cancel a visit that has arrived', () => {
    const arrived = { status: 'arrived' } as const;
    expect(
      codeOf(() =>
        plan(
          'cancel',
          BEFORE_CUTOFF,
          { expectedPatientId: 'patient_001' },
          arrived
        )
      )
    ).toBe('TRANSITION_NOT_ALLOWED');
    for (const requestedAt of [BEFORE_CUTOFF, AT_CUTOFF])
      expect(plan('cancel', requestedAt, {}, arrived)).toMatchObject({
        nextStatus: 'cancelled',
        releaseSlotId: appointment.slotId
      });
  });

  it('records patientCancelledAt only for a patient self-cancel', () => {
    expect(
      plan('cancel', BEFORE_CUTOFF, { expectedPatientId: 'patient_001' })
    ).toHaveProperty('patientCancelledAt', BEFORE_CUTOFF);
    expect(plan('cancel', BEFORE_CUTOFF)).not.toHaveProperty(
      'patientCancelledAt'
    );
    expect(
      plan('request_cancellation', BEFORE_CUTOFF, {
        expectedPatientId: 'patient_001'
      })
    ).not.toHaveProperty('patientCancelledAt');
  });

  it('decides who asked from the verified identity, not from the request', () => {
    expect(plan('cancel', BEFORE_CUTOFF).changeRequestedBy).toBe('clinic');
    expect(
      plan('cancel', BEFORE_CUTOFF, { changeRequestedBy: 'patient' })
        .changeRequestedBy
    ).toBe('patient');
    expect(
      plan('cancel', BEFORE_CUTOFF, {
        expectedPatientId: 'patient_001',
        changeRequestedBy: 'clinic'
      }).changeRequestedBy
    ).toBe('patient');
    expect(plan('arrive', BEFORE_CUTOFF)).not.toHaveProperty(
      'changeRequestedBy'
    );
  });

  it('refuses the owning patient at and after the cutoff', () => {
    for (const requestedAt of [AT_CUTOFF, '2030-01-02T02:30:00.000Z'])
      expect(
        codeOf(() =>
          plan('cancel', requestedAt, { expectedPatientId: 'patient_001' })
        )
      ).toBe('CANCELLATION_WINDOW_CLOSED');
  });

  it('applies the same window to a patient’s request for cancellation', () => {
    expect(
      plan('request_cancellation', BEFORE_CUTOFF, {
        expectedPatientId: 'patient_001'
      }).nextStatus
    ).toBe('cancellation_requested');
    expect(
      codeOf(() =>
        plan('request_cancellation', AT_CUTOFF, {
          expectedPatientId: 'patient_001'
        })
      )
    ).toBe('CANCELLATION_WINDOW_CLOSED');
  });

  it('fails closed for a patient when the appointment has no start time', () => {
    const { startsAt: _omitted, ...withoutStart } = appointment;
    expect(
      codeOf(() =>
        planTransition(
          {
            appointmentId: appointment.id,
            transition: 'cancel',
            expectedPatientId: 'patient_001',
            audit,
            requestedAt: BEFORE_CUTOFF,
            idempotency: idempotencyFor()
          },
          withoutStart,
          patientBookingGuard
        )
      )
    ).toBe('CANCELLATION_WINDOW_CLOSED');
  });

  it('does not apply the patient window to a request that is not patient self-service', () => {
    for (const transition of ['cancel', 'request_cancellation'] as const) {
      expect(() => plan(transition, AT_CUTOFF)).not.toThrow();
      expect(() => plan(transition, '2030-01-02T02:30:00.000Z')).not.toThrow();
    }
    // A staff no-show is judged by the start time instead (see below).
    expect(() => plan('no_show', '2030-01-02T04:30:00.000Z')).not.toThrow();
  });

  it('refuses a no-show before the appointment starts and allows it from the start', () => {
    for (const requestedAt of [
      '2030-01-01T04:00:00.000Z',
      AT_CUTOFF,
      '2030-01-02T03:59:59.999Z'
    ]) {
      expect(codeOf(() => plan('no_show', requestedAt))).toBe(
        'TRANSITION_NOT_ALLOWED'
      );
    }
    expect(plan('no_show', startsAt).releaseSlotId).toBe(appointment.slotId);
    expect(plan('no_show', '2030-01-03T04:00:00.000Z').nextStatus).toBe(
      'no_show'
    );
  });

  it('refuses an arrival before the appointment day (Asia/Taipei) and allows it that day', () => {
    // 23:59 Taipei the day before, then 00:00 Taipei on the appointment day.
    expect(codeOf(() => plan('arrive', '2030-01-01T15:59:59.999Z'))).toBe(
      'TRANSITION_NOT_ALLOWED'
    );
    expect(plan('arrive', '2030-01-01T16:00:00.000Z').nextStatus).toBe(
      'arrived'
    );
    expect(plan('arrive', AT_CUTOFF).nextStatus).toBe('arrived');
  });

  it('fails closed for a no-show or arrival without a start time', () => {
    const { startsAt: _omitted, ...withoutStart } = appointment;
    for (const transition of ['no_show', 'arrive'] as const) {
      expect(
        codeOf(() =>
          planTransition(
            {
              appointmentId: appointment.id,
              transition,
              audit,
              requestedAt: NOW,
              idempotency: idempotencyFor()
            },
            withoutStart,
            patientBookingGuard
          )
        )
      ).toBe('TRANSITION_NOT_ALLOWED');
    }
  });

  it('reports another patient’s appointment as not found, never as a closed window', () => {
    expect(
      codeOf(() =>
        plan('cancel', AT_CUTOFF, { expectedPatientId: 'patient_other' })
      )
    ).toBe('APPOINTMENT_NOT_FOUND');
    expect(
      codeOf(() =>
        plan('cancel', BEFORE_CUTOFF, { expectedPatientId: 'patient_other' })
      )
    ).toBe('APPOINTMENT_NOT_FOUND');
  });

  it('judges the window before the status rule, as the caller did before the move into the transaction', () => {
    expect(
      codeOf(() =>
        plan(
          'cancel',
          AT_CUTOFF,
          { expectedPatientId: 'patient_001' },
          { status: 'cancelled' }
        )
      )
    ).toBe('CANCELLATION_WINDOW_CLOSED');
  });
});

describe('complete without NHI card', () => {
  const plan = (
    transition: AppointmentTransition,
    status: AppointmentStatusValue
  ) =>
    planTransition(
      {
        appointmentId: 'appointment_001',
        transition,
        nhiCardMissing: true,
        audit,
        requestedAt: NOW,
        idempotency: idempotencyFor()
      },
      { ...appointment, status },
      patientBookingGuard
    );

  it('completes an arrived appointment, flags the card and audits it separately', () => {
    const planned = plan('complete', 'arrived');
    expect(planned.nextStatus).toBe('completed');
    expect(planned.completedAt).toBe(NOW);
    expect(planned.nhiCardMissing).toBe(true);
    expect(planned.auditEvent.action).toBe(
      'appointment_completed_without_nhi_card'
    );
  });

  it('never sets the flag on an ordinary completion', () => {
    const planned = request('complete', { status: 'arrived' }).plan();
    expect(planned.nhiCardMissing).toBeUndefined();
    expect(planned.auditEvent.action).toBe('appointment_completed');
  });

  it('keeps the arrived-only rule and rejects the flag on other transitions', () => {
    expect(codeOf(() => plan('complete', 'confirmed'))).toBe(
      'TRANSITION_NOT_ALLOWED'
    );
    expect(codeOf(() => plan('cancel', 'confirmed'))).toBe('INVALID_VALUE');
  });
});

describe('planNoShowCorrection (C-03)', () => {
  const noShow: AppointmentSnapshot = {
    ...appointment,
    status: 'no_show',
    startsAt: '2030-01-02T04:00:00.000Z'
  };
  const freeSlot: SlotSnapshot = {
    id: noShow.slotId,
    kind: 'initial',
    startsAt: '2030-01-02T04:00:00.000Z'
  };
  const sameDay = '2030-01-02T10:00:00.000Z';
  const oneOther: PatientBookingGuardSnapshot = {
    activeAppointmentIds: ['appointment_other'],
    updatedAt: NOW
  };
  const correct = (
    patch: {
      appointment?: AppointmentSnapshot | undefined;
      slot?: SlotSnapshot | undefined;
      guard?: PatientBookingGuardSnapshot | undefined;
      requestedAt?: string;
      reasonCode?: string | null;
      restoreTo?: 'confirmed' | 'arrived';
    } = {}
  ) =>
    planNoShowCorrection(
      {
        appointmentId: noShow.id,
        restoreTo: patch.restoreTo ?? 'arrived',
        audit: {
          ...audit,
          reasonCode:
            patch.reasonCode === undefined
              ? 'no_show_staff_error'
              : patch.reasonCode
        },
        requestedAt: patch.requestedAt ?? sameDay,
        idempotency: {
          ...idempotencyFor(),
          scope: `appointment:${noShow.id}:correct-no-show`
        }
      },
      'appointment' in patch ? patch.appointment : noShow,
      'slot' in patch ? patch.slot : freeSlot,
      'guard' in patch ? patch.guard : oneOther
    );

  it('re-takes the slot and the guard entry and projects the restored status', () => {
    const plan = correct();
    expect(plan).toMatchObject({
      nextStatus: 'arrived',
      reserveSlotId: noShow.slotId
    });
    expect(plan.patientBookingGuard).toEqual({
      action: 'retain',
      guard: {
        activeAppointmentIds: ['appointment_other', noShow.id],
        updatedAt: sameDay
      }
    });
    expect(plan.auditEvent).toMatchObject({
      action: 'appointment_no_show_corrected',
      reasonCode: 'no_show_staff_error',
      before: { status: 'no_show', slotId: noShow.slotId },
      after: { status: 'arrived', slotId: noShow.slotId }
    });
    expect(plan.outboxJob.appointmentStatus).toBe('arrived');
  });

  it('works when the guard document is gone and when the slot is still named for it', () => {
    expect(correct({ guard: undefined }).patientBookingGuard).toMatchObject({
      guard: { activeAppointmentIds: [noShow.id] }
    });
    expect(
      correct({ slot: { ...freeSlot, reservationId: noShow.id } }).nextStatus
    ).toBe('arrived');
  });

  it.each([
    [
      'not a no-show',
      { appointment: { ...noShow, status: 'confirmed' as const } },
      'TRANSITION_NOT_ALLOWED'
    ],
    ['missing', { appointment: undefined }, 'APPOINTMENT_NOT_FOUND'],
    [
      'previous Taipei day',
      { requestedAt: '2030-01-03T16:30:00.000Z' },
      'NO_SHOW_CORRECTION_NOT_SAME_DAY'
    ],
    [
      'next Taipei day',
      { requestedAt: '2030-01-02T16:30:00.000Z' },
      'NO_SHOW_CORRECTION_NOT_SAME_DAY'
    ],
    [
      'no start time',
      { appointment: { ...noShow, startsAt: undefined } },
      'NO_SHOW_CORRECTION_NOT_SAME_DAY'
    ],
    [
      'slot taken by someone else',
      { slot: { ...freeSlot, reservationId: 'appointment_other' } },
      'SLOT_UNAVAILABLE'
    ],
    ['slot off the grid', { slot: undefined }, 'SLOT_UNAVAILABLE'],
    [
      'kind mismatch',
      { slot: { ...freeSlot, kind: 'follow_up' as const } },
      'BOOKING_KIND_MISMATCH'
    ],
    [
      'patient at the limit',
      { guard: { activeAppointmentIds: ['a_1', 'a_2'], updatedAt: NOW } },
      'DUPLICATE_ACTIVE_BOOKING'
    ],
    ['free text reason', { reasonCode: 'oops I pressed it' }, 'INVALID_VALUE'],
    ['unknown reason', { reasonCode: 'other' }, 'INVALID_VALUE'],
    ['no reason', { reasonCode: null }, 'INVALID_VALUE'],
    ['bad target', { restoreTo: 'completed' as never }, 'INVALID_VALUE']
  ])('rejects %s', (_name, patch, code) => {
    expect(codeOf(() => correct(patch))).toBe(code);
  });

  it('accepts both closed reasons', () => {
    for (const reasonCode of [
      'no_show_staff_error',
      'no_show_patient_arrived_late'
    ]) {
      expect(correct({ reasonCode }).auditEvent.reasonCode).toBe(reasonCode);
    }
  });
});
