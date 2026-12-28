import { z } from 'zod';

import { OpaqueIdentifierSchema, UtcIsoTimestampSchema } from './common.js';

/**
 * A hand-made Google Calendar event that staff turned into a booking: the
 * system takes over that cell (PHASE1-CALENDAR-DELIVERY-2026-12-01,
 * HANDMADE-TITLE-2026-12-14, OWNER-S1S4-2026-12-09 O10-O12).
 *
 * Storage shapes carry opaque ids and Calendar's own etags only: no name,
 * phone, title or note, so they stay after the booking is deleted without
 * keeping a person's data.
 */

export const CalendarTakeoverStateSchema = z.enum([
  'pending',
  'taken_over',
  'manual_required',
  'released'
]);

/** Why a person has to look; a closed set, never an error text. */
export const CalendarTakeoverManualReasonSchema = z.enum([
  'recurring_or_all_day',
  'event_gone',
  'changed_since_approval',
  'forbidden',
  'not_ours',
  'delete_blocked',
  'never_taken_over'
]);

const EtagSchema = z
  .string()
  .max(200)
  .regex(/^"[\x21\x23-\x7e]*"$/u);

const ExternalEventIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,1024}$/u);

/** `calendar_event_takeovers/{appointmentId}`. */
export const CalendarTakeoverLinkRecordSchema = z
  .object({
    appointmentId: OpaqueIdentifierSchema,
    candidateId: OpaqueIdentifierSchema,
    sourceId: OpaqueIdentifierSchema,
    externalEventId: ExternalEventIdSchema,
    /** The event's etag when staff approved it; the first write is guarded by it. */
    etagAtLink: EtagSchema,
    state: CalendarTakeoverStateSchema,
    /** The etag after our last write; a delete is guarded by it. */
    lastEtag: EtagSchema.optional(),
    manualReason: CalendarTakeoverManualReasonSchema.optional(),
    linkedBy: OpaqueIdentifierSchema,
    linkedAt: UtcIsoTimestampSchema,
    updatedAt: UtcIsoTimestampSchema,
    acknowledgedBy: OpaqueIdentifierSchema.optional(),
    acknowledgedAt: UtcIsoTimestampSchema.optional()
  })
  .strict()
  .superRefine((link, context) => {
    const issue = (path: string, message: string) =>
      context.addIssue({ code: 'custom', message, path: [path] });
    if (
      (link.state === 'manual_required') !==
      (link.manualReason !== undefined)
    )
      issue(
        'manualReason',
        'A reason belongs to manual_required, and only to it.'
      );
    if (link.state === 'taken_over' && link.lastEtag === undefined)
      issue('lastEtag', 'A taken-over event has the etag of our last write.');
    if (
      (link.acknowledgedBy === undefined) !==
      (link.acknowledgedAt === undefined)
    )
      issue('acknowledgedAt', 'Who and when are written together.');
    if (link.acknowledgedAt !== undefined && link.state !== 'manual_required')
      issue('acknowledgedAt', 'Only a manual_required link is acknowledged.');
  });

/** `calendar_event_takeover_events/{sha256(sourceId|eventId)}`: one takeover per event. */
export const CalendarTakeoverClaimRecordSchema = z
  .object({
    appointmentId: OpaqueIdentifierSchema,
    candidateId: OpaqueIdentifierSchema,
    sourceId: OpaqueIdentifierSchema,
    externalEventId: ExternalEventIdSchema,
    claimedAt: UtcIsoTimestampSchema
  })
  .strict();

/** Rows in one answer, most recently recorded first. */
export const MAX_CALENDAR_TAKEOVER_NOTICES = 50;

export const CalendarTakeoverNoticeSchema = z
  .object({
    appointmentId: OpaqueIdentifierSchema,
    /** Absent when the appointment is deleted, the patient is archived or the name cannot be read. */
    patientName: z.string().min(1).max(30).optional(),
    /** Absent when the appointment is deleted. */
    startsAt: UtcIsoTimestampSchema.optional(),
    reason: CalendarTakeoverManualReasonSchema,
    recordedAt: UtcIsoTimestampSchema
  })
  .strict();

export const CalendarTakeoverNoticesResponseSchema = z
  .object({
    items: z
      .array(CalendarTakeoverNoticeSchema)
      .max(MAX_CALENDAR_TAKEOVER_NOTICES),
    truncated: z.boolean()
  })
  .strict();

/**
 * "知道了": the staff member and the time are the server's. `seenRecordedAt` is
 * the `recordedAt` of the row that was read, so that a newer notice about the
 * same booking is not acknowledged unseen (409
 * `CALENDAR_TAKEOVER_NOTICE_CHANGED`). Accepted now, compared once the notice
 * store does; absent: not compared.
 */
export const AcknowledgeCalendarTakeoverRequestSchema = z
  .object({ seenRecordedAt: UtcIsoTimestampSchema.optional() })
  .strict();

export const AcknowledgeCalendarTakeoverResponseSchema = z
  .object({
    appointmentId: OpaqueIdentifierSchema,
    acknowledged: z.literal(true)
  })
  .strict();

export type CalendarTakeoverState = z.infer<typeof CalendarTakeoverStateSchema>;
export type CalendarTakeoverManualReason = z.infer<
  typeof CalendarTakeoverManualReasonSchema
>;
export type CalendarTakeoverLinkRecord = z.infer<
  typeof CalendarTakeoverLinkRecordSchema
>;
export type CalendarTakeoverClaimRecord = z.infer<
  typeof CalendarTakeoverClaimRecordSchema
>;
export type CalendarTakeoverNotice = z.infer<
  typeof CalendarTakeoverNoticeSchema
>;
export type CalendarTakeoverNoticesResponse = z.infer<
  typeof CalendarTakeoverNoticesResponseSchema
>;
export type AcknowledgeCalendarTakeoverResponse = z.infer<
  typeof AcknowledgeCalendarTakeoverResponseSchema
>;
