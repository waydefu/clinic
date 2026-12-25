import { randomUUID } from 'node:crypto';

import {
  CalendarAvailabilityResponseSchema,
  CalendarPilotAppointmentRecordSchema,
  CalendarPilotAvailabilityRecordSchema,
  CalendarPilotGuardRecordSchema,
  CalendarPilotConfigurationRecordSchema,
  SyntheticAppointmentCommandResponseSchema,
  SyntheticPatientSummarySchema,
  parseCalendarPilotRecord
} from '@beauessence/contracts';
import type {
  CalendarAvailabilityResponse,
  CreateSyntheticAppointmentRequest,
  SyntheticAppointment,
  SyntheticAppointmentCommandResponse,
  SyntheticPatientSummary
} from '@beauessence/contracts';
import {
  formatSyntheticAppointmentTitle,
  parseCalendarEntry
} from '@beauessence/domain';
import { ConflictError } from '../../platform/errors/api-error.js';
import { CALENDAR_PILOT_COLLECTIONS } from './collections.js';
import { assertSlotFree } from './assert-slot-free.js';
import {
  type CalendarPilotContext,
  configurationRef,
  readConfiguration
} from './pilot-context.js';
import {
  assertActive,
  assertPilotEnabled,
  documentData,
  hash,
  parsePilotIdempotencyRecord,
  slotEndsAt
} from './records.js';

function validateSyntheticAppointment(
  command: Pick<
    CreateSyntheticAppointmentRequest,
    'patientCode' | 'bookingKind' | 'serviceId' | 'startsAt'
  >
): { readonly startsAt: string; readonly endsAt: string } {
  const endsAt = slotEndsAt(command.startsAt);
  const parsed = parseCalendarEntry(
    {
      summary: formatSyntheticAppointmentTitle(command),
      start: { dateTime: command.startsAt },
      end: { dateTime: endsAt }
    },
    new Set([command.patientCode])
  );
  if (!parsed.ok || parsed.kind !== 'appointment') throw new ConflictError();
  return { startsAt: parsed.startsAt, endsAt: parsed.endsAt };
}

export async function getAvailability(
  context: CalendarPilotContext,
  now: string
): Promise<CalendarAvailabilityResponse> {
  const configuration = await readConfiguration(context);
  assertActive(configuration, now);
  const blocks = await context.db
    .collection(CALENDAR_PILOT_COLLECTIONS.blocks)
    .where('endsAt', '>', now)
    .orderBy('endsAt', 'asc')
    .limit(500)
    .get();
  return parseCalendarPilotRecord(CalendarAvailabilityResponseSchema, {
    generatedAt: now,
    sourceVersion: configuration.version,
    blocks: blocks.docs.map((document) => {
      const data = documentData(
        CalendarPilotAvailabilityRecordSchema,
        document
      );
      return {
        blockId: document.id,
        kind: data.kind,
        bookingKind:
          data.kind === 'appointment' ? (data.bookingKind ?? null) : null,
        startsAt: data.startsAt,
        endsAt: data.endsAt,
        displayLabel: data.displayLabel
      };
    })
  });
}

export async function listSyntheticAppointments(
  context: CalendarPilotContext
): Promise<readonly SyntheticAppointment[]> {
  const documents = await context.db
    .collection(CALENDAR_PILOT_COLLECTIONS.appointments)
    .orderBy('startsAt', 'asc')
    .limit(200)
    .get();
  return documents.docs.map((document) =>
    documentData(CalendarPilotAppointmentRecordSchema.strip(), document)
  );
}

export async function listSyntheticPatients(
  context: CalendarPilotContext
): Promise<readonly SyntheticPatientSummary[]> {
  const documents = await context.db
    .collection(CALENDAR_PILOT_COLLECTIONS.patients)
    .where('enabled', '==', true)
    .orderBy('__name__', 'asc')
    // Only the document ID is used, so read no stored fields (D-16).
    .select()
    .get();
  return documents.docs.map((document) =>
    parseCalendarPilotRecord(SyntheticPatientSummarySchema, {
      patientCode: document.id
    })
  );
}

export function createSyntheticAppointment(
  context: CalendarPilotContext,
  command: CreateSyntheticAppointmentRequest & {
    readonly actorId: string;
    readonly occurredAt: string;
  }
): Promise<SyntheticAppointmentCommandResponse> {
  const range = validateSyntheticAppointment(command);
  const appointmentId = hash(
    `${command.actorId}:${command.idempotencyKey}:appointment`
  ).slice(0, 32);
  const appointment: SyntheticAppointment = {
    appointmentId,
    patientCode: command.patientCode,
    bookingKind: command.bookingKind,
    serviceId: command.serviceId,
    ...range,
    status: 'confirmed',
    version: 1
  };
  return writeSyntheticAppointment(
    context,
    command,
    appointment,
    'create',
    hash(
      JSON.stringify({
        action: 'create',
        expectedVersion: command.expectedVersion,
        patientCode: command.patientCode,
        bookingKind: command.bookingKind,
        serviceId: command.serviceId,
        startsAt: command.startsAt
      })
    )
  );
}

export async function rescheduleSyntheticAppointment(
  context: CalendarPilotContext,
  appointmentId: string,
  command: {
    readonly startsAt: string;
    readonly idempotencyKey: string;
    readonly expectedVersion: number;
    readonly actorId: string;
    readonly occurredAt: string;
  }
): Promise<SyntheticAppointmentCommandResponse> {
  const existing = documentData(
    CalendarPilotAppointmentRecordSchema,
    await context.db
      .collection(CALENDAR_PILOT_COLLECTIONS.appointments)
      .doc(appointmentId)
      .get()
  );
  const range = validateSyntheticAppointment({
    ...existing,
    startsAt: command.startsAt
  });
  return writeSyntheticAppointment(
    context,
    command,
    { ...existing, ...range, version: existing.version + 1 },
    'reschedule',
    hash(
      JSON.stringify({
        action: 'reschedule',
        appointmentId,
        expectedVersion: command.expectedVersion,
        startsAt: command.startsAt
      })
    )
  );
}

export async function cancelSyntheticAppointment(
  context: CalendarPilotContext,
  appointmentId: string,
  command: {
    readonly idempotencyKey: string;
    readonly expectedVersion: number;
    readonly actorId: string;
    readonly occurredAt: string;
  }
): Promise<SyntheticAppointmentCommandResponse> {
  const existing = documentData(
    CalendarPilotAppointmentRecordSchema,
    await context.db
      .collection(CALENDAR_PILOT_COLLECTIONS.appointments)
      .doc(appointmentId)
      .get()
  );
  return writeSyntheticAppointment(
    context,
    command,
    { ...existing, status: 'cancelled', version: existing.version + 1 },
    'cancel',
    hash(
      JSON.stringify({
        action: 'cancel',
        appointmentId,
        expectedVersion: command.expectedVersion
      })
    )
  );
}

function writeSyntheticAppointment(
  context: CalendarPilotContext,
  command: {
    readonly idempotencyKey: string;
    readonly expectedVersion: number;
    readonly actorId: string;
    readonly occurredAt: string;
  },
  appointment: SyntheticAppointment,
  action: 'create' | 'reschedule' | 'cancel',
  fingerprint: string
): Promise<SyntheticAppointmentCommandResponse> {
  return context.db.runTransaction(async (transaction) => {
    const configuration = documentData(
      CalendarPilotConfigurationRecordSchema,
      await transaction.get(configurationRef(context))
    );
    assertActive(configuration, command.occurredAt);
    assertPilotEnabled(configuration);
    if (
      action !== 'cancel' &&
      Date.parse(appointment.startsAt) >= Date.parse(configuration.expiresAt)
    )
      throw new ConflictError();
    const appointmentRef = context.db
      .collection(CALENDAR_PILOT_COLLECTIONS.appointments)
      .doc(appointment.appointmentId);
    const current = await transaction.get(appointmentRef);
    const idempotencyRef = context.db
      .collection(CALENDAR_PILOT_COLLECTIONS.idempotency)
      .doc(hash(`${command.actorId}:${command.idempotencyKey}`).slice(0, 40));
    const replay = await transaction.get(idempotencyRef);
    if (replay.exists) {
      const record = parsePilotIdempotencyRecord(
        replay.data(),
        SyntheticAppointmentCommandResponseSchema
      );
      if (record.fingerprint !== fingerprint) throw new ConflictError();
      return { ...record.response, replayed: true };
    }
    if (action === 'create' ? current.exists : !current.exists)
      throw new ConflictError();
    if (
      action !== 'create' &&
      documentData(CalendarPilotAppointmentRecordSchema, current).version !==
        command.expectedVersion
    )
      throw new ConflictError();
    const guard = await transaction.get(
      context.db
        .collection(CALENDAR_PILOT_COLLECTIONS.patientGuards)
        .doc(appointment.patientCode)
    );
    const linkedMirrors = await transaction.get(
      context.db
        .collection(CALENDAR_PILOT_COLLECTIONS.mirrors)
        .where('linkId', '==', appointment.appointmentId)
        .limit(1)
    );
    if (action !== 'cancel') {
      await assertSlotFree(
        context,
        transaction,
        appointment,
        appointment.appointmentId
      );
      if (
        guard.exists &&
        documentData(CalendarPilotGuardRecordSchema, guard).recordId !==
          appointment.appointmentId
      )
        throw new ConflictError(undefined, 'SYNTHETIC_PATIENT_ALREADY_BOOKED');
    }
    transaction.set(appointmentRef, appointment);
    for (const mirror of linkedMirrors.docs)
      transaction.update(mirror.ref, { localDirty: true });
    const blockRef = context.db
      .collection(CALENDAR_PILOT_COLLECTIONS.blocks)
      .doc(appointment.appointmentId);
    if (action === 'cancel') {
      transaction.delete(blockRef);
      if (
        guard.exists &&
        documentData(CalendarPilotGuardRecordSchema, guard).recordId ===
          appointment.appointmentId
      )
        transaction.delete(guard.ref);
    } else {
      transaction.set(blockRef, {
        kind: 'appointment',
        bookingKind: appointment.bookingKind,
        startsAt: appointment.startsAt,
        endsAt: appointment.endsAt,
        displayLabel: `${appointment.patientCode}，合成預約`,
        sourceVersion: configuration.version
      });
      transaction.set(
        context.db
          .collection(CALENDAR_PILOT_COLLECTIONS.patientGuards)
          .doc(appointment.patientCode),
        {
          recordId: appointment.appointmentId
        }
      );
    }
    const outboxId = hash(
      `${command.actorId}:${command.idempotencyKey}:calendar`
    ).slice(0, 32);
    transaction.set(
      context.db.collection(CALENDAR_PILOT_COLLECTIONS.outbox).doc(outboxId),
      {
        // A cancelled booking keeps its event as a free event with the status
        // word (CALENDAR-KEEP-EVENTS-2026-12-15), so cancel is an upsert too.
        // `calendar_projection_delete` stays readable for jobs queued before.
        kind: 'calendar_projection_upsert',
        localRecordId: appointment.appointmentId,
        generation: configuration.version,
        status: 'pending',
        createdAt: command.occurredAt,
        attemptCount: 0
      }
    );
    transaction.create(
      context.db
        .collection(CALENDAR_PILOT_COLLECTIONS.audits)
        .doc(randomUUID()),
      {
        action: `synthetic_appointment_${action}`,
        actorId: command.actorId,
        appointmentId: appointment.appointmentId,
        occurredAt: command.occurredAt
      }
    );
    const response = { appointment, replayed: false };
    transaction.create(idempotencyRef, { fingerprint, response });
    return response;
  });
}
