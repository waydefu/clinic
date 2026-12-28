import type { AppointmentStatusValue } from './appointment-rules.js';
import { isUtcIsoTimestamp } from './timestamp.js';

export {
  opaquePhoneBookingGuardKey,
  phoneNumberForms
} from './patient-lookup-identity.node.js';

/** OR-22: one phone = one person; at most 1 not-yet-attended appointment. */
export const PHONE_ACTIVE_BOOKING_LIMIT = 1;

export interface PhoneBookingGuard {
  pendingAppointmentIds: string[];
}

export interface GuardedAppointment {
  id: string;
  /** Typed as known, but legacy data may carry anything: checked at runtime. */
  status: AppointmentStatusValue;
  startsAt: string;
}

export interface PlanPhoneBookingGuardInput {
  guard: unknown;
  /**
   * ALL appointments currently linked to this phone, not only the ones the
   * guard lists. A missing guard is not proof of "no occupancy".
   */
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

/**
 * One guard out of those stored under each way of writing the number. One that
 * cannot be read is passed on, so the plan refuses as it would for that alone.
 */
export function mergePhoneBookingGuards(guards: readonly unknown[]): unknown {
  const stored = guards.filter((guard) => guard !== undefined);
  const ids = stored.map(parseGuard);
  const unreadable = ids.indexOf(undefined);
  if (unreadable !== -1) return stored[unreadable];
  return stored.length === 0
    ? undefined
    : {
        pendingAppointmentIds: [...new Set(ids.flatMap((list) => list ?? []))]
      };
}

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
 * O8 (OWNER-S1S4-2026-12-09): confirmed / cancellation_requested count only
 * while startsAt is in the future; everything else is pruned.
 */
export function occupiesPhone(
  a: Pick<GuardedAppointment, 'status' | 'startsAt'>,
  requestedAt: string
): boolean {
  if (a.status !== 'confirmed' && a.status !== 'cancellation_requested')
    return false;
  return Date.parse(a.startsAt) > Date.parse(requestedAt);
}

const KNOWN_STATUSES: readonly string[] = [
  'confirmed',
  'arrived',
  'cancellation_requested',
  'cancelled',
  'completed',
  'no_show'
] satisfies AppointmentStatusValue[];

export function planPhoneBookingGuard(
  input: PlanPhoneBookingGuardInput
): PhoneBookingGuardPlan {
  const unverifiable = {
    kind: 'reject',
    reason: 'PHONE_GUARD_UNVERIFIABLE'
  } as const;
  const ids = parseGuard(input.guard);
  if (
    !ids ||
    !input.newAppointmentId ||
    !isUtcIsoTimestamp(input.requestedAt) ||
    !input.appointments.every(
      (a) => isUtcIsoTimestamp(a.startsAt) && KNOWN_STATUSES.includes(a.status)
    )
  )
    return unverifiable;
  const known = new Set(input.appointments.map((a) => a.id));
  // A guard id with no appointment is a dangling pointer, never pruned.
  if (ids.some((id) => id !== input.newAppointmentId && !known.has(id)))
    return unverifiable;
  const occupying = [
    ...new Set(
      input.appointments
        .filter(
          (a) =>
            a.id !== input.newAppointmentId &&
            occupiesPhone(a, input.requestedAt)
        )
        .map((a) => a.id)
    )
  ];
  if (occupying.length >= PHONE_ACTIVE_BOOKING_LIMIT)
    return { kind: 'reject', reason: 'PHONE_ACTIVE_BOOKING_LIMIT' };
  return {
    kind: 'allow',
    next: { pendingAppointmentIds: [...occupying, input.newAppointmentId] }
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
