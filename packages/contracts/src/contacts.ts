import { z } from 'zod';

import { AppointmentStatusSchema } from './appointments.js';
import {
  IdempotencyKeySchema,
  isValidLocalDate,
  OpaqueIdentifierSchema,
  UtcIsoTimestampSchema
} from './common.js';
import { ConsultantSchema } from './consultants.js';

/**
 * "Customers to call" list (CONTACT-TASKS-2026-12-17). Staff only. The contact
 * state is codes, times, a consultant id and a revision: no name, phone or free
 * text is ever stored for it.
 */

/** A follow-up target's id is the patient id; an appointment target's is the appointment id. */
export const ContactTargetSchema = z
  .object({
    kind: z.enum(['appointment', 'follow_up']),
    id: OpaqueIdentifierSchema
  })
  .strict();

export const ContactOutcomeSchema = z.enum([
  'reached',
  'no_answer',
  'call_later',
  'do_not_contact'
]);

/** Taipei calendar date, YYYY-MM-DD. */
export const ContactNextCallOnSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(isValidLocalDate, 'Must be a valid calendar date.');

/** Rows in one answer, longest waiting first. */
export const MAX_CONTACT_ROWS = 600;

export const ContactRowSchema = z
  .object({
    target: ContactTargetSchema,
    /** `overdue` rows cannot take a call result: the appointment itself needs handling. */
    reason: z.enum([
      'rescheduled',
      'cancelled',
      'follow_up_unbooked',
      'overdue'
    ]),
    /** 0 when nothing is recorded yet. */
    revision: z.number().int().min(0),
    appointmentId: OpaqueIdentifierSchema.optional(),
    status: AppointmentStatusSchema.optional(),
    bookingKind: z.enum(['initial', 'follow_up']).optional(),
    startsAt: UtcIsoTimestampSchema.optional(),
    /** The time the patient last knew about. */
    previousStartsAt: UtcIsoTimestampSchema.optional(),
    /** Follow-up target time the doctor registered. */
    dueAt: UtcIsoTimestampSchema.optional(),
    serviceIds: z.array(OpaqueIdentifierSchema).min(1).max(5).optional(),
    patient: z
      .object({
        name: z.string().min(1).max(30).optional(),
        phone: z.string().max(20).optional()
      })
      .strict()
      .optional(),
    patientFlagged: z.literal(true).optional(),
    /** Who follows this one; `displayName` is absent when the roster entry cannot be read. */
    consultant: ConsultantSchema.omit({ active: true })
      .partial({ displayName: true })
      .optional(),
    /** Since when: the clinic's change, or the last change to the follow-up state. */
    openedAt: UtcIsoTimestampSchema.optional(),
    /**
     * What the last call came to. A follow-up row keeps it from before the
     * booking that fell through, also while its own `revision` is still 0.
     */
    lastOutcome: ContactOutcomeSchema.optional(),
    lastOutcomeAt: UtcIsoTimestampSchema.optional(),
    nextCallOn: ContactNextCallOnSchema.optional()
  })
  .strict()
  .refine(
    (row) =>
      (row.target.kind === 'follow_up') ===
      (row.reason === 'follow_up_unbooked'),
    {
      message:
        'A follow-up target and the follow_up_unbooked reason go together.'
    }
  );

export const ListContactsResponseSchema = z
  .object({
    contacts: z.array(ContactRowSchema).max(MAX_CONTACT_ROWS),
    /** True when there is more than this answer holds. */
    truncated: z.boolean()
  })
  .strict();

/**
 * A follow-up starts again at revision 0 when it is booked, cancelled or
 * instructed anew, so its row is named by `openedAt` too: send it back as
 * listed. An appointment's revision never starts over, so it must not be sent.
 */
const FollowUpOpenedAtSchema = UtcIsoTimestampSchema.optional();
const openedAtOnlyForFollowUp = (request: {
  target: { kind: string };
  openedAt?: string | undefined;
}) => request.target.kind === 'follow_up' || request.openedAt === undefined;
const OPENED_AT_MESSAGE = {
  message: 'openedAt belongs to a follow-up target.',
  path: ['openedAt']
};

export const RecordContactOutcomeRequestSchema = z
  .object({
    idempotencyKey: IdempotencyKeySchema,
    target: ContactTargetSchema,
    expectedRevision: z.number().int().min(0),
    openedAt: FollowUpOpenedAtSchema,
    outcome: ContactOutcomeSchema,
    /** call_later needs it, no_answer may have it, the others must not. */
    nextCallOn: ContactNextCallOnSchema.optional()
  })
  .strict()
  .refine(openedAtOnlyForFollowUp, OPENED_AT_MESSAGE);

/** `null` clears the owner; the consultant must be on the roster and active. */
export const AssignContactOwnerRequestSchema = z
  .object({
    idempotencyKey: IdempotencyKeySchema,
    target: ContactTargetSchema,
    expectedRevision: z.number().int().min(0),
    openedAt: FollowUpOpenedAtSchema,
    consultantId: OpaqueIdentifierSchema.nullable()
  })
  .strict()
  .refine(openedAtOnlyForFollowUp, OPENED_AT_MESSAGE);

export const ContactChangeResponseSchema = z
  .object({
    target: ContactTargetSchema,
    revision: z.number().int().min(0),
    open: z.boolean()
  })
  .strict();
export const RecordContactOutcomeResponseSchema = ContactChangeResponseSchema;
export const AssignContactOwnerResponseSchema = ContactChangeResponseSchema;

export type ContactTarget = z.infer<typeof ContactTargetSchema>;
export type ContactRow = z.infer<typeof ContactRowSchema>;
export type ListContactsResponse = z.infer<typeof ListContactsResponseSchema>;
export type RecordContactOutcomeRequest = z.infer<
  typeof RecordContactOutcomeRequestSchema
>;
export type AssignContactOwnerRequest = z.infer<
  typeof AssignContactOwnerRequestSchema
>;
export type ContactChangeResponse = z.infer<typeof ContactChangeResponseSchema>;
