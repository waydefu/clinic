import { createHash } from 'node:crypto';

import type {
  AppointmentTransition,
  BookingKind,
  FollowUpDecisionValue,
  IdempotencyContext
} from '@beauessence/domain';

const CREATE_SCOPE = 'appointment:create';

function sha256(parts: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function contextFor(
  key: string,
  actorId: string,
  scope: string,
  requestParts: readonly string[]
): IdempotencyContext {
  return {
    actorId,
    scope,
    requestHash: sha256(['appointment-request-v1', scope, ...requestParts]),
    recordId: sha256(['idempotency-record-v1', actorId, scope, key])
  };
}

export function createAppointmentIdempotency(input: {
  readonly key: string;
  readonly actorId: string;
  readonly patientId: string;
  readonly slotId: string;
  readonly bookingKind: BookingKind;
  readonly itemId: string;
  readonly itemIds?: readonly string[];
  readonly consultantId?: string;
  readonly noticeChannel?: string;
  readonly preLaunchPatient?: true;
  readonly calendarCandidateId?: string;
  readonly staffNote?: {
    readonly noteTags: readonly string[];
    readonly noteText: string;
  };
}): IdempotencyContext {
  return contextFor(input.key, input.actorId, CREATE_SCOPE, [
    input.patientId,
    input.slotId,
    input.bookingKind,
    input.itemId,
    // Single-item hashes stay as they were; extras only widen a multi-item one.
    ...(input.itemIds === undefined ? [] : [input.itemIds.join(',')]),
    // Labelled, so it can never read as an item list; absent keeps old hashes.
    ...(input.consultantId === undefined
      ? []
      : [`consultant:${input.consultantId}`]),
    ...(input.noticeChannel === undefined
      ? []
      : [`notice:${input.noticeChannel}`]),
    ...(input.preLaunchPatient === true ? ['pre_launch_patient'] : []),
    // Labelled; the same key for another event is a different request.
    ...(input.calendarCandidateId === undefined
      ? []
      : [`takeover:${input.calendarCandidateId}`]),
    ...(input.staffNote === undefined
      ? []
      : [
          `note:${[...input.staffNote.noteTags].sort().join(',')}`,
          input.staffNote.noteText
        ])
  ]);
}

export function transitionAppointmentIdempotency(input: {
  readonly key: string;
  readonly actorId: string;
  readonly appointmentId: string;
  readonly transition: AppointmentTransition;
  readonly nhiCardMissing?: true;
  readonly changeRequestedBy?: string;
}): IdempotencyContext {
  const scope = `appointment:${input.appointmentId}:transition`;
  return contextFor(input.key, input.actorId, scope, [
    input.appointmentId,
    input.transition,
    ...(input.nhiCardMissing === true ? ['nhi_card_missing'] : []),
    // Labelled; absent keeps every earlier hash, so recorded replays still match.
    ...(input.changeRequestedBy === undefined
      ? []
      : [`requested_by:${input.changeRequestedBy}`])
  ]);
}

export function followUpAppointmentIdempotency(input: {
  readonly key: string;
  readonly actorId: string;
  readonly appointmentId: string;
  readonly decision: FollowUpDecisionValue;
  readonly dueDate?: string;
  readonly dueTime?: string;
}): IdempotencyContext {
  const scope = `appointment:${input.appointmentId}:follow-up`;
  return contextFor(input.key, input.actorId, scope, [
    input.appointmentId,
    input.decision,
    input.dueDate ?? '',
    input.dueTime ?? ''
  ]);
}

export function rescheduleAppointmentIdempotency(input: {
  readonly key: string;
  readonly actorId: string;
  readonly appointmentId: string;
  readonly targetSlotId: string;
  readonly changeRequestedBy?: string;
}): IdempotencyContext {
  const scope = `appointment:${input.appointmentId}:reschedule`;
  return contextFor(input.key, input.actorId, scope, [
    input.appointmentId,
    input.targetSlotId,
    // Labelled; absent keeps every earlier hash, so recorded replays still match.
    ...(input.changeRequestedBy === undefined
      ? []
      : [`requested_by:${input.changeRequestedBy}`])
  ]);
}

export function deleteAppointmentIdempotency(input: {
  readonly key: string;
  readonly actorId: string;
  readonly appointmentId: string;
  readonly reasonCode: string;
}): IdempotencyContext {
  const scope = `appointment:${input.appointmentId}:delete`;
  return contextFor(input.key, input.actorId, scope, [
    input.appointmentId,
    input.reasonCode
  ]);
}

export function correctNoShowIdempotency(input: {
  readonly key: string;
  readonly actorId: string;
  readonly appointmentId: string;
  readonly restoreTo: string;
  readonly reasonCode: string;
}): IdempotencyContext {
  const scope = `appointment:${input.appointmentId}:correct-no-show`;
  return contextFor(input.key, input.actorId, scope, [
    input.appointmentId,
    input.restoreTo,
    input.reasonCode
  ]);
}

export function correctArrivalIdempotency(input: {
  readonly key: string;
  readonly actorId: string;
  readonly appointmentId: string;
  readonly reasonCode: string;
}): IdempotencyContext {
  const scope = `appointment:${input.appointmentId}:correct-arrival`;
  return contextFor(input.key, input.actorId, scope, [
    input.appointmentId,
    input.reasonCode
  ]);
}

export function notesAppointmentIdempotency(input: {
  readonly key: string;
  readonly actorId: string;
  readonly appointmentId: string;
  readonly noteTags: readonly string[];
  readonly noteText: string;
  readonly seenNotes?: {
    readonly noteTags: readonly string[];
    readonly noteText: string;
  };
}): IdempotencyContext {
  const scope = `appointment:${input.appointmentId}:notes`;
  return contextFor(input.key, input.actorId, scope, [
    input.appointmentId,
    [...input.noteTags].sort().join(','),
    input.noteText,
    // Labelled; a request without it keeps its hash.
    ...(input.seenNotes === undefined
      ? []
      : [
          `seen:${[...input.seenNotes.noteTags].sort().join(',')}`,
          input.seenNotes.noteText
        ])
  ]);
}

export function nhiCardAppointmentIdempotency(input: {
  readonly key: string;
  readonly actorId: string;
  readonly appointmentId: string;
  readonly nhiCardMissing: boolean;
}): IdempotencyContext {
  const scope = `appointment:${input.appointmentId}:nhi-card`;
  return contextFor(input.key, input.actorId, scope, [
    input.appointmentId,
    String(input.nhiCardMissing)
  ]);
}

export function assignConsultantIdempotency(input: {
  readonly key: string;
  readonly actorId: string;
  readonly appointmentId: string;
  readonly consultantId: string | null;
}): IdempotencyContext {
  const scope = `appointment:${input.appointmentId}:consultant`;
  return contextFor(input.key, input.actorId, scope, [
    input.appointmentId,
    input.consultantId ?? ''
  ]);
}

export function patientFlagIdempotency(input: {
  readonly key: string;
  readonly actorId: string;
  readonly appointmentId: string;
  readonly flagged: boolean;
  readonly reason?: string;
}): IdempotencyContext {
  const scope = `appointment:${input.appointmentId}:patient-flag`;
  return contextFor(input.key, input.actorId, scope, [
    input.appointmentId,
    String(input.flagged),
    // Labelled; a clear and an older reasonless mark keep their hashes.
    ...(input.reason === undefined ? [] : [`reason:${input.reason}`])
  ]);
}

export function identityReviewIdempotency(input: {
  readonly key: string;
  readonly actorId: string;
  readonly appointmentId: string;
  readonly outcome: string;
  readonly reasonCode: string;
}): IdempotencyContext {
  const scope = `appointment:${input.appointmentId}:identity-review`;
  return contextFor(input.key, input.actorId, scope, [
    input.appointmentId,
    input.outcome,
    input.reasonCode
  ]);
}

export function createConsultantIdempotency(input: {
  readonly key: string;
  readonly actorId: string;
  readonly displayName: string;
}): IdempotencyContext {
  return contextFor(input.key, input.actorId, 'consultant:create', [
    input.displayName
  ]);
}

export function updateConsultantIdempotency(input: {
  readonly key: string;
  readonly actorId: string;
  readonly consultantId: string;
  readonly displayName?: string;
  readonly active?: boolean;
}): IdempotencyContext {
  const scope = `consultant:${input.consultantId}:update`;
  // Neither value can be empty, so '' is unambiguously "not sent".
  return contextFor(input.key, input.actorId, scope, [
    input.consultantId,
    input.displayName ?? '',
    input.active === undefined ? '' : String(input.active)
  ]);
}

export function recordContactOutcomeIdempotency(input: {
  readonly key: string;
  readonly actorId: string;
  readonly targetKind: string;
  readonly targetId: string;
  readonly expectedRevision: number;
  /** The follow-up round the caller saw; '' is unambiguously "not sent". */
  readonly openedAt?: string | undefined;
  readonly outcome: string;
  readonly nextCallOn?: string;
}): IdempotencyContext {
  return contextFor(input.key, input.actorId, 'contact:outcome', [
    input.targetKind,
    input.targetId,
    String(input.expectedRevision),
    input.openedAt ?? '',
    input.outcome,
    input.nextCallOn ?? ''
  ]);
}

export function assignContactOwnerIdempotency(input: {
  readonly key: string;
  readonly actorId: string;
  readonly targetKind: string;
  readonly targetId: string;
  readonly expectedRevision: number;
  readonly openedAt?: string | undefined;
  readonly consultantId: string | null;
}): IdempotencyContext {
  return contextFor(input.key, input.actorId, 'contact:owner', [
    input.targetKind,
    input.targetId,
    String(input.expectedRevision),
    input.openedAt ?? '',
    input.consultantId ?? ''
  ]);
}

export function saveAnnouncementIdempotency(input: {
  readonly key: string;
  readonly actorId: string;
  readonly expectedRevision: number;
  readonly status: string;
  readonly title: string;
  readonly body: string;
}): IdempotencyContext {
  return contextFor(input.key, input.actorId, 'announcement:save', [
    String(input.expectedRevision),
    input.status,
    input.title,
    input.body
  ]);
}
