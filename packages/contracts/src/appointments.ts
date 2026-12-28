import { z } from 'zod';

import {
  IdempotencyKeySchema,
  OpaqueIdentifierSchema,
  PolicyVersionSchema,
  UtcIsoTimestampSchema
} from './common.js';
import { ConsultantSchema } from './consultants.js';

export const AppointmentStatusSchema = z.enum([
  'confirmed',
  'arrived',
  'cancellation_requested',
  'cancelled',
  'completed',
  'no_show'
]);

/**
 * The create command carries the minimised patient details only in its optional
 * `intake`. Actor, role, verified patient identity, policy version, appointment ID
 * and timestamps are never accepted from the client; the server supplies them.
 *
 * `onBehalfPatientId` is the staff-only opaque owner for an internal-test
 * create. It is not a client-supplied `patientId`: that field stays rejected.
 * A verified patient identity always wins over this field.
 */
/**
 * Birthday without a year (`--MM-DD`, XML Schema gMonthDay). Owner decision
 * BOOKING-MINIMIZATION-2026-09-22 removed the year; whether the day exists is
 * the domain's `patientIdentityIssues`, not this shape check.
 */
/**
 * Widest shape the domain validator accepts: digits and + - ( ) space, at least
 * 8 digits. The domestic mobile rule (PHONE-FORMAT-2026-12-14) depends on the
 * nationality and lives in the domain's `patientPhoneIssue`.
 */
export const PhoneSchema = z
  .string()
  .regex(/^[0-9+\-() ]{8,20}$/)
  .refine((value) => value.replace(/\D/g, '').length >= 8);

export const MonthDaySchema = z.string().regex(/^--\d{2}-\d{2}$/);

/** 本國／外國；BOOKING-MINIMIZATION-2026-09-22 只允許這兩個值。 */
export const NationalitySchema = z.enum(['domestic', 'foreign']);

/**
 * New-booking intake after BOOKING-MINIMIZATION-2026-09-22. National ID,
 * passport, NHI-card intention, source channel and referrer are not collected;
 * `.strict()` rejects them rather than silently dropping them.
 */
export const PatientIntakeSchema = z
  .object({
    name: z.string().min(1).max(30),
    phone: PhoneSchema,
    birthDate: MonthDaySchema,
    nationality: NationalitySchema,
    /** Legacy: accepted and ignored. The server records the privacy notice. */
    privacyConsent: z.literal(true).optional()
  })
  .strict();

/**
 * How staff presented the privacy notice (LEGAL-BASIS-2026-12-08). Patients and
 * anonymous callers are always `online`, decided by the server.
 */
export const PrivacyNoticeChannelSchema = z.enum([
  'front_desk',
  'phone',
  'direct_message'
]);

/**
 * Stored on the appointment only; never in a response. `staff_unspecified` is a
 * server-written value for a staff create that named no channel.
 */
export const PrivacyNoticeRecordSchema = z
  .object({
    version: PolicyVersionSchema,
    channel: z.enum([
      'online',
      ...PrivacyNoticeChannelSchema.options,
      'staff_unspecified'
    ]),
    presentedAt: UtcIsoTimestampSchema,
    recordedBy: z
      .object({ actorId: OpaqueIdentifierSchema, role: OpaqueIdentifierSchema })
      .strict()
      .optional()
  })
  .strict();

/**
 * Counter operational note (STAFF-NOTE-2026-11-28): a closed tag set plus at
 * most 120 characters of text. Staff-only; never an audit, log or Calendar
 * value. The tag ids match the workbench's `BOOKING_NOTE_TAGS`.
 */
export const AppointmentNoteTagSchema = z.enum([
  'same_day',
  'overseas',
  'long_distance'
]);

const AppointmentNotesSchema = z
  .object({
    noteTags: z
      .array(AppointmentNoteTagSchema)
      .max(3)
      .refine((tags) => new Set(tags).size === tags.length),
    noteText: z.string().max(120)
  })
  .strict();

export const CreateAppointmentRequestSchema = z
  .object({
    idempotencyKey: IdempotencyKeySchema,
    slotId: OpaqueIdentifierSchema,
    serviceId: OpaqueIdentifierSchema,
    /**
     * Optional full multi-select (at most 5). `serviceId` stays the primary
     * item for slot, Calendar and idempotency; this only adds display labels.
     */
    serviceIds: z.array(OpaqueIdentifierSchema).min(1).max(5).optional(),
    bookingKind: z.enum(['initial', 'follow_up']),
    onBehalfPatientId: OpaqueIdentifierSchema.optional(),
    intake: PatientIntakeSchema.optional(),
    /**
     * The patient's own booking note (BOOKING-NOTE-STORAGE-2026-09-29), at most
     * 120 characters. Staff-only on read; never an identity, audit or log value.
     */
    patientNote: z.string().max(120).optional(),
    /**
     * Staff create only: the consultant to assign with the booking. The server
     * refuses it from a patient (DEMO-FOLLOWUP-2026-12-15).
     */
    consultantId: OpaqueIdentifierSchema.optional(),
    /**
     * Staff create only: the counter note, stored in the same write as the
     * booking (OWNER-ANSWERS-2026-12-28). The server refuses it from a patient.
     * Part of what the idempotency key stands for: another note under the same
     * key is refused, never answered with a booking that has the first one.
     */
    noteTags: AppointmentNotesSchema.shape.noteTags.optional(),
    noteText: AppointmentNotesSchema.shape.noteText.optional(),
    /** Staff create only: how the privacy notice was presented. */
    noticeChannel: PrivacyNoticeChannelSchema.optional(),
    /**
     * Staff follow-up create only (OWNER-ANSWERS-2026-12-17): a patient who came
     * before the system existed, registered now from `intake` so the follow-up
     * can be booked without inventing a past initial visit.
     */
    preLaunchPatient: z.literal(true).optional(),
    /**
     * Staff with calendar review rights only: the hand-made Google Calendar
     * event this booking takes over (HANDMADE-TITLE-2026-12-14). The server
     * checks it inside the booking transaction; the browser never sends the
     * event id or etag.
     */
    calendarCandidateId: OpaqueIdentifierSchema.optional()
  })
  .strict()
  .refine(
    (request) =>
      new Set([request.serviceId, ...(request.serviceIds ?? [])]).size <= 5,
    {
      path: ['serviceIds'],
      message:
        'At most five distinct services are allowed, including the primary service.'
    }
  )
  .refine(
    (request) =>
      request.preLaunchPatient !== true ||
      (request.bookingKind === 'follow_up' &&
        request.intake !== undefined &&
        request.onBehalfPatientId === undefined),
    {
      path: ['preLaunchPatient'],
      message:
        'A pre-launch patient is a follow-up registered from intake, without an existing patient id.'
    }
  );

export const CreateAppointmentResponseSchema = z
  .object({
    appointmentId: OpaqueIdentifierSchema,
    status: z.literal('confirmed'),
    startsAt: UtcIsoTimestampSchema,
    endsAt: UtcIsoTimestampSchema
  })
  .strict();

/**
 * What the caller's screen showed when they pressed the button
 * (OWNER-ANSWERS-2026-12-28). When the booking is no longer at that time or in
 * that status, nothing is written: 409 `APPOINTMENT_CHANGED`, whose message
 * says what it is now. Only time and status count, so a note or a consultant
 * changed meanwhile refuses nobody. Optional: a page opened before this existed
 * works as it always did. It is not part of what the idempotency key stands
 * for: a request already answered gets that answer again, whatever it carries.
 */
export const SeenAppointmentSchema = z
  .object({
    slotId: OpaqueIdentifierSchema,
    status: AppointmentStatusSchema
  })
  .strict();

export const CancelAppointmentRequestSchema = z
  .object({
    idempotencyKey: IdempotencyKeySchema,
    seen: SeenAppointmentSchema.optional()
  })
  .strict();

/**
 * Staff only (CONTACT-TASKS-2026-12-17): who asked for a reschedule or cancel.
 * A verified patient may not send it (the server answers 403); a staff request
 * without it counts as the clinic's own change, which opens a contact task.
 */
export const ChangeRequestedBySchema = z.enum(['patient', 'clinic']);

/**
 * The cancel route's body. `CancelAppointmentRequestSchema` is shared with
 * arrive, complete and no-show, which must not accept `changeRequestedBy`.
 */
export const CancelAppointmentRouteRequestSchema =
  CancelAppointmentRequestSchema.extend({
    changeRequestedBy: ChangeRequestedBySchema.optional()
  });

export const CancelAppointmentResponseSchema = z
  .object({
    appointmentId: OpaqueIdentifierSchema,
    status: z.enum(['cancellation_requested', 'cancelled'])
  })
  .strict();

/**
 * `seenNotes` is the note the form was filled from. When the stored note is
 * no longer that one, the save is refused (409 `APPOINTMENT_NOTES_CHANGED`)
 * instead of replacing words the writer never saw. Only the note is compared,
 * so an arrival or a reschedule in between does not refuse it. Optional: a
 * page opened before this existed saves as it always did.
 */
export const UpdateAppointmentNotesRequestSchema =
  AppointmentNotesSchema.extend({
    idempotencyKey: IdempotencyKeySchema,
    seenNotes: AppointmentNotesSchema.optional()
  });

export const UpdateAppointmentNotesResponseSchema = z
  .object({
    appointmentId: OpaqueIdentifierSchema,
    noteTags: z.array(AppointmentNoteTagSchema).max(3),
    noteText: z.string().max(120)
  })
  .strict();

/**
 * Records or takes off the missing-card mark after the visit
 * (NHI-CARD-CORRECTION-2026-12-27).
 */
export const SetNhiCardMissingRequestSchema = z
  .object({
    idempotencyKey: IdempotencyKeySchema,
    nhiCardMissing: z.boolean()
  })
  .strict();

export const SetNhiCardMissingResponseSchema = z
  .object({
    appointmentId: OpaqueIdentifierSchema,
    nhiCardMissing: z.boolean()
  })
  .strict();

/**
 * The one sentence a manager writes when marking someone (OWNER-ANSWERS-2026-12-17):
 * 1-40 characters as a person counts them (not bytes), one line, something
 * visible in it, no control or text-direction characters. The stored length is
 * capped too, since one visible character can carry any number of marks.
 * Staff-only everywhere; never an audit, Calendar, export or log
 * value, and never in a patient's response.
 */
export const PATIENT_FLAG_REASON_MAX = 40;
const PATIENT_FLAG_REASON_MAX_STORED = 200;
// Letters and symbols that draw nothing: Hangul fillers and the empty Braille cell.
const BLANK_GLYPHS = /[\u115F\u1160\u3164\uFFA0\u2800]/g;
const graphemeSegmenter = new Intl.Segmenter('zh-Hant', {
  granularity: 'grapheme'
});
export const PatientFlagReasonSchema = z
  .string()
  .trim()
  .min(1)
  .max(PATIENT_FLAG_REASON_MAX_STORED)
  .refine(
    (value) => !/[\p{Cc}\p{Zl}\p{Zp}\u202A-\u202E\u2066-\u2069]/u.test(value),
    { message: 'The reason must be one line without control characters.' }
  )
  .refine(
    (value) => /[\p{L}\p{N}\p{P}\p{S}]/u.test(value.replace(BLANK_GLYPHS, '')),
    {
      message: 'The reason must contain something visible.'
    }
  )
  .refine(
    (value) =>
      [...graphemeSegmenter.segment(value)].length <= PATIENT_FLAG_REASON_MAX,
    { message: `The reason is at most ${PATIENT_FLAG_REASON_MAX} characters.` }
  );

/**
 * Manager mark on the person behind an appointment (DEMO-REQUESTS-2026-12-14).
 * A reminder only: it never decides a booking. Marking needs the reason;
 * clearing must not carry one.
 */
export const SetPatientFlagRequestSchema = z.discriminatedUnion('flagged', [
  z
    .object({
      flagged: z.literal(true),
      idempotencyKey: IdempotencyKeySchema,
      reason: PatientFlagReasonSchema
    })
    .strict(),
  z
    .object({
      flagged: z.literal(false),
      idempotencyKey: IdempotencyKeySchema
    })
    .strict()
]);

/** Names the appointment only; the patient id is not returned. */
export const SetPatientFlagResponseSchema = z
  .object({
    appointmentId: OpaqueIdentifierSchema,
    flagged: z.boolean()
  })
  .strict();

/**
 * Takes the "counter must confirm" flag off a customer
 * (IDENTITY-REVIEW-EXITS-2026-12-23). `not_same_person`: none of the archived
 * records is this customer. `old_record_deleted`: they were permanently
 * deleted. The reason is a closed code, so no name or phone can reach the audit
 * event through it.
 */
export const ResolveIdentityReviewRequestSchema = z.discriminatedUnion(
  'outcome',
  [
    z
      .object({
        outcome: z.literal('not_same_person'),
        idempotencyKey: IdempotencyKeySchema,
        reasonCode: z.enum([
          'identity_never_visited',
          'identity_details_differ'
        ])
      })
      .strict(),
    z
      .object({
        outcome: z.literal('old_record_deleted'),
        idempotencyKey: IdempotencyKeySchema,
        reasonCode: z.enum([
          'identity_deleted_on_request',
          'identity_deleted_by_clinic'
        ])
      })
      .strict()
  ]
);

/** Names the appointment only: no patient id and no archived record. */
export const ResolveIdentityReviewResponseSchema = z
  .object({
    appointmentId: OpaqueIdentifierSchema,
    outcome: z.enum(['not_same_person', 'old_record_deleted'])
  })
  .strict();

/**
 * Internal-test query. Opaque identifiers and timestamps only; no patient
 * profile. Status is the stored lifecycle value.
 *
 * `intakeNationality` is the one intake value on this shape: the staff-only
 * visit fact from ADR-0007. The API sets it only on the staff clinic list,
 * never on a patient's own list, and it is not an identity field.
 */
export const GetAppointmentResponseSchema = z
  .object({
    appointmentId: OpaqueIdentifierSchema,
    status: AppointmentStatusSchema,
    startsAt: UtcIsoTimestampSchema,
    endsAt: UtcIsoTimestampSchema,
    bookingKind: z.enum(['initial', 'follow_up']).optional(),
    slotId: OpaqueIdentifierSchema.optional(),
    patientId: OpaqueIdentifierSchema.optional(),
    intakeNationality: NationalitySchema.optional(),
    /** Staff clinic list only: the primary item, and every item when several. */
    serviceId: OpaqueIdentifierSchema.optional(),
    serviceIds: z.array(OpaqueIdentifierSchema).min(1).max(5).optional(),
    /** Staff clinic list only, like `intakeNationality`. */
    patientNote: z.string().max(120).optional(),
    /** Staff clinic list only: counter operational note (STAFF-NOTE-2026-11-28). */
    noteTags: z.array(AppointmentNoteTagSchema).max(3).optional(),
    noteText: z.string().max(120).optional(),
    /**
     * Staff clinic list only: the assigned consultant under the current roster
     * name, also after that consultant was made inactive. `displayName` is
     * absent when the roster entry cannot be read: assigned, name unknown.
     */
    consultant: ConsultantSchema.omit({ active: true })
      .partial({ displayName: true })
      .optional(),
    /** Staff clinic list only: the visit was completed without the NHI card. */
    nhiCardMissing: z.literal(true).optional(),
    /**
     * Staff clinic list only (C-07): when the patient cancelled their own
     * appointment. Absent for a staff cancellation and on the patient's list.
     */
    patientCancelledAt: UtcIsoTimestampSchema.optional(),
    /** Staff clinic list only: when the patient last moved their own appointment. */
    patientRescheduledAt: UtcIsoTimestampSchema.optional(),
    /** Staff clinic list only: the patient booked it online, not the counter. */
    bookedOnline: z.literal(true).optional(),
    /**
     * Staff clinic list only, for roles that may read the call results: the
     * clinic moved or cancelled this visit, its time is over, nobody was
     * reached and the patient never came. Empty when no call was registered.
     * Worked out when read; absent otherwise and on an older server.
     */
    contactMissed: z
      .object({
        lastOutcome: z.enum(['no_answer', 'call_later']).optional(),
        lastOutcomeAt: UtcIsoTimestampSchema.optional()
      })
      .strict()
      .optional(),
    /**
     * Staff clinic list only: the follow-up decision already recorded on the
     * server, so a second counter stops listing the visit as still pending.
     */
    followUp: z
      .object({
        decision: z.enum(['required', 'not_required']),
        dueAt: UtcIsoTimestampSchema.nullable(),
        recordedByRole: OpaqueIdentifierSchema.optional(),
        /** True only for the current entitlement source; older decisions are history. */
        current: z.boolean().optional(),
        scheduledAppointmentId: OpaqueIdentifierSchema.optional()
      })
      .strict()
      .optional(),
    /**
     * Staff clinic list only (STAFF-LIST-PATIENT-DISPLAY-2026-11-23): the
     * patient's full name and phone digits for the counter. No birth date.
     */
    patient: z
      .object({
        name: z.string().min(1).max(30).optional(),
        phone: z.string().max(20).optional()
      })
      .strict()
      .optional(),
    /** Staff clinic list only: a manager marked this person. Absent = not marked. */
    patientFlagged: z.literal(true).optional(),
    /**
     * Staff clinic list only: why the manager marked this person. Absent when
     * the mark was set before reasons existed. Never on a patient's response.
     */
    patientFlagReason: PatientFlagReasonSchema.optional(),
    /** Staff-only attention flag; private archive candidate IDs stay server-side. */
    identityReviewRequired: z.literal(true).optional()
  })
  .strict();

/**
 * `cursor` is the opaque `x-next-cursor` response header of the previous page
 * (the body stays `{ appointments }`). It only positions the read; scope and
 * window are applied on every page. It replaces `startAfter`, which no caller
 * sent and the service never read.
 */
export const ListAppointmentsQuerySchema = z
  .object({
    scope: z.enum(['mine', 'clinic']).optional(),
    /**
     * `upcoming` = Taipei today onward, no upper bound; `past` = before today.
     * Omitted = both. Staff only, and only visits older than the 7-day
     * lookback: `overdue` = never given an outcome (oldest first), `undecided`
     * = completed, and the doctor's follow-up instruction is missing or asks
     * for a return visit that is not booked (latest first).
     */
    range: z.enum(['upcoming', 'past', 'overdue', 'undecided']).optional(),
    cursor: z
      .string()
      .max(256)
      .regex(/^[A-Za-z0-9_-]+$/)
      .optional(),
    /** One Taipei month (YYYY-MM); not combinable with `range`. */
    month: z
      .string()
      .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
      .optional(),
    limit: z.coerce.number().int().min(1).max(50).optional()
  })
  .strict()
  .refine((query) => query.month === undefined || query.range === undefined, {
    message: 'month and range cannot be combined.'
  });

export const ListAppointmentsResponseSchema = z
  .object({
    appointments: z.array(GetAppointmentResponseSchema),
    /**
     * Staff clinic list only, and not with `range=overdue` or `undecided`,
     * which walk the same rows again: how many stored bookings within this page
     * could not be read and are left out. Absent when there are none. A caller
     * that reads several pages adds them up.
     */
    unreadableCount: z.number().int().min(1).optional()
  })
  .strict();

export const ReturnLookupRequestSchema = z
  .object({
    phone: PhoneSchema,
    birthDate: MonthDaySchema
  })
  .strict();

export const ReturnLookupResponseSchema = z
  .object({
    sessionId: OpaqueIdentifierSchema,
    expiresAt: UtcIsoTimestampSchema,
    outcome: z.enum(['existing', 'schedule']),
    appointmentId: OpaqueIdentifierSchema.optional(),
    startsAt: UtcIsoTimestampSchema.optional(),
    endsAt: UtcIsoTimestampSchema.optional(),
    /**
     * Server-side display mask (PATIENT-LOOKUP-RESULT-DISPLAY-2026-12-09). The
     * regex rejects a name that was not masked; the full name is never sent.
     */
    maskedName: z.string().min(1).max(60).regex(/○/u).optional(),
    /** Schedule outcome only: the doctor's recommended return-by date. */
    followUpDueAt: UtcIsoTimestampSchema.optional()
  })
  .strict();

/** Shared by the arrive, complete, complete-without-card and no-show routes. */
export const TransitionAppointmentResponseSchema = z
  .object({
    appointmentId: OpaqueIdentifierSchema,
    status: z.enum(['cancelled', 'arrived', 'completed', 'no_show'])
  })
  .strict();

/**
 * Reschedule moves a confirmed appointment to another slot. The response keeps
 * the same minimal shape as create: the appointment stays confirmed and the
 * server returns the authoritative new start/end. Capacity, the patient
 * self-service cutoff (same appointment-day 10:00 Asia/Taipei window as
 * cancel) and role authorization are resolved server-side. D-004～D-006 stay
 * pending for production; IP-001 authorises the fail-closed internal-test
 * route only.
 */
export const RescheduleAppointmentRequestSchema = z
  .object({
    idempotencyKey: IdempotencyKeySchema,
    targetSlotId: OpaqueIdentifierSchema,
    changeRequestedBy: ChangeRequestedBySchema.optional(),
    seen: SeenAppointmentSchema.optional()
  })
  .strict();

export const RescheduleAppointmentResponseSchema = z
  .object({
    appointmentId: OpaqueIdentifierSchema,
    status: z.literal('confirmed'),
    startsAt: UtcIsoTimestampSchema,
    endsAt: UtcIsoTimestampSchema
  })
  .strict();

/**
 * Why a record is being removed. A closed set rather than free text: the reason
 * is written into an audit event that outlives the appointment, and free text
 * there is both an unreviewable field and a place patient details would leak
 * into. Patient-initiated erasure is deliberately absent — that is a data-rights
 * workflow gated on D-002, not an operator's delete button.
 */
export const DeleteAppointmentReasonSchema = z.enum([
  'duplicate_record',
  'wrong_patient',
  'created_in_error'
]);

/**
 * Deletion is separated from `confirm_cancellation` on purpose. Cancelling
 * records that a real booking will not happen and keeps the row; deleting says
 * the row should never have existed and removes it. Only the audit event
 * survives, which is why the reason is required rather than optional.
 */
export const DeleteAppointmentRequestSchema = z
  .object({
    idempotencyKey: IdempotencyKeySchema,
    reasonCode: DeleteAppointmentReasonSchema,
    seen: SeenAppointmentSchema.optional()
  })
  .strict();

export const DeleteAppointmentResponseSchema = z
  .object({
    appointmentId: OpaqueIdentifierSchema,
    // There is no status left to report: the resource is gone. The response
    // confirms the deletion and points at the audit event that replaced it.
    deleted: z.literal(true),
    auditEventId: OpaqueIdentifierSchema
  })
  .strict();

/**
 * C-03: a manager restores a no-show. The reason is a closed code, never free
 * text; the server writes it to the audit `reasonCode`. Who is calling, the
 * clock and the slot all come from the server.
 */
export const NoShowCorrectionReasonSchema = z.enum([
  'no_show_staff_error',
  'no_show_patient_arrived_late'
]);

export const CorrectNoShowRequestSchema = z
  .object({
    idempotencyKey: IdempotencyKeySchema,
    restoreTo: z.enum(['confirmed', 'arrived']),
    reasonCode: NoShowCorrectionReasonSchema
  })
  .strict();

export const CorrectNoShowResponseSchema = z
  .object({
    appointmentId: OpaqueIdentifierSchema,
    status: z.enum(['confirmed', 'arrived'])
  })
  .strict();

/**
 * OWNER-ANSWERS-2026-12-17: a manager takes a wrongly marked arrival back to
 * `confirmed` on the appointment's own day. Closed reason, never free text.
 */
export const ArrivalCorrectionReasonSchema = z.enum([
  'arrival_wrong_patient',
  'arrival_not_yet_here'
]);

export const CorrectArrivalRequestSchema = z
  .object({
    idempotencyKey: IdempotencyKeySchema,
    reasonCode: ArrivalCorrectionReasonSchema
  })
  .strict();

export const CorrectArrivalResponseSchema = z
  .object({
    appointmentId: OpaqueIdentifierSchema,
    status: z.literal('confirmed'),
    /** A "call the patient" contact is open once the arrival is taken back. */
    contactReopened: z.boolean().optional()
  })
  .strict();

export type PrivacyNoticeRecord = z.infer<typeof PrivacyNoticeRecordSchema>;
export type CreateAppointmentRequest = z.infer<
  typeof CreateAppointmentRequestSchema
>;
export type CreateAppointmentResponse = z.infer<
  typeof CreateAppointmentResponseSchema
>;
export type CancelAppointmentRouteRequest = z.infer<
  typeof CancelAppointmentRouteRequestSchema
>;
export type CancelAppointmentRequest = z.infer<
  typeof CancelAppointmentRequestSchema
>;
export type CancelAppointmentResponse = z.infer<
  typeof CancelAppointmentResponseSchema
>;
export type GetAppointmentResponse = z.infer<
  typeof GetAppointmentResponseSchema
>;
export type TransitionAppointmentResponse = z.infer<
  typeof TransitionAppointmentResponseSchema
>;
export type RescheduleAppointmentRequest = z.infer<
  typeof RescheduleAppointmentRequestSchema
>;
export type RescheduleAppointmentResponse = z.infer<
  typeof RescheduleAppointmentResponseSchema
>;
export type CorrectArrivalRequest = z.infer<typeof CorrectArrivalRequestSchema>;
export type CorrectArrivalResponse = z.infer<
  typeof CorrectArrivalResponseSchema
>;
export type CorrectNoShowRequest = z.infer<typeof CorrectNoShowRequestSchema>;
export type CorrectNoShowResponse = z.infer<typeof CorrectNoShowResponseSchema>;
export type DeleteAppointmentReason = z.infer<
  typeof DeleteAppointmentReasonSchema
>;
export type DeleteAppointmentRequest = z.infer<
  typeof DeleteAppointmentRequestSchema
>;
export type DeleteAppointmentResponse = z.infer<
  typeof DeleteAppointmentResponseSchema
>;
export type PatientIntake = z.infer<typeof PatientIntakeSchema>;
export type ListAppointmentsQuery = z.infer<typeof ListAppointmentsQuerySchema>;
export type ListAppointmentsResponse = z.infer<
  typeof ListAppointmentsResponseSchema
>;
export type ReturnLookupRequest = z.infer<typeof ReturnLookupRequestSchema>;
export type ReturnLookupResponse = z.infer<typeof ReturnLookupResponseSchema>;
export type UpdateAppointmentNotesRequest = z.infer<
  typeof UpdateAppointmentNotesRequestSchema
>;
export type SetNhiCardMissingRequest = z.infer<
  typeof SetNhiCardMissingRequestSchema
>;
export type SetNhiCardMissingResponse = z.infer<
  typeof SetNhiCardMissingResponseSchema
>;
export type UpdateAppointmentNotesResponse = z.infer<
  typeof UpdateAppointmentNotesResponseSchema
>;
export type AppointmentNoteTag = z.infer<typeof AppointmentNoteTagSchema>;
export type SetPatientFlagRequest = z.infer<typeof SetPatientFlagRequestSchema>;
export type SetPatientFlagResponse = z.infer<
  typeof SetPatientFlagResponseSchema
>;
export type ResolveIdentityReviewRequest = z.infer<
  typeof ResolveIdentityReviewRequestSchema
>;
export type ResolveIdentityReviewResponse = z.infer<
  typeof ResolveIdentityReviewResponseSchema
>;
