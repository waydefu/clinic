import { z } from 'zod';

import { OpaqueIdentifierSchema, UtcIsoTimestampSchema } from './common.js';

// Read guards for existing documents, not a new persisted format or writer.
const unversioned = { schemaVersion: z.never().optional() };

// Written by the intake transaction since the first version; the retention
// flow adds the archive fields, a manager adds the flag. Every field is
// optional because readers have always tolerated a sparse row.
export const PatientRecordSchema = z
  .object({
    ...unversioned,
    patientId: OpaqueIdentifierSchema.optional(),
    name: z.string().optional(),
    phoneDigits: z.string().optional(),
    birthMonthDay: z.string().optional(),
    identityReviewRequired: z.boolean().optional(),
    pendingArchivedPatientIds: z.array(OpaqueIdentifierSchema).optional(),
    archivedAt: z.string().nullable().optional(),
    patientFlaggedAt: z.string().optional(),
    createdAt: z.string().optional(),
    updatedAt: z.string().optional()
  })
  .passthrough();

export const PatientLookupRecordSchema = z
  .object({
    ...unversioned,
    patientIds: z.array(OpaqueIdentifierSchema),
    createdAt: z.string().optional(),
    updatedAt: z.string().optional()
  })
  .passthrough();

// purgeAt is a Firestore Timestamp (A05) and absent on older sessions; the
// contracts package cannot import the SDK, so check its shape only.
export const ReturnSessionRecordSchema = z
  .object({
    ...unversioned,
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
