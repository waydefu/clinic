import { z } from 'zod';

import { OpaqueIdentifierSchema, UtcIsoTimestampSchema } from './common.js';

// Read guards for existing documents, not a new persisted format or writer.
// No writer has stored a version yet; 1 is accepted like slots and appointments.
const versioned = { schemaVersion: z.literal(1).optional() };

// Written by the intake transaction since the first version; the retention
// flow adds the archive fields, a manager adds the flag. Every field is
// optional because readers have always tolerated a sparse row.
export const PatientRecordSchema = z
  .object({
    ...versioned,
    patientId: OpaqueIdentifierSchema.optional(),
    name: z.string().optional(),
    phoneDigits: z.string().optional(),
    birthMonthDay: z.string().optional(),
    identityReviewRequired: z.boolean().optional(),
    pendingArchivedPatientIds: z.array(OpaqueIdentifierSchema).optional(),
    /** Archived records staff said are another person; never flagged again. */
    rejectedArchivedPatientIds: z.array(OpaqueIdentifierSchema).optional(),
    archivedAt: z.string().nullable().optional(),
    patientFlaggedAt: z.string().optional(),
    // Written and deleted with `patientFlaggedAt`; absent on a mark made before
    // reasons existed (OWNER-ANSWERS-2026-12-17).
    patientFlagReason: z.string().optional(),
    createdAt: z.string().optional(),
    updatedAt: z.string().optional()
  })
  .passthrough();

export const PatientLookupRecordSchema = z
  .object({
    ...versioned,
    patientIds: z.array(OpaqueIdentifierSchema),
    createdAt: z.string().optional(),
    updatedAt: z.string().optional()
  })
  .passthrough();

// purgeAt is a Firestore Timestamp (A05) and absent on older sessions; the
// contracts package cannot import the SDK, so check its shape only.
export const ReturnSessionRecordSchema = z
  .object({
    ...versioned,
    patientId: OpaqueIdentifierSchema,
    createdAt: UtcIsoTimestampSchema.optional(),
    expiresAt: UtcIsoTimestampSchema,
    purgeAt: z
      .custom<{ toMillis(): number }>(
        (value) =>
          typeof value === 'object' &&
          value !== null &&
          typeof (value as { toMillis?: unknown }).toMillis === 'function'
      )
      .optional()
  })
  .passthrough();
