import {
  assertUtcTimestamp,
  DomainError,
  followUpActivePointerId,
  mayBecomeFollowUpSource,
  OPEN_STATUSES,
  resolveEffectiveFollowUpState,
  type EffectiveFollowUpState,
  type PatientFollowUpState,
  isUtcIsoTimestamp,
  normalisePatientIdentity,
  PATIENT_NATIONALITIES,
  patientPhoneDigits,
  isPatientBirthMonthDay,
  parseContactRecord,
  resolveIntakeCandidate,
  resolveReturnCandidate,
  SLOT_DURATION_MINUTES,
  type PatientCandidate
} from '@beauessence/domain';
import {
  opaqueLookupIdentities,
  opaqueLookupIdentity,
  opaqueLookupPhoneIdentity
} from '@beauessence/domain/patient-lookup-identity.node';
import {
  Timestamp,
  type Firestore,
  type Transaction,
  type Query,
  type QueryDocumentSnapshot
} from 'firebase-admin/firestore';

import {
  AppointmentNoteTagSchema,
  AppointmentStatusSchema,
  OpaqueIdentifierSchema,
  PatientFlagReasonSchema,
  PatientLookupRecordSchema,
  PatientRecordSchema,
  ReturnSessionRecordSchema,
  type AppointmentNoteTag,
  type PatientIntake
} from '@beauessence/contracts';
import type { AppointmentRecord } from '../appointments/appointment.repository-port.js';
import { ConflictError } from '../platform/errors/api-error.js';
import {
  emitUnreadableRow,
  NOOP_STRUCTURED_LOGGER,
  type StructuredLogger
} from '../platform/runtime/structured-logger.js';
import { maskPatientName } from './mask-patient-name.js';

export { opaqueLookupIdentity, opaqueLookupPhoneIdentity };

export const PATIENT_COLLECTIONS = {
  patients: 'patients',
  /**
   * v1 keyed phone + full birth date to one patient. Kept untouched and no
   * longer read or written: its hash cannot be reversed into a month-day
   * (BOOKING-MINIMIZATION-2026-09-22), so those rows stay as they are.
   */
  legacyLookupIndex: 'patient_lookup_index',
  /** v2 keys phone digits + `--MM-DD` and lists every candidate patient. */
  lookupIndex: 'patient_lookup_index_v2',
  returnSessions: 'return_sessions',
  followUpState: 'patient_follow_up_states'
} as const;

const RETURN_SESSION_MS = 15 * 60 * 1000;
/** A return session's row stays 24 hours past its expiry (decision register). */
const RETURN_SESSION_RETENTION_MS = 24 * 60 * 60 * 1000;
const OPAQUE_RETURN_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * The typed field a Firestore TTL policy would act on (A05): a Timestamp, which
 * a string cannot be. `expiresAt` stays the ISO string the service checks and
 * alone decides whether a session can be used, so a late or absent TTL deletion
 * never keeps an expired session alive. A missing or malformed expiry throws
 * rather than inventing a purge time.
 */
export function returnSessionPurgeAt(expiresAt: string): Timestamp {
  assertUtcTimestamp(expiresAt, 'expiresAt');
  return Timestamp.fromMillis(
    Date.parse(expiresAt) + RETURN_SESSION_RETENTION_MS
  );
}

function isUnexpiredReturnSession(expiresAt: unknown, nowUtc: string): boolean {
  if (typeof expiresAt !== 'string' || !isUtcIsoTimestamp(expiresAt))
    return false;
  const expirySecond = expiresAt.slice(0, 19);
  const nowSecond = nowUtc.slice(0, 19);
  if (expirySecond !== nowSecond) return expirySecond > nowSecond;
  // Date.parse loses sub-millisecond precision admitted by the UTC validator.
  const expiryFraction = expiresAt.slice(20, -1);
  const nowFraction = nowUtc.slice(20, -1);
  const width = Math.max(expiryFraction.length, nowFraction.length);
  return expiryFraction.padEnd(width, '0') > nowFraction.padEnd(width, '0');
}

/**
 * Upper bound on appointment documents one staff list call may scan while
 * skipping archived rows. Firestore cannot express "`patientArchived` is not
 * true" for documents that lack the field, so the filter runs in memory and
 * the list pages until it has `limit` active rows or runs out of rows.
 */
const LIST_SCAN_LIMIT = 1000;
/**
 * Rows read at a time when most of them are expected to be dropped (visits
 * whose instruction is already recorded), so the scan bound is not spent on
 * one round trip per page of results.
 */
const FILTERED_SCAN_BATCH = 250;

function ambiguousIdentity(): DomainError {
  return new DomainError(
    'PATIENT_IDENTITY_AMBIGUOUS',
    'The patient could not be identified uniquely.'
  );
}

export interface ReturnLookupResult {
  readonly sessionId: string;
  readonly expiresAt: string;
  readonly outcome: 'existing' | 'schedule';
  readonly appointmentId?: string;
  readonly startsAt?: string;
  readonly endsAt?: string;
  /** Display mask only (PATIENT-LOOKUP-RESULT-DISPLAY-2026-12-09); never the full name. */
  readonly maskedName?: string;
  /** Schedule outcome only: the doctor's recommended return-by date. */
  readonly followUpDueAt?: string;
  readonly patientId: string;
}

export type { PatientFollowUpState } from '@beauessence/domain';

/**
 * Inclusive UTC bounds on `startsAt` (ISO-8601, as stored); `to` absent means
 * no upper bound. A list that only ever shows a time window asks the directory
 * for that window, so the page holds rows the caller will return instead of
 * the oldest rows on record.
 */
export interface AppointmentListWindow {
  readonly from: string;
  readonly to?: string;
}

/**
 * Where a list page stopped: the last row returned, by the order the lists
 * use (`startsAt`, then document ID). The next page starts strictly after it,
 * so rows that share a start time are neither skipped nor repeated.
 */
export interface AppointmentListPosition {
  readonly startsAt: string;
  readonly appointmentId: string;
}

/**
 * What staff still have to finish on a visit older than the list window:
 * `overdue` was never given an outcome, `undecided` is completed without the
 * doctor's follow-up instruction.
 */
export type AppointmentBacklog = 'overdue' | 'undecided';

/**
 * Active rows of one list call. `resumeAfter` is set only when the scan bound
 * stopped the call before the rows ran out: it is the last row scanned
 * (archived or not), so the caller can continue after it. A page may thus be
 * short, even empty, and still have more behind it.
 */
export interface AppointmentListResult {
  readonly records: AppointmentRecord[];
  readonly resumeAfter?: AppointmentListPosition;
  /**
   * One entry per booking left out because it cannot be read: how many of
   * `records` come before it. A caller that cuts the page reads the rows after
   * the cut again, so it must not count those yet.
   */
  readonly unreadableAfter?: readonly number[];
}

export interface PreparedPatientIntake {
  readonly patientId: string;
  readonly intake: PatientIntake;
}

/** What the staff clinic list shows about a patient; never a patient response. */
export interface StaffPatientDisplay {
  readonly name?: string;
  /** Digits only. */
  readonly phone?: string;
  /** A manager marked this person (DEMO-REQUESTS-2026-12-14). */
  readonly flagged?: true;
  /** Why (OWNER-ANSWERS-2026-12-17); absent for a mark made without one. */
  readonly flagReason?: string;
}

/** Transaction-local metadata; preparation must not make it authoritative. */
interface PatientIntakePlan {
  readonly patientId: string;
  readonly identityReviewRequired?: true;
  apply(): void;
}

export interface PatientDirectoryPort {
  prepareIntake(
    intake: PatientIntake,
    nowUtc: string,
    allocateId: () => string
  ): Promise<PreparedPatientIntake>;
  /** Explicit trusted association only; absence MUST deny token identity. */
  readVerifiedPatientId?(actorId: string): Promise<string | undefined>;
  resolveFromIntake(
    intake: PatientIntake,
    nowUtc: string,
    allocateId: () => string
  ): Promise<string>;
  lookupReturn(
    phone: string,
    birthDate: string,
    nowUtc: string,
    allocateId: () => string
  ): Promise<ReturnLookupResult | undefined>;
  readReturnSession(
    sessionId: string,
    nowUtc: string
  ): Promise<string | undefined>;
  readFollowUpState(
    patientId: string
  ): Promise<PatientFollowUpState | undefined>;
  listByPatient(
    patientId: string,
    limit: number,
    window?: AppointmentListWindow,
    after?: AppointmentListPosition
  ): Promise<AppointmentListResult>;
  listClinic(
    limit: number,
    window?: AppointmentListWindow,
    after?: AppointmentListPosition
  ): Promise<AppointmentListResult>;
  /**
   * Staff list only: unfinished visits that started before `before`
   * (exclusive). `overdue` is oldest first, `undecided` latest first.
   */
  listBacklog(
    backlog: AppointmentBacklog,
    before: string,
    limit: number,
    after?: AppointmentListPosition
  ): Promise<AppointmentListResult>;
  /** Staff list only: one read per patient; absent ids are omitted. */
  readContacts(
    patientIds: readonly string[]
  ): Promise<ReadonlyMap<string, StaffPatientDisplay>>;
}

function isMonthDay(birthDate: string): boolean {
  return isPatientBirthMonthDay(birthDate);
}

/**
 * A follow-up that was cancelled, marked no-show, completed, or removed no
 * longer holds the patient's entitlement, even if a stale pointer still names
 * it. Completed means this round's follow-up is used up; the doctor registers
 * a new one when another is needed.
 */
export function isLiveFollowUp(appointment: unknown): boolean {
  if (typeof appointment !== 'object' || appointment === null) return false;
  const status = (appointment as Record<string, unknown>)['status'];
  return OPEN_STATUSES.some((open) => open === status);
}

/**
 * Attending a follow-up uses up the round the doctor registered. Returns what
 * the follow-up state must change when the appointment completes,
 * or undefined when the pointer names another appointment (nothing to do).
 * `required` stays open only when this visit is the recorded source, i.e. the
 * doctor already registered a new round from it.
 */
export function followUpConsumedByCompletion(
  state: Record<string, unknown> | undefined,
  appointmentId: string
): { readonly closeRequired: boolean } | undefined {
  if (state?.['activeFollowUpAppointmentId'] !== appointmentId)
    return undefined;
  return { closeRequired: state['sourceAppointmentId'] !== appointmentId };
}

/**
 * A historical source row may have been deleted. If it still exists it must
 * name the same patient; a missing/malformed owner on a present row is not
 * evidence of that patient's entitlement.
 */
export function followUpSourceOwnerCompatible(
  sourceAppointment: unknown,
  patientId: string
): boolean {
  return (
    sourceAppointment === undefined ||
    (typeof sourceAppointment === 'object' &&
      sourceAppointment !== null &&
      !Array.isArray(sourceAppointment) &&
      (sourceAppointment as Record<string, unknown>)['patientId'] === patientId)
  );
}

/**
 * Whether staff may stand in for a missing follow-up entitlement because the
 * patient came before the system existed (OWNER-ANSWERS-2026-12-17). Only a
 * patient with no recorded round qualifies: a round the doctor recorded, even
 * "not required", is the doctor's decision and is not overridden at the counter.
 */
export function preLaunchFollowUpGranted(
  preLaunchPatient: boolean,
  state: PatientFollowUpState | undefined
): boolean {
  return (
    preLaunchPatient &&
    state?.required !== true &&
    state?.sourceAppointmentId === undefined
  );
}

export function assertFollowUpBookable(
  state: PatientFollowUpState | undefined,
  bookingKind: string,
  preLaunchGranted = false
): void {
  if (bookingKind !== 'follow_up') return;
  if (state?.activeFollowUpAppointmentId !== undefined) {
    throw new DomainError(
      'FOLLOW_UP_ALREADY_SCHEDULED',
      'An active follow-up appointment already exists.'
    );
  }
  if (state?.required !== true && !preLaunchGranted) {
    throw new DomainError(
      'FOLLOW_UP_NOT_ENTITLED',
      'No follow-up entitlement exists.'
    );
  }
}

/**
 * Contact values stored on the server-side patient record
 * (`EXPORT-CONTACT-STORAGE-2026-09-29`, ADR-0007 2026-09-29 addendum) for the
 * approved export and front-desk contact. They never enter logs, audit events,
 * usage events or the lookup key; the key stays a one-way hash.
 */
export interface PatientContact {
  readonly phoneDigits: string;
  /** `--MM-DD`, never a year. */
  readonly birthMonthDay: string;
}

export function patientContactOf(identity: {
  readonly phone: string;
  readonly birthDate: string;
}): PatientContact {
  return {
    phoneDigits: patientPhoneDigits(identity.phone),
    birthMonthDay: identity.birthDate
  };
}

function stringField(
  data: Record<string, unknown> | undefined,
  key: string,
  /** With a bound, an empty or longer value is unreadable too. */
  maxLength?: number
): string | undefined {
  const value = data?.[key];
  if (typeof value !== 'string') return undefined;
  return maxLength !== undefined && (value === '' || value.length > maxLength)
    ? undefined
    : value;
}

export function stringArrayField(
  data: Record<string, unknown> | undefined,
  key: string
): string[] {
  const value = data?.[key];
  return Array.isArray(value)
    ? value.filter(
        (item): item is string => typeof item === 'string' && item !== ''
      )
    : [];
}

/** A stored patient row that does not match its shape is refused, never used. */
export function readPatientRecord(
  data: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (data !== undefined && !PatientRecordSchema.safeParse(data).success)
    throw new DomainError('INVALID_VALUE', 'The patient record is unreadable.');
  return data;
}

function readLookupPatientIds(
  data: Record<string, unknown> | undefined
): string[] {
  if (data === undefined) return [];
  const parsed = PatientLookupRecordSchema.safeParse(data);
  if (!parsed.success)
    throw new DomainError('INVALID_VALUE', 'The patient lookup is unreadable.');
  return parsed.data.patientIds;
}

function withinWindow(query: Query, window: AppointmentListWindow | undefined) {
  if (window === undefined) return query;
  const lower = query.where('startsAt', '>=', window.from);
  return window.to === undefined
    ? lower
    : lower.where('startsAt', '<=', window.to);
}

/** Mirrors the Firestore window for the process-local directory. */
function isInsideWindow(
  startsAt: string | undefined,
  window: AppointmentListWindow | undefined
): boolean {
  if (window === undefined) return true;
  return (
    startsAt !== undefined &&
    startsAt >= window.from &&
    (window.to === undefined || startsAt <= window.to)
  );
}

interface FollowUpRound {
  readonly effective: EffectiveFollowUpState;
  readonly source: unknown;
}

/**
 * A completed visit staff may still have to act on: the doctor's instruction
 * is not on it, or it asks for a return visit (which may not be booked).
 */
function isUnfinishedVisit(record: AppointmentRecord): boolean {
  return (
    record.status === 'completed' &&
    (record.followUp === undefined || record.followUp.decision === 'required')
  );
}

/**
 * The round decides. Without an instruction: `mayStillDecide`. With "required":
 * only while this visit is the one the patient's round is about and no return
 * visit is booked, so a booked or superseded one is not listed.
 */
function stillNeedsStaff(
  record: AppointmentRecord,
  round: FollowUpRound | undefined
): boolean {
  if (record.followUp === undefined) return mayStillDecide(record, round);
  if (round?.effective.kind !== 'resolved') return false;
  const { state } = round.effective;
  return (
    state.required &&
    state.sourceAppointmentId === record.appointmentId &&
    state.activeFollowUpAppointmentId === undefined
  );
}

/**
 * Leaves out a visit whose instruction the decision transaction would refuse:
 * an older visit of a patient whose round has moved on needs nothing more, and
 * listing it would leave staff with a row they can never finish.
 */
function mayStillDecide(
  record: AppointmentRecord,
  round: FollowUpRound | undefined
): boolean {
  if (round === undefined || round.effective.kind === 'invalid') return false;
  const source = round.source as Record<string, unknown> | undefined;
  return mayBecomeFollowUpSource(
    {
      id: record.appointmentId,
      patientId: record.patientId,
      startsAt: record.startsAt
    },
    round.effective.kind === 'resolved' ? round.effective.state : undefined,
    source === undefined
      ? undefined
      : {
          patientId: stringField(source, 'patientId') ?? '',
          startsAt: stringField(source, 'startsAt')
        }
  );
}

interface ListOrderKey {
  readonly startsAt?: string | undefined;
  readonly appointmentId: string;
}

/** The order both lists use: start time, then document ID (code-unit order). */
function compareListOrder(left: ListOrderKey, right: ListOrderKey): number {
  const leftStart = left.startsAt ?? '';
  const rightStart = right.startsAt ?? '';
  if (leftStart !== rightStart) return leftStart < rightStart ? -1 : 1;
  if (left.appointmentId === right.appointmentId) return 0;
  return left.appointmentId < right.appointmentId ? -1 : 1;
}

/** Mirrors Firestore's `startAfter(startsAt, id)` for the process-local directory. */
function isAfterPosition(
  item: AppointmentRecord,
  after: AppointmentListPosition | undefined
): boolean {
  if (after === undefined) return true;
  return compareListOrder(item, after) > 0;
}

/** One is booked, or may be. */
function hasReturnVisit(state: PatientFollowUpState | undefined): boolean {
  return (
    state !== undefined &&
    (state.required || state.activeFollowUpAppointmentId !== undefined)
  );
}

export function isArchivedPatient(
  data: Record<string, unknown> | undefined
): boolean {
  return data?.['archivedAt'] !== undefined && data['archivedAt'] !== null;
}

/**
 * When a manager marked this person (`patientFlaggedAt`, UTC); undefined = not
 * marked. Only the staff clinic list and the flag write read it: no booking,
 * lookup, Calendar or export path may depend on it.
 */
export function patientFlaggedAtOf(
  data: Record<string, unknown> | undefined
): string | undefined {
  return stringField(data, 'patientFlaggedAt');
}

/**
 * The one sentence written with the mark (OWNER-ANSWERS-2026-12-17). Staff list
 * only, like the mark: it is stored beside `patientFlaggedAt` and leaves with
 * it; an unreadable value reads as no reason. A reason without a mark is not
 * shown.
 */
export function patientFlagReasonOf(
  data: Record<string, unknown> | undefined
): string | undefined {
  if (patientFlaggedAtOf(data) === undefined) return undefined;
  const parsed = PatientFlagReasonSchema.safeParse(data?.['patientFlagReason']);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Booking-create guard (ADR-0010 item 7, AUD-07). The patient is resolved in
 * one transaction and the appointment is created in another, so the booking
 * transaction must itself read `patients/{id}` and refuse when the patient was
 * archived in between. Archive flags only the appointments that exist when it
 * commits; a booking that slipped past would carry no `patientArchived` and
 * would appear in staff lists and exports. A missing patient record is not
 * refused here: this guard closes the archive race, nothing more.
 */
export function assertPatientNotArchived(
  patient: Record<string, unknown> | undefined
): void {
  if (isArchivedPatient(readPatientRecord(patient)))
    throw new ConflictError(undefined, 'PATIENT_ARCHIVED');
}

/**
 * Staff counter note on a stored appointment row. Unknown tags and over-long
 * text are dropped rather than echoed to the Workbench.
 */
export function noteFieldsOf(data: Record<string, unknown> | undefined): {
  noteTags?: AppointmentNoteTag[];
  noteText?: string;
} {
  const rawTags = data?.['noteTags'];
  const tags = Array.isArray(rawTags)
    ? rawTags.flatMap((tag: unknown) => {
        const parsed = AppointmentNoteTagSchema.safeParse(tag);
        return parsed.success ? [parsed.data] : [];
      })
    : [];
  const text = data?.['noteText'];
  return {
    ...(tags.length === 0 ? {} : { noteTags: tags }),
    ...(typeof text === 'string' && text !== '' && text.length <= 120
      ? { noteText: text }
      : {})
  };
}

/** Follow-up decision denormalised onto the appointment row by recordFollowUp. */
export function followUpFieldsOf(
  data: Record<string, unknown> | undefined
): Pick<AppointmentRecord, 'followUp'> {
  const decision = data?.['followUpDecision'];
  if (decision !== 'required' && decision !== 'not_required') return {};
  const dueAt = data?.['followUpDueAt'];
  const role = data?.['followUpByRole'];
  return {
    followUp: {
      decision,
      dueAt:
        typeof dueAt === 'string' && isUtcIsoTimestamp(dueAt) ? dueAt : null,
      ...(typeof role === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(role)
        ? { recordedByRole: role }
        : {})
    }
  };
}

/** Stored item and consultant ids; anything that is not an opaque id is dropped. */
function itemFieldsOf(
  data: Record<string, unknown> | undefined
): Pick<AppointmentRecord, 'itemId' | 'itemIds' | 'consultantId'> {
  const ok = (v: unknown): v is string =>
    typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v);
  const consultantId: unknown = data?.['consultantId'];
  const rawIds: unknown = data?.['itemIds'];
  const ids = Array.isArray(rawIds) ? rawIds.filter(ok).slice(0, 5) : [];
  const itemId: unknown = data?.['itemId'];
  return {
    ...(ok(itemId) ? { itemId } : {}),
    ...(ids.length > 1 ? { itemIds: ids } : {}),
    ...(ok(consultantId) ? { consultantId } : {})
  };
}

/**
 * Whether a staff or patient list can show the row at all. A list is one
 * answer: a single row the contract refuses would take every other booking
 * down with it.
 */
function isListable(record: AppointmentRecord): boolean {
  return (
    [record.appointmentId, record.patientId, record.slotId].every(
      (id) => OpaqueIdentifierSchema.safeParse(id).success
    ) &&
    AppointmentStatusSchema.safeParse(record.status).success &&
    record.startsAt !== undefined &&
    isUtcIsoTimestamp(record.startsAt)
  );
}

/** Maps a stored appointment row to the list record. Exported for tests. */
export function toListRecord(
  id: string,
  data: Record<string, unknown> | undefined
): AppointmentRecord {
  // Only the two approved values pass; anything else stored is dropped rather
  // than echoed to the Workbench.
  const intakeNationality = PATIENT_NATIONALITIES.find(
    (value) => value === data?.['intakeNationality']
  );
  const contact = parseContactRecord(data?.['contact']);
  return {
    appointmentId: id,
    patientId: stringField(data, 'patientId') ?? '',
    slotId: stringField(data, 'slotId') ?? '',
    bookingKind:
      data?.['bookingKind'] === 'follow_up' ? 'follow_up' : 'initial',
    status: (data?.['status'] ?? 'confirmed') as AppointmentRecord['status'],
    ...(typeof data?.['startsAt'] === 'string'
      ? { startsAt: data['startsAt'] }
      : {}),
    ...(intakeNationality === undefined ? {} : { intakeNationality }),
    ...itemFieldsOf(data),
    ...noteFieldsOf(data),
    ...followUpFieldsOf(data),
    ...(typeof data?.['patientCancelledAt'] === 'string' &&
    isUtcIsoTimestamp(data['patientCancelledAt'])
      ? { patientCancelledAt: data['patientCancelledAt'] }
      : {}),
    ...(typeof data?.['patientRescheduledAt'] === 'string' &&
    isUtcIsoTimestamp(data['patientRescheduledAt'])
      ? { patientRescheduledAt: data['patientRescheduledAt'] }
      : {}),
    ...(contact === undefined ? {} : { contact }),
    // Only the server writes this channel, and only for a patient's own create.
    ...((data?.['privacyNotice'] as { channel?: unknown } | null | undefined)
      ?.channel === 'online'
      ? { bookedOnline: true as const }
      : {}),
    ...(data?.['nhiCardMissing'] === true
      ? { nhiCardMissing: true as const }
      : {}),
    ...(data?.['identityReviewRequired'] === true
      ? { identityReviewRequired: true as const }
      : {}),
    ...(typeof data?.['patientNote'] === 'string' &&
    data['patientNote'] !== '' &&
    data['patientNote'].length <= 120
      ? { patientNote: data['patientNote'] }
      : {})
  };
}

export class FirestorePatientDirectory implements PatientDirectoryPort {
  public constructor(
    private readonly db: Firestore,
    private readonly logger: StructuredLogger = NOOP_STRUCTURED_LOGGER
  ) {}

  public async resolveFromIntake(
    intake: PatientIntake,
    nowUtc: string,
    allocateId: () => string
  ): Promise<string> {
    return this.db.runTransaction(async (transaction) => {
      const plan = await this.planIntakeWithin(
        transaction,
        intake,
        nowUtc,
        allocateId
      );
      plan.apply();
      return plan.patientId;
    });
  }

  public async prepareIntake(
    intake: PatientIntake,
    nowUtc: string,
    allocateId: () => string
  ): Promise<PreparedPatientIntake> {
    return this.db.runTransaction(async (transaction) => {
      const plan = await this.planIntakeWithin(
        transaction,
        intake,
        nowUtc,
        allocateId
      );
      return { patientId: plan.patientId, intake };
    });
  }

  public async planIntakeWithin(
    transaction: Transaction,
    intake: PatientIntake,
    nowUtc: string,
    allocateId: () => string
  ): Promise<PatientIntakePlan> {
    const identity = normalisePatientIdentity(intake);
    const lookupRefs = opaqueLookupIdentities(
      identity.phone,
      identity.birthDate
    ).map((key) =>
      this.db.collection(PATIENT_COLLECTIONS.lookupIndex).doc(key)
    );
    const lookupRef = lookupRefs[0]!;
    // The index read and write share one transaction, so two concurrent
    // creates for the same key retry and the second sees the first's patient.
    // Every form of the number is read each time, found or not, so how long it
    // takes says nothing about who is registered.
    const indexes = await Promise.all(
      lookupRefs.map((ref) => transaction.get(ref))
    );
    const index = indexes[0]!;
    const typedIds = [...new Set(readLookupPatientIds(index.data()))];
    const ids = [
      ...new Set(indexes.flatMap((item) => readLookupPatientIds(item.data())))
    ];
    const snapshots =
      ids.length === 0
        ? []
        : await transaction.getAll(
            ...ids.map((id) =>
              this.db.collection(PATIENT_COLLECTIONS.patients).doc(id)
            )
          );
    // Every read is checked before any write is planned.
    const records = snapshots.map((snapshot) =>
      readPatientRecord(snapshot.data())
    );
    const activeIds = ids.filter(
      (_, i) => snapshots[i]?.exists === true && !isArchivedPatient(records[i])
    );
    // Somebody may already be registered once under each form. The record of
    // the number as typed keeps answering, as it did before both were read.
    const answering = activeIds.some((id) => typedIds.includes(id))
      ? typedIds
      : ids;
    // Archive candidates stay private. A new intake may raise staff attention,
    // but must not revive an archive or disclose its identity/history.
    const pendingArchivedPatientIds = snapshots
      .filter(
        (snapshot, i) =>
          snapshot.exists &&
          isArchivedPatient(records[i]) &&
          answering.includes(ids[i] ?? '')
      )
      .map((snapshot) => snapshot.id);
    const pendingReview =
      pendingArchivedPatientIds.length > 0
        ? { identityReviewRequired: true as const }
        : {};
    const candidates: PatientCandidate[] = activeIds
      .filter((id) => answering.includes(id))
      .map((id) => ({
        patientId: id,
        name: stringField(records[ids.indexOf(id)], 'name') ?? ''
      }));
    const decision = resolveIntakeCandidate(candidates, identity.name);
    const contact = patientContactOf(identity);
    if (decision.kind === 'reuse') {
      // Only this freshly matched active record is updated. Archived records
      // are never revived or copied; old and newly found private refs remain
      // pending until an explicit identity-confirmation operation.
      const reusedAt = ids.indexOf(decision.patientId);
      const reused = snapshots[reusedAt];
      const reusedData = records[reusedAt];
      // Staff already said these are another person: not raised again.
      const rejected = stringArrayField(
        reusedData,
        'rejectedArchivedPatientIds'
      );
      const pendingIds = [
        ...new Set([
          ...stringArrayField(reusedData, 'pendingArchivedPatientIds'),
          ...pendingArchivedPatientIds.filter((id) => !rejected.includes(id))
        ])
      ].filter((id) => id !== decision.patientId);
      const needsReview =
        reusedData?.['identityReviewRequired'] === true ||
        pendingIds.length > 0;
      const review = needsReview
        ? { identityReviewRequired: true as const }
        : {};
      const missingContact =
        stringField(reusedData, 'phoneDigits') === undefined;
      return {
        patientId: decision.patientId,
        ...review,
        apply: () => {
          if (reused?.exists === true && (missingContact || needsReview)) {
            transaction.update(reused.ref, {
              ...(missingContact ? contact : {}),
              ...review,
              ...(pendingIds.length > 0
                ? { pendingArchivedPatientIds: pendingIds }
                : {}),
              updatedAt: nowUtc
            });
          }
        }
      };
    }
    if (decision.kind === 'ambiguous') throw ambiguousIdentity();
    const patientId = allocateId();
    return {
      patientId,
      ...pendingReview,
      apply: () => {
        transaction.set(lookupRef, {
          ...(index.data() ?? {}),
          patientIds: [...typedIds, patientId],
          createdAt: stringField(index.data(), 'createdAt') ?? nowUtc,
          updatedAt: nowUtc
        });
        transaction.create(
          this.db.collection(PATIENT_COLLECTIONS.patients).doc(patientId),
          {
            patientId,
            name: identity.name,
            ...contact,
            ...pendingReview,
            ...(pendingArchivedPatientIds.length > 0
              ? { pendingArchivedPatientIds }
              : {}),
            createdAt: nowUtc,
            updatedAt: nowUtc
          }
        );
      }
    };
  }

  public async lookupReturn(
    phone: string,
    birthDate: string,
    nowUtc: string,
    allocateId: () => string
  ): Promise<ReturnLookupResult | undefined> {
    const digits = patientPhoneDigits(phone);
    if (digits.length < 8 || digits.length > 20) return undefined;
    if (!isMonthDay(birthDate)) return undefined;
    assertUtcTimestamp(nowUtc, 'nowUtc');
    const lookups = await Promise.all(
      opaqueLookupIdentities(digits, birthDate).map((key) =>
        this.db.collection(PATIENT_COLLECTIONS.lookupIndex).doc(key).get()
      )
    );
    const typedIds = readLookupPatientIds(lookups[0]?.data());
    const candidateIds = [
      ...new Set(lookups.flatMap((item) => readLookupPatientIds(item.data())))
    ];
    const candidates =
      candidateIds.length === 0
        ? []
        : await Promise.all(
            candidateIds.map((id) =>
              this.db.collection(PATIENT_COLLECTIONS.patients).doc(id).get()
            )
          );
    const records = candidates.map((candidate) =>
      readPatientRecord(candidate.data())
    );
    const active = candidateIds.filter((_, index) => {
      const candidate = candidates[index];
      return candidate?.exists === true && !isArchivedPatient(records[index]);
    });
    // The number as typed answers first; the other ways of writing it only
    // when nobody under that one has a return visit.
    const typed = active.filter((id) => typedIds.includes(id));
    const others = active.filter((id) => !typedIds.includes(id));
    let patientId = resolveReturnCandidate(typed);
    let followUp =
      patientId === undefined
        ? undefined
        : await this.effectiveFollowUp(patientId);
    if (typed.length < 2 && !hasReturnVisit(followUp?.state)) {
      patientId = resolveReturnCandidate(others);
      followUp =
        patientId === undefined
          ? undefined
          : await this.effectiveFollowUp(patientId);
    }
    if (patientId === undefined || followUp?.state === undefined)
      return undefined;
    const { state, activeAppointment, source } = followUp;
    const patientIndex = candidateIds.indexOf(patientId);
    const rawName = stringField(records[patientIndex], 'name');
    const maskedName =
      rawName === undefined ? undefined : maskPatientName(rawName);
    const dueAt = stringField(source, 'followUpDueAt');
    let existing:
      | Pick<ReturnLookupResult, 'appointmentId' | 'startsAt' | 'endsAt'>
      | undefined;
    const activeId = state.activeFollowUpAppointmentId;
    if (activeId !== undefined) {
      const startsAt = stringField(activeAppointment, 'startsAt');
      if (startsAt === undefined) return undefined;
      assertUtcTimestamp(startsAt, 'appointment.startsAt');
      existing = {
        appointmentId: activeId,
        startsAt,
        endsAt: new Date(
          Date.parse(startsAt) + SLOT_DURATION_MINUTES * 60_000
        ).toISOString()
      };
    } else if (!state.required) {
      return undefined;
    }
    const expiresAt = new Date(
      Date.parse(nowUtc) + RETURN_SESSION_MS
    ).toISOString();
    const sessionId = `rs_${allocateId()}`;
    await this.db
      .collection(PATIENT_COLLECTIONS.returnSessions)
      .doc(sessionId)
      .create({
        patientId,
        createdAt: nowUtc,
        expiresAt,
        purgeAt: returnSessionPurgeAt(expiresAt)
      });
    if (existing !== undefined)
      return {
        sessionId,
        expiresAt,
        outcome: 'existing',
        ...existing,
        ...(maskedName === undefined ? {} : { maskedName }),
        patientId
      };
    return {
      sessionId,
      expiresAt,
      outcome: 'schedule',
      ...(maskedName === undefined ? {} : { maskedName }),
      ...(state.required && dueAt !== undefined && isUtcIsoTimestamp(dueAt)
        ? { followUpDueAt: dueAt }
        : {}),
      patientId
    };
  }

  public async readReturnSession(
    sessionId: string,
    nowUtc: string
  ): Promise<string | undefined> {
    assertUtcTimestamp(nowUtc, 'nowUtc');
    // Defence in depth (NEW-05): the authenticator already bounds the header;
    // never let other text become a document path.
    if (!OPAQUE_RETURN_ID.test(sessionId)) return undefined;
    const snapshot = await this.db
      .collection(PATIENT_COLLECTIONS.returnSessions)
      .doc(sessionId)
      .get();
    if (!snapshot.exists) return undefined;
    // An unreadable session is no session: refuse it without a lookup.
    const session = ReturnSessionRecordSchema.safeParse(snapshot.data());
    if (!session.success) return undefined;
    if (!isUnexpiredReturnSession(session.data.expiresAt, nowUtc)) {
      return undefined;
    }
    const patientId = session.data.patientId;
    const patient = await this.db
      .collection(PATIENT_COLLECTIONS.patients)
      .doc(patientId)
      .get();
    return patient.exists &&
      !isArchivedPatient(readPatientRecord(patient.data()))
      ? patientId
      : undefined;
  }

  public async readFollowUpState(
    patientId: string
  ): Promise<PatientFollowUpState | undefined> {
    return (await this.effectiveFollowUp(patientId)).state;
  }

  private async effectiveFollowUp(patientId: string): Promise<{
    state: PatientFollowUpState | undefined;
    activeAppointment: Record<string, unknown> | undefined;
    source: Record<string, unknown> | undefined;
  }> {
    const { effective, activeAppointment, source } =
      await this.readFollowUpRound(patientId);
    return {
      state:
        effective.kind === 'resolved' &&
        followUpSourceOwnerCompatible(source, patientId)
          ? effective.state
          : undefined,
      activeAppointment,
      source
    };
  }

  /** The stored round with the two visits it names, before any owner check. */
  private async readFollowUpRound(patientId: string): Promise<{
    effective: EffectiveFollowUpState;
    activeAppointment: Record<string, unknown> | undefined;
    source: Record<string, unknown> | undefined;
  }> {
    const snapshot = await this.db
      .collection(PATIENT_COLLECTIONS.followUpState)
      .doc(patientId)
      .get();
    const stored = snapshot.data();
    const activeId = followUpActivePointerId(stored);
    const activeAppointment =
      activeId === undefined
        ? undefined
        : (await this.db.collection('appointments').doc(activeId).get()).data();
    const effective = resolveEffectiveFollowUpState(
      stored,
      patientId,
      activeAppointment
    );
    // The resolver validates the source identifier before it becomes a path.
    const sourceId =
      effective.kind === 'resolved'
        ? effective.state.sourceAppointmentId
        : undefined;
    const source =
      sourceId === undefined
        ? undefined
        : sourceId === activeId
          ? activeAppointment
          : (
              await this.db.collection('appointments').doc(sourceId).get()
            ).data();
    return { effective, activeAppointment, source };
  }

  /**
   * With a window the query carries `startsAt >= from` and `startsAt <= to`
   * on the field it already orders by, so the existing (patientId, startsAt)
   * composite index serves it and no index is added. The trailing
   * `__name__` order is the tail every Firestore index already has.
   */
  public async listByPatient(
    patientId: string,
    limit: number,
    window?: AppointmentListWindow,
    after?: AppointmentListPosition
  ): Promise<AppointmentListResult> {
    return this.listActiveAppointments(
      withinWindow(
        this.db.collection('appointments').where('patientId', '==', patientId),
        window
      )
        .orderBy('startsAt', 'asc')
        .orderBy('__name__', 'asc'),
      limit,
      after
    );
  }

  /**
   * With a window the query carries `startsAt >= from` and `startsAt <= to`
   * on the one field it orders by, which the automatic single-field index
   * serves, so no index is added. Without one the oldest rows come first,
   * however old.
   */
  public async readContacts(
    patientIds: readonly string[]
  ): Promise<ReadonlyMap<string, StaffPatientDisplay>> {
    const ids = [...new Set(patientIds.filter((id) => id !== ''))];
    const out = new Map<string, StaffPatientDisplay>();
    if (ids.length === 0) return out;
    const snaps = await this.db.getAll(
      ...ids.map((id) =>
        this.db.collection(PATIENT_COLLECTIONS.patients).doc(id)
      )
    );
    for (const snap of snaps) {
      // Out of the contract's bounds is unreadable: the booking stays listed.
      const name = stringField(snap.data(), 'name', 30);
      const phone = stringField(snap.data(), 'phoneDigits', 20);
      const flagged = patientFlaggedAtOf(snap.data()) !== undefined;
      const flagReason = patientFlagReasonOf(snap.data());
      if (name !== undefined || phone !== undefined || flagged)
        out.set(snap.id, {
          ...(name === undefined ? {} : { name }),
          ...(phone === undefined ? {} : { phone }),
          ...(flagged ? { flagged: true as const } : {}),
          ...(flagReason === undefined ? {} : { flagReason })
        });
    }
    return out;
  }

  public async listClinic(
    limit: number,
    window?: AppointmentListWindow,
    after?: AppointmentListPosition
  ): Promise<AppointmentListResult> {
    return this.listActiveAppointments(
      withinWindow(this.db.collection('appointments'), window)
        .orderBy('startsAt', 'asc')
        .orderBy('__name__', 'asc'),
      limit,
      after
    );
  }

  /**
   * No index is added. `overdue` is the query the contact list already runs,
   * on the existing (status, startsAt) composite. "Has no instruction yet" is
   * a missing field, which Firestore cannot query, and whether a wanted return
   * visit is booked lives with the patient, so `undecided` walks back
   * from `before` on the automatic single-field `startsAt` index and drops the
   * other rows here, within the same scan bound as the other lists.
   */
  public async listBacklog(
    backlog: AppointmentBacklog,
    before: string,
    limit: number,
    after?: AppointmentListPosition
  ): Promise<AppointmentListResult> {
    const appointments = this.db.collection('appointments');
    if (backlog === 'overdue')
      return this.listActiveAppointments(
        appointments
          .where('status', 'in', [...OPEN_STATUSES])
          .where('startsAt', '<', before)
          .orderBy('startsAt', 'asc')
          .orderBy('__name__', 'asc'),
        limit,
        after
      );
    return this.listActiveAppointments(
      appointments
        .where('startsAt', '<', before)
        .orderBy('startsAt', 'desc')
        .orderBy('__name__', 'desc'),
      limit,
      after,
      {
        batch: FILTERED_SCAN_BATCH,
        keep: async (records) => {
          const waiting = await this.followUpSources(
            records.flatMap((record) =>
              isUnfinishedVisit(record) && record.followUp !== undefined
                ? [record.patientId]
                : []
            )
          );
          const unfinished = records.filter(
            (record) =>
              isUnfinishedVisit(record) &&
              (record.followUp === undefined ||
                waiting.has(record.appointmentId))
          );
          const rounds = new Map(
            await Promise.all(
              [...new Set(unfinished.map((record) => record.patientId))]
                .filter((patientId) => OPAQUE_RETURN_ID.test(patientId))
                .map(
                  async (patientId) =>
                    [
                      patientId,
                      await this.readFollowUpRound(patientId)
                    ] as const
                )
            )
          );
          return unfinished.filter((record) =>
            stillNeedsStaff(record, rounds.get(record.patientId))
          );
        }
      }
    );
  }

  /**
   * The visits these patients' rounds name while a return visit is wanted. One
   * read per patient drops the many old visits that were settled long ago
   * before the full round is read for the few that are left.
   */
  private async followUpSources(
    patientIds: readonly string[]
  ): Promise<ReadonlySet<string>> {
    const ids = [...new Set(patientIds)].filter((id) =>
      OPAQUE_RETURN_ID.test(id)
    );
    if (ids.length === 0) return new Set();
    const states = await this.db.getAll(
      ...ids.map((id) =>
        this.db.collection(PATIENT_COLLECTIONS.followUpState).doc(id)
      )
    );
    return new Set(
      states.flatMap((state) => {
        const source = stringField(state.data(), 'sourceAppointmentId');
        return source !== undefined && state.data()?.['required'] === true
          ? [source]
          : [];
      })
    );
  }

  /**
   * Archived rows must not consume the page. The query is paged with a cursor
   * (same ordering, so no new index) and archived rows are skipped until
   * `limit` active rows are collected, the rows run out, or the scan bound is
   * reached. Past the bound the call returns the active rows it found plus
   * `resumeAfter`, the last row scanned, so the caller can continue after a
   * long run of archived rows; archived rows are never returned either way.
   */
  private async listActiveAppointments(
    ordered: Query,
    limit: number,
    after?: AppointmentListPosition,
    /** Drops further rows after each read; `batch` is how many to read. */
    filter?: {
      readonly batch: number;
      readonly keep: (
        records: AppointmentRecord[]
      ) => Promise<AppointmentRecord[]>;
    }
  ): Promise<AppointmentListResult> {
    const batch = filter?.batch ?? limit;
    const records: AppointmentRecord[] = [];
    let scanned = 0;
    let cursor: QueryDocumentSnapshot | undefined;
    let resumeAfter: AppointmentListPosition | undefined;
    const unreadable: string[] = [];
    const unreadableAfter: number[] = [];
    let ranOut = false;
    // The order is (`startsAt`, document ID), so a position is the pair.
    const first =
      after === undefined
        ? ordered
        : ordered.startAfter(after.startsAt, after.appointmentId);
    while (records.length < limit && scanned < LIST_SCAN_LIMIT) {
      const page = await (
        cursor === undefined ? first : ordered.startAfter(cursor)
      )
        .limit(batch)
        .get();
      let before = records.length;
      const active = page.docs.flatMap((doc) => {
        const data = doc.data() as Record<string, unknown>;
        if (data['patientArchived'] === true) return [];
        const record = toListRecord(doc.id, data);
        const listable = isListable(record);
        // A lost return date keeps the booking listed, but somebody has to know.
        if (
          !listable ||
          (typeof data['followUpDueAt'] === 'string' &&
            !isUtcIsoTimestamp(data['followUpDueAt']))
        )
          unreadable.push(doc.id);
        if (listable) before += 1;
        else unreadableAfter.push(before);
        return listable ? [record] : [];
      });
      for (const doc of page.docs) {
        const startsAt = stringField(doc.data(), 'startsAt');
        if (startsAt !== undefined && isUtcIsoTimestamp(startsAt))
          resumeAfter = { startsAt, appointmentId: doc.id };
      }
      records.push(
        ...(filter === undefined ? active : await filter.keep(active)).slice(
          0,
          limit - records.length
        )
      );
      scanned += page.size;
      if (page.size < batch) {
        ranOut = true;
        break;
      }
      cursor = page.docs[page.docs.length - 1];
    }
    if (unreadable[0] !== undefined)
      emitUnreadableRow(
        this.logger,
        'appointment_list_read',
        unreadable[0],
        unreadable.length
      );
    return {
      records,
      ...(!ranOut && records.length < limit && resumeAfter !== undefined
        ? { resumeAfter }
        : {}),
      // A filter drops rows afterwards, so the positions mean nothing there.
      ...(filter === undefined && unreadableAfter.length > 0
        ? { unreadableAfter }
        : {})
    };
  }
}

/**
 * Process-local directory for unit tests. It is not a security boundary.
 */
export class InMemoryPatientDirectory implements PatientDirectoryPort {
  public readonly lookup = new Map<string, string[]>();
  public readonly patients = new Map<
    string,
    {
      name: string;
      phoneDigits?: string;
      birthMonthDay?: string;
      archivedAt?: string;
      patientFlaggedAt?: string;
      patientFlagReason?: string;
    }
  >();
  public readonly sessions = new Map<
    string,
    { patientId: string; expiresAt: string }
  >();
  public readonly followUp = new Map<string, PatientFollowUpState>();
  public appointments: AppointmentRecord[] = [];
  public createdPatientCount = 0;

  public async prepareIntake(
    intake: PatientIntake,
    _nowUtc: string,
    allocateId: () => string
  ): Promise<PreparedPatientIntake> {
    const identity = normalisePatientIdentity(intake);
    const candidates = (
      this.lookup.get(
        opaqueLookupIdentity(identity.phone, identity.birthDate)
      ) ?? []
    )
      .filter(
        (id) =>
          this.patients.get(id)?.archivedAt === undefined &&
          this.patients.has(id)
      )
      .map((id) => ({
        patientId: id,
        name: this.patients.get(id)?.name ?? ''
      }));
    const decision = resolveIntakeCandidate(candidates, identity.name);
    if (decision.kind === 'ambiguous')
      return Promise.reject(ambiguousIdentity());
    return Promise.resolve({
      patientId: decision.kind === 'reuse' ? decision.patientId : allocateId(),
      intake
    });
  }

  public async resolveFromIntake(
    intake: PatientIntake,
    nowUtc: string,
    allocateId: () => string
  ): Promise<string> {
    await Promise.resolve();
    const identity = normalisePatientIdentity(intake);
    const lookupKey = opaqueLookupIdentity(identity.phone, identity.birthDate);
    const ids = this.lookup.get(lookupKey) ?? [];
    const candidates = ids.flatMap((patientId) => {
      const patient = this.patients.get(patientId);
      return patient === undefined || patient.archivedAt !== undefined
        ? []
        : [{ patientId, name: patient.name }];
    });
    const decision = resolveIntakeCandidate(candidates, identity.name);
    const contact = patientContactOf(identity);
    if (decision.kind === 'reuse') {
      const reused = this.patients.get(decision.patientId);
      if (reused !== undefined && reused.phoneDigits === undefined)
        this.patients.set(decision.patientId, { ...reused, ...contact });
      return decision.patientId;
    }
    if (decision.kind === 'ambiguous') throw ambiguousIdentity();
    const patientId = allocateId();
    this.lookup.set(lookupKey, [...new Set([...ids, patientId])]);
    this.patients.set(patientId, { name: identity.name, ...contact });
    this.createdPatientCount += 1;
    return patientId;
  }

  public async lookupReturn(
    phone: string,
    birthDate: string,
    nowUtc: string,
    allocateId: () => string
  ): Promise<ReturnLookupResult | undefined> {
    await Promise.resolve();
    const digits = patientPhoneDigits(phone);
    if (digits.length < 8 || digits.length > 20) return undefined;
    if (!isMonthDay(birthDate)) return undefined;
    assertUtcTimestamp(nowUtc, 'nowUtc');
    const patientId = resolveReturnCandidate(
      (this.lookup.get(opaqueLookupIdentity(digits, birthDate)) ?? []).filter(
        (id) =>
          this.patients.has(id) &&
          this.patients.get(id)?.archivedAt === undefined
      )
    );
    if (patientId === undefined) return undefined;
    const { state, activeAppointment, source } =
      this.effectiveFollowUp(patientId);
    if (state === undefined) return undefined;
    const rawName = this.patients.get(patientId)?.name;
    const maskedName =
      rawName === undefined ? undefined : maskPatientName(rawName);
    const dueAt = source?.followUp?.dueAt ?? undefined;
    let existing:
      | Pick<ReturnLookupResult, 'appointmentId' | 'startsAt' | 'endsAt'>
      | undefined;
    const activeId = state.activeFollowUpAppointmentId;
    if (activeId !== undefined) {
      const startsAt = activeAppointment?.startsAt;
      if (startsAt === undefined) return undefined;
      assertUtcTimestamp(startsAt, 'appointment.startsAt');
      existing = {
        appointmentId: activeId,
        startsAt,
        endsAt: new Date(
          Date.parse(startsAt) + SLOT_DURATION_MINUTES * 60_000
        ).toISOString()
      };
    } else if (!state.required) {
      return undefined;
    }
    const expiresAt = new Date(
      Date.parse(nowUtc) + RETURN_SESSION_MS
    ).toISOString();
    const sessionId = `rs_${allocateId()}`;
    this.sessions.set(sessionId, { patientId, expiresAt });
    if (existing !== undefined)
      return {
        sessionId,
        expiresAt,
        outcome: 'existing',
        ...existing,
        ...(maskedName === undefined ? {} : { maskedName }),
        patientId
      };
    return {
      sessionId,
      expiresAt,
      outcome: 'schedule',
      ...(maskedName === undefined ? {} : { maskedName }),
      ...(state.required && dueAt !== undefined && isUtcIsoTimestamp(dueAt)
        ? { followUpDueAt: dueAt }
        : {}),
      patientId
    };
  }

  public async readReturnSession(
    sessionId: string,
    nowUtc: string
  ): Promise<string | undefined> {
    assertUtcTimestamp(nowUtc, 'nowUtc');
    await Promise.resolve();
    if (!OPAQUE_RETURN_ID.test(sessionId)) return undefined;
    const session = this.sessions.get(sessionId);
    if (
      session === undefined ||
      !isUnexpiredReturnSession(session.expiresAt, nowUtc) ||
      typeof session.patientId !== 'string' ||
      !OPAQUE_RETURN_ID.test(session.patientId)
    )
      return undefined;
    return this.patients.has(session.patientId) &&
      this.patients.get(session.patientId)?.archivedAt === undefined
      ? session.patientId
      : undefined;
  }

  public async readFollowUpState(
    patientId: string
  ): Promise<PatientFollowUpState | undefined> {
    await Promise.resolve();
    return this.effectiveFollowUp(patientId).state;
  }

  private effectiveFollowUp(patientId: string): {
    state: PatientFollowUpState | undefined;
    activeAppointment: AppointmentRecord | undefined;
    source: AppointmentRecord | undefined;
  } {
    const { effective, activeAppointment, source } =
      this.followUpRound(patientId);
    return {
      state:
        effective.kind === 'resolved' &&
        followUpSourceOwnerCompatible(source, patientId)
          ? effective.state
          : undefined,
      activeAppointment,
      source
    };
  }

  private followUpRound(patientId: string): {
    effective: EffectiveFollowUpState;
    activeAppointment: AppointmentRecord | undefined;
    source: AppointmentRecord | undefined;
  } {
    const stored = this.followUp.get(patientId);
    const activeId = followUpActivePointerId(stored);
    const activeAppointment =
      activeId === undefined
        ? undefined
        : this.appointments.find((item) => item.appointmentId === activeId);
    const effective = resolveEffectiveFollowUpState(
      stored,
      patientId,
      activeAppointment
    );
    const sourceId =
      effective.kind === 'resolved'
        ? effective.state.sourceAppointmentId
        : undefined;
    const source =
      sourceId === undefined
        ? undefined
        : sourceId === activeId
          ? activeAppointment
          : this.appointments.find((item) => item.appointmentId === sourceId);
    return { effective, activeAppointment, source };
  }

  public async listByPatient(
    patientId: string,
    limit: number,
    window?: AppointmentListWindow,
    after?: AppointmentListPosition
  ): Promise<AppointmentListResult> {
    await Promise.resolve();
    const records = this.appointments
      .filter(
        (item) =>
          item.patientId === patientId &&
          isInsideWindow(item.startsAt, window) &&
          isAfterPosition(item, after)
      )
      .sort(compareListOrder)
      .slice(0, limit);
    return { records };
  }

  public readContacts(
    patientIds: readonly string[]
  ): Promise<ReadonlyMap<string, StaffPatientDisplay>> {
    const out = new Map<string, StaffPatientDisplay>();
    for (const id of patientIds) {
      const patient = this.patients.get(id);
      if (patient === undefined) continue;
      out.set(id, {
        name: patient.name,
        ...(patient.phoneDigits === undefined
          ? {}
          : { phone: patient.phoneDigits }),
        ...(patient.patientFlaggedAt === undefined
          ? {}
          : { flagged: true as const }),
        ...(patient.patientFlaggedAt === undefined ||
        patient.patientFlagReason === undefined
          ? {}
          : { flagReason: patient.patientFlagReason })
      });
    }
    return Promise.resolve(out);
  }

  public async listClinic(
    limit: number,
    window?: AppointmentListWindow,
    after?: AppointmentListPosition
  ): Promise<AppointmentListResult> {
    await Promise.resolve();
    const records = this.appointments
      .filter(
        (item) =>
          isInsideWindow(item.startsAt, window) && isAfterPosition(item, after)
      )
      .sort(compareListOrder)
      .slice(0, limit);
    return { records };
  }

  public async listBacklog(
    backlog: AppointmentBacklog,
    before: string,
    limit: number,
    after?: AppointmentListPosition
  ): Promise<AppointmentListResult> {
    await Promise.resolve();
    const overdue = backlog === 'overdue';
    const direction = overdue ? 1 : -1;
    const records = this.appointments
      .filter(
        (item) =>
          item.startsAt !== undefined &&
          item.startsAt < before &&
          (after === undefined ||
            compareListOrder(item, after) * direction > 0) &&
          (overdue
            ? OPEN_STATUSES.some((open) => open === item.status)
            : isUnfinishedVisit(item) &&
              stillNeedsStaff(item, this.followUpRound(item.patientId)))
      )
      .sort((left, right) => compareListOrder(left, right) * direction)
      .slice(0, limit);
    return { records };
  }
}
