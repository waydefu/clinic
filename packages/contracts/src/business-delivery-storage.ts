import { z } from 'zod';

import {
  BusinessTerminationCancelReasonSchema,
  BusinessTerminationChecklistItemSchema,
  BusinessTerminationResponseSchema,
  BusinessTerminationStateSchema,
  LaunchDateCorrectionReasonSchema,
  RetentionReasonCodeSchema
} from './business-delivery.js';
import {
  LocalDateSchema,
  OpaqueIdentifierSchema,
  UtcIsoTimestampSchema
} from './common.js';

// Read guards for existing documents, not a new persisted format or writer.
// Every field below is required because the first writer of that document
// already wrote it; `.optional()` marks only fields a writer sometimes omits.
const unversioned = { schemaVersion: z.never().optional() };
const versioned = { schemaVersion: z.literal(1).optional() };
const text = z.string().min(1);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);

const MilestoneEntrySchema = z
  .object({
    evidenceRef: text,
    launchDate: LocalDateSchema.optional(),
    acknowledgedAt: UtcIsoTimestampSchema,
    actorRef: text,
    idempotencyKey: text,
    requestHash: sha256,
    policyVersion: text
  })
  .passthrough();

const LaunchCorrectionEntrySchema = z
  .object({
    launchDate: LocalDateSchema,
    previousLaunchDate: LocalDateSchema,
    reasonCode: LaunchDateCorrectionReasonSchema,
    correctedAt: UtcIsoTimestampSchema,
    actorRef: text,
    idempotencyKey: text,
    requestHash: sha256,
    policyVersion: text
  })
  .passthrough();

/**
 * `bd_milestones/acknowledgements`. `formal_launch` stays exactly as first
 * confirmed; the last `launch_corrections` entry is the date in force. The
 * array is absent until the first correction.
 */
export const BusinessMilestoneRecordSchema = z
  .object({
    ...versioned,
    revision: z.number().int().min(0),
    formal_launch: MilestoneEntrySchema.optional(),
    launch_corrections: z.array(LaunchCorrectionEntrySchema).optional(),
    final_payment: MilestoneEntrySchema.optional()
  })
  .passthrough();

/** `bd_milestones/first_eligible_use`. */
export const BusinessFirstEligibleUseRecordSchema = z
  .object({ ...versioned, occurredAt: UtcIsoTimestampSchema })
  .passthrough();

/** `bd_export_chunks`; written without a schemaVersion. `purgeAt` passes through. */
export const BusinessExportChunkRecordSchema = z
  .object({
    ...unversioned,
    exportId: text,
    index: z.number().int().min(0),
    content: z.string()
  })
  .passthrough();

/** `bd_retention_log`; `result` is the replayed response, checked by its caller. */
export const BusinessRetentionLogRecordSchema = z
  .object({
    ...versioned,
    action: text,
    patientId: OpaqueIdentifierSchema,
    actorRef: text,
    at: UtcIsoTimestampSchema,
    requestHash: sha256,
    result: z.unknown(),
    reasonCode: RetentionReasonCodeSchema.optional(),
    /** `confirm_identity`: the name was replaced; neither name is kept. */
    nameReplaced: z.literal(true).optional()
  })
  .passthrough();

const TerminationReceiptSchema = z.discriminatedUnion('receiptKind', [
  z
    .object({
      receiptKind: z.literal('data_return'),
      actorRef: text,
      acknowledgedAt: UtcIsoTimestampSchema,
      exportId: OpaqueIdentifierSchema,
      sha256,
      // Receipts stored before the coverage fields existed do not carry them.
      from: LocalDateSchema.optional(),
      to: LocalDateSchema.optional(),
      rowCount: z.number().int().min(0).optional(),
      byteLength: z.number().int().min(0).optional()
    })
    .passthrough(),
  z
    .object({
      receiptKind: BusinessTerminationChecklistItemSchema,
      actorRef: text,
      acknowledgedAt: UtcIsoTimestampSchema,
      evidenceRef: OpaqueIdentifierSchema
    })
    .passthrough()
]);

/** `bd_terminations`. */
export const BusinessTerminationRecordSchema = z
  .object({
    ...versioned,
    terminationId: OpaqueIdentifierSchema,
    state: BusinessTerminationStateSchema,
    noticeDate: LocalDateSchema,
    noticeStartedAt: UtcIsoTimestampSchema,
    noticeDueAt: UtcIsoTimestampSchema,
    noticeExceptionReference: z.null().optional(),
    returnManifestReference: OpaqueIdentifierSchema.nullable(),
    recipientConfirmationReference: OpaqueIdentifierSchema.nullable(),
    returnCompletedAt: UtcIsoTimestampSchema.nullable(),
    controlledRetentionUntil: UtcIsoTimestampSchema.nullable(),
    receipts: z.array(TerminationReceiptSchema),
    version: z.number().int().min(1),
    createdAt: UtcIsoTimestampSchema,
    createdByRef: text,
    updatedAt: UtcIsoTimestampSchema,
    closeReviewRequestedAt: UtcIsoTimestampSchema.nullable(),
    cancellation: z
      .object({
        cancelledAt: UtcIsoTimestampSchema,
        cancelledByRef: text,
        reasonCode: BusinessTerminationCancelReasonSchema
      })
      .passthrough()
      .optional(),
    policyVersion: text,
    scope: z.enum(['internal_synthetic', 'production'])
  })
  .passthrough();

/** `bd_termination_log`. */
export const BusinessTerminationOperationLogRecordSchema = z
  .object({
    ...versioned,
    terminationId: OpaqueIdentifierSchema,
    action: z.enum([
      'created',
      'acknowledged',
      'close_review_requested',
      'cancelled'
    ]),
    actorRef: text,
    at: UtcIsoTimestampSchema,
    idempotencyKeyHash: sha256,
    version: z.number().int().min(1),
    requestHash: sha256,
    result: BusinessTerminationResponseSchema
  })
  .passthrough();

/** `rate_limit_state`; only types are checked, ranges stay with the planner. */
export const RateLimitStateRecordSchema = z
  .object({
    ...unversioned,
    count: z.number(),
    windowStartMs: z.number(),
    lockedUntilMs: z.number().nullable().optional()
  })
  .passthrough();
