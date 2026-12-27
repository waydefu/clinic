import { describe, expect, it } from 'vitest';

import { AuditActionSchema, AuditEventV2Schema } from './audit.js';

const EVENT = {
  eventId: 'audit_appointment_001_confirmed',
  occurredAt: '2026-07-23T15:00:00.000Z',
  actorId: 'actor_001',
  actorRole: 'test_front_desk',
  action: 'appointment_confirmed',
  resourceType: 'appointment',
  resourceId: 'appointment_001',
  before: null,
  after: {
    status: 'confirmed',
    slotId: 'slot_001'
  },
  reasonCode: null,
  result: 'succeeded',
  correlationId: 'corr_001',
  source: 'api',
  policyVersion: null,
  schemaVersion: 2
} as const;

describe('AuditEventV2Schema', () => {
  it('preserves the v2 action vocabulary and order', () => {
    expect(AuditActionSchema.options).toEqual([
      'appointment_confirmed',
      'cancellation_requested',
      'appointment_cancelled',
      'appointment_arrived',
      'appointment_completed',
      'appointment_no_show',
      'appointment_rescheduled',
      'appointment_deleted',
      'follow_up_decided',
      'appointment_completed_without_nhi_card',
      'appointment_notes_updated',
      'appointment_nhi_card_missing_recorded',
      'appointment_nhi_card_missing_cleared',
      'schedule_published',
      'case_manager_assigned',
      'case_manager_reassigned',
      'payroll_period_closed',
      'payroll_adjustment_recorded',
      'appointment_no_show_corrected',
      'appointment_arrival_corrected',
      'appointment_consultant_assigned',
      'consultant_created',
      'consultant_updated',
      'patient_flag_set',
      'patient_flag_cleared',
      'identity_review_not_same_person',
      'identity_review_old_record_deleted',
      'contact_outcome_recorded',
      'contact_owner_changed',
      'announcement_saved',
      'calendar_takeover_notice_acknowledged'
    ]);
  });

  it('records a contact change as codes and a revision only', () => {
    const before = {
      revision: 1,
      lastOutcome: null,
      open: true,
      ownerConsultantId: null
    } as const;
    const event = {
      ...EVENT,
      action: 'contact_outcome_recorded',
      before,
      after: {
        revision: 2,
        lastOutcome: 'reached',
        open: false,
        ownerConsultantId: 'consultant_001'
      }
    } as const;
    expect(AuditEventV2Schema.parse(event)).toEqual(event);
    expect(
      AuditEventV2Schema.parse({ ...event, action: 'contact_owner_changed' })
    ).toBeDefined();
    for (const broken of [
      { ...event, before: null },
      { ...event, resourceType: 'consultant' },
      { ...event, after: { ...event.after, phone: '0900000000' } },
      { ...event, after: { ...event.after, lastOutcome: 'maybe' } }
    ])
      expect(AuditEventV2Schema.safeParse(broken).success).toBe(false);
  });

  it('records an acknowledged takeover notice as a reason code, with no state', () => {
    const event = {
      ...EVENT,
      action: 'calendar_takeover_notice_acknowledged',
      after: null,
      reasonCode: 'event_gone'
    } as const;
    expect(AuditEventV2Schema.parse(event)).toEqual(event);
    for (const broken of [
      { ...event, reasonCode: null },
      { ...event, reasonCode: 'synthetic_reason' },
      { ...event, resourceType: 'schedule' },
      { ...event, before: EVENT.after },
      { ...event, after: EVENT.after }
    ])
      expect(AuditEventV2Schema.safeParse(broken).success).toBe(false);
  });

  it('records a consultant assignment by opaque id, never by name', () => {
    const state = { status: 'confirmed', slotId: 'slot_001' } as const;
    const event = {
      ...EVENT,
      action: 'appointment_consultant_assigned',
      before: { ...state, consultantId: null },
      after: { ...state, consultantId: 'consultant_001' }
    } as const;
    expect(AuditEventV2Schema.parse(event)).toEqual(event);
    expect(
      AuditEventV2Schema.safeParse({ ...event, after: state }).success
    ).toBe(false);
    expect(
      AuditEventV2Schema.safeParse({
        ...event,
        after: { ...event.after, displayName: '林虛構' }
      }).success
    ).toBe(false);
  });

  it('records a patient flag change as a boolean on the appointment', () => {
    const off = {
      status: 'cancelled',
      slotId: 'slot_001',
      patientFlagged: false
    } as const;
    const on = { ...off, patientFlagged: true } as const;
    const set = {
      ...EVENT,
      action: 'patient_flag_set',
      before: off,
      after: on
    } as const;
    const cleared = {
      ...set,
      action: 'patient_flag_cleared',
      before: on,
      after: off
    } as const;
    expect(AuditEventV2Schema.parse(set)).toEqual(set);
    expect(AuditEventV2Schema.parse(cleared)).toEqual(cleared);
    for (const broken of [
      { ...set, after: off },
      { ...cleared, after: on },
      { ...set, before: null },
      { ...set, resourceType: 'case' },
      { ...set, after: { ...on, name: '合成患者甲' } }
    ])
      expect(AuditEventV2Schema.safeParse(broken).success).toBe(false);
  });

  it.each([
    'identity_review_not_same_person',
    'identity_review_old_record_deleted'
  ])('records %s as the flag coming off, with a reason', (action) => {
    const state = { status: 'confirmed', slotId: 'slot_001' } as const;
    const event = {
      ...EVENT,
      action,
      before: { ...state, identityReviewRequired: true },
      after: { ...state, identityReviewRequired: false },
      reasonCode: 'identity_never_visited'
    };
    expect(AuditEventV2Schema.parse(event)).toEqual(event);
    for (const broken of [
      { ...event, reasonCode: null },
      { ...event, after: { ...state, identityReviewRequired: true } },
      { ...event, before: state },
      { ...event, after: { ...event.after, patientId: 'patient_001' } }
    ])
      expect(AuditEventV2Schema.safeParse(broken).success).toBe(false);
  });

  it('records roster changes as the active flag only', () => {
    const created = {
      ...EVENT,
      action: 'consultant_created',
      resourceType: 'consultant',
      resourceId: 'consultant_001',
      before: null,
      after: { active: true }
    } as const;
    const updated = {
      ...created,
      action: 'consultant_updated',
      before: { active: true },
      after: { active: false }
    } as const;
    expect(AuditEventV2Schema.parse(created)).toEqual(created);
    expect(AuditEventV2Schema.parse(updated)).toEqual(updated);
    for (const broken of [
      { ...created, before: { active: true } },
      { ...updated, before: null },
      { ...updated, resourceType: 'appointment' },
      { ...updated, after: { active: false, displayName: '林虛構' } }
    ])
      expect(AuditEventV2Schema.safeParse(broken).success).toBe(false);
  });

  it('accepts the complete v2 envelope', () => {
    expect(AuditEventV2Schema.parse(EVENT)).toEqual(EVENT);
  });

  it('rejects an unknown action without widening the audit vocabulary', () => {
    expect(
      AuditEventV2Schema.safeParse({
        ...EVENT,
        action: 'synthetic_unknown_action'
      }).success
    ).toBe(false);
  });

  it.each([
    ['patient name', { fullName: 'Synthetic Patient' }],
    ['phone number', { mobileE164: '+15555550123' }],
    ['patient identifier', { patientId: 'patient_001' }],
    ['free text', { notes: 'Do not copy this into audit.' }]
  ])('rejects %s in before/after state', (_caseName, privateField) => {
    expect(
      AuditEventV2Schema.safeParse({
        ...EVENT,
        after: { ...EVENT.after, ...privateField }
      }).success
    ).toBe(false);
  });

  // 刪除事件是那筆預約唯一留下來的東西：沒有後狀態，但必須留下刪除前的
  // 狀態與理由，否則稽核只知道「有東西被刪了」。
  it('carries a deletion as before-state plus reason, with no after-state', () => {
    const deletion = {
      ...EVENT,
      eventId: 'audit_appointment_001_deleted',
      action: 'appointment_deleted',
      before: { status: 'confirmed', slotId: 'slot_001' },
      after: null,
      reasonCode: 'duplicate_record'
    } as const;

    expect(AuditEventV2Schema.parse(deletion)).toEqual(deletion);
    expect(
      AuditEventV2Schema.safeParse({
        ...deletion,
        reasonCode: 'wrong patient 王小明'
      }).success
    ).toBe(false);
    expect(
      AuditEventV2Schema.safeParse({ ...deletion, reasonCode: null }).success
    ).toBe(false);
    expect(
      AuditEventV2Schema.safeParse({
        ...deletion,
        after: { status: 'cancelled', slotId: 'slot_001' }
      }).success
    ).toBe(false);
  });

  it('enforces action-specific resource and state branches', () => {
    const scheduleEvent = {
      ...EVENT,
      eventId: 'audit_schedule_v1',
      action: 'schedule_published',
      resourceType: 'schedule',
      resourceId: 'schedule',
      before: { version: 0, slotCount: 0 },
      after: { version: 1, slotCount: 12 }
    } as const;
    const followUpEvent = {
      ...EVENT,
      eventId: 'audit_appointment_001_follow_up',
      action: 'follow_up_decided',
      before: null,
      after: {
        followUpStatus: 'required',
        dueAt: '2030-01-02T04:15:00.000Z'
      }
    } as const;

    expect(AuditEventV2Schema.safeParse(scheduleEvent).success).toBe(true);
    expect(AuditEventV2Schema.safeParse(followUpEvent).success).toBe(true);
    expect(
      AuditEventV2Schema.safeParse({
        ...scheduleEvent,
        resourceType: 'appointment'
      }).success
    ).toBe(false);
    expect(
      AuditEventV2Schema.safeParse({
        ...scheduleEvent,
        after: EVENT.after
      }).success
    ).toBe(false);
    expect(
      AuditEventV2Schema.safeParse({
        ...followUpEvent,
        after: EVENT.after
      }).success
    ).toBe(false);
  });

  it('enforces case-assignment resource and state branches', () => {
    const assigned = {
      ...EVENT,
      eventId: 'audit_case_001',
      action: 'case_manager_assigned',
      resourceType: 'case',
      resourceId: 'patient_001',
      before: null,
      after: {
        managerId: 'manager_alpha',
        activeFrom: '2026-07-01T00:00:00.000Z',
        activeUntil: null
      }
    } as const;
    const reassigned = {
      ...assigned,
      eventId: 'audit_case_002',
      action: 'case_manager_reassigned',
      before: {
        managerId: 'manager_alpha',
        activeFrom: '2026-07-01T00:00:00.000Z',
        activeUntil: '2026-07-20T00:00:00.000Z'
      }
    } as const;

    expect(AuditEventV2Schema.safeParse(assigned).success).toBe(true);
    expect(AuditEventV2Schema.safeParse(reassigned).success).toBe(true);
    // A first assignment cannot carry a before state.
    expect(
      AuditEventV2Schema.safeParse({ ...assigned, before: reassigned.before })
        .success
    ).toBe(false);
    // The case resource type is mandatory for these actions.
    expect(
      AuditEventV2Schema.safeParse({ ...assigned, resourceType: 'appointment' })
        .success
    ).toBe(false);
    // No patient contact field may ride along in the state.
    expect(
      AuditEventV2Schema.safeParse({
        ...assigned,
        after: { ...assigned.after, fullName: '王小明' }
      }).success
    ).toBe(false);
  });

  it('enforces payroll close and adjustment branches', () => {
    const closed = {
      ...EVENT,
      eventId: 'audit_payroll_close_001',
      action: 'payroll_period_closed',
      resourceType: 'payroll',
      resourceId: 'payroll_manager_alpha_2026-08',
      before: { payrollPeriod: '2026-08', status: 'open', creditCount: 2 },
      after: { payrollPeriod: '2026-08', status: 'locked', creditCount: 2 }
    } as const;
    const adjusted = {
      ...closed,
      eventId: 'audit_payroll_adjust_001',
      action: 'payroll_adjustment_recorded',
      before: { payrollPeriod: '2026-08', status: 'locked', creditCount: 2 },
      after: { payrollPeriod: '2026-08', status: 'locked', creditCount: 3 },
      reasonCode: 'late_completion'
    } as const;

    expect(AuditEventV2Schema.safeParse(closed).success).toBe(true);
    expect(AuditEventV2Schema.safeParse(adjusted).success).toBe(true);
    // A close must move open -> locked.
    expect(
      AuditEventV2Schema.safeParse({
        ...closed,
        before: { payrollPeriod: '2026-08', status: 'locked', creditCount: 2 }
      }).success
    ).toBe(false);
    // An adjustment must carry a reason.
    expect(
      AuditEventV2Schema.safeParse({ ...adjusted, reasonCode: null }).success
    ).toBe(false);
  });

  it('requires payroll evidence to be continuous, not merely well-shaped', () => {
    const closed = {
      ...EVENT,
      eventId: 'audit_payroll_close_002',
      action: 'payroll_period_closed',
      resourceType: 'payroll',
      resourceId: 'payroll_manager_alpha_2026-08',
      before: { payrollPeriod: '2026-08', status: 'open', creditCount: 2 },
      after: { payrollPeriod: '2026-08', status: 'locked', creditCount: 2 }
    } as const;
    const adjusted = {
      ...closed,
      eventId: 'audit_payroll_adjust_002',
      action: 'payroll_adjustment_recorded',
      before: { payrollPeriod: '2026-08', status: 'locked', creditCount: 2 },
      after: { payrollPeriod: '2026-08', status: 'locked', creditCount: 3 },
      reasonCode: 'late_completion'
    } as const;

    // 一個事件只能描述一個薪資期間。前後期間不同的話，這筆證據講的是兩件事。
    expect(
      AuditEventV2Schema.safeParse({
        ...closed,
        after: { payrollPeriod: '2026-09', status: 'locked', creditCount: 2 }
      }).success
    ).toBe(false);
    expect(
      AuditEventV2Schema.safeParse({
        ...adjusted,
        after: { payrollPeriod: '2026-09', status: 'locked', creditCount: 3 }
      }).success
    ).toBe(false);

    // 關帳是把總數凍結，不是改變它。
    expect(
      AuditEventV2Schema.safeParse({
        ...closed,
        after: { payrollPeriod: '2026-08', status: 'locked', creditCount: 5 }
      }).success
    ).toBe(false);

    // 反過來，沒有改變總數的 adjustment 沒有存在的理由。
    expect(
      AuditEventV2Schema.safeParse({
        ...adjusted,
        after: { payrollPeriod: '2026-08', status: 'locked', creditCount: 2 }
      }).success
    ).toBe(false);
  });

  it('rejects incomplete or legacy audit envelopes', () => {
    const { correlationId: _missing, ...withoutCorrelation } = EVENT;
    expect(AuditEventV2Schema.safeParse(withoutCorrelation).success).toBe(
      false
    );
    expect(
      AuditEventV2Schema.safeParse({ ...EVENT, schemaVersion: 1 }).success
    ).toBe(false);
  });

  it('accepts the IP-001 privacy identifier and rejects an opaque stand-in', () => {
    expect(
      AuditEventV2Schema.parse({ ...EVENT, policyVersion: 'privacy-v1' })
        .policyVersion
    ).toBe('privacy-v1');
    expect(
      AuditEventV2Schema.safeParse({
        ...EVENT,
        policyVersion: 'not-a-policy-version'
      }).success
    ).toBe(false);
  });

  it('accepts an arrival correction with its closed reason code', () => {
    const event = {
      ...EVENT,
      action: 'appointment_arrival_corrected',
      before: { status: 'arrived', slotId: 'slot_001' },
      after: { status: 'confirmed', slotId: 'slot_001' },
      reasonCode: 'arrival_wrong_patient'
    };
    expect(AuditEventV2Schema.parse(event)).toEqual(event);
    expect(
      AuditEventV2Schema.safeParse({ ...event, after: null }).success
    ).toBe(false);
  });

  it.each([
    'appointment_completed_without_nhi_card',
    'appointment_notes_updated',
    'appointment_nhi_card_missing_recorded',
    'appointment_nhi_card_missing_cleared'
  ] as const)('requires the appointment and both states of %s', (action) => {
    const event = {
      ...EVENT,
      action,
      before: { status: 'arrived', slotId: 'slot_001' },
      after: { status: 'completed', slotId: 'slot_001' }
    };
    expect(AuditEventV2Schema.parse(event)).toEqual(event);
    for (const broken of [
      { ...event, resourceType: 'schedule' },
      { ...event, before: null },
      { ...event, after: null },
      { ...event, after: { version: 1, slotCount: 2 } }
    ])
      expect(AuditEventV2Schema.safeParse(broken).success).toBe(false);
  });

  it.each([
    ['appointment_no_show_corrected', 'no_show', 'no_show_staff_error'],
    ['appointment_arrival_corrected', 'arrived', 'arrival_wrong_patient']
  ] as const)(
    'refuses %s without its own closed reason',
    (action, status, reasonCode) => {
      const event = {
        ...EVENT,
        action,
        before: { status, slotId: 'slot_001' },
        after: { status: 'confirmed', slotId: 'slot_001' },
        reasonCode
      };
      expect(AuditEventV2Schema.parse(event)).toEqual(event);
      const otherReason =
        action === 'appointment_no_show_corrected'
          ? 'arrival_wrong_patient'
          : 'no_show_staff_error';
      for (const broken of [null, 'something_else', otherReason])
        expect(
          AuditEventV2Schema.safeParse({ ...event, reasonCode: broken }).success
        ).toBe(false);
    }
  );

  it('lets a creation carry only the pre-launch code as its reason', () => {
    expect(
      AuditEventV2Schema.safeParse({
        ...EVENT,
        reasonCode: 'pre_launch_patient'
      }).success
    ).toBe(true);
    expect(
      AuditEventV2Schema.safeParse({ ...EVENT, reasonCode: 'something_else' })
        .success
    ).toBe(false);
  });

  it('accepts a no-show correction with its closed reason code', () => {
    const event = {
      ...EVENT,
      action: 'appointment_no_show_corrected',
      before: { status: 'no_show', slotId: 'slot_001' },
      after: { status: 'arrived', slotId: 'slot_001' },
      reasonCode: 'no_show_staff_error'
    };
    expect(AuditEventV2Schema.parse(event)).toEqual(event);
    expect(
      AuditEventV2Schema.safeParse({ ...event, after: null }).success
    ).toBe(false);
  });
});
