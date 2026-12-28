import { randomUUID } from 'node:crypto';

import {
  CalendarPilotAppointmentIdentityRecordSchema,
  CalendarPilotAppointmentRecordSchema,
  CalendarPilotGuardRecordSchema,
  MAX_SCHEDULE_CLOSURES
} from '@beauessence/contracts';
import type { CalendarEventProjection } from '@beauessence/contracts';
import {
  closuresForCalendarBlock,
  internalTestSlotGeneration,
  taipeiCalendarDate,
  withCalendarClosures,
  type ScheduleClosure
} from '@beauessence/domain';
import type { Transaction } from 'firebase-admin/firestore';

import { ConflictError } from '../../platform/errors/api-error.js';
import { publishScheduleIdempotency } from '../../idempotency/schedule-idempotency.js';
import { explainCalendarOrphans } from '../../schedule/schedule-orphan-error.js';
import { explainCalendarOverlap } from '../../schedule/schedule-overlap-error.js';
import { CALENDAR_PILOT_COLLECTIONS } from './collections.js';
import { assertSlotFree } from './assert-slot-free.js';
import type { CalendarPilotContext } from './pilot-context.js';
import {
  type CandidateRecord,
  type ConfigurationRecord,
  documentData
} from './records.js';

/** Who is adopting, for the schedule publication that adoption may cause. */
interface AdoptionReview {
  readonly actorId: string;
  readonly actorRole: string;
  readonly idempotencyKey: string;
}

/**
 * Adopting a busy event closes that time for customers by publishing the
 * clinic schedule with the event's closures, inside the review transaction
 * (SCHEDULE-CLOSURE-2026-12-17). Call it after every other read and before
 * the first write. Nothing to remove and nothing published is a no-op.
 */
async function publishClosures(
  context: CalendarPilotContext,
  transaction: Transaction,
  candidate: CandidateRecord,
  calendarBlockId: string,
  closures: readonly ScheduleClosure[],
  review: AdoptionReview,
  occurredAt: string
): Promise<void> {
  const published = await context.schedules.readPublished(transaction);
  if (published.schedule === null) {
    if (closures.length > 0)
      throw new ConflictError(undefined, 'CALENDAR_SCHEDULE_NOT_PUBLISHED');
    return;
  }
  const draft = withCalendarClosures(
    published.schedule,
    calendarBlockId,
    closures,
    taipeiCalendarDate(occurredAt)
  );
  if (draft === published.schedule) return;
  context.assertScheduleWritable(occurredAt);
  if ((draft.closures?.length ?? 0) > MAX_SCHEDULE_CLOSURES)
    throw new ConflictError(undefined, 'SCHEDULE_CLOSURES_FULL');
  try {
    await context.schedules.publish(
      {
        draft,
        expectedVersion: published.publishedVersion,
        slotGeneration: internalTestSlotGeneration(occurredAt),
        audit: {
          actorId: review.actorId,
          actorRole: review.actorRole,
          correlationId: `calendar_${randomUUID()}`,
          source: 'api',
          reasonCode: 'calendar_adoption',
          policyVersion: null
        },
        requestedAt: occurredAt,
        idempotency: publishScheduleIdempotency({
          key: `calendar:${candidate.candidateId}:${review.idempotencyKey}`,
          actorId: review.actorId,
          expectedVersion: published.publishedVersion,
          schedule: draft
        })
      },
      transaction
    );
  } catch (error) {
    throw explainCalendarOrphans(explainCalendarOverlap(error));
  }
}

export async function applyCandidate(
  context: CalendarPilotContext,
  transaction: Transaction,
  candidate: CandidateRecord,
  configuration: ConfigurationRecord,
  occurredAt: string,
  review: AdoptionReview
): Promise<CalendarEventProjection | null> {
  if (
    candidate.kind === 'cancel_appointment' ||
    candidate.kind === 'release_block'
  ) {
    if (candidate.localRecordId === undefined) throw new ConflictError();
    const appointment =
      candidate.kind === 'cancel_appointment'
        ? await transaction.get(
            context.db
              .collection(CALENDAR_PILOT_COLLECTIONS.appointments)
              .doc(candidate.localRecordId)
          )
        : undefined;
    const appointmentData = appointment?.exists
      ? documentData(CalendarPilotAppointmentIdentityRecordSchema, appointment)
      : undefined;
    const patientCode = appointmentData?.patientCode;
    const guard =
      typeof patientCode === 'string'
        ? await transaction.get(
            context.db
              .collection(CALENDAR_PILOT_COLLECTIONS.patientGuards)
              .doc(patientCode)
          )
        : undefined;
    if (candidate.kind === 'release_block')
      await publishClosures(
        context,
        transaction,
        candidate,
        candidate.localRecordId,
        [],
        review,
        occurredAt
      );
    transaction.delete(
      context.db
        .collection(CALENDAR_PILOT_COLLECTIONS.blocks)
        .doc(candidate.localRecordId)
    );
    transaction.delete(
      context.db
        .collection(CALENDAR_PILOT_COLLECTIONS.projections)
        .doc(candidate.localRecordId)
    );
    if (candidate.kind === 'cancel_appointment') {
      if (
        appointment === undefined ||
        !appointment.exists ||
        typeof appointmentData?.version !== 'number'
      )
        throw new ConflictError();
      transaction.update(
        context.db
          .collection(CALENDAR_PILOT_COLLECTIONS.appointments)
          .doc(candidate.localRecordId),
        {
          status: 'cancelled',
          version: appointmentData.version + 1,
          updatedAt: occurredAt
        }
      );
      if (
        guard?.exists &&
        documentData(CalendarPilotGuardRecordSchema, guard).recordId ===
          candidate.localRecordId
      )
        transaction.delete(guard.ref);
    }
    return null;
  }
  const parsed = candidate.parsed;
  if (!parsed.ok) throw new ConflictError();
  if (
    parsed.kind === 'appointment' &&
    Date.parse(parsed.startsAt) >= Date.parse(configuration.expiresAt)
  )
    throw new ConflictError();
  const hours =
    parsed.kind === 'busy'
      ? (await context.schedules.readPublished(transaction)).schedule
      : null;
  await assertSlotFree(
    context,
    transaction,
    {
      startsAt: parsed.startsAt,
      endsAt: parsed.endsAt,
      bookingKind: parsed.kind === 'appointment' ? parsed.bookingKind : null
    },
    candidate.localRecordId,
    '這段時間已經有預約，或已經設成不開放。',
    hours === null
      ? undefined
      : new Set(
          hours.closures?.flatMap(
            ({ calendarBlockId }) => calendarBlockId ?? []
          )
        )
  );
  const projectionId = candidate.localRecordId ?? randomUUID();
  const appointmentRef = context.db
    .collection(CALENDAR_PILOT_COLLECTIONS.appointments)
    .doc(projectionId);
  const existingAppointment = await transaction.get(appointmentRef);
  const existingAppointmentData = existingAppointment.exists
    ? documentData(CalendarPilotAppointmentRecordSchema, existingAppointment)
    : undefined;
  const newGuard =
    parsed.kind === 'appointment'
      ? await transaction.get(
          context.db
            .collection(CALENDAR_PILOT_COLLECTIONS.patientGuards)
            .doc(parsed.patientCode)
        )
      : undefined;
  if (
    newGuard?.exists &&
    documentData(CalendarPilotGuardRecordSchema, newGuard).recordId !==
      projectionId
  )
    throw new ConflictError(undefined, 'SYNTHETIC_PATIENT_ALREADY_BOOKED');
  const oldPatientCode = existingAppointmentData?.patientCode;
  const oldGuard =
    oldPatientCode !== undefined &&
    (parsed.kind !== 'appointment' || oldPatientCode !== parsed.patientCode)
      ? await transaction.get(
          context.db
            .collection(CALENDAR_PILOT_COLLECTIONS.patientGuards)
            .doc(oldPatientCode)
        )
      : undefined;
  const projection: CalendarEventProjection = {
    projectionId,
    kind: parsed.kind,
    displayLabel: parsed.displayLabel,
    startsAt: parsed.startsAt,
    endsAt: parsed.endsAt,
    sourceVersion: configuration.version,
    bookingKind: parsed.kind === 'appointment' ? parsed.bookingKind : null,
    serviceId: parsed.kind === 'appointment' ? parsed.serviceId : null,
    busyReason: parsed.kind === 'busy' ? parsed.busyReason : null
  };
  // An event that is now an appointment drops the closures it had as busy.
  await publishClosures(
    context,
    transaction,
    candidate,
    projectionId,
    parsed.kind === 'busy'
      ? closuresForCalendarBlock({
          calendarBlockId: projectionId,
          startsAt: parsed.startsAt,
          endsAt: parsed.endsAt,
          reason: parsed.busyReason
        })
      : [],
    review,
    occurredAt
  );
  transaction.set(
    context.db
      .collection(CALENDAR_PILOT_COLLECTIONS.projections)
      .doc(projectionId),
    projection
  );
  transaction.update(
    context.db
      .collection(CALENDAR_PILOT_COLLECTIONS.mirrors)
      .doc(candidate.mirrorId),
    {
      linkId: projectionId,
      localDirty: false,
      parsed
    }
  );
  transaction.set(
    context.db.collection(CALENDAR_PILOT_COLLECTIONS.blocks).doc(projectionId),
    {
      kind: projection.kind,
      bookingKind: projection.bookingKind,
      startsAt: projection.startsAt,
      endsAt: projection.endsAt,
      displayLabel: projection.displayLabel,
      sourceVersion: projection.sourceVersion
    }
  );
  if (parsed.kind === 'appointment') {
    transaction.set(appointmentRef, {
      appointmentId: projectionId,
      patientCode: parsed.patientCode,
      bookingKind: parsed.bookingKind,
      serviceId: parsed.serviceId,
      startsAt: parsed.startsAt,
      endsAt: parsed.endsAt,
      status: 'confirmed',
      version: (existingAppointmentData?.version ?? 0) + 1,
      updatedAt: occurredAt
    });
    transaction.set(
      context.db
        .collection(CALENDAR_PILOT_COLLECTIONS.patientGuards)
        .doc(parsed.patientCode),
      {
        recordId: projectionId
      }
    );
  } else if (existingAppointment.exists) {
    transaction.set(
      appointmentRef,
      {
        ...existingAppointmentData,
        status: 'cancelled',
        version: (existingAppointmentData?.version ?? 0) + 1,
        updatedAt: occurredAt
      },
      { merge: true }
    );
  }
  if (
    oldGuard?.exists &&
    documentData(CalendarPilotGuardRecordSchema, oldGuard).recordId ===
      projectionId
  )
    transaction.delete(oldGuard.ref);
  return projection;
}
