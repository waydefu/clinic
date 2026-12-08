import type { AppointmentStatusValue } from './appointment-rules.js';
import { isUtcIsoTimestamp } from './timestamp.js';

export { opaquePhoneBookingGuardKey } from './patient-lookup-identity.node.js';

/** OR-22: one phone = one person; at most 1 not-yet-attended appointment. */
export const PHONE_ACTIVE_BOOKING_LIMIT = 1;

export interface PhoneBookingGuard {
  pendingAppointmentIds: string[];
}

export interface GuardedAppointment {
  id: string;
  status: AppointmentStatusValue;
  startsAt: string;
}

export interface PlanPhoneBookingGuardInput {
  guard: unknown;
  appointments: GuardedAppointment[];
  newAppointmentId: string;
  requestedAt: string;
}

export type PhoneBookingGuardPlan =
  | { kind: 'allow'; next: PhoneBookingGuard }
  | {
      kind: 'reject';
      reason: 'PHONE_ACTIVE_BOOKING_LIMIT' | 'PHONE_GUARD_UNVERIFIABLE';
    };

function parseGuard(guard: unknown): string[] | undefined {
  if (guard === undefined) return [];
  if (typeof guard !== 'object' || guard === null) return undefined;
  const ids = (guard as { pendingAppointmentIds?: unknown })
    .pendingAppointmentIds;
  if (
    !Array.isArray(ids) ||
    !ids.every((id) => typeof id === 'string' && id.length > 0)
  )
    return undefined;
  return ids as string[];
}

/**
 * Proposed O8 (pending owner decision): confirmed / cancellation_requested
 * count only while startsAt is in the future; everything else is pruned.
 */
function counts(
  a: GuardedAppointment | undefined,
  requestedAt: string
): boolean {
  if (!a) return false;
  if (a.status !== 'confirmed' && a.status !== 'cancellation_requested')
    return false;
  return Date.parse(a.startsAt) > Date.parse(requestedAt);
}

export function planPhoneBookingGuard(
  input: PlanPhoneBookingGuardInput
): PhoneBookingGuardPlan {
  const ids = parseGuard(input.guard);
  if (
    !ids ||
    !input.newAppointmentId ||
    !isUtcIsoTimestamp(input.requestedAt) ||
    !input.appointments.every((a) => isUtcIsoTimestamp(a.startsAt))
  )
    return { kind: 'reject', reason: 'PHONE_GUARD_UNVERIFIABLE' };
  const byId = new Map(input.appointments.map((a) => [a.id, a]));
  const pruned = [...new Set(ids)].filter(
    (id) =>
      id !== input.newAppointmentId && counts(byId.get(id), input.requestedAt)
  );
  if (pruned.length >= PHONE_ACTIVE_BOOKING_LIMIT)
    return { kind: 'reject', reason: 'PHONE_ACTIVE_BOOKING_LIMIT' };
  return {
    kind: 'allow',
    next: { pendingAppointmentIds: [...pruned, input.newAppointmentId] }
  };
}

/** Next ids after releasing an appointment; `undefined` means delete the guard. */
export function releasePhoneBookingGuard(
  guard: PhoneBookingGuard,
  appointmentId: string
): string[] | undefined {
  const next = guard.pendingAppointmentIds.filter((id) => id !== appointmentId);
  return next.length ? next : undefined;
}
