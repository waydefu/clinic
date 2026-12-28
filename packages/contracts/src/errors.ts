import { z } from 'zod';

import { OpaqueIdentifierSchema } from './common.js';

export const ApiErrorCodeSchema = z.enum([
  'AUTHENTICATION_REQUIRED',
  'AUTHORIZATION_DENIED',
  'CONFLICT',
  'IDEMPOTENCY_MISMATCH',
  'INTERNAL_ERROR',
  'NOT_FOUND',
  'POLICY_ACCEPTANCE_REQUIRED',
  'RATE_LIMITED',
  'SERVICE_UNAVAILABLE',
  // Staff step-up (STAFF-STEP-UP-2026-12-17): 403, never 401, so a wrong code
  // is not mistaken for a lost login.
  'STEP_UP_INVALID',
  'STEP_UP_LOCKED',
  'STEP_UP_NOT_ENROLLED',
  'STEP_UP_REQUIRED',
  'VALIDATION_FAILED'
]);

// Stable machine-readable cause for a conflict the client can explain specifically.
export const ApiErrorReasonSchema = z.enum([
  'PATIENT_HAS_UPCOMING_APPOINTMENT',
  'SLOT_TAKEN',
  'SLOT_TOO_SOON',
  'SLOT_KIND_MISMATCH',
  'FOLLOW_UP_NEEDS_PATIENT_LIST',
  'ACTIVE_BOOKING_LIMIT',
  'PHONE_ACTIVE_BOOKING_LIMIT',
  'PATIENT_IDENTITY_AMBIGUOUS',
  'FOLLOW_UP_ALREADY_SCHEDULED',
  'FOLLOW_UP_NOT_ENTITLED',
  'SCHEDULE_ORPHANS_APPOINTMENTS',
  'SCHEDULE_INTERVALS_OVERLAP',
  'NO_SHOW_CORRECTION_NOT_SAME_DAY',
  'SLOT_NOT_ON_GRID',
  'PATIENT_LEGAL_HOLD',
  'PATIENT_NOT_ARCHIVED',
  'PATIENT_RETENTION_PERIOD_ACTIVE',
  'PATIENT_ALREADY_ARCHIVED',
  'PATIENT_ARCHIVED',
  'SYNTHETIC_PATIENT_ALREADY_BOOKED',
  'CONSULTANT_UNAVAILABLE',
  'CONSULTANT_LIST_FULL',
  'APPOINTMENT_NOTES_CHANGED',
  'CALENDAR_SCHEDULE_NOT_PUBLISHED',
  'SCHEDULE_CLOSURES_FULL',
  'CALENDAR_TAKEOVER_TIME_DIFFERS',
  'CALENDAR_TAKEOVER_EVENT_CHANGED',
  'CALENDAR_TAKEOVER_EVENT_IN_USE',
  'CALENDAR_TAKEOVER_NOT_AVAILABLE',
  'LAUNCH_DATE_FINAL_PAYMENT_CONFIRMED',
  'TERMINATION_ALREADY_OPEN',
  'TERMINATION_NOT_CANCELLABLE',
  // Refusals of a restore or an identity confirmation that a refresh does not
  // clear (OWNER-ANSWERS-2026-12-27).
  'PATIENT_ACTIVE_RECORD_EXISTS',
  'PATIENT_MERGE_BOOKING_LIMIT',
  'PATIENT_MERGE_FOLLOW_UPS_CONFLICT',
  'PATIENT_MERGE_OTHER_ACTIVE_RECORD',
  'PATIENT_RECORD_MERGED',
  'PATIENT_RECORD_UNREADABLE',
  // Signing for a returned export, settling "counter must confirm" and
  // recording a doctor's instruction (OWNER-ANSWERS-2026-12-27).
  'TERMINATION_EXPORT_NOT_FOUND',
  'TERMINATION_EXPORT_NOT_DOWNLOADED',
  'TERMINATION_EXPORT_REVOKED',
  'TERMINATION_EXPORT_PURGED',
  'TERMINATION_EXPORT_MISMATCH',
  'TERMINATION_EXPORT_ALREADY_SIGNED',
  'TERMINATION_EXPORT_UNREADABLE',
  'TERMINATION_NOTICE_NOT_DUE',
  'TERMINATION_RETURN_REQUIRED',
  'TERMINATION_RECEIPT_EXISTS',
  'TERMINATION_CASE_CLOSED',
  'IDENTITY_REVIEW_OLD_RECORD_EXISTS',
  'IDENTITY_REVIEW_RECORD_LIMIT',
  'FOLLOW_UP_NEWER_VISIT'
]);

export const ApiErrorResponseSchema = z
  .object({
    error: z
      .object({
        code: ApiErrorCodeSchema,
        message: z.string().min(1).max(240),
        reason: ApiErrorReasonSchema.optional(),
        correlationId: OpaqueIdentifierSchema
      })
      .strict()
  })
  .strict();

export type ApiErrorReason = z.infer<typeof ApiErrorReasonSchema>;
export type ApiErrorCode = z.infer<typeof ApiErrorCodeSchema>;
export type ApiErrorResponse = z.infer<typeof ApiErrorResponseSchema>;
