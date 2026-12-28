import { z } from 'zod';

import { IdempotencyKeySchema, OpaqueIdentifierSchema } from './common.js';

/** The roster is one short list for the whole clinic; it is never paged. */
export const MAX_CONSULTANTS = 100;

const MAX_NAME_CHARACTERS = 20;

/**
 * Trimmed, 1 to 20 characters. Control, invisible format and line-separator
 * characters are refused, so two names that look alike are alike.
 */
export const ConsultantDisplayNameSchema = z
  .string()
  .trim()
  .min(1)
  .regex(/^[^\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]*$/u)
  .refine((value) => [...value].length <= MAX_NAME_CHARACTERS);

/**
 * Staff roster entry (DEMO-FOLLOWUP-2026-12-15). A consultant is assigned until
 * the visit is completed (CONSULTANT-AFTER-ARRIVAL-2026-12-26); this is not the
 * case manager assigned after it, and it is not a login account or a role. Never sent to a patient.
 */
export const ConsultantSchema = z
  .object({
    consultantId: OpaqueIdentifierSchema,
    displayName: ConsultantDisplayNameSchema,
    active: z.boolean()
  })
  .strict();

/** Inactive consultants are included, so `active` must be read. */
export const ListConsultantsResponseSchema = z
  .object({ consultants: z.array(ConsultantSchema).max(MAX_CONSULTANTS) })
  .strict();

export const CreateConsultantRequestSchema = z
  .object({
    displayName: ConsultantDisplayNameSchema,
    idempotencyKey: IdempotencyKeySchema
  })
  .strict();

export const UpdateConsultantRequestSchema = z
  .object({
    displayName: ConsultantDisplayNameSchema.optional(),
    active: z.boolean().optional(),
    idempotencyKey: IdempotencyKeySchema
  })
  .strict()
  .refine(
    (request) =>
      request.displayName !== undefined || request.active !== undefined,
    { message: 'At least one field must change.' }
  );

/** `null` clears the assignment. */
export const AssignConsultantRequestSchema = z
  .object({
    consultantId: OpaqueIdentifierSchema.nullable(),
    idempotencyKey: IdempotencyKeySchema,
    /**
     * Who the card showed; `null` is nobody. When it is somebody else by now,
     * nothing is written (409 `CONSULTANT_CHANGED`), unless it is already the
     * one asked for. Absent: not compared.
     */
    seenConsultantId: OpaqueIdentifierSchema.nullable().optional()
  })
  .strict();

export const AssignConsultantResponseSchema = z
  .object({
    appointmentId: OpaqueIdentifierSchema,
    consultantId: OpaqueIdentifierSchema.nullable()
  })
  .strict();

export type Consultant = z.infer<typeof ConsultantSchema>;
export type ListConsultantsResponse = z.infer<
  typeof ListConsultantsResponseSchema
>;
export type CreateConsultantRequest = z.infer<
  typeof CreateConsultantRequestSchema
>;
export type UpdateConsultantRequest = z.infer<
  typeof UpdateConsultantRequestSchema
>;
export type AssignConsultantRequest = z.infer<
  typeof AssignConsultantRequestSchema
>;
export type AssignConsultantResponse = z.infer<
  typeof AssignConsultantResponseSchema
>;
