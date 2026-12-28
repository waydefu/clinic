import {
  APPOINTMENT_STATUS_LABELS,
  isUtcIsoTimestamp,
  taipeiInstant,
  type AppointmentSnapshot,
  type ExistingFollowUpSnapshot,
  type FollowUpDecisionRequest,
  type SeenAppointment
} from '@beauessence/domain';

import { ConflictError } from '../../platform/errors/api-error.js';

const WEEKDAYS = '日一二三四五六';

/** `10月18日（五）10:00`, or without the weekday, in Taipei. */
function taipeiTime(isoUtc: string, weekday: boolean): string {
  const at = new Date(Date.parse(isoUtc) + 8 * 3_600_000);
  const day = weekday ? `（${WEEKDAYS[at.getUTCDay()]}）` : ' ';
  return `${at.getUTCMonth() + 1}月${at.getUTCDate()}日${day}${at.toISOString().slice(11, 16)}`;
}

/**
 * Two people work on one booking: the first one counts, and the second is told
 * what it is now instead of changing what they never saw
 * (OWNER-ANSWERS-2026-12-28). Call it after a recorded key was replayed, so the
 * retry of a request that did succeed is never mistaken for somebody else's
 * change, and inside the transaction that writes.
 */
export function assertAppointmentAsSeen(
  request: {
    readonly seen?: SeenAppointment;
    readonly expectedPatientId?: string;
  },
  current: AppointmentSnapshot | undefined
): void {
  const { seen, expectedPatientId } = request;
  if (
    seen === undefined ||
    current === undefined ||
    // Not theirs: the plan answers as for a booking that does not exist.
    (expectedPatientId !== undefined && current.patientId !== expectedPatientId)
  )
    return;
  if (current.slotId === seen.slotId && current.status === seen.status) return;
  throw new ConflictError(
    undefined,
    'APPOINTMENT_CHANGED',
    expectedPatientId === undefined
      ? staffSentence(current)
      : patientSentence(current)
  );
}

function staffSentence({ startsAt, status }: AppointmentSnapshot): string {
  const time = startsAt === undefined ? '' : `${taipeiTime(startsAt, true)}，`;
  return `這筆預約剛被別人改過：現在是 ${time}${APPOINTMENT_STATUS_LABELS[status] ?? status}。請看過再按一次。`;
}

function patientSentence({ startsAt, status }: AppointmentSnapshot): string {
  if (status === 'cancelled') return '這筆預約已經取消了。';
  return startsAt === undefined
    ? '這筆預約剛改過。請看過再決定。'
    : `這筆預約剛改過，現在是 ${taipeiTime(startsAt, false)}。請看過再決定。`;
}

/** The same for the instruction after a visit; saying the same again is fine. */
export function assertFollowUpAsSeen(
  request: FollowUpDecisionRequest,
  stored: ExistingFollowUpSnapshot | undefined
): void {
  const { seenFollowUp: seen } = request;
  if (seen === undefined) return;
  // An unreadable date is on the page as none, so it is compared as none.
  const current =
    stored === undefined
      ? null
      : {
          ...stored,
          dueAt:
            stored.dueAt !== null && isUtcIsoTimestamp(stored.dueAt)
              ? stored.dueAt
              : null
        };
  if (isSameInstruction(current, seen)) return;
  const wanted = {
    decision: request.decision,
    dueAt:
      request.dueDate === undefined || request.dueTime === undefined
        ? null
        : taipeiInstant(request.dueDate, request.dueTime)
  };
  if (isSameInstruction(current, wanted)) return;
  throw new ConflictError(
    undefined,
    'FOLLOW_UP_CHANGED',
    current === null
      ? undefined
      : `別人剛登錄：${followUpText(current)}。請看過再決定要不要改。`
  );
}

const isSameInstruction = (
  left: ExistingFollowUpSnapshot | null,
  right: ExistingFollowUpSnapshot | null
): boolean =>
  left?.decision === right?.decision && left?.dueAt === right?.dueAt;

const followUpText = ({ decision, dueAt }: ExistingFollowUpSnapshot): string =>
  decision === 'not_required'
    ? '不用回診'
    : dueAt === null
      ? '要回診，還沒定日期'
      : `要回診，${taipeiTime(dueAt, false)}`;
