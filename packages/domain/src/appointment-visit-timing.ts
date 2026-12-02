import type { AppointmentTransition } from './appointment-rules.js';
import { taipeiCalendarDate } from './booking-horizon.js';
import { DomainError } from './errors.js';
import { isUtcIsoTimestamp } from './timestamp.js';

/*
 * The visit-timing rule shared by planTransition and the staff workbench
 * (ADR-0004). It lives apart from appointment-rules.ts on purpose: the patient
 * page loads appointment-rules.js and its /patient.html transfer budget has no
 * room, while only staff screens need this rule.
 */

/**
 * Whether a visit-status transition may be recorded at `nowMs`. A no-show
 * releases the slot, so it is due only from the appointment start (C-03
 * corrects only a same-day no-show, past its start by definition). An arrival
 * is due from the start of the appointment's Asia/Taipei day. A missing or
 * unparseable start, or a clock that is not a plain UTC instant (non-finite,
 * outside the Date range, or past year 9999), fails closed (false). Other
 * transitions carry no time rule here and are always due. Browser modules
 * call this to hide or filter actions; planTransition asserts it.
 */
export function isVisitTransitionDue(
  transition: AppointmentTransition,
  appointmentStartsAt: string | undefined,
  nowMs: number
): boolean {
  if (transition !== 'no_show' && transition !== 'arrive') return true;
  // An out-of-range clock gives an Invalid Date, whose toISOString throws.
  const now = new Date(nowMs);
  const nowIso = Number.isNaN(now.getTime()) ? '' : now.toISOString();
  if (
    appointmentStartsAt === undefined ||
    !isUtcIsoTimestamp(appointmentStartsAt) ||
    !isUtcIsoTimestamp(nowIso)
  ) {
    return false;
  }
  return transition === 'no_show'
    ? nowMs >= Date.parse(appointmentStartsAt)
    : taipeiCalendarDate(nowIso) >= taipeiCalendarDate(appointmentStartsAt);
}

export function assertVisitTransitionTimely(
  transition: AppointmentTransition,
  appointmentStartsAt: string | undefined,
  requestedAt: string
): void {
  const nowMs = isUtcIsoTimestamp(requestedAt)
    ? Date.parse(requestedAt)
    : Number.NaN;
  if (!isVisitTransitionDue(transition, appointmentStartsAt, nowMs)) {
    throw new DomainError(
      'TRANSITION_NOT_ALLOWED',
      transition === 'no_show'
        ? 'A no-show cannot be recorded before the appointment starts.'
        : 'An arrival cannot be recorded before the appointment day.'
    );
  }
}
