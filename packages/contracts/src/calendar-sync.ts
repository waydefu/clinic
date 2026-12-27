import { z } from 'zod';

import {
  IdempotencyKeySchema,
  LocalDateSchema,
  OpaqueIdentifierSchema,
  UtcIsoTimestampSchema
} from './common.js';

/**
 * Synthetic Calendar synchronization contracts.
 *
 * The browser receives opaque source/projection identifiers only. Google
 * Calendar IDs, event IDs, etags, sync tokens and credential references are
 * deliberately absent from every public schema in this file.
 */

export const CalendarSourceStateSchema = z.enum([
  'active',
  'standby',
  'validating',
  'error'
]);

export const CalendarSyncHealthSchema = z.enum([
  'idle',
  'syncing',
  'healthy',
  'degraded',
  'expired'
]);

export const CalendarProjectionKindSchema = z.enum(['appointment', 'busy']);
export const CalendarBookingKindSchema = z.enum(['initial', 'follow_up']);

export const CalendarBusyReasonSchema = z.enum([
  'meeting',
  'leave',
  'training',
  'other'
]);

export const CalendarCandidateKindSchema = z.enum([
  'create_appointment',
  'create_block',
  'update_appointment',
  'update_block',
  'cancel_appointment',
  'release_block',
  'invalid_format',
  'conflict',
  'unmatched'
]);

export const CalendarCandidateStatusSchema = z.enum([
  'pending',
  'accepted',
  'rejected',
  'conflict',
  'superseded',
  'unmatched'
]);

export const CalendarValidationCodeSchema = z.enum([
  'title_missing',
  'title_format_invalid',
  'patient_code_unknown',
  'time_missing',
  'time_invalid',
  'appointment_all_day',
  'appointment_duration_invalid',
  'appointment_off_grid',
  'appointment_outside_hours',
  'busy_reason_unknown'
]);

export const CalendarSourceSummarySchema = z
  .object({
    sourceId: OpaqueIdentifierSchema,
    displayName: z.string().min(1).max(80),
    state: CalendarSourceStateSchema,
    active: z.boolean(),
    previous: z.boolean(),
    version: z.number().int().min(0),
    lastSyncedAt: UtcIsoTimestampSchema.nullable(),
    lastErrorCode: z.string().min(1).max(64).nullable()
  })
  .strict();

export const CalendarSyncStatusSchema = z
  .object({
    health: CalendarSyncHealthSchema,
    activeSource: CalendarSourceSummarySchema.nullable(),
    lastSuccessfulSyncAt: UtcIsoTimestampSchema.nullable(),
    nextScheduledSyncAt: UtcIsoTimestampSchema.nullable(),
    pendingCandidateCount: z.number().int().min(0),
    conflictCount: z.number().int().min(0),
    expiresAt: UtcIsoTimestampSchema
  })
  .strict();

export const CalendarEventProjectionSchema = z
  .object({
    projectionId: OpaqueIdentifierSchema,
    kind: CalendarProjectionKindSchema,
    displayLabel: z.string().min(1).max(80),
    startsAt: UtcIsoTimestampSchema,
    endsAt: UtcIsoTimestampSchema,
    sourceVersion: z.number().int().min(0),
    bookingKind: CalendarBookingKindSchema.nullable(),
    serviceId: OpaqueIdentifierSchema.nullable(),
    busyReason: CalendarBusyReasonSchema.nullable()
  })
  .strict();

/**
 * What a hand-made event's title says, when it reads back as the standard
 * format (HANDMADE-TITLE-2026-12-14), for the approval form to pre-fill. Only
 * reviewers receive it; the server never trusts it when the booking is made.
 */
export const CalendarTitlePrefillSchema = z
  .object({
    bookingKind: CalendarBookingKindSchema,
    serviceId: z.enum(['service_snoring', 'service_aesthetic']).optional(),
    name: z.string().min(1).max(30),
    phoneDigits: z.string().regex(/^\d{8,20}$/u),
    birthMonthDay: z
      .string()
      .regex(/^--(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/u)
  })
  .strict();

/**
 * The days of an all-day Google event: calendar dates, never instants.
 * `endDate` is the first day after the event (Google's own exclusive end) and
 * is absent when the event lasts one day.
 * https://developers.google.com/workspace/calendar/api/v3/reference/events
 */
export const CalendarAllDaySchema = z
  .object({
    startDate: LocalDateSchema,
    endDate: LocalDateSchema.optional()
  })
  .strict()
  .refine(
    ({ startDate, endDate }) => endDate === undefined || endDate > startDate,
    { message: 'The end date must be after the start date.', path: ['endDate'] }
  );

const APPOINTMENT_NAME_KINDS: ReadonlySet<string> = new Set([
  'update_appointment',
  'cancel_appointment',
  'conflict'
]);

export const CalendarChangeCandidateSchema = z
  .object({
    candidateId: OpaqueIdentifierSchema,
    kind: CalendarCandidateKindSchema,
    status: CalendarCandidateStatusSchema,
    displayLabel: z.string().min(1).max(80),
    startsAt: UtcIsoTimestampSchema.nullable(),
    endsAt: UtcIsoTimestampSchema.nullable(),
    sourceVersion: z.number().int().min(0),
    expectedVersion: z.number().int().min(0),
    validationErrors: z.array(CalendarValidationCodeSchema),
    createdAt: UtcIsoTimestampSchema,
    appointmentId: OpaqueIdentifierSchema.nullable().optional(),
    suggestedPatientId: OpaqueIdentifierSchema.optional(),
    suggestedPatientName: z.string().min(1).max(30).optional(),
    suggestionMethod: z.literal('phone_month_day').optional(),
    titlePrefill: CalendarTitlePrefillSchema.optional(),
    // Only in the candidate list, and only when `startsAt` is null because the
    // event is an all-day one. Absent on candidates stored before it existed.
    allDay: CalendarAllDaySchema.optional(),
    // Read-time only: the linked clinic appointment's patient name for staff
    // review cards (STAFF-LIST-PATIENT-DISPLAY-2026-11-23, 2026-12-06 extension
    // bullet: name only, manager/front_desk and, since
    // MAINTAINER-ROLE-2026-12-15, system_admin). Never stored.
    appointmentPatientName: z.string().min(1).max(30).optional(),
    changedFields: z
      .array(z.enum(['startsAt', 'endsAt', 'operationalStatus']))
      .max(8)
      .optional(),
    before: z
      .object({
        kind: CalendarProjectionKindSchema,
        displayLabel: z.string().min(1).max(80),
        startsAt: UtcIsoTimestampSchema,
        endsAt: UtcIsoTimestampSchema
      })
      .strict()
      .nullable()
  })
  .strict()
  .superRefine((candidate, context) => {
    const hasPatientId = candidate.suggestedPatientId !== undefined;
    const hasMethod = candidate.suggestionMethod !== undefined;
    const hasName = candidate.suggestedPatientName !== undefined;
    if (
      hasPatientId !== hasMethod ||
      (hasName && !hasPatientId) ||
      (hasPatientId && candidate.kind !== 'unmatched')
    )
      context.addIssue({
        code: 'custom',
        message: 'Patient suggestions are only valid on unmatched candidates.',
        path: ['suggestedPatientId']
      });
    if (candidate.titlePrefill !== undefined && candidate.kind !== 'unmatched')
      context.addIssue({
        code: 'custom',
        message: 'A title pre-fill is only valid on unmatched candidates.',
        path: ['titlePrefill']
      });
    if (
      candidate.appointmentPatientName !== undefined &&
      (typeof candidate.appointmentId !== 'string' ||
        !APPOINTMENT_NAME_KINDS.has(candidate.kind))
    )
      context.addIssue({
        code: 'custom',
        message:
          'An appointment patient name needs a linked update, cancel or conflict candidate.',
        path: ['appointmentPatientName']
      });
  });

export const AvailabilityBlockSchema = z
  .object({
    blockId: OpaqueIdentifierSchema,
    kind: CalendarProjectionKindSchema,
    bookingKind: CalendarBookingKindSchema.nullable(),
    startsAt: UtcIsoTimestampSchema,
    endsAt: UtcIsoTimestampSchema,
    displayLabel: z.string().min(1).max(80)
  })
  .strict();

export const CalendarCommandBaseSchema = z
  .object({
    idempotencyKey: IdempotencyKeySchema,
    expectedVersion: z.number().int().min(0)
  })
  .strict();

export const ActivateCalendarSourceRequestSchema = z
  .object({
    idempotencyKey: IdempotencyKeySchema,
    expectedVersion: z.number().int().min(0),
    sourceId: OpaqueIdentifierSchema
  })
  .strict();

export const CompleteCalendarSourceSwitchRequestSchema = z
  .object({
    idempotencyKey: IdempotencyKeySchema,
    expectedVersion: z.number().int().min(0),
    preflightId: OpaqueIdentifierSchema
  })
  .strict();

export const CalendarSourceCommandResponseSchema = z
  .object({
    activeSource: CalendarSourceSummarySchema,
    previousSource: CalendarSourceSummarySchema.nullable(),
    version: z.number().int().min(1)
  })
  .strict();

export const CalendarSourcePreflightResponseSchema = z
  .object({
    preflightId: OpaqueIdentifierSchema,
    sourceId: OpaqueIdentifierSchema,
    expectedVersion: z.number().int().min(0),
    status: z.enum(['queued', 'passed', 'failed']),
    readable: z.boolean(),
    writable: z.boolean(),
    scannedEvents: z.number().int().min(0),
    validEvents: z.number().int().min(0),
    invalidEvents: z.number().int().min(0),
    completedAt: UtcIsoTimestampSchema,
    expiresAt: UtcIsoTimestampSchema
  })
  .strict();

export const ReviewCalendarCandidateRequestSchema = z
  .object({
    idempotencyKey: IdempotencyKeySchema,
    expectedVersion: z.number().int().min(0)
  })
  .strict();

export const ResolveCalendarCandidateRequestSchema = z
  .object({
    idempotencyKey: IdempotencyKeySchema,
    expectedVersion: z.number().int().min(0),
    resolution: z.enum(['system', 'google'])
  })
  .strict();

const CorrectCalendarCandidateCommandBase = {
  idempotencyKey: IdempotencyKeySchema,
  expectedVersion: z.number().int().min(0)
} as const;

export const CorrectCalendarCandidateRequestSchema = z.discriminatedUnion(
  'kind',
  [
    z
      .object({
        ...CorrectCalendarCandidateCommandBase,
        kind: z.literal('appointment'),
        patientCode: z.string().regex(/^A(?:0[1-9]|[12][0-9]|30)$/),
        bookingKind: CalendarBookingKindSchema,
        serviceId: z.enum(['service_snoring', 'service_aesthetic']),
        startsAt: UtcIsoTimestampSchema
      })
      .strict(),
    z
      .object({
        ...CorrectCalendarCandidateCommandBase,
        kind: z.literal('busy'),
        busyReason: CalendarBusyReasonSchema,
        timeRange: z.discriminatedUnion('kind', [
          z
            .object({
              kind: z.literal('timed'),
              startsAt: UtcIsoTimestampSchema,
              endsAt: UtcIsoTimestampSchema
            })
            .strict(),
          z
            .object({
              kind: z.literal('all_day'),
              startDate: LocalDateSchema,
              endDate: LocalDateSchema
            })
            .strict()
        ])
      })
      .strict()
  ]
);

/** Why an approval did not adopt the Google time (shown once, not stored). */
export const CalendarCandidateRefusalReasonSchema = z.enum([
  'wrong_minute',
  'slot_closed',
  'slot_occupied',
  'appointment_changed'
]);
export type CalendarCandidateRefusalReason = z.infer<
  typeof CalendarCandidateRefusalReasonSchema
>;

export const ReviewCalendarCandidateResponseSchema = z
  .object({
    candidate: CalendarChangeCandidateSchema,
    projection: CalendarEventProjectionSchema.nullable(),
    refusalReason: CalendarCandidateRefusalReasonSchema.optional()
  })
  .strict();

export const CalendarAvailabilityResponseSchema = z
  .object({
    generatedAt: UtcIsoTimestampSchema,
    sourceVersion: z.number().int().min(0),
    blocks: z.array(AvailabilityBlockSchema)
  })
  .strict();

export const SyntheticPatientCodeSchema = z
  .string()
  .regex(/^A(?:0[1-9]|[12][0-9]|30)$/);
export const SyntheticPatientSummarySchema = z
  .object({ patientCode: SyntheticPatientCodeSchema })
  .strict();

export const SyntheticAppointmentSchema = z
  .object({
    appointmentId: OpaqueIdentifierSchema,
    patientCode: SyntheticPatientCodeSchema,
    bookingKind: CalendarBookingKindSchema,
    serviceId: z.enum(['service_snoring', 'service_aesthetic']),
    startsAt: UtcIsoTimestampSchema,
    endsAt: UtcIsoTimestampSchema,
    status: z.enum(['confirmed', 'cancelled']),
    version: z.number().int().min(1)
  })
  .strict();

// Response variant: stored appointment documents carry an optional
// `updatedAt` (written by the pilot repository and returned by the list
// endpoint today). Kept off SyntheticAppointmentSchema, which is the
// request/storage base.
export const SyntheticAppointmentResponseSchema =
  SyntheticAppointmentSchema.extend({
    updatedAt: UtcIsoTimestampSchema.optional()
  }).strict();

export const CreateSyntheticAppointmentRequestSchema = z
  .object({
    idempotencyKey: IdempotencyKeySchema,
    expectedVersion: z.literal(0),
    patientCode: SyntheticPatientCodeSchema,
    bookingKind: CalendarBookingKindSchema,
    serviceId: z.enum(['service_snoring', 'service_aesthetic']),
    startsAt: UtcIsoTimestampSchema
  })
  .strict();

export const RescheduleSyntheticAppointmentRequestSchema = z
  .object({
    idempotencyKey: IdempotencyKeySchema,
    expectedVersion: z.number().int().min(1),
    startsAt: UtcIsoTimestampSchema
  })
  .strict();

export const CancelSyntheticAppointmentRequestSchema = z
  .object({
    idempotencyKey: IdempotencyKeySchema,
    expectedVersion: z.number().int().min(1)
  })
  .strict();

export const SyntheticAppointmentCommandResponseSchema = z
  .object({
    appointment: SyntheticAppointmentResponseSchema,
    replayed: z.boolean()
  })
  .strict();

// List endpoints return a bare JSON array (current wire format; the web client
// reads it as an array), not an object envelope.
export const SyntheticAppointmentListResponseSchema = z.array(
  SyntheticAppointmentResponseSchema
);

export const CalendarSourceListResponseSchema = z.array(
  CalendarSourceSummarySchema
);

export const CalendarCandidateListResponseSchema = z.array(
  CalendarChangeCandidateSchema
);

export const SyntheticPatientListResponseSchema = z.array(
  SyntheticPatientSummarySchema
);

export type CalendarSourceState = z.infer<typeof CalendarSourceStateSchema>;
export type CalendarSyncHealth = z.infer<typeof CalendarSyncHealthSchema>;
export type CalendarProjectionKind = z.infer<
  typeof CalendarProjectionKindSchema
>;
export type CalendarBusyReason = z.infer<typeof CalendarBusyReasonSchema>;
export type CalendarCandidateKind = z.infer<typeof CalendarCandidateKindSchema>;
export type CalendarCandidateStatus = z.infer<
  typeof CalendarCandidateStatusSchema
>;
export type CalendarValidationCode = z.infer<
  typeof CalendarValidationCodeSchema
>;
export type CalendarSourceSummary = z.infer<typeof CalendarSourceSummarySchema>;
export type CalendarSyncStatus = z.infer<typeof CalendarSyncStatusSchema>;
export type CalendarEventProjection = z.infer<
  typeof CalendarEventProjectionSchema
>;
export type CalendarChangeCandidate = z.infer<
  typeof CalendarChangeCandidateSchema
>;
export type AvailabilityBlock = z.infer<typeof AvailabilityBlockSchema>;
export type ActivateCalendarSourceRequest = z.infer<
  typeof ActivateCalendarSourceRequestSchema
>;
export type CompleteCalendarSourceSwitchRequest = z.infer<
  typeof CompleteCalendarSourceSwitchRequestSchema
>;
export type CalendarSourceCommandResponse = z.infer<
  typeof CalendarSourceCommandResponseSchema
>;
export type CalendarSourcePreflightResponse = z.infer<
  typeof CalendarSourcePreflightResponseSchema
>;
export type ReviewCalendarCandidateRequest = z.infer<
  typeof ReviewCalendarCandidateRequestSchema
>;
export type ResolveCalendarCandidateRequest = z.infer<
  typeof ResolveCalendarCandidateRequestSchema
>;
export type CorrectCalendarCandidateRequest = z.infer<
  typeof CorrectCalendarCandidateRequestSchema
>;
export type ReviewCalendarCandidateResponse = z.infer<
  typeof ReviewCalendarCandidateResponseSchema
>;
export type CalendarAvailabilityResponse = z.infer<
  typeof CalendarAvailabilityResponseSchema
>;
export type SyntheticAppointment = z.infer<typeof SyntheticAppointmentSchema>;
export type SyntheticPatientSummary = z.infer<
  typeof SyntheticPatientSummarySchema
>;
export type CreateSyntheticAppointmentRequest = z.infer<
  typeof CreateSyntheticAppointmentRequestSchema
>;
export type RescheduleSyntheticAppointmentRequest = z.infer<
  typeof RescheduleSyntheticAppointmentRequestSchema
>;
export type CancelSyntheticAppointmentRequest = z.infer<
  typeof CancelSyntheticAppointmentRequestSchema
>;
export type SyntheticAppointmentCommandResponse = z.infer<
  typeof SyntheticAppointmentCommandResponseSchema
>;
export type SyntheticAppointmentListResponse = z.infer<
  typeof SyntheticAppointmentListResponseSchema
>;
export type CalendarSourceListResponse = z.infer<
  typeof CalendarSourceListResponseSchema
>;
export type CalendarCandidateListResponse = z.infer<
  typeof CalendarCandidateListResponseSchema
>;
export type SyntheticPatientListResponse = z.infer<
  typeof SyntheticPatientListResponseSchema
>;
