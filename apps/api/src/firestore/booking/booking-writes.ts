import {
  ConflictError,
  ServiceUnavailableError
} from '../../platform/errors/api-error.js';
import {
  OPEN_STATUSES,
  planAuditEvent,
  resolveEffectiveFollowUpState,
  parseAppointmentSnapshot,
  parsePatientBookingGuard,
  parseSlotSnapshot,
  planFollowUpProjection,
  resolveIdempotencyReplay,
  resolvePublishedSlot,
  type AppointmentSnapshot,
  type BookingRequest,
  type IdempotencyContext,
  type PatientBookingGuardSnapshot,
  type PlannedPatientBookingGuardMutation,
  type SlotSnapshot
} from '@beauessence/domain';
import { IdempotencyRecordV1Schema } from '@beauessence/contracts';
import type { DocumentSnapshot, Transaction } from 'firebase-admin/firestore';
import { FieldValue } from 'firebase-admin/firestore';
import {
  followUpSourceOwnerCompatible,
  assertPatientNotArchived,
  isArchivedPatient,
  PATIENT_COLLECTIONS
} from '../../patients/patient-directory.js';
import { parseStoredConsultant } from '../../consultants/consultant.repository-port.js';
import type { ReservationResult } from '../../appointments/appointment.repository-port.js';
import { publishedScheduleOf } from '../published-schedule.js';
import { COLLECTIONS } from './collections.js';
import type { BookingContext } from './booking-context.js';

/** Exact matches replay; scoped-key reuse with other content is rejected. */
export function replayOf(
  snapshot: DocumentSnapshot,
  context: IdempotencyContext
): ReservationResult | undefined {
  if (!snapshot.exists) return undefined;
  const record = IdempotencyRecordV1Schema.parse(snapshot.data());
  return {
    appointmentId: resolveIdempotencyReplay(record, context),
    replayed: true
  };
}

/**
 * An archived patient is out of daily work (ADR-0010 item 7): their old
 * bookings take no arrival, note, instruction or consultant until a manager
 * restores them. Archiving marks every booking it finds; one it missed is
 * still caught by the patient record. A missing record refuses nothing.
 */
export async function assertBookingNotArchived(
  booking: BookingContext,
  transaction: Transaction,
  document: DocumentSnapshot,
  patientId: string
): Promise<void> {
  const patient = await transaction.get(
    booking.db.collection(PATIENT_COLLECTIONS.patients).doc(patientId)
  );
  if (
    document.data()?.['patientArchived'] === true ||
    isArchivedPatient(patient.data())
  )
    throw new ConflictError(undefined, 'PATIENT_ARCHIVED');
}

/**
 * The same for a caller that has read the patient already. Ask as soon as the
 * booking is known to exist and to be the caller's: any later refusal would send
 * staff to change a date or an instruction for nothing.
 */
export function refuseArchived(
  booking: DocumentSnapshot,
  patient: DocumentSnapshot | undefined
): void {
  if (booking.data()?.['patientArchived'] === true)
    throw new ConflictError(undefined, 'PATIENT_ARCHIVED');
  assertPatientNotArchived(patient?.data());
}

/** Statuses in which a visit still has the time it was given. */
const KEEPS_ITS_TIME: ReadonlySet<unknown> = new Set([
  ...OPEN_STATUSES,
  'completed'
]);

/**
 * The answer to a create or a move sent again. It names a time, so it is only
 * given while the appointment still has that time. When somebody else has
 * cancelled, deleted or moved it since, repeating the first answer would send
 * the patient to the clinic for nothing: the retry is refused instead, without
 * saying why.
 */
export async function reservationFromReplay(
  booking: BookingContext,
  transaction: Transaction,
  snapshot: DocumentSnapshot,
  context: IdempotencyContext,
  originalSlotId: string
): Promise<ReservationResult | undefined> {
  const replay = replayOf(snapshot, context);
  if (replay === undefined) return undefined;
  const appointment = (
    await transaction.get(
      booking.db.collection(COLLECTIONS.appointments).doc(replay.appointmentId)
    )
  ).data();
  const startsAt: unknown = appointment?.['startsAt'];
  if (
    appointment?.['slotId'] !== originalSlotId ||
    !KEEPS_ITS_TIME.has(appointment['status']) ||
    typeof startsAt !== 'string'
  )
    throw new ConflictError();
  return { ...replay, startsAt };
}

export function writeFollowUpProjection(
  booking: BookingContext,
  transaction: Transaction,
  sourceAppointmentId: string,
  status:
    'follow_up_scheduled' | 'follow_up_required' | 'follow_up_not_required',
  requestedAt: string,
  correlationId: string,
  causationId: string,
  occurrence: string
): void {
  const job = planFollowUpProjection({
    sourceAppointmentId,
    status,
    requestedAt,
    correlationId,
    causationId,
    occurrence
  });
  transaction.create(
    booking.db.collection(COLLECTIONS.outboxJobs).doc(job.id),
    job
  );
}

export function snapshotOf(
  document: DocumentSnapshot
): AppointmentSnapshot | undefined {
  if (!document.exists) return undefined;
  return parseAppointmentSnapshot(document.id, document.data());
}

export function patientGuardSnapshotOf(
  document: DocumentSnapshot | undefined
): PatientBookingGuardSnapshot | undefined {
  if (document === undefined || !document.exists) return undefined;
  return parsePatientBookingGuard(document.data());
}

/**
 * Every real booking write requires a verified published grid, read in the
 * same transaction as slot occupancy. Sparse rows alone cannot authorize a
 * write. Only explicitly enabled synthetic fixtures may bypass this gate.
 */
export function slotForWrite(
  booking: BookingContext,
  scheduleDocument: DocumentSnapshot,
  slotId: string,
  existing: SlotSnapshot | undefined
): SlotSnapshot | undefined {
  const published = publishedScheduleOf(scheduleDocument);
  if (published === undefined || published.schedule === null) {
    if (booking.options.syntheticUnpublishedSlots === true) return existing;
    throw new ServiceUnavailableError();
  }
  return resolvePublishedSlot(published.schedule, slotId, existing);
}

export function writeSlotReservation(
  transaction: Transaction,
  slotDocument: DocumentSnapshot,
  slot: SlotSnapshot | undefined,
  reservationId: string
): void {
  if (slotDocument.exists) {
    transaction.update(slotDocument.ref, { reservationId });
    return;
  }
  if (slot === undefined) return;
  transaction.create(slotDocument.ref, {
    schemaVersion: 1,
    kind: slot.kind,
    startsAt: slot.startsAt,
    reservationId
  });
}

/**
 * 釋出時段時必須確認它仍指向這筆預約。若時段已被改期或其他流程接手，
 * 貿然清掉 reservationId 會把別人的預約踢掉。
 */
export function assertSlotReadable(
  slotDocument: DocumentSnapshot | undefined
): void {
  if (slotDocument?.exists === true)
    parseSlotSnapshot(slotDocument.id, slotDocument.data());
}

export function releaseSlot(
  transaction: Transaction,
  slotDocument: DocumentSnapshot,
  appointmentId: string
): void {
  if (!slotDocument.exists) return;
  if (slotDocument.data()?.['reservationId'] !== appointmentId) return;
  transaction.update(slotDocument.ref, {
    reservationId: FieldValue.delete()
  });
}

/** Source ids from the effective-state resolver are canonical document ids. */
export async function followUpSourceOwnerMatches(
  booking: BookingContext,
  transaction: Transaction,
  sourceId: string,
  patientId: string
): Promise<boolean> {
  const source = await transaction.get(
    booking.db.collection(COLLECTIONS.appointments).doc(sourceId)
  );
  return followUpSourceOwnerCompatible(source.data(), patientId);
}

/**
 * Resolve a reopening projection before any transaction writes. A bad
 * source must not stop somebody from cancelling or deleting their own visit;
 * it must never cause another patient's reminder to be projected.
 */
export async function readReopenFollowUpSource(
  booking: BookingContext,
  transaction: Transaction,
  stateDocument: DocumentSnapshot | undefined,
  appointmentDocument: DocumentSnapshot,
  appointment: AppointmentSnapshot | undefined
): Promise<string | undefined> {
  if (appointment === undefined) return undefined;
  const stored = stateDocument?.data();
  if (stored?.['activeFollowUpAppointmentId'] !== appointment.id)
    return undefined;
  const effective = resolveEffectiveFollowUpState(
    stored,
    appointment.patientId,
    appointmentDocument.data()
  );
  if (effective.kind !== 'resolved' || !effective.state.required)
    return undefined;
  const sourceId = effective.state.sourceAppointmentId;
  if (
    sourceId === undefined ||
    !(await followUpSourceOwnerMatches(
      booking,
      transaction,
      sourceId,
      appointment.patientId
    ))
  )
    return undefined;
  return sourceId;
}

/**
 * A follow-up that ends without being attended no longer blocks the
 * patient's entitlement. Only a pointer that still names this appointment
 * is cleared, so a newer follow-up is never released by an older one.
 */
export function releaseActiveFollowUp(
  booking: BookingContext,
  transaction: Transaction,
  followUpStateDocument: DocumentSnapshot | undefined,
  appointmentId: string,
  updatedAt: string,
  verifiedSourceId: string | undefined,
  projection: {
    correlationId: string;
    causationId: string;
    occurrence: string;
  }
): void {
  if (followUpStateDocument === undefined || !followUpStateDocument.exists)
    return;
  if (
    followUpStateDocument.data()?.['activeFollowUpAppointmentId'] !==
    appointmentId
  )
    return;
  transaction.update(followUpStateDocument.ref, {
    activeFollowUpAppointmentId: FieldValue.delete(),
    updatedAt
  });
  if (verifiedSourceId !== undefined) {
    writeFollowUpProjection(
      booking,
      transaction,
      verifiedSourceId,
      'follow_up_required',
      updatedAt,
      projection.correlationId,
      projection.causationId,
      projection.occurrence
    );
  }
}

/**
 * A terminal transition may release only the appointment named in this
 * mutation. It must never delete or overwrite a guard that no longer lists
 * that appointment — another unfinished booking may still hold the lock.
 */
export function applyPatientGuardMutation(
  transaction: Transaction,
  guardDocument: DocumentSnapshot | undefined,
  mutation: PlannedPatientBookingGuardMutation
): void {
  if (guardDocument === undefined || !guardDocument.exists) return;

  const current = parsePatientBookingGuard(guardDocument.data());

  if (mutation.action === 'release') {
    if (!current.activeAppointmentIds.includes(mutation.activeAppointmentId)) {
      return;
    }
    if (mutation.remainingGuard === undefined) {
      transaction.delete(guardDocument.ref);
      return;
    }
    transaction.set(guardDocument.ref, mutation.remainingGuard);
    return;
  }

  transaction.set(guardDocument.ref, mutation.guard);
}

export async function assertConsultantAssignable(
  booking: BookingContext,
  transaction: Transaction,
  consultantId: string
): Promise<void> {
  const document = await transaction.get(
    booking.db.collection(COLLECTIONS.consultants).doc(consultantId)
  );
  if (parseStoredConsultant(document.id, document.data())?.active !== true)
    throw new ConflictError(undefined, 'CONSULTANT_UNAVAILABLE');
}

export function writeConsultantAudit(
  booking: BookingContext,
  transaction: Transaction,
  appointment: Pick<AppointmentSnapshot, 'id' | 'status' | 'slotId'>,
  before: string | null,
  after: string | null,
  request: Pick<BookingRequest, 'audit' | 'requestedAt' | 'idempotency'>
): void {
  const state = { status: appointment.status, slotId: appointment.slotId };
  const event = planAuditEvent({
    eventId: `audit_${appointment.id}_consultant_${request.idempotency.recordId}`,
    occurredAt: request.requestedAt,
    action: 'appointment_consultant_assigned',
    resourceType: 'appointment',
    resourceId: appointment.id,
    before: { ...state, consultantId: before },
    after: { ...state, consultantId: after },
    context: request.audit
  });
  transaction.create(
    booking.db.collection(COLLECTIONS.auditEvents).doc(event.eventId),
    event
  );
}
