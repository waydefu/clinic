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
}): IdempotencyContext {
  return contextFor(input.key, input.actorId, CREATE_SCOPE, [
    input.patientId,
    input.slotId,
    input.bookingKind,
    input.itemId,
    // Single-item hashes stay as they were; extras only widen a multi-item one.
    ...(input.itemIds === undefined ? [] : [input.itemIds.join(',')])
  ]);
}

export function transitionAppointmentIdempotency(input: {
  readonly key: string;
  readonly actorId: string;
  readonly appointmentId: string;
  readonly transition: AppointmentTransition;
  readonly nhiCardMissing?: true;
}): IdempotencyContext {
  const scope = `appointment:${input.appointmentId}:transition`;
  return contextFor(input.key, input.actorId, scope, [
    input.appointmentId,
    input.transition,
    ...(input.nhiCardMissing === true ? ['nhi_card_missing'] : [])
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
}): IdempotencyContext {
  const scope = `appointment:${input.appointmentId}:reschedule`;
  return contextFor(input.key, input.actorId, scope, [
    input.appointmentId,
    input.targetSlotId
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

export function notesAppointmentIdempotency(input: {
  readonly key: string;
  readonly actorId: string;
  readonly appointmentId: string;
  readonly noteTags: readonly string[];
  readonly noteText: string;
}): IdempotencyContext {
  const scope = `appointment:${input.appointmentId}:notes`;
  return contextFor(input.key, input.actorId, scope, [
    input.appointmentId,
    [...input.noteTags].sort().join(','),
    input.noteText
  ]);
}
