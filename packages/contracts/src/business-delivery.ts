import { z } from 'zod';

import {
  IdempotencyKeySchema,
  LocalDateSchema,
  OpaqueIdentifierSchema,
  UtcIsoTimestampSchema
} from './common.js';

/**
 * CP-03 business-delivery wire contracts. Responses carry counts and dates
 * only — never individual events, staff identities or patient values. Who
 * confirmed a milestone and when come from the server session and clock; the
 * request carries only the evidence reference (and, for launch, the date).
 */

export const BusinessMonthSchema = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Must be YYYY-MM.');

export const MonthlyUsageQuerySchema = z
  .object({ month: BusinessMonthSchema })
  .strict();

export const BusinessReportScopeSchema = z.enum([
  'internal_synthetic',
  'production'
]);

export const MonthlyUsageResponseSchema = z
  .object({
    policyVersion: z.string().min(1),
    scope: BusinessReportScopeSchema,
    month: BusinessMonthSchema,
    timeZone: z.literal('Asia/Taipei'),
    completeness: z.enum(['complete', 'partial', 'unknown']),
    lockedAt: z.string(),
    uniqueStaffUsers: z.number().int().min(0),
    bookingCreatedCount: z.number().int().min(0),
    usageClassification: z.enum(['used', 'unused', 'insufficient_evidence']),
    /** Display only; `null` means a person must review the month. */
    maintenanceFeeTwd: z.number().int().min(0).nullable()
  })
  .strict();

export const BusinessMilestoneIdSchema = z.enum([
  'formal_launch',
  'final_payment'
]);

export const MilestoneAcknowledgementRequestSchema = z
  .object({
    idempotencyKey: IdempotencyKeySchema,
    expectedVersion: z.number().int().min(0),
    evidenceRef: OpaqueIdentifierSchema,
    launchDate: LocalDateSchema.optional()
  })
  .strict();

/** Why a confirmed launch date is wrong. A closed set, never free text. */
export const LaunchDateCorrectionReasonSchema = z.enum([
  'wrong_date',
  'launch_moved',
  'other'
]);

/** Corrects the confirmed launch date; the original confirmation is kept. */
export const LaunchDateCorrectionRequestSchema = z
  .object({
    idempotencyKey: IdempotencyKeySchema,
    expectedVersion: z.number().int().min(1),
    launchDate: LocalDateSchema,
    reasonCode: LaunchDateCorrectionReasonSchema
  })
  .strict();

const DatedStatus = <T extends string>(status: T) =>
  z.object({ status: z.literal(status) }).strict();

export const BusinessMilestonesResponseSchema = z
  .object({
    policyVersion: z.string().min(1),
    scope: BusinessReportScopeSchema,
    revision: z.number().int().min(0),
    trial: z.union([
      DatedStatus('not_started'),
      z
        .object({
          status: z.enum(['in_progress', 'ended']),
          startDate: LocalDateSchema,
          endExclusiveDate: LocalDateSchema
        })
        .strict()
    ]),
    formalLaunch: z.union([
      DatedStatus('awaiting_acknowledgement'),
      z
        .object({
          status: z.literal('acknowledged'),
          launchDate: LocalDateSchema,
          /** The first confirmed date; present only after a correction. */
          originalLaunchDate: LocalDateSchema.optional()
        })
        .strict()
    ]),
    formalOperation: z.union([
      DatedStatus('not_started'),
      z
        .object({
          status: z.enum(['in_progress', 'reached']),
          checkpointDate: LocalDateSchema
        })
        .strict()
    ]),
    finalPayment: z.union([
      z
        .object({ status: z.enum(['blocked', 'awaiting_acknowledgement']) })
        .strict(),
      z
        .object({
          status: z.literal('acknowledged'),
          acknowledgedDate: LocalDateSchema
        })
        .strict()
    ]),
    maintenance: z.union([
      DatedStatus('not_started'),
      z
        .object({
          status: z.enum(['scheduled', 'active']),
          startDate: LocalDateSchema
        })
        .strict()
    ])
  })
  .strict();

export const MilestoneAcknowledgementResponseSchema = z
  .object({
    milestoneId: BusinessMilestoneIdSchema,
    revision: z.number().int().min(1),
    replayed: z.boolean()
  })
  .strict();

export type MonthlyUsageResponse = z.infer<typeof MonthlyUsageResponseSchema>;
export type MilestoneAcknowledgementRequest = z.infer<
  typeof MilestoneAcknowledgementRequestSchema
>;
export type LaunchDateCorrectionRequest = z.infer<
  typeof LaunchDateCorrectionRequestSchema
>;
export type LaunchDateCorrectionReason = z.infer<
  typeof LaunchDateCorrectionReasonSchema
>;
export type BusinessMilestonesResponse = z.infer<
  typeof BusinessMilestonesResponseSchema
>;
export type MilestoneAcknowledgementResponse = z.infer<
  typeof MilestoneAcknowledgementResponseSchema
>;

export const MAX_BUSINESS_EXPORT_RANGE_DAYS = 366;
const MS_PER_DAY = 86_400_000;

function utcDayNumber(date: string): number {
  const parts = date.split('-');
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  return Date.UTC(year, month - 1, day) / MS_PER_DAY;
}

function inclusiveCalendarDays(from: string, to: string): number {
  return utcDayNumber(to) - utcDayNumber(from) + 1;
}

/**
 * CP-04 export. The server fixes the columns (the approved allowlist) and the
 * scope; the client only picks the Taipei date range. CSV is the only format
 * this phase (`OWNER-BATCH-2026-09-29B` item 2), so any other value is refused.
 */
export const CreateBusinessExportRequestSchema = z
  .object({
    idempotencyKey: IdempotencyKeySchema,
    format: z.literal('csv'),
    /** Inclusive Taipei calendar dates of the appointment start time. */
    from: LocalDateSchema,
    to: LocalDateSchema
  })
  .strict()
  .refine((value) => value.from <= value.to, {
    message: 'Export start date must be on or before end date.'
  })
  .refine(
    (value) =>
      inclusiveCalendarDays(value.from, value.to) <=
      MAX_BUSINESS_EXPORT_RANGE_DAYS,
    {
      message: 'Export date range exceeds the maximum allowed days.'
    }
  );

/** Export id as the server makes it; the only form a path may carry. */
export const BusinessExportIdSchema = z.string().regex(/^exp_[a-f0-9]{40}$/);

export const RevokeBusinessExportRequestSchema = z
  .object({ idempotencyKey: IdempotencyKeySchema })
  .strict();

export const BusinessExportStatusSchema = z.enum([
  'ready',
  'exhausted',
  'expired',
  'revoked',
  'purge_pending',
  'purged'
]);

export const BusinessExportJobSchema = z
  .object({
    exportId: OpaqueIdentifierSchema,
    status: BusinessExportStatusSchema,
    format: z.literal('csv'),
    from: LocalDateSchema,
    to: LocalDateSchema,
    rowCount: z.number().int().min(0),
    byteLength: z.number().int().min(0),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    createdAt: z.string(),
    downloadExpiresAt: z.string(),
    downloadsRemaining: z.number().int().min(0),
    purgeAt: z.string(),
    replayed: z.boolean().optional()
  })
  .strict();

export type CreateBusinessExportRequest = z.infer<
  typeof CreateBusinessExportRequestSchema
>;
export type BusinessExportJob = z.infer<typeof BusinessExportJobSchema>;

/** CP-07 manager-only termination operations. */
export const CreateBusinessTerminationRequestSchema = z
  .object({
    idempotencyKey: IdempotencyKeySchema,
    noticeDate: LocalDateSchema
  })
  .strict();

export const BusinessTerminationChecklistItemSchema = z.enum([
  'backup_disposition',
  'audit_disposition',
  'access_revocation'
]);

export const BusinessTerminationAcknowledgementRequestSchema =
  z.discriminatedUnion('receiptKind', [
    z
      .object({
        idempotencyKey: IdempotencyKeySchema,
        receiptKind: z.literal('data_return'),
        exportId: OpaqueIdentifierSchema
      })
      .strict(),
    z
      .object({
        idempotencyKey: IdempotencyKeySchema,
        receiptKind: BusinessTerminationChecklistItemSchema,
        evidenceRef: OpaqueIdentifierSchema
      })
      .strict()
  ]);

export const CloseBusinessTerminationRequestSchema = z
  .object({
    idempotencyKey: IdempotencyKeySchema,
    expectedVersion: z.number().int().min(1)
  })
  .strict();

/** A closed list, so no free text about a person is stored. */
export const BusinessTerminationCancelReasonSchema = z.enum([
  'opened_by_mistake',
  'cooperation_continues',
  'other'
]);

export const CancelBusinessTerminationRequestSchema = z
  .object({
    idempotencyKey: IdempotencyKeySchema,
    expectedVersion: z.number().int().min(1),
    reasonCode: BusinessTerminationCancelReasonSchema
  })
  .strict();

export const BusinessTerminationStateSchema = z.enum([
  'termination_pending',
  'controlled_retention',
  'manual_close_review',
  'cancelled'
]);

export const BusinessTerminationMissingStepSchema = z.enum([
  'data_return',
  'controlled_copy_retention',
  'backup_disposition',
  'audit_disposition',
  'access_revocation'
]);
export type BusinessTerminationMissingStep = z.infer<
  typeof BusinessTerminationMissingStepSchema
>;

export const BusinessTerminationReceiptSchema = z.discriminatedUnion(
  'receiptKind',
  [
    z
      .object({
        receiptKind: z.literal('data_return'),
        exportId: OpaqueIdentifierSchema,
        actorRef: z.string().regex(/^[a-f0-9]{64}$/),
        acknowledgedAt: UtcIsoTimestampSchema,
        sha256: z.string().regex(/^[a-f0-9]{64}$/),
        /**
         * What the returned export covered, copied from the export job at
         * acknowledgement time. Optional only because receipts stored before
         * these fields existed do not carry them; new receipts always do.
         */
        from: LocalDateSchema.optional(),
        to: LocalDateSchema.optional(),
        rowCount: z.number().int().min(0).optional(),
        byteLength: z.number().int().min(0).optional()
      })
      .strict(),
    z
      .object({
        receiptKind: BusinessTerminationChecklistItemSchema,
        evidenceRef: OpaqueIdentifierSchema,
        actorRef: z.string().regex(/^[a-f0-9]{64}$/),
        acknowledgedAt: UtcIsoTimestampSchema
      })
      .strict()
  ]
);

const BusinessTerminationReturnPeriodSchema = z
  .object({ from: LocalDateSchema, to: LocalDateSchema })
  .strict();

/** Termination id as the server makes it; the only form a path may carry. */
export const BusinessTerminationIdSchema = z
  .string()
  .regex(/^term_[a-f0-9]{40}$/);

export const BusinessTerminationResponseSchema = z
  .object({
    terminationId: OpaqueIdentifierSchema,
    state: BusinessTerminationStateSchema,
    noticeDate: LocalDateSchema,
    noticeStartedAt: UtcIsoTimestampSchema,
    noticeDueAt: UtcIsoTimestampSchema,
    controlledRetentionUntil: UtcIsoTimestampSchema.nullable(),
    version: z.number().int().min(1),
    receipts: z.array(BusinessTerminationReceiptSchema),
    closeReadiness: z
      .object({
        ready: z.boolean(),
        missingSteps: z.array(BusinessTerminationMissingStepSchema)
      })
      .strict(),
    /** Present only on a cancelled case. */
    cancellation: z
      .object({
        cancelledAt: UtcIsoTimestampSchema,
        reasonCode: BusinessTerminationCancelReasonSchema
      })
      .strict()
      .optional(),
    /**
     * What the data-return receipts cover together. Derived on read, so only
     * the single GET carries it, and only once something was returned.
     */
    returnCoverage: z
      .object({
        ranges: z.array(BusinessTerminationReturnPeriodSchema),
        gaps: z.array(BusinessTerminationReturnPeriodSchema),
        unknownCount: z.number().int().min(0)
      })
      .strict()
      .optional(),
    replayed: z.boolean().optional()
  })
  .strict();

/** List row only: no receipts, actor or hash; the single GET reads the rest. */
export const BusinessTerminationListResponseSchema = z
  .object({
    terminations: z
      .array(
        z
          .object({
            terminationId: OpaqueIdentifierSchema,
            state: BusinessTerminationStateSchema,
            noticeDate: LocalDateSchema,
            noticeDueAt: UtcIsoTimestampSchema
          })
          .strict()
      )
      .max(20)
  })
  .strict();

export type CreateBusinessTerminationRequest = z.infer<
  typeof CreateBusinessTerminationRequestSchema
>;
export type BusinessTerminationAcknowledgementRequest = z.infer<
  typeof BusinessTerminationAcknowledgementRequestSchema
>;
export type CloseBusinessTerminationRequest = z.infer<
  typeof CloseBusinessTerminationRequestSchema
>;
export type CancelBusinessTerminationRequest = z.infer<
  typeof CancelBusinessTerminationRequestSchema
>;
export type BusinessTerminationCancelReason = z.infer<
  typeof BusinessTerminationCancelReasonSchema
>;
export type BusinessTerminationChecklistItem = z.infer<
  typeof BusinessTerminationChecklistItemSchema
>;
export type BusinessTerminationReceipt = z.infer<
  typeof BusinessTerminationReceiptSchema
>;
export type BusinessTerminationResponse = z.infer<
  typeof BusinessTerminationResponseSchema
>;

/** CP-05 retention requests are deliberately limited to opaque patient IDs. */
export const RetentionReasonCodeSchema = z.enum([
  'patient_request',
  'retention_expired',
  'duplicate_record',
  'other'
]);

export const RetentionPatientRequestSchema = z
  .object({
    idempotencyKey: IdempotencyKeySchema,
    patientId: OpaqueIdentifierSchema
  })
  .strict();

export const PermanentDeletePatientRequestSchema = z
  .object({
    idempotencyKey: IdempotencyKeySchema,
    patientId: OpaqueIdentifierSchema,
    reasonCode: RetentionReasonCodeSchema
  })
  .strict();

export const SetPatientLegalHoldRequestSchema = z
  .object({
    idempotencyKey: IdempotencyKeySchema,
    patientId: OpaqueIdentifierSchema,
    hold: z.boolean(),
    reasonCode: RetentionReasonCodeSchema
  })
  .strict();

/**
 * Manager-only identity confirmation (CP-05 stage 2b). The provisional record
 * and the chosen archived candidate are opaque IDs; the human reason excludes
 * the system-only `retention_expired` code.
 */
export const ConfirmArchivedIdentityRequestSchema = z
  .object({
    idempotencyKey: IdempotencyKeySchema,
    provisionalPatientId: OpaqueIdentifierSchema,
    archivedPatientId: OpaqueIdentifierSchema,
    reasonCode: RetentionReasonCodeSchema.exclude(['retention_expired'])
  })
  .strict();

export const PatientIdentityConfirmedResponseSchema = z
  .object({
    patientId: OpaqueIdentifierSchema,
    provisionalPatientId: OpaqueIdentifierSchema,
    state: z.literal('active')
  })
  .strict();

export const PatientIdentityCandidatesResponseSchema = z
  .object({
    patientId: OpaqueIdentifierSchema,
    /**
     * Ready-to-show text for the record in question and for each candidate:
     * name, phone last 3 digits, birth month and day, as in the patient finder
     * (OWNER-ANSWERS-2026-12-28). Absent when the name cannot be read. They
     * share phone and birthday, so two labels differ when the names do.
     */
    label: z.string().optional(),
    candidates: z.array(
      z
        .object({
          patientId: OpaqueIdentifierSchema,
          label: z.string().optional(),
          archivedAt: z.string(),
          legalHold: z.boolean()
        })
        .strict()
    )
  })
  .strict();

/** Manager-only patient finder for the retention forms; 1 to 30 characters. */
export const PatientSearchQuerySchema = z
  .object({ q: z.string().trim().min(1).max(30) })
  .strict();

export const PatientSearchResultSchema = z
  .object({
    patientId: OpaqueIdentifierSchema,
    /** Ready-to-show text: name, phone last 3 digits, birth month and day. */
    label: z.string(),
    /** Ready-to-show text: latest appointment (Taipei time) and its status. */
    detail: z.string()
  })
  .strict();

/** Newest records first. `hasMore`: some matches are not listed. */
export const PatientSearchResponseSchema = z
  .object({
    patients: z.array(PatientSearchResultSchema).max(20),
    hasMore: z.boolean().optional()
  })
  .strict();

/**
 * New records flagged "待櫃台確認", newest first; the manager picks one to find
 * candidates. `hasMore`: some flagged records are not listed.
 */
export const PatientIdentityReviewsResponseSchema = z
  .object({
    patients: z
      .array(
        z
          .object({
            patientId: OpaqueIdentifierSchema,
            label: z.string(),
            detail: z.string()
          })
          .strict()
      )
      .max(20),
    hasMore: z.boolean().optional()
  })
  .strict();

/** Without `cursor`: the newest exports. With it: the ones before that page. */
export const BusinessExportListQuerySchema = z
  .object({
    cursor: z
      .string()
      .max(256)
      .regex(/^[A-Za-z0-9_-]+$/)
      .optional()
  })
  .strict();
export type BusinessExportListQuery = z.infer<
  typeof BusinessExportListQuerySchema
>;

/**
 * Exports as ready-to-show choices: date range, created time, status. Newest
 * first; `nextCursor` is there only when earlier exports follow.
 */
export const BusinessExportListResponseSchema = z
  .object({
    exports: z
      .array(
        z
          .object({ exportId: OpaqueIdentifierSchema, label: z.string() })
          .strict()
      )
      .max(20),
    nextCursor: z.string().optional()
  })
  .strict();

export const PatientArchivedResponseSchema = z
  .object({
    patientId: OpaqueIdentifierSchema,
    state: z.literal('archived'),
    restorableUntil: z.string()
  })
  .strict();

export const PatientRestoredResponseSchema = z
  .object({
    patientId: OpaqueIdentifierSchema,
    state: z.literal('active')
  })
  .strict();

export const PatientRetentionLayersSchema = z
  .object({
    patients: z.number().int().min(0),
    appointments: z.number().int().min(0),
    patient_booking_guards: z.number().int().min(0),
    patient_follow_up_states: z.number().int().min(0),
    return_sessions: z.number().int().min(0),
    follow_ups: z.number().int().min(0),
    patient_lookup_index_v2: z.number().int().min(0)
  })
  .strict();

export const PatientPermanentlyDeletedResponseSchema = z
  .object({
    patientId: OpaqueIdentifierSchema,
    state: z.literal('deleted'),
    layers: PatientRetentionLayersSchema
  })
  .strict();

export const PatientLegalHoldResponseSchema = z
  .object({
    patientId: OpaqueIdentifierSchema,
    legalHold: z.boolean()
  })
  .strict();

export const PendingPatientDeletionSchema = z
  .object({
    patientId: OpaqueIdentifierSchema,
    archivedAt: z.string(),
    restorableUntil: z.string(),
    legalHold: z.boolean()
  })
  .strict();

export const PendingPatientDeletionResponseSchema = z
  .object({ patients: z.array(PendingPatientDeletionSchema) })
  .strict();

/**
 * `cursor` is the opaque `x-next-cursor` response header of the previous page;
 * the body stays `{ patients }`. It only positions the read.
 */
export const PendingPatientDeletionQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).optional(),
    cursor: z
      .string()
      .max(256)
      .regex(/^[A-Za-z0-9_-]+$/)
      .optional()
  })
  .strict();

export type RetentionReasonCode = z.infer<typeof RetentionReasonCodeSchema>;
export type RetentionPatientRequest = z.infer<
  typeof RetentionPatientRequestSchema
>;
export type PermanentDeletePatientRequest = z.infer<
  typeof PermanentDeletePatientRequestSchema
>;
export type SetPatientLegalHoldRequest = z.infer<
  typeof SetPatientLegalHoldRequestSchema
>;
export type ConfirmArchivedIdentityRequest = z.infer<
  typeof ConfirmArchivedIdentityRequestSchema
>;
export type PatientIdentityConfirmedResponse = z.infer<
  typeof PatientIdentityConfirmedResponseSchema
>;
export type PatientIdentityCandidatesResponse = z.infer<
  typeof PatientIdentityCandidatesResponseSchema
>;
export type PatientSearchResponse = z.infer<typeof PatientSearchResponseSchema>;
export type PatientIdentityReviewsResponse = z.infer<
  typeof PatientIdentityReviewsResponseSchema
>;
export type BusinessExportListResponse = z.infer<
  typeof BusinessExportListResponseSchema
>;
export type PatientArchivedResponse = z.infer<
  typeof PatientArchivedResponseSchema
>;
export type PatientRestoredResponse = z.infer<
  typeof PatientRestoredResponseSchema
>;
export type PatientPermanentlyDeletedResponse = z.infer<
  typeof PatientPermanentlyDeletedResponseSchema
>;
export type PatientLegalHoldResponse = z.infer<
  typeof PatientLegalHoldResponseSchema
>;
export type PendingPatientDeletionResponse = z.infer<
  typeof PendingPatientDeletionResponseSchema
>;
export type PendingPatientDeletionQuery = z.infer<
  typeof PendingPatientDeletionQuerySchema
>;
export type BusinessTerminationListResponse = z.infer<
  typeof BusinessTerminationListResponseSchema
>;
