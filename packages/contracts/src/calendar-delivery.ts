import { z } from 'zod';

import { OpaqueIdentifierSchema, UtcIsoTimestampSchema } from './common.js';

/**
 * Appointments whose Google Calendar update never arrived
 * (OWNER-ANSWERS-2026-12-17). Read only, for the manager and the maintainer.
 * No error text, no payload and no id other than the appointment's.
 */

/** Rows in one answer, earliest appointment first. */
export const MAX_CALENDAR_DELIVERY_FAILURES = 50;

export const CalendarDeliveryFailureSchema = z
  .object({
    appointmentId: OpaqueIdentifierSchema,
    /** Absent when the appointment is deleted, the patient is archived or the name cannot be read. */
    patientName: z.string().min(1).max(30).optional(),
    /** Absent when the appointment is deleted, so its time is no longer known. */
    startsAt: UtcIsoTimestampSchema.optional(),
    /** What the calendar was meant to do: add, change or remove the event. */
    action: z.enum(['create', 'update', 'remove']),
    /** The last time the system tried and failed. */
    lastAttemptAt: UtcIsoTimestampSchema
  })
  .strict();

export const CalendarDeliveryFailuresResponseSchema = z
  .object({
    items: z
      .array(CalendarDeliveryFailureSchema)
      .max(MAX_CALENDAR_DELIVERY_FAILURES),
    /** True when there are more than this answer holds. */
    truncated: z.boolean()
  })
  .strict();

export type CalendarDeliveryFailure = z.infer<
  typeof CalendarDeliveryFailureSchema
>;
export type CalendarDeliveryFailuresResponse = z.infer<
  typeof CalendarDeliveryFailuresResponseSchema
>;
