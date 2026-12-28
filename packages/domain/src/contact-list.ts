import type { AppointmentStatusValue } from './appointment-rules.js';
import { taipeiCalendarDate } from './booking-horizon.js';
import { isValidLocalDate } from './schedule.js';
import { isUtcIsoTimestamp } from './timestamp.js';

/**
 * 「要聯絡的客人」清單的規則（CONTACT-TASKS-2026-12-17）。純函式、無 I/O。
 *
 * 聯絡狀態是既有文件上的選填物件 `contact`，只存代碼、時間、諮詢師編號與版本，
 * 不存姓名電話，也不收自由文字。預約的聯絡在 `appointments/{id}`，回診沒約的
 * 在 `patient_follow_up_states/{patientId}`，所以刪除預約或永久刪除病人會一起刪。
 */

export const CONTACT_OUTCOMES = [
  'reached',
  'no_answer',
  'call_later',
  'do_not_contact'
] as const;
export type ContactOutcome = (typeof CONTACT_OUTCOMES)[number];

export type ContactReason = 'rescheduled' | 'cancelled';
export type ChangeRequestedBy = 'patient' | 'clinic';

export interface ContactRecord {
  readonly revision: number;
  readonly reason?: ContactReason;
  /** 何時開始要聯絡。回診沒約的：回診狀態上次變動的時間，也用來認是哪一輪。 */
  readonly openedAt?: string;
  /** 預約的聯絡只在未結束時有這個欄位；時間過了就自然結束。 */
  readonly openUntil?: string;
  readonly previousStartsAt?: string;
  readonly lastOutcome?: ContactOutcome;
  readonly lastOutcomeAt?: string;
  /** 台北日期 YYYY-MM-DD。 */
  readonly nextCallOn?: string;
  readonly ownerConsultantId?: string;
  /** 回診沒約的聯絡用這兩欄加 openedAt 綁定是哪一輪；輪次不同就視為沒有紀錄。 */
  readonly sourceAppointmentId?: string;
  readonly sourceFollowUpId?: string;
  readonly settledAt?: string;
}

const OPAQUE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const KEYS: ReadonlySet<string> = new Set([
  'revision',
  'reason',
  'openedAt',
  'openUntil',
  'previousStartsAt',
  'lastOutcome',
  'lastOutcomeAt',
  'nextCallOn',
  'ownerConsultantId',
  'sourceAppointmentId',
  'sourceFollowUpId',
  'settledAt'
]);
const TIMESTAMP_KEYS = [
  'openedAt',
  'openUntil',
  'previousStartsAt',
  'lastOutcomeAt',
  'settledAt'
] as const;
const ID_KEYS = [
  'ownerConsultantId',
  'sourceAppointmentId',
  'sourceFollowUpId'
] as const;

/** `undefined` for a stored value that is not a well-formed record; never a guess. */
export function parseContactRecord(value: unknown): ContactRecord | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return undefined;
  const raw = value as Record<string, unknown>;
  if (Object.keys(raw).some((key) => !KEYS.has(key))) return undefined;
  const revision = raw['revision'];
  if (
    typeof revision !== 'number' ||
    !Number.isInteger(revision) ||
    revision < 0
  )
    return undefined;
  const reason = raw['reason'];
  if (
    reason !== undefined &&
    reason !== 'rescheduled' &&
    reason !== 'cancelled'
  )
    return undefined;
  const outcome = raw['lastOutcome'];
  if (
    outcome !== undefined &&
    !CONTACT_OUTCOMES.some((candidate) => candidate === outcome)
  )
    return undefined;
  const nextCallOn = raw['nextCallOn'];
  if (
    nextCallOn !== undefined &&
    (typeof nextCallOn !== 'string' ||
      !DATE_PATTERN.test(nextCallOn) ||
      !isValidLocalDate(nextCallOn))
  )
    return undefined;
  for (const key of TIMESTAMP_KEYS) {
    const field = raw[key];
    if (
      field !== undefined &&
      (typeof field !== 'string' || !isUtcIsoTimestamp(field))
    )
      return undefined;
  }
  for (const key of ID_KEYS) {
    const field = raw[key];
    if (
      field !== undefined &&
      (typeof field !== 'string' || !OPAQUE_ID.test(field))
    )
      return undefined;
  }
  const text = (
    key: (typeof TIMESTAMP_KEYS)[number] | (typeof ID_KEYS)[number]
  ) => raw[key] as string | undefined;
  return {
    revision,
    ...(reason === undefined ? {} : { reason }),
    ...(text('openedAt') === undefined ? {} : { openedAt: text('openedAt') }),
    ...(text('openUntil') === undefined
      ? {}
      : { openUntil: text('openUntil') }),
    ...(text('previousStartsAt') === undefined
      ? {}
      : { previousStartsAt: text('previousStartsAt') }),
    ...(outcome === undefined
      ? {}
      : { lastOutcome: outcome as ContactOutcome }),
    ...(text('lastOutcomeAt') === undefined
      ? {}
      : { lastOutcomeAt: text('lastOutcomeAt') }),
    ...(nextCallOn === undefined ? {} : { nextCallOn }),
    ...(text('ownerConsultantId') === undefined
      ? {}
      : { ownerConsultantId: text('ownerConsultantId') }),
    ...(text('sourceAppointmentId') === undefined
      ? {}
      : { sourceAppointmentId: text('sourceAppointmentId') }),
    ...(text('sourceFollowUpId') === undefined
      ? {}
      : { sourceFollowUpId: text('sourceFollowUpId') }),
    ...(text('settledAt') === undefined ? {} : { settledAt: text('settledAt') })
  } as ContactRecord;
}

function ms(timestamp: string): number {
  return Date.parse(timestamp);
}

function without(
  record: ContactRecord,
  ...keys: readonly (keyof ContactRecord)[]
): ContactRecord {
  const copy: Record<string, unknown> = { ...record };
  for (const key of keys) delete copy[key];
  return copy as unknown as ContactRecord;
}

/** An appointment's contact is open while `openUntil` lies ahead. */
export function isAppointmentContactOpen(
  record: ContactRecord | undefined,
  now: string
): boolean {
  return record?.openUntil !== undefined && ms(record.openUntil) > ms(now);
}

/** Statuses in which the patient was at the clinic, whatever came after. */
const CAME: ReadonlySet<AppointmentStatusValue> = new Set([
  'arrived',
  'completed'
]);

/**
 * The clinic moved or cancelled this visit and its contact ran out before
 * anybody was reached (OWNER-ANSWERS-2026-12-28); `undefined` otherwise. Judged
 * when read, never stored. A contact that ended because the patient was reached
 * or already knew has no `openUntil`. One that ended before the visit's present
 * time belongs to an earlier time of the same booking.
 */
export function missedContactOf(input: {
  readonly record: ContactRecord | undefined;
  readonly status: AppointmentStatusValue;
  readonly startsAt: string;
  readonly now: string;
}):
  | {
      readonly lastOutcome?: 'no_answer' | 'call_later';
      readonly lastOutcomeAt?: string;
    }
  | undefined {
  const { record, status, startsAt, now } = input;
  if (
    record?.openUntil === undefined ||
    record.reason === undefined ||
    ms(record.openUntil) > ms(now) ||
    ms(record.openUntil) < ms(startsAt) ||
    CAME.has(status)
  )
    return undefined;
  const { lastOutcome, lastOutcomeAt } = record;
  if (lastOutcome === undefined) return {};
  if (lastOutcome !== 'no_answer' && lastOutcome !== 'call_later')
    return undefined;
  return {
    lastOutcome,
    ...(lastOutcomeAt === undefined ? {} : { lastOutcomeAt })
  };
}

/** Who requested a change: only a verified patient is the patient, never a request field. */
export function changeRequestedByOf(input: {
  readonly verifiedPatient: boolean;
  readonly declared?: ChangeRequestedBy | undefined;
}): ChangeRequestedBy {
  if (input.verifiedPatient) return 'patient';
  return input.declared ?? 'clinic';
}

/** The end of a Taipei calendar day. */
function endOfDay(date: string): string {
  return new Date(ms(`${date}T00:00:00+08:00`) + 86_400_000).toISOString();
}

export type AppointmentContactChange = 'reschedule' | 'cancel' | 'visit';

/**
 * What to write on the appointment's `contact` after a change, or `undefined`
 * to leave it alone. `visit` (arrived or completed) closes an open contact; a
 * no-show does not, so it is never passed here.
 *
 * Clinic reschedule or cancel opens one contact per appointment: the date the
 * patient last knew is kept across repeated changes, the reason is the last
 * one, an earlier outcome is cleared and the owner stays. A change the patient
 * asked for means the patient already knows, so it opens nothing and closes an
 * open contact. So does a clinic move back to the time the patient still knows;
 * once the patient was told of the other time the contact has ended, and moving
 * back opens a new one.
 */
export function planAppointmentContact(input: {
  readonly existing: ContactRecord | undefined;
  readonly change: AppointmentContactChange;
  readonly requestedBy: ChangeRequestedBy;
  readonly now: string;
  /** `startsAt` before the change. */
  readonly previousStartsAt?: string | undefined;
  /** `startsAt` after the change; for a cancel, the cancelled appointment's own. */
  readonly startsAt?: string | undefined;
}): ContactRecord | undefined {
  const { existing, now } = input;
  const open = isAppointmentContactOpen(existing, now);
  const backToKnownTime =
    input.change === 'reschedule' &&
    open &&
    existing?.previousStartsAt !== undefined &&
    input.startsAt !== undefined &&
    ms(existing.previousStartsAt) === ms(input.startsAt);
  if (
    input.change === 'visit' ||
    input.requestedBy === 'patient' ||
    backToKnownTime
  ) {
    if (!open || existing === undefined) return undefined;
    return {
      ...without(existing, 'openUntil'),
      revision: existing.revision + 1,
      settledAt: now
    };
  }
  const known = open
    ? (existing?.previousStartsAt ?? input.previousStartsAt)
    : input.previousStartsAt;
  const next = input.startsAt;
  const openUntil = laterOf(known, next);
  if (openUntil === undefined || ms(openUntil) <= ms(now)) return undefined;
  return {
    revision: (existing?.revision ?? 0) + 1,
    reason: input.change === 'cancel' ? 'cancelled' : 'rescheduled',
    openedAt: now,
    openUntil,
    ...(known === undefined ? {} : { previousStartsAt: known }),
    ...(existing?.ownerConsultantId === undefined
      ? {}
      : { ownerConsultantId: existing.ownerConsultantId })
  };
}

function laterOf(
  first: string | undefined,
  second: string | undefined
): string | undefined {
  if (first === undefined) return second;
  if (second === undefined) return first;
  return ms(second) > ms(first) ? second : first;
}

/**
 * The open contact again, when an arrival that closed it is taken back;
 * `undefined` to leave the record alone. An arrival stamps `settledAt` with its
 * own time, so a contact settled at any other time ended for another reason.
 * The end is the one `planAppointmentContact` gave a reschedule, and one that
 * has passed meanwhile stays ended.
 */
export function reopenContactAfterArrival(input: {
  readonly existing: ContactRecord | undefined;
  /** When the arrival being taken back happened. */
  readonly arrivedAt: string | undefined;
  readonly startsAt: string | undefined;
  readonly now: string;
}): ContactRecord | undefined {
  const { existing, arrivedAt, now } = input;
  if (
    arrivedAt === undefined ||
    existing?.reason !== 'rescheduled' ||
    existing.settledAt !== arrivedAt ||
    existing.openUntil !== undefined ||
    existing.lastOutcomeAt === arrivedAt
  )
    return undefined;
  const openUntil = laterOf(
    laterOf(existing.previousStartsAt, input.startsAt),
    existing.nextCallOn === undefined
      ? undefined
      : endOfDay(existing.nextCallOn)
  );
  if (openUntil === undefined || ms(openUntil) <= ms(now)) return undefined;
  return {
    ...without(existing, 'settledAt'),
    revision: existing.revision + 1,
    openUntil
  };
}

export type ContactPlanTarget =
  | { readonly kind: 'appointment' }
  | {
      readonly kind: 'follow_up';
      readonly sourceAppointmentId: string;
      readonly sourceFollowUpId?: string | undefined;
      /** When the follow-up state last changed. */
      readonly openedAt?: string | undefined;
    };

/**
 * The stored record counts for this round only when the source ids and the time
 * the state last changed all match. Booking, releasing a booking and a new
 * instruction each change the state, so a patient who was reached, booked and
 * then cancelled is waiting for a call again.
 */
export function followUpContactOf(
  record: ContactRecord | undefined,
  round: {
    readonly sourceAppointmentId?: string | undefined;
    readonly sourceFollowUpId?: string | undefined;
    readonly openedAt?: string | undefined;
  }
): ContactRecord | undefined {
  return record !== undefined &&
    round.sourceAppointmentId !== undefined &&
    record.sourceAppointmentId === round.sourceAppointmentId &&
    record.sourceFollowUpId === round.sourceFollowUpId &&
    record.openedAt === round.openedAt
    ? record
    : undefined;
}

export type ContactPlanRefusal =
  'revision_conflict' | 'closed' | 'invalid_next_call_on';

export type ContactPlan =
  | {
      readonly ok: true;
      readonly record: ContactRecord;
      readonly open: boolean;
    }
  | { readonly ok: false; readonly reason: ContactPlanRefusal };

function oneYearAfter(date: string): string {
  const [year = 0, month = 1, day = 1] = date.split('-').map(Number);
  return new Date(Date.UTC(year + 1, month - 1, day))
    .toISOString()
    .slice(0, 10);
}

function admissible(input: {
  readonly target: ContactPlanTarget;
  readonly existing: ContactRecord | undefined;
  readonly expectedRevision: number;
  readonly now: string;
}): ContactPlanRefusal | undefined {
  if ((input.existing?.revision ?? 0) !== input.expectedRevision)
    return 'revision_conflict';
  if (input.target.kind === 'appointment')
    return isAppointmentContactOpen(input.existing, input.now)
      ? undefined
      : 'closed';
  return input.existing?.settledAt === undefined ? undefined : 'closed';
}

function baseRecord(
  target: ContactPlanTarget,
  existing: ContactRecord | undefined
): ContactRecord {
  if (existing !== undefined) return existing;
  return {
    revision: 0,
    ...(target.kind === 'follow_up'
      ? {
          sourceAppointmentId: target.sourceAppointmentId,
          ...(target.sourceFollowUpId === undefined
            ? {}
            : { sourceFollowUpId: target.sourceFollowUpId }),
          ...(target.openedAt === undefined
            ? {}
            : { openedAt: target.openedAt })
        }
      : {})
  };
}

function isOpen(target: ContactPlanTarget, record: ContactRecord): boolean {
  return target.kind === 'appointment'
    ? record.openUntil !== undefined
    : record.settledAt === undefined;
}

/**
 * Registers the result of a call. The caller passes the record as stored (for a
 * follow-up, already filtered to the current round). reached and
 * do_not_contact end this one contact; a later clinic change opens a new one.
 * A promised day keeps an appointment's contact to the end of that day, also
 * when the visit is over by then (OWNER-ANSWERS-2026-12-28).
 */
export function planContactOutcome(input: {
  readonly target: ContactPlanTarget;
  readonly existing: ContactRecord | undefined;
  readonly expectedRevision: number;
  readonly outcome: ContactOutcome;
  readonly nextCallOn?: string | undefined;
  readonly now: string;
}): ContactPlan {
  const refusal = admissible(input);
  if (refusal !== undefined) return { ok: false, reason: refusal };
  const { outcome, nextCallOn, now } = input;
  const accepts = outcome === 'call_later' || outcome === 'no_answer';
  if (
    (outcome === 'call_later' && nextCallOn === undefined) ||
    (!accepts && nextCallOn !== undefined)
  )
    return { ok: false, reason: 'invalid_next_call_on' };
  if (nextCallOn !== undefined) {
    const today = taipeiCalendarDate(now);
    if (
      !DATE_PATTERN.test(nextCallOn) ||
      !isValidLocalDate(nextCallOn) ||
      nextCallOn < today ||
      nextCallOn > oneYearAfter(today)
    )
      return { ok: false, reason: 'invalid_next_call_on' };
  }
  const base = without(baseRecord(input.target, input.existing), 'nextCallOn');
  const updated: ContactRecord = {
    ...base,
    revision: (input.existing?.revision ?? 0) + 1,
    lastOutcome: outcome,
    lastOutcomeAt: now,
    ...(nextCallOn === undefined ? {} : { nextCallOn })
  };
  const kept =
    input.target.kind === 'appointment' && nextCallOn !== undefined
      ? laterOf(base.openUntil, endOfDay(nextCallOn))
      : undefined;
  const record: ContactRecord = accepts
    ? { ...updated, ...(kept === undefined ? {} : { openUntil: kept }) }
    : {
        ...(input.target.kind === 'appointment'
          ? without(updated, 'openUntil')
          : updated),
        settledAt: now
      };
  return { ok: true, record, open: isOpen(input.target, record) };
}

/**
 * The follow-up record after a call about the visit the clinic cancelled, so
 * the row that takes its place says the patient was called
 * (OWNER-ANSWERS-2026-12-28). The follow-up itself stays to be booked;
 * `undefined` leaves one that is already finished alone.
 */
export function carryCallToFollowUp(input: {
  readonly target: Extract<ContactPlanTarget, { kind: 'follow_up' }>;
  /** Already filtered to the current round. */
  readonly existing: ContactRecord | undefined;
  readonly call: Pick<
    ContactRecord,
    'lastOutcome' | 'lastOutcomeAt' | 'nextCallOn' | 'settledAt'
  >;
}): ContactRecord | undefined {
  const { existing, call } = input;
  if (existing?.settledAt !== undefined) return undefined;
  return {
    ...without(baseRecord(input.target, existing), 'nextCallOn'),
    revision: (existing?.revision ?? 0) + 1,
    ...(call.lastOutcome === undefined
      ? {}
      : { lastOutcome: call.lastOutcome }),
    ...(call.lastOutcomeAt === undefined
      ? {}
      : { lastOutcomeAt: call.lastOutcomeAt }),
    ...(call.nextCallOn === undefined ? {} : { nextCallOn: call.nextCallOn }),
    // Asked not to be called: nobody calls about this round again. A new
    // instruction, or another change by the clinic, opens a contact of its own.
    ...(call.lastOutcome === 'do_not_contact' && call.settledAt !== undefined
      ? { settledAt: call.settledAt }
      : {})
  };
}

/** Changes who follows the contact; `null` clears it. */
export function planContactOwner(input: {
  readonly target: ContactPlanTarget;
  readonly existing: ContactRecord | undefined;
  readonly expectedRevision: number;
  readonly ownerConsultantId: string | null;
  readonly now: string;
}): ContactPlan {
  const refusal = admissible(input);
  if (refusal !== undefined) return { ok: false, reason: refusal };
  const base = without(
    baseRecord(input.target, input.existing),
    'ownerConsultantId'
  );
  const record: ContactRecord = {
    ...base,
    revision: (input.existing?.revision ?? 0) + 1,
    ...(input.ownerConsultantId === null
      ? {}
      : { ownerConsultantId: input.ownerConsultantId })
  };
  return { ok: true, record, open: isOpen(input.target, record) };
}

/** Who is following: the transferred owner, else the appointment's consultant. */
export function contactOwnerOf(
  record: ContactRecord | undefined,
  appointmentConsultantId: string | undefined
): string | undefined {
  return record?.ownerConsultantId ?? appointmentConsultantId;
}

/** Listed only while the appointment still fits the reason it was opened for. */
export function contactReasonFitsStatus(
  reason: ContactReason | undefined,
  status: AppointmentStatusValue
): boolean {
  if (reason === 'cancelled') return status === 'cancelled';
  if (reason === 'rescheduled')
    return (
      status === 'confirmed' ||
      status === 'cancellation_requested' ||
      status === 'no_show'
    );
  return false;
}

/**
 * An open appointment nobody finished: confirmed or cancellation_requested
 * after its start, or arrived and not completed after its Taipei day. No age
 * limit, so it stays until someone handles it.
 */
export function isOverdueAppointment(
  appointment: {
    readonly status: AppointmentStatusValue;
    readonly startsAt: string;
  },
  now: string
): boolean {
  if (!isUtcIsoTimestamp(appointment.startsAt)) return false;
  if (
    appointment.status === 'confirmed' ||
    appointment.status === 'cancellation_requested'
  )
    return ms(appointment.startsAt) < ms(now);
  if (appointment.status === 'arrived')
    return taipeiCalendarDate(appointment.startsAt) < taipeiCalendarDate(now);
  return false;
}
