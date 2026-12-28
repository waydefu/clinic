import { randomUUID } from 'node:crypto';

import {
  CalendarPilotAppointmentRecordSchema,
  CalendarPilotCandidateRecordSchema,
  CalendarPilotConfigurationRecordSchema,
  CalendarPilotMirrorReviewRecordSchema,
  ReviewCalendarCandidateResponseSchema
} from '@beauessence/contracts';
import type {
  CalendarChangeCandidate,
  CalendarEventProjection
} from '@beauessence/contracts';
import { FieldValue, type DocumentData } from 'firebase-admin/firestore';

import type { CalendarCandidateReviewCommand } from '../../calendar/calendar-pilot.repository-port.js';
import { ConflictError } from '../../platform/errors/api-error.js';
import { applyCandidate } from './apply-candidate.js';
import { CALENDAR_PILOT_COLLECTIONS } from './collections.js';
import {
  type CalendarPilotContext,
  configurationRef
} from './pilot-context.js';
import {
  assertActive,
  assertPilotEnabled,
  closedCandidateError,
  documentData,
  hash,
  parsePilotIdempotencyRecord
} from './records.js';

export function reviewCandidate(
  context: CalendarPilotContext,
  command: CalendarCandidateReviewCommand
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
    const idempotencyRef = context.db
      .collection(CALENDAR_PILOT_COLLECTIONS.idempotency)
      .doc(hash(`${command.actorId}:${command.idempotencyKey}`).slice(0, 40));
    const fingerprint = hash(
      JSON.stringify({
        candidateId: command.candidateId,
        action: command.action,
        expectedVersion: command.expectedVersion
      })
    );
    const legacyFingerprint = hash(
      JSON.stringify({
        candidateId: command.candidateId,
        action: command.action
      })
    );
    const replay = await transaction.get(idempotencyRef);
    if (replay.exists) {
      const record = parsePilotIdempotencyRecord(
        replay.data(),
        ReviewCalendarCandidateResponseSchema
      );
      const isLegacyExactReplay =
        record.fingerprint === legacyFingerprint &&
        record.response.candidate?.candidateId === command.candidateId &&
        record.response.candidate?.expectedVersion ===
          command.expectedVersion + 1;
      if (record.fingerprint !== fingerprint && !isLegacyExactReplay)
        throw new ConflictError();
      return record.response;
    }

    const candidateRef = context.db
      .collection(CALENDAR_PILOT_COLLECTIONS.candidates)
      .doc(command.candidateId);
    const candidateDocument = await transaction.get(candidateRef);
    const candidate = documentData(
      CalendarPilotCandidateRecordSchema,
      candidateDocument
    );
    if (!['pending', 'conflict', 'unmatched'].includes(candidate.status))
      throw await closedCandidateError(context, transaction, candidate);
    if (
      candidate.expectedVersion !== command.expectedVersion ||
      candidate.sourceVersion !== configuration.version
    )
      throw new ConflictError();
    if (
      (candidate.status === 'unmatched' || candidate.kind === 'unmatched') &&
      command.action !== 'reject'
    )
      throw new ConflictError();
    // Only a Calendar conflict has two sides to choose from. Any other kind
    // would be marked accepted with no restore job (api-calendar-1).
    if (
      (command.action === 'resolve_system' ||
        command.action === 'resolve_google') &&
      candidate.kind !== 'conflict'
    )
      throw new ConflictError();

    let restoreAppointmentId: string | undefined;
    if (
      command.action === 'reject' &&
      candidate.kind === 'update_appointment'
    ) {
      const appointmentId = candidate.localRecordId;
      if (typeof appointmentId !== 'string' || appointmentId.trim() === '')
        throw new ConflictError();
      const appointment = documentData(
        CalendarPilotAppointmentRecordSchema,
        await transaction.get(
          context.db
            .collection(CALENDAR_PILOT_COLLECTIONS.appointments)
            .doc(appointmentId)
        )
      );
      if (
        appointment.appointmentId !== appointmentId ||
        appointment.status !== 'confirmed'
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
        candidate.sourceId !== configuration.activeSourceId ||
        typeof candidate.expectedEtag !== 'string' ||
        candidate.expectedEtag.trim() === '' ||
        mirror['sourceId'] !== candidate.sourceId ||
        mirror['linkId'] !== appointmentId ||
        typeof mirror['externalEventId'] !== 'string' ||
        mirror['externalEventId'].trim() === '' ||
        mirror['etag'] !== candidate.expectedEtag ||
        typeof mirror['parsed'] !== 'object' ||
        mirror['parsed'] === null ||
        (mirror['parsed'] as DocumentData)['kind'] !== 'appointment'
      )
        throw new ConflictError();
      restoreAppointmentId = appointmentId;
    }

    let projection: CalendarEventProjection | null = null;
    if (
      (command.action === 'accept' || command.action === 'resolve_google') &&
      candidate.kind !== 'unmatched' &&
      candidate.status !== 'unmatched'
    ) {
      if (!candidate.parsed.ok || candidate.kind === 'invalid_format')
        throw new ConflictError();
      projection = await applyCandidate(
        context,
        transaction,
        candidate,
        configuration,
        command.occurredAt,
        command
      );
    } else if (
      command.action === 'resolve_system' &&
      candidate.kind === 'conflict'
    ) {
      const outboxId = hash(`${candidate.candidateId}:restore`).slice(0, 32);
      transaction.set(
        context.db.collection(CALENDAR_PILOT_COLLECTIONS.outbox).doc(outboxId),
        {
          kind: 'calendar_projection_restore',
          mirrorId: candidate.mirrorId,
          expectedEtag: candidate.expectedEtag,
          generation: configuration.version,
          status: 'pending',
          createdAt: command.occurredAt,
          attemptCount: 0
        }
      );
    } else if (
      command.action === 'reject' &&
      candidate.kind === 'cancel_appointment'
    ) {
      const outboxId = hash(`${candidate.candidateId}:recreate`).slice(0, 32);
      transaction.set(
        context.db.collection(CALENDAR_PILOT_COLLECTIONS.outbox).doc(outboxId),
        {
          kind: 'calendar_projection_restore',
          mirrorId: candidate.mirrorId,
          expectedEtag: candidate.expectedEtag,
          generation: configuration.version,
          status: 'pending',
          createdAt: command.occurredAt,
          attemptCount: 0
        }
      );
    } else if (
      command.action === 'reject' &&
      candidate.kind === 'update_appointment'
    ) {
      if (restoreAppointmentId === undefined) throw new ConflictError();
      const outboxId = hash(
        `${candidate.candidateId}:reject-update-restore`
      ).slice(0, 32);
      transaction.set(
        context.db.collection(CALENDAR_PILOT_COLLECTIONS.outbox).doc(outboxId),
        {
          kind: 'calendar_projection_restore',
          writeMode: 'update_existing',
          restoreSource: 'confirmed_appointment',
          localRecordId: restoreAppointmentId,
          mirrorId: candidate.mirrorId,
          expectedEtag: candidate.expectedEtag,
          generation: configuration.version,
          status: 'pending',
          createdAt: command.occurredAt,
          attemptCount: 0
        }
      );
    }

    const publicCandidate: CalendarChangeCandidate = {
      candidateId: candidate.candidateId,
      kind: candidate.kind,
      status: command.action === 'reject' ? 'rejected' : 'accepted',
      displayLabel: candidate.displayLabel,
      startsAt: candidate.startsAt,
      endsAt: candidate.endsAt,
      sourceVersion: candidate.sourceVersion,
      expectedVersion: candidate.expectedVersion + 1,
      validationErrors: candidate.validationErrors,
      createdAt: candidate.createdAt,
      before: candidate.before
    };
    transaction.update(candidateRef, {
      status: publicCandidate.status,
      expectedVersion: publicCandidate.expectedVersion,
      reviewedBy: command.actorId,
      reviewedAt: command.occurredAt,
      titlePrefill: FieldValue.delete()
    });
    transaction.create(
      context.db
        .collection(CALENDAR_PILOT_COLLECTIONS.audits)
        .doc(randomUUID()),
      {
        action: `calendar_candidate_${command.action}`,
        actorId: command.actorId,
        actorRole: command.actorRole,
        candidateId: candidate.candidateId,
        occurredAt: command.occurredAt
      }
    );
    const response = { candidate: publicCandidate, projection };
    transaction.create(idempotencyRef, { fingerprint, response });
    return response;
  });
}
