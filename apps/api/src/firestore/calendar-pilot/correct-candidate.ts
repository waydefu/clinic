import { randomUUID } from 'node:crypto';

import {
  CalendarPilotCandidateRecordSchema,
  CalendarPilotConfigurationRecordSchema,
  CalendarPilotEnabledRecordSchema,
  CalendarPilotMirrorReviewRecordSchema,
  ReviewCalendarCandidateResponseSchema
} from '@beauessence/contracts';
import type {
  CalendarChangeCandidate,
  CalendarEventProjection
} from '@beauessence/contracts';
import {
  formatBusyTitle,
  formatSyntheticAppointmentTitle,
  parseCalendarEntry,
  type ParsedCalendarEntry
} from '@beauessence/domain';
import type { CalendarCandidateCorrectionCommand } from '../../calendar/calendar-pilot.repository-port.js';
import { ConflictError } from '../../platform/errors/api-error.js';
import { applyCandidate } from './apply-candidate.js';
import { CALENDAR_PILOT_COLLECTIONS } from './collections.js';
import {
  type CalendarPilotContext,
  configurationRef
} from './pilot-context.js';
import {
  type CandidateRecord,
  assertActive,
  assertPilotEnabled,
  closedCandidateError,
  documentData,
  hash,
  parsePilotIdempotencyRecord,
  slotEndsAt
} from './records.js';

export function correctCandidate(
  context: CalendarPilotContext,
  command: CalendarCandidateCorrectionCommand
): Promise<{
  readonly candidate: CalendarChangeCandidate;
  readonly projection: CalendarEventProjection | null;
}> {
  return context.db.runTransaction(async (transaction) => {
    const configuration = documentData(
      CalendarPilotConfigurationRecordSchema,
      await transaction.get(configurationRef(context))
    );
    assertActive(configuration, command.occurredAt);
    assertPilotEnabled(configuration);
    const candidateRef = context.db
      .collection(CALENDAR_PILOT_COLLECTIONS.candidates)
      .doc(command.candidateId);
    const candidate = documentData(
      CalendarPilotCandidateRecordSchema,
      await transaction.get(candidateRef)
    );
    const idempotencyRef = context.db
      .collection(CALENDAR_PILOT_COLLECTIONS.idempotency)
      .doc(hash(`${command.actorId}:${command.idempotencyKey}`).slice(0, 40));
    const replay = await transaction.get(idempotencyRef);
    const fingerprint = hash(
      JSON.stringify({
        action: 'correct',
        candidateId: command.candidateId,
        expectedVersion: command.expectedVersion,
        correction:
          command.kind === 'appointment'
            ? {
                kind: command.kind,
                patientCode: command.patientCode,
                bookingKind: command.bookingKind,
                serviceId: command.serviceId,
                startsAt: command.startsAt
              }
            : {
                kind: command.kind,
                busyReason: command.busyReason,
                timeRange: command.timeRange
              }
      })
    );
    if (replay.exists) {
      const record = parsePilotIdempotencyRecord(
        replay.data(),
        ReviewCalendarCandidateResponseSchema
      );
      if (record.fingerprint !== fingerprint) throw new ConflictError();
      return record.response;
    }
    if (candidate.status !== 'pending')
      throw await closedCandidateError(context, transaction, candidate);
    if (
      candidate.kind !== 'invalid_format' ||
      candidate.expectedVersion !== command.expectedVersion ||
      candidate.sourceVersion !== configuration.version
    )
      throw new ConflictError();

    const mirror = documentData(
      CalendarPilotMirrorReviewRecordSchema,
      await transaction.get(
        context.db
          .collection(CALENDAR_PILOT_COLLECTIONS.mirrors)
          .doc(candidate.mirrorId)
      )
    );
    if (
      typeof candidate.expectedEtag !== 'string' ||
      candidate.expectedEtag.trim() === '' ||
      typeof mirror.etag !== 'string' ||
      mirror.etag.trim() === '' ||
      mirror.etag !== candidate.expectedEtag
    )
      throw new ConflictError();

    let parsed: ParsedCalendarEntry;
    if (command.kind === 'appointment') {
      const patient = await transaction.get(
        context.db
          .collection(CALENDAR_PILOT_COLLECTIONS.patients)
          .doc(command.patientCode)
      );
      if (
        !patient.exists ||
        documentData(CalendarPilotEnabledRecordSchema, patient).enabled !== true
      )
        throw new ConflictError();
      const endsAt = slotEndsAt(command.startsAt);
      parsed = parseCalendarEntry(
        {
          summary: formatSyntheticAppointmentTitle(command),
          start: { dateTime: command.startsAt },
          end: { dateTime: endsAt }
        },
        new Set([command.patientCode])
      );
    } else {
      parsed = parseCalendarEntry(
        {
          summary: formatBusyTitle(command.busyReason),
          start:
            command.timeRange.kind === 'all_day'
              ? { date: command.timeRange.startDate }
              : { dateTime: command.timeRange.startsAt },
          end:
            command.timeRange.kind === 'all_day'
              ? { date: command.timeRange.endDate }
              : { dateTime: command.timeRange.endsAt }
        },
        new Set()
      );
    }
    if (!parsed.ok || parsed.kind !== command.kind) throw new ConflictError();

    const correctedKind =
      parsed.kind === 'appointment'
        ? candidate.localRecordId === undefined
          ? 'create_appointment'
          : 'update_appointment'
        : candidate.localRecordId === undefined
          ? 'create_block'
          : 'update_block';
    const corrected: CandidateRecord = {
      ...candidate,
      kind: correctedKind,
      displayLabel: parsed.displayLabel,
      startsAt: parsed.startsAt,
      endsAt: parsed.endsAt,
      validationErrors: [],
      parsed
    };
    const projection = await applyCandidate(
      context,
      transaction,
      corrected,
      configuration,
      command.occurredAt,
      command
    );
    const publicCandidate: CalendarChangeCandidate = {
      candidateId: candidate.candidateId,
      kind: correctedKind,
      status: 'accepted',
      displayLabel: parsed.displayLabel,
      startsAt: parsed.startsAt,
      endsAt: parsed.endsAt,
      sourceVersion: candidate.sourceVersion,
      expectedVersion: candidate.expectedVersion + 1,
      validationErrors: [],
      createdAt: candidate.createdAt,
      before: candidate.before
    };
    transaction.update(candidateRef, {
      kind: correctedKind,
      status: 'accepted',
      displayLabel: parsed.displayLabel,
      startsAt: parsed.startsAt,
      endsAt: parsed.endsAt,
      validationErrors: [],
      parsed,
      expectedVersion: publicCandidate.expectedVersion,
      reviewedBy: command.actorId,
      reviewedAt: command.occurredAt
    });
    transaction.set(
      context.db
        .collection(CALENDAR_PILOT_COLLECTIONS.outbox)
        .doc(
          hash(
            `${candidate.candidateId}:correct:${candidate.expectedVersion}`
          ).slice(0, 32)
        ),
      {
        kind: 'calendar_projection_restore',
        writeMode: 'update_existing',
        mirrorId: candidate.mirrorId,
        expectedEtag: candidate.expectedEtag,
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
        action: 'calendar_candidate_corrected',
        actorId: command.actorId,
        actorRole: command.actorRole,
        candidateId: candidate.candidateId,
        correctedKind,
        occurredAt: command.occurredAt
      }
    );
    const response = { candidate: publicCandidate, projection };
    transaction.create(idempotencyRef, { fingerprint, response });
    return response;
  });
}
