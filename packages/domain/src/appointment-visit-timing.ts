import type { AppointmentTransition } from './appointment-rules.js';
import { DomainError } from './errors.js';
import { isUtcIsoTimestamp } from './timestamp.js';

/*
 * The visit-timing rule shared by planTransition and the staff workbench
 * (ADR-0004). It lives apart from appointment-rules.ts on purpose: the patient
 * page loads appointment-rules.js and its /patient.html transfer budget has no
 * room, while only staff screens need this rule.
 */

function taipeiDateOf(ms: number): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Taipei',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date(ms));
}

/**
 * Whether a visit-status transition may be recorded at `nowMs`. A no-show
 * releases the slot, so it is due only from the appointment start (C-03
 * corrects only a same-day no-show, past its start by definition). An arrival
 * is due from the start of the appointment's Asia/Taipei day. A missing or
 * unparseable start, or a non-finite clock, fails closed (false). Other
 * transitions carry no time rule here and are always due. Browser modules
 * call this to hide or filter actions; planTransition asserts it.
 */
export function isVisitTransitionDue(
  transition: AppointmentTransition,
  appointmentStartsAt: string | undefined,
  nowMs: number
): boolean {
  if (transition !== 'no_show' && transition !== 'arrive') return true;
  if (
    appointmentStartsAt === undefined ||
    !isUtcIsoTimestamp(appointmentStartsAt) ||
    !Number.isFinite(nowMs)
  ) {
    return false;
  }
  const startsAtMs = Date.parse(appointmentStartsAt);
  return transition === 'no_show'
    ? nowMs >= startsAtMs
    : taipeiDateOf(nowMs) >= taipeiDateOf(startsAtMs);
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
