import { z } from 'zod';

import {
  AppointmentStatusSchema,
  ArrivalCorrectionReasonSchema,
  NoShowCorrectionReasonSchema
} from './appointments.js';
import { CalendarTakeoverManualReasonSchema } from './calendar-takeover.js';
import {
  OpaqueIdentifierSchema,
  PolicyVersionSchema,
  UtcIsoTimestampSchema
} from './common.js';

export const AuditActionSchema = z.enum([
  'appointment_confirmed',
  'cancellation_requested',
  'appointment_cancelled',
  'appointment_arrived',
  'appointment_completed',
  'appointment_no_show',
  'appointment_rescheduled',
  // Deletion removes the appointment, so this event is the only surviving
  // record of it. `after` is null and `reasonCode` is never null for it.
  'appointment_deleted',
  'follow_up_decided',
  // Staff operational note edited; carries no note content.
  'appointment_completed_without_nhi_card',
  'appointment_notes_updated',
  'appointment_nhi_card_missing_recorded',
  'appointment_nhi_card_missing_cleared',
  // The only action whose resource is the schedule rather than an appointment.
  'schedule_published',
  // Effective-dated case-manager assignment; the resource is the patient it
  // follows. A reassignment closes the prior period and never overwrites it.
  'case_manager_assigned',
  'case_manager_reassigned',
  // Payroll governance; the resource is the period. An adjustment is the only
  // action that changes a closed total, so it always carries a reasonCode.
  'payroll_period_closed',
  'payroll_adjustment_recorded',
  // C-03: a manager restored a no-show; reasonCode is the closed correction reason.
  'appointment_no_show_corrected',
  // OWNER-ANSWERS-2026-12-17: a manager took an arrival back to confirmed; reasonCode is the closed reason.
  'appointment_arrival_corrected',
  // Assigned, changed or cleared until the visit is completed. Not a case manager.
  'appointment_consultant_assigned',
  // Roster entry; the resource is the consultant, the name is never included.
  'consultant_created',
  'consultant_updated',
  // A manager marked the person, or cleared the mark. The resource is the
  // appointment it was done from; no patient id, name or reason.
  'patient_flag_set',
  'patient_flag_cleared',
  // IDENTITY-REVIEW-EXITS-2026-12-23: the "counter must confirm" flag was taken
  // off. No patient id, name, phone or archived record is included.
  'identity_review_not_same_person',
  'identity_review_old_record_deleted',
  // CONTACT-TASKS-2026-12-17: a call result, or the contact moved to another
  // consultant. Codes and revision only; the resource is the appointment (for a
  // follow-up not yet booked, the visit that produced it).
  'contact_outcome_recorded',
  'contact_owner_changed',
  // The customer-page announcement was saved. Status, revision and length only.
  'announcement_saved',
  // OWNER-ANSWERS-2026-12-27: staff cleared the "Calendar could not be taken
  // over" notice of a booking. reasonCode is why; no state, name or title.
  'calendar_takeover_notice_acknowledged'
]);

export const AuditResourceTypeSchema = z.enum([
  'appointment',
  'schedule',
  'case',
  'payroll',
  'consultant',
  'announcement'
]);

export const AuditSourceSchema = z.enum(['api', 'system', 'worker']);

const AuditEventIdentifierSchema = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[A-Za-z0-9_-]+$/);

/**
 * Audit state is deliberately narrower than an appointment document. It is
 * enough to explain a state/slot change and cannot carry patient PII.
 */
export const AuditAppointmentStateSchema = z
  .object({
    status: AppointmentStatusSchema,
    slotId: OpaqueIdentifierSchema
  })
  .strict();

/** The assigned consultant is an opaque id; null is "none assigned". */
export const AuditConsultantAssignmentStateSchema =
  AuditAppointmentStateSchema.extend({
    consultantId: OpaqueIdentifierSchema.nullable()
  });

/** The mark on the person, seen from the appointment it was changed on. */
export const AuditPatientFlagStateSchema = AuditAppointmentStateSchema.extend({
  patientFlagged: z.boolean()
});

/** The "counter must confirm" flag, seen from the appointment it was settled on. */
export const AuditIdentityReviewStateSchema =
  AuditAppointmentStateSchema.extend({
    identityReviewRequired: z.boolean()
  });

/** Revision, last outcome code, open or ended, and the consultant following. */
export const AuditContactStateSchema = z
  .object({
    revision: z.number().int().min(0),
    lastOutcome: z
      .enum(['reached', 'no_answer', 'call_later', 'do_not_contact'])
      .nullable(),
    open: z.boolean(),
    ownerConsultantId: OpaqueIdentifierSchema.nullable()
  })
  .strict();

/** Draft or published, the revision, and how long it is; never the words. */
export const AuditAnnouncementStateSchema = z
  .object({
    status: z.enum(['draft', 'published']),
    revision: z.number().int().min(0),
    characters: z.number().int().min(0)
  })
  .strict();

/** An update whose flag did not change was a rename; the name stays out. */
export const AuditConsultantStateSchema = z
  .object({ active: z.boolean() })
  .strict();

/** Version and slot count explain the scale of a publication, and nothing else. */
export const AuditScheduleStateSchema = z
  .object({
    version: z.number().int().min(0),
    slotCount: z.number().int().min(0)
  })
  .strict();

export const AuditFollowUpStateSchema = z
  .object({
    followUpStatus: z.enum(['required', 'not_required']),
    dueAt: UtcIsoTimestampSchema.nullable()
  })
  .strict();

/**
 * The manager is an opaque staff identifier and the bounds are UTC instants;
 * there is no field a patient name or contact could be written into. The
 * patient the assignment follows is the event's resourceId, itself opaque.
 */
export const AuditCaseAssignmentStateSchema = z
  .object({
    managerId: OpaqueIdentifierSchema,
    activeFrom: UtcIsoTimestampSchema,
    activeUntil: UtcIsoTimestampSchema.nullable()
  })
  .strict();

/** Period, lock status and headline credit count — the scale of a close or adjustment, nothing more. */
export const AuditPayrollStateSchema = z
  .object({
    payrollPeriod: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
    status: z.enum(['open', 'locked']),
    creditCount: z.number().int().min(0)
  })
  .strict();

/**
 * Every branch is strict and narrow: there is no field in any of them that a
 * name, phone number, national ID or free-text note could be written into, so
 * audit cannot become a side channel for patient data.
 */
export const AuditResourceStateSchema = z.union([
  AuditAppointmentStateSchema,
  AuditScheduleStateSchema,
  AuditFollowUpStateSchema,
  AuditCaseAssignmentStateSchema,
  AuditPayrollStateSchema,
  AuditConsultantAssignmentStateSchema,
  AuditConsultantStateSchema,
  AuditPatientFlagStateSchema,
  AuditIdentityReviewStateSchema,
  AuditContactStateSchema,
  AuditAnnouncementStateSchema
]);

export const AuditEventV2Schema = z
  .object({
    eventId: AuditEventIdentifierSchema,
    occurredAt: UtcIsoTimestampSchema,
    actorId: OpaqueIdentifierSchema,
    actorRole: OpaqueIdentifierSchema,
    action: AuditActionSchema,
    resourceType: AuditResourceTypeSchema,
    resourceId: OpaqueIdentifierSchema,
    before: AuditResourceStateSchema.nullable(),
    after: AuditResourceStateSchema.nullable(),
    reasonCode: OpaqueIdentifierSchema.nullable(),
    result: z.enum(['succeeded', 'denied', 'failed']),
    correlationId: OpaqueIdentifierSchema,
    source: AuditSourceSchema,
    policyVersion: PolicyVersionSchema.nullable(),
    schemaVersion: z.literal(2)
  })
  .strict()
  .superRefine((event, context) => {
    const issue = (
      message: string,
      path: readonly (string | number)[]
    ): void => {
      context.addIssue({
        code: 'custom',
        message,
        path: [...path]
      });
    };
    const requireResourceType = (
      expected: z.infer<typeof AuditResourceTypeSchema>
    ): void => {
      if (event.resourceType !== expected) {
        issue(`${event.action} must use resourceType "${expected}".`, [
          'resourceType'
        ]);
      }
    };
    const requireAppointmentState = (
      state: unknown,
      field: 'before' | 'after'
    ): void => {
      if (!AuditAppointmentStateSchema.safeParse(state).success) {
        issue(`${event.action} requires appointment ${field} state.`, [field]);
      }
    };
    const requireConsultantState = (
      schema: z.ZodType,
      state: unknown,
      field: 'before' | 'after'
    ): void => {
      if (!schema.safeParse(state).success) {
        issue(`${event.action} requires consultant ${field} state.`, [field]);
      }
    };
    const requireScheduleState = (
      state: unknown,
      field: 'before' | 'after'
    ): void => {
      if (!AuditScheduleStateSchema.safeParse(state).success) {
        issue(`${event.action} requires schedule ${field} state.`, [field]);
      }
    };
    const requireFollowUpState = (
      state: unknown,
      field: 'before' | 'after'
    ): void => {
      if (!AuditFollowUpStateSchema.safeParse(state).success) {
        issue(`${event.action} requires follow-up ${field} state.`, [field]);
      }
    };
    const requireCaseState = (
      state: unknown,
      field: 'before' | 'after'
    ): void => {
      if (!AuditCaseAssignmentStateSchema.safeParse(state).success) {
        issue(`${event.action} requires case ${field} state.`, [field]);
      }
    };
    const requirePayrollState = (
      state: unknown,
      field: 'before' | 'after',
      lockStatus: 'open' | 'locked'
    ): void => {
      const parsed = AuditPayrollStateSchema.safeParse(state);
      if (!parsed.success) {
        issue(`${event.action} requires payroll ${field} state.`, [field]);
        return;
      }
      if (parsed.data.status !== lockStatus) {
        issue(`${event.action} ${field} state must be ${lockStatus}.`, [field]);
      }
    };
    const isPayrollState = (
      state: unknown
    ): state is z.infer<typeof AuditPayrollStateSchema> =>
      AuditPayrollStateSchema.safeParse(state).success;
    const requireSamePayrollPeriod = (
      before: unknown,
      after: unknown
    ): void => {
      if (!isPayrollState(before) || !isPayrollState(after)) return;
      if (before.payrollPeriod !== after.payrollPeriod) {
        issue(
          `${event.action} must describe one payroll period, not a move between two.`,
          ['after', 'payrollPeriod']
        );
      }
    };

    switch (event.action) {
      case 'appointment_confirmed':
        requireResourceType('appointment');
        // The only reason a creation carries: staff registered a patient who
        // came before the system existed (OWNER-ANSWERS-2026-12-17).
        if (
          event.reasonCode !== null &&
          event.reasonCode !== 'pre_launch_patient'
        ) {
          issue(
            'appointment_confirmed reasonCode must be null or pre_launch_patient.',
            ['reasonCode']
          );
        }
        if (event.before !== null) {
          issue('appointment_confirmed must have a null before state.', [
            'before'
          ]);
        }
        requireAppointmentState(event.after, 'after');
        break;
      case 'cancellation_requested':
      case 'appointment_cancelled':
      case 'appointment_arrived':
      case 'appointment_completed':
      case 'appointment_completed_without_nhi_card':
      case 'appointment_notes_updated':
      case 'appointment_nhi_card_missing_recorded':
      case 'appointment_nhi_card_missing_cleared':
      case 'appointment_no_show':
      case 'appointment_rescheduled':
        requireResourceType('appointment');
        requireAppointmentState(event.before, 'before');
        requireAppointmentState(event.after, 'after');
        break;
      case 'appointment_no_show_corrected':
      case 'appointment_arrival_corrected': {
        requireResourceType('appointment');
        requireAppointmentState(event.before, 'before');
        requireAppointmentState(event.after, 'after');
        const reasons =
          event.action === 'appointment_no_show_corrected'
            ? NoShowCorrectionReasonSchema
            : ArrivalCorrectionReasonSchema;
        if (!reasons.safeParse(event.reasonCode).success) {
          issue(`${event.action} requires one of its closed reason codes.`, [
            'reasonCode'
          ]);
        }
        break;
      }
      case 'appointment_deleted':
        requireResourceType('appointment');
        requireAppointmentState(event.before, 'before');
        if (event.after !== null) {
          issue('appointment_deleted must have a null after state.', ['after']);
        }
        if (event.reasonCode === null) {
          issue('appointment_deleted requires a reasonCode.', ['reasonCode']);
        }
        break;
      case 'follow_up_decided':
        requireResourceType('appointment');
        if (
          event.before !== null &&
          !AuditFollowUpStateSchema.safeParse(event.before).success
        ) {
          issue(
            'follow_up_decided before state must be null or follow-up state.',
            ['before']
          );
        }
        requireFollowUpState(event.after, 'after');
        break;
      case 'schedule_published':
        requireResourceType('schedule');
        requireScheduleState(event.before, 'before');
        requireScheduleState(event.after, 'after');
        break;
      case 'appointment_consultant_assigned':
        requireResourceType('appointment');
        for (const field of ['before', 'after'] as const)
          requireConsultantState(
            AuditConsultantAssignmentStateSchema,
            event[field],
            field
          );
        break;
      case 'patient_flag_set':
      case 'patient_flag_cleared': {
        requireResourceType('appointment');
        const after = AuditPatientFlagStateSchema.safeParse(event.after);
        if (
          after.data?.patientFlagged !==
          (event.action === 'patient_flag_set')
        )
          issue(`${event.action} requires the matching after state.`, [
            'after'
          ]);
        if (!AuditPatientFlagStateSchema.safeParse(event.before).success)
          issue(`${event.action} requires patient flag before state.`, [
            'before'
          ]);
        break;
      }
      case 'identity_review_not_same_person':
      case 'identity_review_old_record_deleted':
        requireResourceType('appointment');
        if (event.reasonCode === null)
          issue(`${event.action} requires a reason.`, ['reasonCode']);
        if (!AuditIdentityReviewStateSchema.safeParse(event.before).success)
          issue(`${event.action} requires identity review before state.`, [
            'before'
          ]);
        if (
          AuditIdentityReviewStateSchema.safeParse(event.after).data
            ?.identityReviewRequired !== false
        )
          issue(`${event.action} requires the flag to be off afterwards.`, [
            'after'
          ]);
        break;
      case 'contact_outcome_recorded':
      case 'contact_owner_changed':
        requireResourceType('appointment');
        for (const field of ['before', 'after'] as const)
          if (!AuditContactStateSchema.safeParse(event[field]).success)
            issue(`${event.action} requires contact ${field} state.`, [field]);
        break;
      case 'calendar_takeover_notice_acknowledged':
        requireResourceType('appointment');
        if (event.before !== null || event.after !== null)
          issue(`${event.action} carries no state.`, ['after']);
        if (
          !CalendarTakeoverManualReasonSchema.safeParse(event.reasonCode)
            .success
        )
          issue(`${event.action} requires one of its closed reason codes.`, [
            'reasonCode'
          ]);
        break;
      case 'announcement_saved':
        requireResourceType('announcement');
        for (const field of ['before', 'after'] as const) {
          // The very first save has no earlier state.
          if (field === 'before' && event.before === null) continue;
          if (!AuditAnnouncementStateSchema.safeParse(event[field]).success)
            issue(`${event.action} requires announcement ${field} state.`, [
              field
            ]);
        }
        break;
      case 'consultant_created':
        requireResourceType('consultant');
        if (event.before !== null) {
          issue('consultant_created must have a null before state.', [
            'before'
          ]);
        }
        requireConsultantState(
          AuditConsultantStateSchema,
          event.after,
          'after'
        );
        break;
      case 'consultant_updated':
        requireResourceType('consultant');
        for (const field of ['before', 'after'] as const)
          requireConsultantState(
            AuditConsultantStateSchema,
            event[field],
            field
          );
        break;
      case 'case_manager_assigned':
        requireResourceType('case');
        if (event.before !== null) {
          issue('case_manager_assigned must have a null before state.', [
            'before'
          ]);
        }
        requireCaseState(event.after, 'after');
        break;
      case 'case_manager_reassigned':
        requireResourceType('case');
        requireCaseState(event.before, 'before');
        requireCaseState(event.after, 'after');
        break;
      // Payroll events are money evidence, so the two states must be
      // continuous, not merely well-shaped. Checking only the shape would accept
      // a close whose before and after describe different periods, or one that
      // silently changed the total it was supposed to be freezing.
      case 'payroll_period_closed':
        requireResourceType('payroll');
        requirePayrollState(event.before, 'before', 'open');
        requirePayrollState(event.after, 'after', 'locked');
        requireSamePayrollPeriod(event.before, event.after);
        if (
          isPayrollState(event.before) &&
          isPayrollState(event.after) &&
          event.before.creditCount !== event.after.creditCount
        ) {
          issue(
            'payroll_period_closed must freeze the credit count, not change it.',
            ['after', 'creditCount']
          );
        }
        break;
      case 'payroll_adjustment_recorded':
        requireResourceType('payroll');
        requirePayrollState(event.before, 'before', 'locked');
        requirePayrollState(event.after, 'after', 'locked');
        requireSamePayrollPeriod(event.before, event.after);
        if (
          isPayrollState(event.before) &&
          isPayrollState(event.after) &&
          event.before.creditCount === event.after.creditCount
        ) {
          issue('payroll_adjustment_recorded must change the credit count.', [
            'after',
            'creditCount'
          ]);
        }
        if (event.reasonCode === null) {
          issue('payroll_adjustment_recorded requires a reasonCode.', [
            'reasonCode'
          ]);
        }
        break;
      default: {
        // A new action without its own case above must fail to compile.
        const unhandled: never = event.action;
        issue(`Unhandled audit action ${String(unhandled)}.`, ['action']);
      }
    }
  });

export type AuditAction = z.infer<typeof AuditActionSchema>;
export type AuditAppointmentState = z.infer<typeof AuditAppointmentStateSchema>;
export type AuditScheduleState = z.infer<typeof AuditScheduleStateSchema>;
export type AuditFollowUpState = z.infer<typeof AuditFollowUpStateSchema>;
export type AuditCaseAssignmentState = z.infer<
  typeof AuditCaseAssignmentStateSchema
>;
export type AuditPayrollState = z.infer<typeof AuditPayrollStateSchema>;
export type AuditConsultantAssignmentState = z.infer<
  typeof AuditConsultantAssignmentStateSchema
>;
export type AuditContactState = z.infer<typeof AuditContactStateSchema>;
export type AuditAnnouncementState = z.infer<
  typeof AuditAnnouncementStateSchema
>;
export type AuditConsultantState = z.infer<typeof AuditConsultantStateSchema>;
export type AuditPatientFlagState = z.infer<typeof AuditPatientFlagStateSchema>;
export type AuditIdentityReviewState = z.infer<
  typeof AuditIdentityReviewStateSchema
>;
export type AuditResourceState = z.infer<typeof AuditResourceStateSchema>;
export type AuditResourceType = z.infer<typeof AuditResourceTypeSchema>;
export type AuditEventV2 = z.infer<typeof AuditEventV2Schema>;
export type AuditSource = z.infer<typeof AuditSourceSchema>;
