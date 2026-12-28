import { createHash, randomUUID } from 'node:crypto';

import {
  CalendarPilotMirrorRecordSchema,
  CalendarPilotSourceConfigurationSchema,
  OpaqueIdentifierSchema,
  ReviewCalendarCandidateResponseSchema
} from '@beauessence/contracts';
import type {
  CalendarChangeCandidate,
  ReviewCalendarCandidateResponse
} from '@beauessence/contracts';
import {
  calendarEventIdForAppointment,
  isUtcIsoTimestamp,
  parsePublishedScheduleSnapshot,
  parseSlotSnapshot,
  planSlots,
  resolvePublishedSlot,
  resolveCalendarEventIdentity,
  taipeiCalendarDate,
  type BookingKind,
  type SlotSnapshot
} from '@beauessence/domain';
import {
  FieldValue,
  type DocumentSnapshot,
  type Firestore,
  type Transaction
} from 'firebase-admin/firestore';

import type {
  ClinicCalendarCandidateRecord,
  ClinicCalendarCandidateStore,
  ClinicCalendarReviewCommand,
  ClinicCalendarReviewDecider
} from '../calendar/clinic-calendar-review.application-service.js';
import type { FirestoreBookingRepository } from './booking.repository.js';
import { COLLECTIONS } from './booking/collections.js';
import { parsePilotIdempotencyRecord } from './calendar-pilot.repository.js';
import { CALENDAR_PILOT_COLLECTIONS } from './calendar-pilot/collections.js';
import {
  ConflictError,
  ServiceUnavailableError
} from '../platform/errors/api-error.js';

const APPOINTMENT_OUTBOX = 'outbox_jobs';

export function clinicCalendarRestoreOutbox(input: {
  readonly candidateId: string;
  readonly appointmentId: string;
  readonly auditEventId: string;
  readonly occurredAt: string;
}) {
  return {
    id: `outbox_calendar_review_${input.candidateId}`,
    record: {
      type: 'calendar_projection_requested',
      appointmentId: input.appointmentId,
      correlationId: `calendar_review_${input.candidateId}`,
      causationId: input.auditEventId,
      idempotencyKey: calendarEventIdForAppointment(input.appointmentId),
      status: 'pending',
      attempts: 0,
      createdAt: input.occurredAt,
      nextAttemptAt: input.occurredAt
    }
  } as const;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function withoutUndefined<T extends object>(value: T): T {
  return Object.fromEntries(
    Object.entries(value).filter(([, field]) => field !== undefined)
  ) as T;
}

function candidateOf(
  document: DocumentSnapshot
): ClinicCalendarCandidateRecord | undefined {
  if (!document.exists) return undefined;
  const data = document.data() ?? {};
  if (
    typeof data['candidateId'] !== 'string' ||
    typeof data['status'] !== 'string' ||
    typeof data['kind'] !== 'string'
  )
    return undefined;
  return data as ClinicCalendarCandidateRecord;
}

/**
 * One transaction per review. The candidate, the appointment it changes, the
 * target slot and the idempotency record are all read inside it, the decision
 * is made on those reads, and the candidate update, the appointment change,
 * the audit events, the outbox jobs and the idempotency record commit together
 * or not at all. Nothing external is called from inside it (ADR-0002): the
 * Calendar effect is an outbox job.
 */
export class FirestoreClinicCalendarCandidateStore implements ClinicCalendarCandidateStore {
  public constructor(
    private readonly db: Firestore,
    private readonly bookings: FirestoreBookingRepository
  ) {}

  public review(
    command: ClinicCalendarReviewCommand,
    decide: ClinicCalendarReviewDecider
  ): Promise<ReviewCalendarCandidateResponse | undefined> {
    const candidateRef = this.db
      .collection(CALENDAR_PILOT_COLLECTIONS.candidates)
      .doc(command.candidateId);
    // Shared with the CAL-PILOT review path on purpose: the key, the fingerprint
    // and the stored response have the same shape there, so a retry is answered
    // the same way whichever path recorded the first request.
    const idempotencyRef = this.db
      .collection(CALENDAR_PILOT_COLLECTIONS.idempotency)
      .doc(sha256(`${command.actorId}:${command.idempotencyKey}`).slice(0, 40));
    const fingerprint = sha256(
      JSON.stringify({
        candidateId: command.candidateId,
        action: command.action,
        expectedVersion: command.expectedVersion
      })
    );

    return this.db.runTransaction(async (transaction) => {
      // --- reads -------------------------------------------------------
      const document = await transaction.get(candidateRef);
      if (!document.exists) return undefined;
      const replay = async () => {
        const saved = await transaction.get(idempotencyRef);
        if (!saved.exists) return undefined;
        const record = parsePilotIdempotencyRecord(
          saved.data(),
          ReviewCalendarCandidateResponseSchema
        );
        if (record.fingerprint !== fingerprint) throw new ConflictError();
        return record.response;
      };
      const stored = candidateOf(document);
      // Opaque legacy IDs remain valid. A contradictory stored ID or a
      // nested document path is not a clinic appointment reference. Refuse
      // before a decider can use either field as a Firestore path. Preserve
      // the original exact replay without reading a now-corrupt target.
      if (
        stored === undefined ||
        stored.candidateId !== document.id ||
        !OpaqueIdentifierSchema.safeParse(stored.candidateId).success ||
        (stored.appointmentId !== undefined &&
          stored.appointmentId !== null &&
          !OpaqueIdentifierSchema.safeParse(stored.appointmentId).success) ||
        (stored.localRecordId !== undefined &&
          !OpaqueIdentifierSchema.safeParse(stored.localRecordId).success)
      ) {
        const original = await replay();
        if (original !== undefined) return original;
        throw new ConflictError();
      }
      const decision = await decide(stored, {
        readAppointment: (appointmentId) =>
          this.bookings.readWithin(transaction, appointmentId),
        findSlot: (startsAt, bookingKind) =>
          this.findSlot(transaction, startsAt, bookingKind),
        replay
      });
      if (decision.kind === 'defer') return undefined;
      if (decision.kind === 'replay') return decision.response;

      // C1 has its own approved Calendar window, persisted independently of
      // the historical CAL-PILOT staging project. Check that live authority
      // in this transaction (not a hard-coded staging expiry), before writes.
      const configuration = await transaction.get(
        this.db
          .collection(CALENDAR_PILOT_COLLECTIONS.configuration)
          .doc('active')
      );
      const data = configuration.data();
      const parsed = CalendarPilotSourceConfigurationSchema.safeParse(data);
      if (
        !parsed.success ||
        data?.['inboundEnabled'] !== true ||
        data?.['outboundEnabled'] !== true ||
        Date.parse(command.occurredAt) >= Date.parse(parsed.data.expiresAt)
      )
        throw new ServiceUnavailableError();
      if (
        stored.sourceVersion !== parsed.data.version ||
        stored.sourceId !== parsed.data.activeSourceId
      )
        throw new ConflictError();

      await this.assertCurrentMirror(transaction, stored);

      // The appointment change reads what it needs and then writes. Every read
      // the decision made is already done, so it must run before the writes
      // below and after nothing that writes.
      if (decision.change?.command === 'reschedule')
        await this.bookings.reschedule(decision.change.request, transaction);
      else if (decision.change?.command === 'cancel')
        await this.bookings.transition(decision.change.request, transaction);

      // --- writes -------------------------------------------------------
      // Firestore refuses `undefined`, and this copy is stored for replays.
      const next: CalendarChangeCandidate = withoutUndefined({
        candidateId: stored.candidateId,
        kind: stored.kind,
        status: decision.status,
        displayLabel: stored.displayLabel,
        startsAt: stored.startsAt,
        endsAt: stored.endsAt,
        sourceVersion: stored.sourceVersion,
        expectedVersion: stored.expectedVersion + 1,
        validationErrors: stored.validationErrors,
        createdAt: stored.createdAt,
        before: stored.before,
        ...(stored.appointmentId === undefined
          ? {}
          : { appointmentId: stored.appointmentId }),
        ...(stored.changedFields === undefined
          ? {}
          : { changedFields: stored.changedFields })
      });
      transaction.update(candidateRef, {
        status: next.status,
        expectedVersion: next.expectedVersion,
        reviewedBy: command.actorId,
        reviewedAt: command.occurredAt,
        // A conflict stays open for staff; every other outcome closes it.
        ...(next.status === 'conflict'
          ? {}
          : { titlePrefill: FieldValue.delete() })
      });
      const auditEventId = randomUUID();
      transaction.create(
        this.db.collection(CALENDAR_PILOT_COLLECTIONS.audits).doc(auditEventId),
        {
          action: decision.auditAction,
          actorId: command.actorId,
          actorRole: command.actorRole,
          candidateId: command.candidateId,
          occurredAt: command.occurredAt
        }
      );
      if (decision.restoreCalendar && stored.localRecordId !== undefined) {
        const restore = clinicCalendarRestoreOutbox({
          candidateId: command.candidateId,
          appointmentId: stored.localRecordId,
          auditEventId,
          occurredAt: command.occurredAt
        });
        transaction.set(
          this.db.collection(APPOINTMENT_OUTBOX).doc(restore.id),
          restore.record
        );
      }
      const response: ReviewCalendarCandidateResponse = {
        candidate: next,
        projection: null,
        ...(decision.refusalReason === undefined
          ? {}
          : { refusalReason: decision.refusalReason })
      };
      transaction.create(idempotencyRef, { fingerprint, response });
      return response;
    });
  }

  /**
   * A candidate describes precisely one observed event revision. Source
   * generation alone is not an ETag fence: a second external edit in the
   * same generation can replace the mirror while the first candidate is
   * still pending. Never restore or mutate an appointment from that stale
   * candidate. Exact replay has already returned before this check.
   */
  private async assertCurrentMirror(
    transaction: Transaction,
    stored: ClinicCalendarCandidateRecord
  ): Promise<void> {
    const mirrorId = OpaqueIdentifierSchema.safeParse(stored.mirrorId);
    if (
      !mirrorId.success ||
      typeof stored.expectedEtag !== 'string' ||
      stored.expectedEtag.trim() === ''
    )
      throw new ConflictError();

    const snapshot = await transaction.get(
      this.db.collection(CALENDAR_PILOT_COLLECTIONS.mirrors).doc(mirrorId.data)
    );
    const parsed = CalendarPilotMirrorRecordSchema.safeParse(snapshot.data());
    if (!parsed.success) throw new ConflictError();
    const mirror = parsed.data;
    const candidateLink = stored.appointmentId ?? stored.localRecordId;
    // The card about a deleted event names nothing when the clinic could not
    // read what it keeps. Settling it changes nothing there, so the link that
    // the mirror still has for later is no reason to refuse.
    const isUnlinkedDeletion =
      stored.kind === 'unmatched' &&
      candidateLink === undefined &&
      mirror.externalStatus === 'cancelled';
    if (
      mirror.mirrorId !== mirrorId.data ||
      mirror.sourceId !== stored.sourceId ||
      mirror.sourceVersion !== stored.sourceVersion ||
      mirror.etag !== stored.expectedEtag ||
      (stored.appointmentId !== undefined &&
        stored.appointmentId !== null &&
        stored.localRecordId !== undefined &&
        stored.appointmentId !== stored.localRecordId) ||
      (mirror.linkId !== candidateLink && !isUnlinkedDeletion) ||
      (stored.kind === 'cancel_appointment' &&
        mirror.externalStatus !== 'cancelled') ||
      (stored.kind === 'update_appointment' &&
        mirror.externalStatus === 'cancelled')
    )
      throw new ConflictError();

    // Recognizable clinic event IDs are an independent identity proof. A
    // forged private link must not redirect a stable event for another
    // appointment (or a reminder) to this booking. Existing opaque legacy
    // IDs still use their persisted mirror link; do not rewrite those IDs.
    if (candidateLink !== undefined) {
      const identity = resolveCalendarEventIdentity({
        id: mirror.externalEventId
      });
      if (
        identity.logicalKind !== undefined &&
        (identity.logicalKind !== 'appointment' ||
          identity.appointmentId !== candidateLink)
      )
        throw new ConflictError();
    }
  }

  private async findSlot(
    transaction: Transaction,
    startsAt: string,
    bookingKind: BookingKind
  ): Promise<SlotSnapshot | undefined> {
    const scheduleDocument = await transaction.get(
      this.db.collection(COLLECTIONS.schedules).doc('current')
    );
    // Occupancy rows alone are never authority for a clinic review. A
    // missing/unpublished grid cannot authorize a new booking target.
    if (!scheduleDocument.exists) return undefined;
    const { schedule } = parsePublishedScheduleSnapshot(
      scheduleDocument.data()
    );
    if (schedule === null) return undefined;
    if (!isUtcIsoTimestamp(startsAt)) return undefined;
    // Staff adopting a Google time has no horizon: only that day is generated.
    const target = planSlots(schedule, [], {
      startDate: taipeiCalendarDate(startsAt),
      dayCount: 1
    }).find((slot) => slot.startsAt === startsAt && slot.kind === bookingKind);
    if (target === undefined) return undefined;
    const document = await transaction.get(
      this.db.collection(COLLECTIONS.slots).doc(target.id)
    );
    const existing = document.exists
      ? parseSlotSnapshot(document.id, document.data())
      : undefined;
    return resolvePublishedSlot(schedule, target.id, existing);
  }
}
