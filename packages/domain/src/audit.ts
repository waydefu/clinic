import type { AppointmentStatusValue } from './appointment-rules.js';
import type { ContactOutcome } from './contact-list.js';
import { DomainError } from './errors.js';
import { assertUtcTimestamp } from './timestamp.js';

export const AUDIT_SCHEMA_VERSION = 2 as const;

/**
 * OWNER-ANSWERS-2026-12-17: the `reasonCode` of the `appointment_confirmed`
 * event for a follow-up that staff registered for a patient who came before
 * the system existed. A code only, never a person's data.
 */
export const PRE_LAUNCH_PATIENT_AUDIT_REASON = 'pre_launch_patient';

export type AuditAction =
  | 'appointment_confirmed'
  | 'cancellation_requested'
  | 'appointment_arrived'
  | 'appointment_cancelled'
  | 'appointment_completed'
  | 'appointment_no_show'
  /** C-03: a manager restored a `no_show` appointment; `reasonCode` is the closed reason. */
  | 'appointment_no_show_corrected'
  /** OWNER-ANSWERS-2026-12-17: a manager took an arrival back to `confirmed`; `reasonCode` is the closed reason. */
  | 'appointment_arrival_corrected'
  | 'appointment_rescheduled'
  /**
   * Deleting a record removes it from the operational view; the audit event is
   * the only remaining trace, so it must survive the resource it describes.
   * `after` is null for this action — there is no post-state to record.
   */
  | 'appointment_deleted'
  | 'follow_up_decided'
  /** Staff operational note edited; the note content is never part of the event. */
  | 'appointment_completed_without_nhi_card'
  | 'appointment_notes_updated'
  /** NHI-CARD-CORRECTION-2026-12-27: the missing-card mark set or taken off after the visit. */
  | 'appointment_nhi_card_missing_recorded'
  | 'appointment_nhi_card_missing_cleared'
  /** Resource is the schedule, not an appointment; state is version + slot count. */
  | 'schedule_published'
  /**
   * Case-manager assignment is effective-dated. A reassignment closes the
   * previous period and opens a new one; it never overwrites history, so the
   * two actions are distinct and the `case` resource is the patient it follows.
   */
  | 'case_manager_assigned'
  | 'case_manager_reassigned'
  /**
   * Locking a payroll period freezes its snapshot; afterwards only a reasoned
   * adjustment may change it. The resource is the period, not an appointment.
   */
  | 'payroll_period_closed'
  | 'payroll_adjustment_recorded'
  /** Consultant assigned, changed or cleared until the visit is completed; not a case manager. */
  | 'appointment_consultant_assigned'
  /** Roster entry; the resource is the consultant and the name is never included. */
  | 'consultant_created'
  | 'consultant_updated'
  /** 主管標記或解除標記這位病人；resource 是操作時的那筆預約，不記病人編號或原因。 */
  | 'patient_flag_set'
  | 'patient_flag_cleared'
  /** 「待櫃台確認」拿掉：不是同一人，或舊資料已刪除；不記封存資料的編號。 */
  | 'identity_review_not_same_person'
  | 'identity_review_old_record_deleted'
  /** CONTACT-TASKS-2026-12-17：登記一通聯絡的結果，或轉交給別的諮詢師；只記代碼。 */
  | 'contact_outcome_recorded'
  | 'contact_owner_changed'
  /** 客人預約頁公告存檔；只記狀態、版本與字數。 */
  | 'announcement_saved';

export type AuditSource = 'api' | 'system' | 'worker';

/**
 * What the event is about. Audit v2 originally modelled appointments only;
 * publishing a schedule is the first non-appointment write that has to be
 * explainable after the fact, so the resource is now named rather than assumed.
 * `case` and `payroll` join it for the effective-dated assignment and the
 * period-close/adjustment governance writes.
 */
export type AuditResourceType =
  | 'appointment'
  | 'schedule'
  | 'case'
  | 'payroll'
  | 'consultant'
  | 'announcement';

export interface AuditContext {
  readonly actorId: string;
  /**
   * Opaque server-verified role identifier. D-006 approved the baseline role
   * policy, but Stage 2 C2/C4 claims mapping and enforcement are not implemented;
   * the domain deliberately does not guess provider-specific values.
   */
  readonly actorRole: string;
  readonly correlationId: string;
  readonly source: AuditSource;
  readonly reasonCode: string | null;
  readonly policyVersion: string | null;
}

export interface AuditAppointmentState {
  readonly status: AppointmentStatusValue;
  readonly slotId: string;
}

/** 諮詢師指派的前後狀態。只記不透明識別碼，null 表示未指派；不記姓名。 */
export interface AuditConsultantAssignmentState extends AuditAppointmentState {
  readonly consultantId: string | null;
}

/** 病人標記的前後狀態；只記有沒有標記。 */
export interface AuditPatientFlagState extends AuditAppointmentState {
  readonly patientFlagged: boolean;
}

/** 「待櫃台確認」的前後狀態；只記還有沒有標。 */
export interface AuditIdentityReviewState extends AuditAppointmentState {
  readonly identityReviewRequired: boolean;
}

/**
 * 聯絡清單項目的前後狀態：版本、最近一次結果代碼、有沒有結束、誰在追。沒有
 * 姓名、電話或自由文字的欄位。
 */
export interface AuditContactState {
  readonly revision: number;
  readonly lastOutcome: ContactOutcome | null;
  readonly open: boolean;
  readonly ownerConsultantId: string | null;
}

/** 公告的前後狀態：草稿或已發布、版本、字數；不記標題與內文。 */
export interface AuditAnnouncementState {
  readonly status: 'draft' | 'published';
  readonly revision: number;
  readonly characters: number;
}

/** 名單項目的前後狀態。前後相同代表只改了名稱，名稱本身不進稽核。 */
export interface AuditConsultantState {
  readonly active: boolean;
}

/** 排班發布的前後狀態。版本與時段數足以說明「改了什麼規模」，且不含任何患者資料。 */
export interface AuditScheduleState {
  readonly version: number;
  readonly slotCount: number;
}

/** 回診決定的前後狀態。`dueAt` 是 UTC 時間點，不需要也不得帶入病患資訊。 */
export interface AuditFollowUpState {
  readonly followUpStatus: 'required' | 'not_required';
  readonly dueAt: string | null;
}

/**
 * 個管指派的前後狀態。managerId 是不透明的員工識別碼，activeFrom/activeUntil
 * 為 UTC 時間點；沒有病患姓名或聯絡欄位可放進來。resourceId 記的是病患，本身
 * 也是不透明識別碼。
 */
export interface AuditCaseAssignmentState {
  readonly managerId: string;
  readonly activeFrom: string;
  readonly activeUntil: string | null;
}

/**
 * 薪資期間的前後狀態。只記期間、鎖定與否與 credit 筆數，足以說明一次結算或
 * 調整的規模，且不含任何病患或金額細節。
 */
export interface AuditPayrollState {
  readonly payrollPeriod: string;
  readonly status: 'open' | 'locked';
  readonly creditCount: number;
}

/**
 * 稽核只記錄足以解釋一次變更的最小狀態。每一種形狀都刻意窄——姓名、電話、
 * 身分證、備註都沒有欄位可以放進來，因此 PII 不可能經由稽核外流。
 */
export type AuditResourceState =
  | AuditAppointmentState
  | AuditScheduleState
  | AuditFollowUpState
  | AuditCaseAssignmentState
  | AuditPayrollState
  | AuditConsultantAssignmentState
  | AuditConsultantState
  | AuditPatientFlagState
  | AuditIdentityReviewState
  | AuditContactState
  | AuditAnnouncementState;

export interface AuditEventV2 {
  readonly eventId: string;
  readonly occurredAt: string;
  readonly actorId: string;
  readonly actorRole: string;
  readonly action: AuditAction;
  readonly resourceType: AuditResourceType;
  readonly resourceId: string;
  readonly before: AuditResourceState | null;
  readonly after: AuditResourceState | null;
  readonly reasonCode: string | null;
  readonly result: 'succeeded' | 'denied' | 'failed';
  readonly correlationId: string;
  readonly source: AuditSource;
  readonly policyVersion: string | null;
  readonly schemaVersion: typeof AUDIT_SCHEMA_VERSION;
}

interface PlanAuditEventInput {
  readonly eventId: string;
  readonly occurredAt: string;
  readonly action: AuditAction;
  readonly resourceType: AuditResourceType;
  readonly resourceId: string;
  readonly before: AuditResourceState | null;
  readonly after: AuditResourceState | null;
  readonly context: AuditContext;
}

function assertOpaqueIdentifier(value: string, fieldName: string): void {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(value)) {
    throw new DomainError(
      'INVALID_VALUE',
      `${fieldName} must be an opaque identifier.`
    );
  }
}

function assertAuditEventId(value: string): void {
  if (!/^[A-Za-z0-9_-]{1,512}$/.test(value)) {
    throw new DomainError(
      'INVALID_VALUE',
      'audit.eventId must be an opaque audit identifier.'
    );
  }
}

function assertNullableOpaqueIdentifier(
  value: string | null,
  fieldName: string
): void {
  if (value !== null) assertOpaqueIdentifier(value, fieldName);
}

/**
 * Produces the strict, privacy-minimised v2 event written in the same
 * transaction as its appointment mutation.
 */
export function planAuditEvent(input: PlanAuditEventInput): AuditEventV2 {
  assertAuditEventId(input.eventId);
  assertOpaqueIdentifier(input.resourceId, 'audit.resourceId');
  assertOpaqueIdentifier(input.context.actorId, 'audit.actorId');
  assertOpaqueIdentifier(input.context.actorRole, 'audit.actorRole');
  assertOpaqueIdentifier(input.context.correlationId, 'audit.correlationId');
  assertNullableOpaqueIdentifier(input.context.reasonCode, 'audit.reasonCode');
  assertNullableOpaqueIdentifier(
    input.context.policyVersion,
    'audit.policyVersion'
  );
  assertUtcTimestamp(input.occurredAt, 'audit.occurredAt');

  return {
    eventId: input.eventId,
    occurredAt: input.occurredAt,
    actorId: input.context.actorId,
    actorRole: input.context.actorRole,
    action: input.action,
    resourceType: input.resourceType,
    resourceId: input.resourceId,
    before: input.before,
    after: input.after,
    reasonCode: input.context.reasonCode,
    result: 'succeeded',
    correlationId: input.context.correlationId,
    source: input.context.source,
    policyVersion: input.context.policyVersion,
    schemaVersion: AUDIT_SCHEMA_VERSION
  };
}
