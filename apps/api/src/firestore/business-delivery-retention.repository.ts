import { createHash, randomUUID } from 'node:crypto';

import {
  ACTIVE_BOOKING_LIMIT,
  APPOINTMENT_STATUS_LABELS,
  assertUtcTimestamp,
  DomainError,
  followUpActivePointerId,
  isUtcIsoTimestamp,
  OPEN_STATUSES,
  parsePatientBookingGuard,
  planExpiredPatientArchive,
  planRetentionCalendarProjections,
  planRetentionOperation,
  RETENTION_EXPIRY_REASON_CODE,
  resolveEffectiveFollowUpState,
  RETENTION_EXPIRY_SYSTEM_ACTOR_REF,
  type PlannedRetentionCalendarJob,
  type ApprovedBusinessDeliveryPolicy,
  type RetentionOperation
} from '@beauessence/domain';
import {
  BusinessRetentionLogRecordSchema,
  FollowUpDecisionSchema,
  OpaqueIdentifierSchema
} from '@beauessence/contracts';
import type {
  ApiErrorReason,
  PatientArchivedResponse,
  PatientIdentityCandidatesResponse,
  PatientIdentityConfirmedResponse,
  PatientIdentityReviewsResponse,
  PatientSearchResponse,
  PatientLegalHoldResponse,
  PatientPermanentlyDeletedResponse,
  PatientRestoredResponse,
  PendingPatientDeletionResponse,
  RetentionReasonCode
} from '@beauessence/contracts';
import { NotFoundException } from '@nestjs/common';
import {
  FieldValue,
  type DocumentReference,
  type DocumentSnapshot,
  type Firestore,
  type Query,
  type QuerySnapshot,
  type Transaction
} from 'firebase-admin/firestore';

import { ConflictError } from '../platform/errors/api-error.js';
import { releaseSlot } from './booking/booking-writes.js';
import { COLLECTIONS } from './booking/collections.js';
import { assertUnchangedSince } from './changed-since-deletion.js';
import { planPhoneReleaseWithin } from './phone-booking-guards.js';
import { parseStoredRecord } from './stored-record.js';
import {
  isSamePhoneNumber,
  opaqueLookupIdentities,
  phoneNumberForms
} from '@beauessence/domain/patient-lookup-identity.node';
import {
  PATIENT_COLLECTIONS,
  patientFlaggedAtOf,
  patientFlagReasonOf,
  stringArrayField
} from '../patients/patient-directory.js';

/** Rows per page of the pending-deletion list: the default and the most. */
export const PENDING_DELETION_PAGE_SIZE = 100;

/** Where a page stopped: the last position scanned, by (restorableUntil, ID). */
export interface PendingDeletionPosition {
  readonly restorableUntil: string;
  readonly patientId: string;
}

export interface PendingDeletionPage extends PendingPatientDeletionResponse {
  /** Present only when more records follow this page. */
  readonly next?: PendingDeletionPosition;
}

/** Most rows one patient search, or the identity review list, returns. */
export const MAX_PATIENT_SEARCH = 20;
const IDENTITY_REVIEW_READ_SIZE = 100;
/** Most records whose bookings one opening of that list looks up. */
export const MAX_IDENTITY_REVIEW_CHECKS = 200;
/** Most pages it reads of each ordering, archived records included. */
const MAX_IDENTITY_REVIEW_PAGES = 10;
/** A literal here, so the index matrix check can read the composite queries. */
const PATIENTS: typeof PATIENT_COLLECTIONS.patients = 'patients';

/** Name, last 3 phone digits and birth month-day, for a manager to tell people apart. */
function displayLabel(data: Record<string, unknown> | undefined): string {
  const phone = stringField(data, 'phoneDigits') ?? '';
  const birth = stringField(data, 'birthMonthDay') ?? '';
  return [
    stringField(data, 'name') ?? '',
    phone === '' ? '' : `電話末 3 碼 ${phone.slice(-3)}`,
    birth === '' ? '' : `生日 ${birth.slice(2)}`
  ]
    .filter((part) => part !== '')
    .join('　');
}

/**
 * The prefixes to look a patient up by. Records keep what was typed, so a
 * Taiwan mobile is looked for with 09 and with the country code, a Latin name
 * in the usual cases, and a Chinese name also without the spaces in it.
 */
export function searchTerms(query: string): {
  readonly phoneLike: boolean;
  readonly terms: readonly string[];
} {
  const digits = query.replace(/\D/g, '');
  if (/^[0-9+\-() ]+$/.test(query) && digits.length >= 3) {
    const partial = /^(?:0|886)(9\d*)$/.exec(digits)?.[1];
    return {
      phoneLike: true,
      terms: [
        ...new Set([
          digits,
          ...phoneNumberForms(digits),
          ...(partial === undefined ? [] : [`0${partial}`, `886${partial}`])
        ])
      ]
    };
  }
  return {
    phoneLike: false,
    terms: [
      ...new Set([
        query,
        ...(/[a-z]/i.test(query)
          ? [
              query.toUpperCase(),
              query.toLowerCase(),
              query
                .toLowerCase()
                .replace(/(?<![a-z])[a-z]/g, (letter) => letter.toUpperCase())
            ]
          : []),
        ...(/\p{Script=Han}\s+\p{Script=Han}/u.test(query)
          ? [query.replace(/\s+/g, '')]
          : [])
      ])
    ]
  };
}

/** UTC timestamp to Taipei `YYYY-MM-DD HH:mm`. */
function taipeiMinute(utc: string): string {
  const at = Date.parse(utc);
  return Number.isNaN(at)
    ? ''
    : new Date(at + 8 * 3_600_000).toISOString().slice(0, 16).replace('T', ' ');
}

export const RETENTION_COLLECTIONS = {
  log: 'bd_retention_log'
} as const;

import {
  stepUpRecordFields,
  type PassedSensitiveCheck
} from '../auth/step-up/sensitive-operation-gate.js';
import {
  isAnyRecordHeld,
  readJoinedPatientRecords
} from './joined-patient-records.js';
import { planReviewCardCleanupWithin } from './review-card-details.js';
import { assertWriteLimit } from './transaction-write-limit.js';
const OPAQUE_REQUEST_PREFIX = 'retention_';
/** Lists on a patient record that hold other patient ids. */
const PATIENT_REFERENCE_LISTS = [
  'pendingArchivedPatientIds',
  'rejectedArchivedPatientIds'
] as const;

interface RetentionCommand {
  readonly idempotencyKey: string;
  readonly patientId: string;
  readonly actorRef: string;
  readonly now: string;
  readonly scope: 'internal_synthetic' | 'production';
  readonly policy: ApprovedBusinessDeliveryPolicy;
}

/** The operations that ask who is there again: archive, delete, legal hold. */
interface SensitiveRetentionCommand extends RetentionCommand {
  /** Confirmed again as the first read of the transaction. */
  readonly check: PassedSensitiveCheck;
}

export type ArchivePatientCommand = SensitiveRetentionCommand;
/** Internal synthetic capability only; callers cannot choose the audit actor. */
export type ArchiveExpiredPatientCommand = Omit<
  RetentionCommand,
  'actorRef' | 'scope'
> & {
  readonly scope: 'internal_synthetic';
};
export type RestorePatientCommand = RetentionCommand;
/**
 * `patientId` is the archived candidate to restore; `provisionalPatientId` is
 * the flagged active record whose bookings move to it. Human actors only.
 */
export interface ConfirmArchivedIdentityCommand extends RetentionCommand {
  readonly provisionalPatientId: string;
  readonly reasonCode: Exclude<RetentionReasonCode, 'retention_expired'>;
}
export interface PermanentlyDeletePatientCommand extends SensitiveRetentionCommand {
  readonly reasonCode: RetentionReasonCode;
}
export interface SetPatientLegalHoldCommand extends SensitiveRetentionCommand {
  readonly hold: boolean;
  readonly reasonCode: RetentionReasonCode;
}

interface StoredRetentionLog {
  readonly schemaVersion: 1;
  readonly action: string;
  readonly patientId: string;
  readonly actorRef: string;
  readonly at: string;
  readonly requestHash: string;
  readonly result: unknown;
  readonly reasonCode?: RetentionReasonCode;
  readonly stepUpId?: string;
  readonly factorVersion?: number;
  /** A confirmed identity took the newer name; neither name is kept here. */
  readonly nameReplaced?: true;
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function stringField(
  data: Record<string, unknown> | undefined,
  key: string
): string | undefined {
  const value = data?.[key];
  return typeof value === 'string' ? value : undefined;
}

function hasArchivedAt(data: Record<string, unknown> | undefined): boolean {
  return data?.['archivedAt'] !== undefined && data['archivedAt'] !== null;
}

function logId(action: string, idempotencyKey: string): string {
  return `${action}_${sha256(idempotencyKey).slice(0, 40)}`;
}

function requestHash(payload: readonly unknown[]): string {
  return sha256(JSON.stringify(payload));
}

function replayResult<T>(
  snapshot: DocumentSnapshot,
  expectedRequestHash: string
): { readonly found: false } | { readonly found: true; readonly result: T } {
  if (!snapshot.exists) return { found: false };
  const stored = parseStoredRecord(
    BusinessRetentionLogRecordSchema,
    snapshot.data()
  );
  if (stored.requestHash !== expectedRequestHash) throw new ConflictError();
  return { found: true, result: stored.result as T };
}

function writeLog(
  transaction: Transaction,
  reference: DocumentReference,
  input: {
    readonly action: string;
    readonly patientId: string;
    readonly actorRef: string;
    readonly at: string;
    readonly requestHash: string;
    readonly result: unknown;
    readonly reasonCode?: RetentionReasonCode;
    readonly stepUpId?: string;
    readonly factorVersion?: number;
    readonly nameReplaced?: true;
  }
): void {
  const record: StoredRetentionLog = {
    schemaVersion: 1,
    action: input.action,
    patientId: input.patientId,
    actorRef: input.actorRef,
    at: input.at,
    requestHash: input.requestHash,
    result: input.result,
    ...(input.reasonCode === undefined ? {} : { reasonCode: input.reasonCode }),
    ...(input.stepUpId === undefined
      ? {}
      : { stepUpId: input.stepUpId, factorVersion: input.factorVersion }),
    ...(input.nameReplaced === undefined ? {} : { nameReplaced: true })
  };
  transaction.create(reference, record);
}

async function calendarInputs(
  transaction: Transaction,
  db: Firestore,
  patientId: string,
  appointments: { readonly docs: readonly DocumentSnapshot[] },
  followUps: { readonly docs: readonly DocumentSnapshot[] },
  effect: { readonly removesEvents: boolean; readonly at: string }
) {
  // The follow-ups query proves the decision's stored patientId, not the
  // ownership of the appointment named by its document ID. In particular a
  // terminal visit still exists and must not be mistaken for a legacy orphan.
  // Validate every decision before retention can move/delete it or enqueue a
  // Calendar effect for its stable reminder ID. Missing historical sources
  // remain eligible for the existing cleanup; a contradictory explicit ID
  // or a live source with a different/unknown owner cannot authorize writes.
  // Restoring stops at any of these, and a refresh does not clear them.
  const refusal = () =>
    new ConflictError(
      undefined,
      effect.removesEvents ? undefined : 'PATIENT_RECORD_UNREADABLE'
    );
  const ownAppointmentIds = new Set(appointments.docs.map((row) => row.id));
  const unresolvedSources: DocumentReference[] = [];
  for (const decision of followUps.docs) {
    const explicitSource: unknown = decision.data()?.['appointmentId'];
    if (explicitSource !== undefined && explicitSource !== decision.id) {
      throw refusal();
    }
    if (!ownAppointmentIds.has(decision.id)) {
      unresolvedSources.push(
        db.collection(COLLECTIONS.appointments).doc(decision.id)
      );
    }
  }
  if (unresolvedSources.length > 0) {
    const sources = await transaction.getAll(...unresolvedSources);
    if (
      sources.some(
        (source) => source.exists && source.data()?.['patientId'] !== patientId
      )
    ) {
      throw refusal();
    }
  }

  return {
    appointments: appointments.docs.map((appointment) => ({
      id: appointment.id,
      status: stringField(appointment.data(), 'status') ?? 'unknown',
      startsAt: stringField(appointment.data(), 'startsAt'),
      calendarRescheduledFrom: (
        appointment.data() as Record<string, unknown> | undefined
      )?.['calendarRescheduledFrom']
    })),
    followUps: followUps.docs.map((followUp) => {
      const data: Record<string, unknown> = followUp.data() ?? {};
      const dueAt = data['dueAt'];
      if (
        !FollowUpDecisionSchema.safeParse(data['decision']).success ||
        (dueAt !== undefined &&
          dueAt !== null &&
          (typeof dueAt !== 'string' || !isUtcIsoTimestamp(dueAt)))
      ) {
        // An unreadable decision may have a reminder on the calendar. Removing
        // it needs only its stable id, so archive and delete never get stuck;
        // a restore would have to guess what to write back, so it stops.
        if (!effect.removesEvents) throw refusal();
        return {
          appointmentId: followUp.id,
          decision: 'required',
          dueAt: effect.at
        };
      }
      return {
        appointmentId: followUp.id,
        decision: data['decision'],
        dueAt
      };
    })
  };
}

function writeCalendarJobs(
  transaction: Transaction,
  db: Firestore,
  jobs: readonly PlannedRetentionCalendarJob[]
): void {
  for (const job of jobs) {
    transaction.set(db.collection(COLLECTIONS.outboxJobs).doc(job.id), job);
  }
}

function planRetention(input: {
  readonly operation: RetentionOperation;
  readonly command: RetentionCommand;
  readonly requestId: string;
  readonly patient: Record<string, unknown>;
  /** From the check's receipt; false for the operations that ask for none. */
  readonly reauthenticated: boolean;
  readonly dependenciesReconciled?: boolean;
}): ReturnType<typeof planRetentionOperation> {
  const archivedAt = stringField(input.patient, 'archivedAt') ?? null;
  const recoverableUntil =
    stringField(input.patient, 'restorableUntil') ?? null;
  try {
    return planRetentionOperation({
      operation: input.operation,
      resourceId: input.command.patientId,
      requestId: input.requestId,
      state: hasArchivedAt(input.patient) ? 'archived' : 'active',
      nowAt: input.command.now,
      archivedAt,
      recoverableUntil,
      legalHold: input.patient['legalHold'] === true,
      ...(input.dependenciesReconciled === undefined
        ? {}
        : { dependenciesReconciled: input.dependenciesReconciled }),
      policy: input.command.policy.retention,
      proof: {
        scopeId: input.command.scope,
        requestId: input.requestId,
        authorizationReference: input.command.actorRef,
        ...(input.reauthenticated
          ? { reauthenticationReference: input.command.actorRef }
          : {}),
        authorized: true,
        reauthenticated: input.reauthenticated
      }
    });
  } catch (error) {
    if (error instanceof DomainError)
      throw new ConflictError(
        undefined,
        retentionRefusalReason(
          input.operation,
          input.patient,
          input.command.now
        )
      );
    throw error;
  }
}

// Derived from stored state, never from the domain error text.
function retentionRefusalReason(
  operation: RetentionOperation,
  patient: Record<string, unknown>,
  now: string
): ApiErrorReason | undefined {
  if (operation === 'archive') return undefined;
  // Hold first: telling a manager to archive a held patient only adds a wasted step.
  if (operation === 'permanent_delete' && patient['legalHold'] === true)
    return 'PATIENT_LEGAL_HOLD';
  if (!hasArchivedAt(patient)) return 'PATIENT_NOT_ARCHIVED';
  // An archived record is refused a restore only for contradictory dates.
  if (operation === 'restore') return 'PATIENT_RECORD_UNREADABLE';
  const until = stringField(patient, 'restorableUntil');
  return until !== undefined && Date.parse(now) < Date.parse(until)
    ? 'PATIENT_RETENTION_PERIOD_ACTIVE'
    : undefined;
}

function isActiveIdentity(data: Record<string, unknown> | undefined): boolean {
  return data !== undefined && !hasArchivedAt(data);
}

function validStoredIdentity(
  data: Record<string, unknown>
):
  { readonly phoneDigits: string; readonly birthMonthDay: string } | undefined {
  const phoneDigits = stringField(data, 'phoneDigits');
  const birthMonthDay = stringField(data, 'birthMonthDay');
  if (
    phoneDigits === undefined ||
    !/^\d{8,20}$/.test(phoneDigits) ||
    birthMonthDay === undefined ||
    !/^--\d{2}-\d{2}$/.test(birthMonthDay)
  ) {
    return undefined;
  }
  return { phoneDigits, birthMonthDay };
}

/** The index entries of this phone, however it was written, and birthday. */
async function readIdentityIndexes(
  transaction: Transaction,
  db: Firestore,
  key: { readonly phoneDigits: string; readonly birthMonthDay: string }
): Promise<DocumentSnapshot[]> {
  return Promise.all(
    opaqueLookupIdentities(key.phoneDigits, key.birthMonthDay).map((id) =>
      transaction.get(db.collection(PATIENT_COLLECTIONS.lookupIndex).doc(id))
    )
  );
}

function indexedPatientIds(indexes: readonly DocumentSnapshot[]): string[] {
  return [
    ...new Set(
      indexes.flatMap((index) => stringArrayField(index.data(), 'patientIds'))
    )
  ];
}

/** Unfinished-appointment ids of a guard document; unreadable fails closed. */
function guardAppointmentIds(snapshot: DocumentSnapshot): string[] {
  if (!snapshot.exists) return [];
  try {
    return [...parsePatientBookingGuard(snapshot.data()).activeAppointmentIds];
  } catch (error) {
    if (error instanceof DomainError)
      throw new ConflictError(undefined, 'PATIENT_RECORD_UNREADABLE');
    throw error;
  }
}

/**
 * CP-05 patient retention store. Each action and its non-PII idempotency/audit
 * record are committed in one transaction. Backup/PITR is deliberately left
 * to its independent retention and restore process.
 */
export class FirestoreBusinessRetentionRepository {
  public constructor(private readonly db: Firestore) {}

  public async archive(
    command: ArchivePatientCommand
  ): Promise<PatientArchivedResponse> {
    return this.archivePatient(command, command.check);
  }

  /** No route, role grant, scheduler or human re-authentication is created. */
  public async archiveExpiredPatient(
    command: ArchiveExpiredPatientCommand
  ): Promise<PatientArchivedResponse> {
    if (
      command.scope !== 'internal_synthetic' ||
      !command.policy.applicableScopes.includes(command.scope)
    ) {
      throw new ConflictError();
    }
    return this.archivePatient(
      { ...command, actorRef: RETENTION_EXPIRY_SYSTEM_ACTOR_REF },
      'automatic'
    );
  }

  private async archivePatient(
    command: RetentionCommand,
    /** The system's own expiry archive has no person to ask again. */
    check: PassedSensitiveCheck | 'automatic'
  ): Promise<PatientArchivedResponse> {
    const automatic = check === 'automatic';
    const action = 'archive';
    // Automatic requests cannot replay a manually authorized operation's log.
    const identity = automatic
      ? `retention_expiry:${command.idempotencyKey}`
      : command.idempotencyKey;
    const hash = requestHash(
      automatic
        ? [
            action,
            command.patientId,
            RETENTION_EXPIRY_SYSTEM_ACTOR_REF,
            RETENTION_EXPIRY_REASON_CODE
          ]
        : [action, command.patientId]
    );
    const requestId = `${OPAQUE_REQUEST_PREFIX}${sha256(`${action}:${identity}`).slice(0, 40)}`;
    const logRef = this.db
      .collection(RETENTION_COLLECTIONS.log)
      .doc(logId(action, identity));
    const patientRef = this.db
      .collection(PATIENT_COLLECTIONS.patients)
      .doc(command.patientId);
    const appointmentsQuery = this.db
      .collection(COLLECTIONS.appointments)
      .where('patientId', '==', command.patientId);
    const followUpsQuery = this.db
      .collection(COLLECTIONS.followUps)
      .where('patientId', '==', command.patientId);

    return this.db.runTransaction(async (transaction) => {
      const confirmed =
        check === 'automatic' ? undefined : await check.confirm(transaction);
      const existingLog = await transaction.get(logRef);
      const replay = replayResult<PatientArchivedResponse>(existingLog, hash);
      if (replay.found) return replay.result;

      const patientSnapshot = await transaction.get(patientRef);
      if (!patientSnapshot.exists) throw new NotFoundException();
      const patient = patientSnapshot.data() ?? {};
      const wasArchived = hasArchivedAt(patient);
      if (wasArchived && !automatic)
        throw new ConflictError(undefined, 'PATIENT_ALREADY_ARCHIVED');
      const appointments = await transaction.get(appointmentsQuery);
      if (
        !wasArchived &&
        appointments.docs.some((appointment) => {
          const data = appointment.data();
          // Every slot-holding status: a cancellation_requested row still
          // reserves its slot, and archive would hide it from staff review.
          if (!OPEN_STATUSES.some((open) => open === data['status']))
            return false;
          const startsAt = stringField(data, 'startsAt') ?? '';
          assertUtcTimestamp(startsAt, 'startsAt');
          assertUtcTimestamp(command.now, 'now');
          return Date.parse(startsAt) > Date.parse(command.now);
        })
      ) {
        throw new ConflictError(undefined, 'PATIENT_HAS_UPCOMING_APPOINTMENT');
      }

      let plan: ReturnType<typeof planRetentionOperation>;
      try {
        plan = automatic
          ? planExpiredPatientArchive({
              scopeId: command.scope,
              resourceId: command.patientId,
              requestId,
              state: wasArchived ? 'archived' : 'active',
              archivedAt: stringField(patient, 'archivedAt') ?? null,
              recoverableUntil: stringField(patient, 'restorableUntil') ?? null,
              nowAt: command.now,
              appointmentStartsAt: appointments.docs.map((appointment) => {
                const data: Record<string, unknown> = appointment.data();
                return data['startsAt'];
              }),
              patientCreatedAt: patient['createdAt'],
              legalHold: (patient['legalHold'] === undefined
                ? false
                : patient['legalHold']) as boolean,
              policy: command.policy.retention
            })
          : planRetention({
              operation: 'archive',
              command,
              requestId,
              patient,
              reauthenticated: confirmed?.reauthenticated === true
            });
      } catch (error) {
        if (error instanceof DomainError) throw new ConflictError();
        throw error;
      }
      const response: PatientArchivedResponse = {
        patientId: command.patientId,
        state: 'archived',
        restorableUntil: plan.recoverableUntil!
      };
      if (wasArchived) return response;
      const followUps = await transaction.get(followUpsQuery);
      // An archived patient is no longer used: the worker removes every
      // appointment and reminder event, but only while this archive episode
      // (`archivedAt`) is still the current one.
      if (plan.archivedAt === null) throw new ConflictError();
      const calendarJobs = planRetentionCalendarProjections({
        operation: 'archive',
        requestId,
        at: command.now,
        archivedAt: plan.archivedAt,
        ...(await calendarInputs(
          transaction,
          this.db,
          command.patientId,
          appointments,
          followUps,
          { removesEvents: true, at: command.now }
        ))
      });
      // Merged records are the same person, whose cards may name either.
      const { retired, joined } = await readJoinedPatientRecords(
        transaction,
        this.db,
        patientSnapshot
      );
      // A legal hold keeps what is stored, the cards too; the permanent
      // deletion after it is lifted clears them all.
      const reviewCards = await planReviewCardCleanupWithin(
        transaction,
        this.db,
        isAnyRecordHeld(joined) ? [] : [patientSnapshot, ...retired],
        'open'
      );
      assertWriteLimit(
        appointments.size + calendarJobs.length + reviewCards.size + 2
      );

      reviewCards.apply();
      transaction.update(patientRef, {
        archivedAt: plan.archivedAt,
        archivedByRef: command.actorRef,
        restorableUntil: plan.recoverableUntil,
        legalHold: patient['legalHold'] === true,
        updatedAt: command.now
      });
      for (const appointment of appointments.docs) {
        transaction.update(appointment.ref, { patientArchived: true });
      }
      writeCalendarJobs(transaction, this.db, calendarJobs);
      writeLog(transaction, logRef, {
        action,
        patientId: command.patientId,
        actorRef: command.actorRef,
        ...stepUpRecordFields(confirmed),
        ...(automatic ? { reasonCode: RETENTION_EXPIRY_REASON_CODE } : {}),
        at: command.now,
        requestHash: hash,
        result: response
      });
      return response;
    });
  }

  public async restore(
    command: RestorePatientCommand
  ): Promise<PatientRestoredResponse> {
    const action = 'restore';
    const hash = requestHash([action, command.patientId]);
    const requestId = `${OPAQUE_REQUEST_PREFIX}${sha256(`${action}:${command.idempotencyKey}`).slice(0, 40)}`;
    const logRef = this.db
      .collection(RETENTION_COLLECTIONS.log)
      .doc(logId(action, command.idempotencyKey));
    const patientRef = this.db
      .collection(PATIENT_COLLECTIONS.patients)
      .doc(command.patientId);
    const appointmentsQuery = this.db
      .collection(COLLECTIONS.appointments)
      .where('patientId', '==', command.patientId);
    const followUpsQuery = this.db
      .collection(COLLECTIONS.followUps)
      .where('patientId', '==', command.patientId);

    return this.db.runTransaction(async (transaction) => {
      const existingLog = await transaction.get(logRef);
      const replay = replayResult<PatientRestoredResponse>(existingLog, hash);
      if (replay.found) return replay.result;

      const patientSnapshot = await transaction.get(patientRef);
      if (!patientSnapshot.exists) throw new NotFoundException();
      const patient = patientSnapshot.data() ?? {};
      // A record retired by an identity confirmation points at its survivor
      // and can never be restored as a second active identity.
      if (patient['retiredIntoPatientId'] !== undefined) {
        throw new ConflictError(undefined, 'PATIENT_RECORD_MERGED');
      }
      planRetention({
        operation: 'restore',
        command,
        requestId,
        patient,
        reauthenticated: false
      });

      const identity = validStoredIdentity(patient);
      if (identity !== undefined) {
        const candidateIds = indexedPatientIds(
          await readIdentityIndexes(transaction, this.db, identity)
        );
        const candidates =
          candidateIds.length === 0
            ? []
            : await transaction.getAll(
                ...candidateIds.map((id) =>
                  this.db.collection(PATIENT_COLLECTIONS.patients).doc(id)
                )
              );
        if (
          candidates.some(
            (candidate) =>
              candidate.id !== command.patientId &&
              candidate.exists &&
              isActiveIdentity(candidate.data())
          )
        ) {
          throw new ConflictError(undefined, 'PATIENT_ACTIVE_RECORD_EXISTS');
        }
      }

      const appointments = await transaction.get(appointmentsQuery);
      const followUps = await transaction.get(followUpsQuery);
      const response: PatientRestoredResponse = {
        patientId: command.patientId,
        state: 'active'
      };
      // Re-add only the events this return still needs, not the old history.
      const calendarJobs = planRetentionCalendarProjections({
        operation: 'restore',
        requestId,
        at: command.now,
        ...(await calendarInputs(
          transaction,
          this.db,
          command.patientId,
          appointments,
          followUps,
          { removesEvents: false, at: command.now }
        ))
      });
      assertWriteLimit(appointments.size + calendarJobs.length + 2);

      transaction.update(patientRef, {
        archivedAt: FieldValue.delete(),
        archivedByRef: FieldValue.delete(),
        restorableUntil: FieldValue.delete(),
        updatedAt: command.now
      });
      for (const appointment of appointments.docs) {
        transaction.update(appointment.ref, {
          patientArchived: FieldValue.delete()
        });
      }
      writeCalendarJobs(transaction, this.db, calendarJobs);
      writeLog(transaction, logRef, {
        action,
        patientId: command.patientId,
        actorRef: command.actorRef,
        at: command.now,
        requestHash: hash,
        result: response
      });
      return response;
    });
  }

  /**
   * Manager-only candidate list for one flagged provisional record: opaque
   * ids, archive dates and the finder's label (name, phone last 3 digits, birth
   * month and day). Read only: none of it is logged or audited. Stale refs (deleted,
   * restored or retired records) are dropped here and again at confirm time.
   */
  public async identityCandidates(
    provisionalPatientId: string
  ): Promise<PatientIdentityCandidatesResponse> {
    const patients = this.db.collection(PATIENT_COLLECTIONS.patients);
    const provisional = await patients.doc(provisionalPatientId).get();
    const data = provisional.data();
    if (
      !provisional.exists ||
      hasArchivedAt(data) ||
      data?.['identityReviewRequired'] !== true
    ) {
      throw new NotFoundException();
    }
    const ids = [
      ...new Set(stringArrayField(data, 'pendingArchivedPatientIds'))
    ];
    const snapshots =
      ids.length === 0
        ? []
        : await this.db.getAll(...ids.map((id) => patients.doc(id)));
    const label = (record: Record<string, unknown> | undefined) =>
      (stringField(record, 'name') ?? '').trim() === ''
        ? {}
        : { label: displayLabel(record) };
    return {
      patientId: provisionalPatientId,
      ...label(data),
      candidates: snapshots.flatMap((snapshot) => {
        const candidate = snapshot.data();
        const archivedAt = stringField(candidate, 'archivedAt');
        if (
          !snapshot.exists ||
          archivedAt === undefined ||
          candidate?.['retiredIntoPatientId'] !== undefined
        ) {
          return [];
        }
        return [
          {
            patientId: snapshot.id,
            ...label(candidate),
            archivedAt,
            legalHold: candidate?.['legalHold'] === true
          }
        ];
      })
    };
  }

  /**
   * Manager-only finder for the retention forms. A phone-like query matches
   * the stored phone digits by prefix; anything else matches the name by
   * prefix, each in every way it may have been stored (`searchTerms`). At most MAX_PATIENT_SEARCH rows, newest record first. Every call
   * writes one log entry holding the actor, the time and the number of rows,
   * never the query text, its length or a hash of it.
   */
  public async searchPatients(input: {
    readonly query: string;
    readonly actorRef: string;
    readonly now: string;
  }): Promise<PatientSearchResponse> {
    const { phoneLike, terms } = searchTerms(input.query);
    // The bound on `createdAt` keeps every dated record; it is there because
    // the first ordering must be on a field the query filters by range.
    const newest = (term: string) =>
      (phoneLike
        ? this.db
            .collection(PATIENTS)
            .where('createdAt', '>', '')
            .where('phoneDigits', '>=', term)
            .where('phoneDigits', '<=', `${term}\uf8ff`)
            .orderBy('createdAt', 'desc')
            .orderBy('phoneDigits', 'desc')
        : this.db
            .collection(PATIENTS)
            .where('createdAt', '>', '')
            .where('name', '>=', term)
            .where('name', '<=', `${term}\uf8ff`)
            .orderBy('createdAt', 'desc')
            .orderBy('name', 'desc')
      )
        .limit(MAX_PATIENT_SEARCH + 1)
        .get();
    const undated = (term: string) =>
      (phoneLike
        ? this.db
            .collection(PATIENT_COLLECTIONS.patients)
            .where('phoneDigits', '>=', term)
            .where('phoneDigits', '<=', `${term}\uf8ff`)
            .orderBy('phoneDigits')
        : this.db
            .collection(PATIENT_COLLECTIONS.patients)
            .where('name', '>=', term)
            .where('name', '<=', `${term}\uf8ff`)
            .orderBy('name')
      )
        .limit(MAX_PATIENT_SEARCH + 1)
        .get();
    const read = async (query: typeof newest) =>
      (await Promise.all(terms.map(query))).flatMap(({ docs }) => docs);
    const created = (row: DocumentSnapshot) =>
      stringField(row.data(), 'createdAt') ?? '';
    // Each way of writing it answers with its own newest rows, so the newest of
    // them all are among these.
    const matches = new Map(
      (await read(newest))
        .sort((left, right) =>
          created(left) === created(right)
            ? 0
            : created(left) < created(right)
              ? 1
              : -1
        )
        .map((row) => [row.id, row])
    );
    if (matches.size <= MAX_PATIENT_SEARCH) {
      // An ordered query leaves out records without that field, so the same
      // match is read once more without it: a record with no creation time is
      // still found, after the dated ones. One row over the limit is enough,
      // because at most `matches.size` of them are listed already.
      for (const row of await read(undated))
        if (!matches.has(row.id)) matches.set(row.id, row);
    }
    const rows = await Promise.all(
      [...matches.values()]
        .slice(0, MAX_PATIENT_SEARCH)
        .map(async (document) => {
          const data = document.data();
          const appointments = await this.db
            .collection(COLLECTIONS.appointments)
            .where('patientId', '==', document.id)
            .get();
          let latest: { startsAt: string; status: string } | undefined;
          for (const appointment of appointments.docs) {
            const startsAt = stringField(appointment.data(), 'startsAt');
            const status = stringField(appointment.data(), 'status');
            if (
              startsAt !== undefined &&
              status !== undefined &&
              (latest === undefined || startsAt > latest.startsAt)
            )
              latest = { startsAt, status };
          }
          return {
            patientId: document.id,
            label: displayLabel(data),
            // Its bookings went with it, so "none" would send staff looking.
            detail:
              data['retiredIntoPatientId'] !== undefined
                ? '已併入同一人的另一筆資料'
                : `最近預約：${
                    latest === undefined
                      ? '無'
                      : `${taipeiMinute(latest.startsAt)} ${APPOINTMENT_STATUS_LABELS[latest.status] ?? latest.status}`
                  }${hasArchivedAt(data) ? '（已封存）' : ''}`
          };
        })
    );
    await this.db
      .collection(RETENTION_COLLECTIONS.log)
      .doc(`patient_search_${randomUUID()}`)
      .create({
        schemaVersion: 1,
        action: 'patient_search',
        patientId: '',
        actorRef: input.actorRef,
        at: input.now,
        result: { count: rows.length }
      });
    return { patients: rows, hasMore: matches.size > MAX_PATIENT_SEARCH };
  }

  /**
   * New records flagged for identity review (待櫃台確認), newest first, that
   * still have a booking carrying the mark: the counter answers on that booking,
   * whatever its status, so a record without one has nothing to be asked about.
   */
  public async identityReviews(): Promise<PatientIdentityReviewsResponse> {
    const waiting = new Map<string, Record<string, unknown>>();
    const seen = new Set<string>();
    let checks = 0;
    let unread = false;
    const hasMarkedBooking = async (patientId: string): Promise<boolean> => {
      const { docs } = await this.db
        .collection(COLLECTIONS.appointments)
        .where('patientId', '==', patientId)
        .get();
      return docs.some((row) => row.data()['identityReviewRequired'] === true);
    };
    // Archived records and those without a booking are skipped, so keep reading
    // until the list is full with one to spare, every flagged record has been
    // read, or this opening has read enough.
    const collect = async (query: Query): Promise<void> => {
      let page = query.limit(IDENTITY_REVIEW_READ_SIZE);
      for (let pages = 0; waiting.size <= MAX_PATIENT_SEARCH; pages += 1) {
        if (unread || pages === MAX_IDENTITY_REVIEW_PAGES) {
          unread = true;
          return;
        }
        const { docs } = await page.get();
        const active = docs.filter(
          (row) => !seen.has(row.id) && !hasArchivedAt(row.data())
        );
        const asked = active.slice(0, MAX_IDENTITY_REVIEW_CHECKS - checks);
        checks += asked.length;
        for (const row of asked) seen.add(row.id);
        const marked = await Promise.all(
          asked.map((row) => hasMarkedBooking(row.id))
        );
        asked.forEach((row, index) => {
          if (marked[index] === true) waiting.set(row.id, row.data());
        });
        if (asked.length < active.length) unread = true;
        const last = docs.at(-1);
        if (last === undefined || docs.length < IDENTITY_REVIEW_READ_SIZE)
          return;
        page = query.limit(IDENTITY_REVIEW_READ_SIZE).startAfter(last);
      }
    };
    await collect(
      this.db
        .collection(PATIENTS)
        .where('identityReviewRequired', '==', true)
        .orderBy('createdAt', 'desc')
    );
    // Then the ones that ordering leaves out: no creation time on the record.
    await collect(
      this.db
        .collection(PATIENT_COLLECTIONS.patients)
        .where('identityReviewRequired', '==', true)
    );
    return {
      patients: [...waiting]
        .slice(0, MAX_PATIENT_SEARCH)
        .map(([patientId, data]) => ({
          patientId,
          label: displayLabel(data),
          detail: `建立時間：${taipeiMinute(stringField(data, 'createdAt') ?? '')}`
        })),
      hasMore: waiting.size > MAX_PATIENT_SEARCH || unread
    };
  }

  /**
   * CP-05 stage 2b. One transaction re-reads everything, then restores the
   * chosen archived record, moves the provisional record's appointments,
   * follow-ups, booking guard and follow-up state to it, and retires the
   * provisional record (archived, never deleted). Nothing here is reachable by
   * the system actor, and the existing restore still refuses another active
   * identity; this is the single explicit exception for the flagged record.
   */
  public async confirmArchivedIdentity(
    command: ConfirmArchivedIdentityCommand
  ): Promise<PatientIdentityConfirmedResponse> {
    const action = 'confirm_identity';
    const hash = requestHash([
      action,
      command.provisionalPatientId,
      command.patientId,
      command.reasonCode
    ]);
    const requestId = `${OPAQUE_REQUEST_PREFIX}${sha256(`${action}:${command.idempotencyKey}`).slice(0, 40)}`;
    const logRef = this.db
      .collection(RETENTION_COLLECTIONS.log)
      .doc(logId(action, command.idempotencyKey));
    if (command.provisionalPatientId === command.patientId) {
      throw new ConflictError();
    }
    const patients = this.db.collection(PATIENT_COLLECTIONS.patients);
    const provisionalId = command.provisionalPatientId;
    const archivedId = command.patientId;
    const provisionalRef = patients.doc(provisionalId);
    const archivedRef = patients.doc(archivedId);
    const guards = this.db.collection(COLLECTIONS.patientBookingGuards);
    const states = this.db.collection(COLLECTIONS.followUpState);
    const ownedBy = (collection: string, id: string) =>
      this.db.collection(collection).where('patientId', '==', id);

    return this.db.runTransaction(async (transaction) => {
      const existingLog = await transaction.get(logRef);
      const replay = replayResult<PatientIdentityConfirmedResponse>(
        existingLog,
        hash
      );
      if (replay.found) return replay.result;

      const provisionalSnapshot = await transaction.get(provisionalRef);
      if (!provisionalSnapshot.exists) throw new NotFoundException();
      const archivedSnapshot = await transaction.get(archivedRef);
      const provisional = provisionalSnapshot.data() ?? {};
      const archived = archivedSnapshot.data() ?? {};
      // The candidate must still be a listed, archived, un-retired record, and
      // the provisional record must still be the flagged active one. Otherwise
      // someone changed them meanwhile, and a refresh shows it.
      if (
        !archivedSnapshot.exists ||
        !hasArchivedAt(archived) ||
        hasArchivedAt(provisional) ||
        provisional['identityReviewRequired'] !== true ||
        !stringArrayField(provisional, 'pendingArchivedPatientIds').includes(
          archivedId
        ) ||
        archived['retiredIntoPatientId'] !== undefined
      ) {
        throw new ConflictError();
      }
      // What staff cannot clear themselves is said first; a hold or a booking
      // settled before that would only be a wasted step.
      // Throws (409) when the archive dates contradict each other.
      planRetention({
        operation: 'restore',
        command,
        requestId,
        patient: archived,
        reauthenticated: false
      });

      // The candidate must still match the lookup key, and no other active
      // identity may hold it (the existing restore rejection stays intact).
      const key = validStoredIdentity(provisional);
      const archivedKey = validStoredIdentity(archived);
      if (
        key === undefined ||
        (archivedKey !== undefined &&
          (!isSamePhoneNumber(archivedKey.phoneDigits, key.phoneDigits) ||
            archivedKey.birthMonthDay !== key.birthMonthDay))
      ) {
        throw new ConflictError(undefined, 'PATIENT_RECORD_UNREADABLE');
      }
      const indexes = await readIdentityIndexes(transaction, this.db, key);
      const indexedIds = indexedPatientIds(indexes);
      // The survivor takes the retired record's place wherever that is listed,
      // so the patient is found however the phone is written next time.
      const retiredFrom = indexes.filter((index) =>
        stringArrayField(index.data(), 'patientIds').includes(provisionalId)
      );
      if (
        !indexedIds.includes(provisionalId) ||
        !indexedIds.includes(archivedId)
      ) {
        throw new ConflictError(undefined, 'PATIENT_RECORD_UNREADABLE');
      }
      const otherIds = indexedIds.filter(
        (id) => id !== provisionalId && id !== archivedId
      );
      const others =
        otherIds.length === 0
          ? []
          : await transaction.getAll(...otherIds.map((id) => patients.doc(id)));
      if (
        others.some((other) => other.exists && isActiveIdentity(other.data()))
      ) {
        throw new ConflictError(undefined, 'PATIENT_MERGE_OTHER_ACTIVE_RECORD');
      }

      const provisionalAppointments = await transaction.get(
        ownedBy(COLLECTIONS.appointments, provisionalId)
      );
      const provisionalFollowUps = await transaction.get(
        ownedBy(COLLECTIONS.followUps, provisionalId)
      );
      const archivedAppointments = await transaction.get(
        ownedBy(COLLECTIONS.appointments, archivedId)
      );
      const archivedFollowUps = await transaction.get(
        ownedBy(COLLECTIONS.followUps, archivedId)
      );
      const provisionalGuard = await transaction.get(guards.doc(provisionalId));
      const archivedGuard = await transaction.get(guards.doc(archivedId));
      const provisionalState = await transaction.get(states.doc(provisionalId));
      const archivedState = await transaction.get(states.doc(archivedId));

      // Two follow-up states are never merged by guesswork.
      const keepsProvisionalState =
        provisionalState.exists &&
        (!archivedState.exists ||
          (await this.survivingFollowUpState(
            transaction,
            { state: archivedState, appointments: archivedAppointments },
            { state: provisionalState, appointments: provisionalAppointments }
          )) === provisionalState);
      const activeIds = [
        ...new Set([
          ...guardAppointmentIds(archivedGuard),
          ...guardAppointmentIds(provisionalGuard)
        ])
      ];

      // Same restore projections as the plain restore. The moved bookings are
      // this return visit, so they are re-added too (their event ids differ
      // from the old record's, so the two sets never collide).
      const archivedInputs = await calendarInputs(
        transaction,
        this.db,
        archivedId,
        archivedAppointments,
        archivedFollowUps,
        { removesEvents: false, at: command.now }
      );
      const movedInputs = await calendarInputs(
        transaction,
        this.db,
        provisionalId,
        provisionalAppointments,
        provisionalFollowUps,
        { removesEvents: false, at: command.now }
      );
      const calendarJobs = planRetentionCalendarProjections({
        operation: 'restore',
        requestId,
        at: command.now,
        appointments: [
          ...archivedInputs.appointments,
          ...movedInputs.appointments
        ],
        followUps: [...archivedInputs.followUps, ...movedInputs.followUps]
      });
      assertWriteLimit(
        provisionalAppointments.size +
          provisionalFollowUps.size +
          archivedAppointments.size +
          calendarJobs.length +
          retiredFrom.length +
          8
      );

      // Now what staff can clear: the hold, then the per-patient booking limit
      // the merged guard must still respect.
      if (provisional['legalHold'] === true || archived['legalHold'] === true) {
        throw new ConflictError(undefined, 'PATIENT_LEGAL_HOLD');
      }
      if (activeIds.length > ACTIVE_BOOKING_LIMIT) {
        throw new ConflictError(undefined, 'PATIENT_MERGE_BOOKING_LIMIT');
      }

      // What staff said about other archived records stays with the survivor.
      const listed = (field: (typeof PATIENT_REFERENCE_LISTS)[number]) =>
        [
          ...new Set([
            ...stringArrayField(archived, field),
            ...stringArrayField(provisional, field)
          ])
        ].filter((id) => id !== archivedId && id !== provisionalId);
      const rejected = listed('rejectedArchivedPatientIds');
      // So does what nobody has answered yet, as far as it can still be asked.
      const unanswered = listed('pendingArchivedPatientIds').filter(
        (id) => !rejected.includes(id)
      );
      const pending = (
        unanswered.length === 0
          ? []
          : await transaction.getAll(
              ...unanswered.map((id) => patients.doc(id))
            )
      ).flatMap((row) =>
        row.exists &&
        hasArchivedAt(row.data()) &&
        row.data()?.['retiredIntoPatientId'] === undefined
          ? [row.id]
          : []
      );
      const settled =
        pending.length === 0
          ? { identityReviewRequired: FieldValue.delete() }
          : {};

      const response: PatientIdentityConfirmedResponse = {
        patientId: archivedId,
        provisionalPatientId: provisionalId,
        state: 'active'
      };

      // The name the patient gave this time is the one that counts from now on.
      const given = stringField(provisional, 'name');
      const name = given?.trim() === '' ? undefined : given;
      // The two records are one person: a mark on either one stays.
      // The reason stays with the record whose time was kept.
      const flagSource =
        patientFlaggedAtOf(archived) === undefined ? provisional : archived;
      const flaggedAt = patientFlaggedAtOf(flagSource);
      const flagReason = patientFlagReasonOf(flagSource);
      transaction.update(archivedRef, {
        archivedAt: FieldValue.delete(),
        archivedByRef: FieldValue.delete(),
        restorableUntil: FieldValue.delete(),
        // The moved bookings must stay findable by phone (OR-22), so an older
        // record without a contact takes the one both share in the index.
        ...(archivedKey === undefined ? key : {}),
        ...(name === undefined ? {} : { name }),
        ...(flaggedAt === undefined ? {} : { patientFlaggedAt: flaggedAt }),
        ...(flagReason === undefined ? {} : { patientFlagReason: flagReason }),
        ...(rejected.length === 0
          ? {}
          : { rejectedArchivedPatientIds: rejected }),
        ...(pending.length === 0
          ? { ...settled, pendingArchivedPatientIds: FieldValue.delete() }
          : {
              identityReviewRequired: true,
              pendingArchivedPatientIds: pending
            }),
        updatedAt: command.now
      });
      for (const appointment of archivedAppointments.docs) {
        transaction.update(appointment.ref, {
          patientArchived: FieldValue.delete(),
          ...settled
        });
      }
      for (const appointment of provisionalAppointments.docs) {
        transaction.update(appointment.ref, {
          patientId: archivedId,
          ...settled
        });
      }
      for (const followUp of provisionalFollowUps.docs) {
        transaction.update(followUp.ref, { patientId: archivedId });
      }
      if (provisionalGuard.exists) {
        transaction.set(archivedGuard.ref, {
          activeAppointmentIds: activeIds,
          updatedAt: command.now
        });
        transaction.delete(provisionalGuard.ref);
      }
      if (keepsProvisionalState) {
        const moved = provisionalState.data() ?? {};
        const contact = moved.contact as
          Readonly<Record<string, unknown>> | null | undefined;
        transaction.set(archivedState.ref, {
          ...moved,
          // The contact names its round by this state's `updatedAt`. Moving the
          // state is not a new round, so a finished contact stays finished.
          ...(contact && contact.openedAt === moved.updatedAt
            ? { contact: { ...contact, openedAt: command.now } }
            : {}),
          updatedAt: command.now
        });
      }
      if (provisionalState.exists) transaction.delete(provisionalState.ref);
      // The provisional record is retired, never deleted: it stays archived so
      // normal reads, lookups and return sessions ignore it, it points at its
      // survivor, and it cannot be restored. Its recovery boundary matches the
      // archive window so a later manual deletion review can still apply.
      transaction.update(provisionalRef, {
        archivedAt: command.now,
        archivedByRef: command.actorRef,
        restorableUntil: new Date(
          Date.parse(command.now) +
            command.policy.retention.recoverableDays * 24 * 60 * 60 * 1000
        ).toISOString(),
        retiredIntoPatientId: archivedId,
        identityReviewRequired: FieldValue.delete(),
        pendingArchivedPatientIds: FieldValue.delete(),
        rejectedArchivedPatientIds: FieldValue.delete(),
        updatedAt: command.now
      });
      for (const index of retiredFrom)
        transaction.update(index.ref, {
          patientIds: [
            ...new Set([
              ...stringArrayField(index.data(), 'patientIds').filter(
                (id) => id !== provisionalId
              ),
              archivedId
            ])
          ],
          updatedAt: command.now
        });
      writeCalendarJobs(transaction, this.db, calendarJobs);
      writeLog(transaction, logRef, {
        action,
        patientId: archivedId,
        actorRef: command.actorRef,
        at: command.now,
        requestHash: hash,
        reasonCode: command.reasonCode,
        ...(name === undefined || name === stringField(archived, 'name')
          ? {}
          : { nameReplaced: true }),
        result: response
      });
      return response;
    });
  }

  /**
   * Which of two follow-up states stays when two records turn out to be one
   * person (OWNER-ANSWERS-2026-12-28): the one still in force, or the newer one
   * when both are finished. Two in force, or one that cannot be read, is for a
   * person to settle.
   */
  private async survivingFollowUpState(
    transaction: Transaction,
    ...sides: readonly {
      readonly state: DocumentSnapshot;
      readonly appointments: QuerySnapshot;
    }[]
  ): Promise<DocumentSnapshot | undefined> {
    const read = await Promise.all(
      sides.map(async ({ state, appointments }) => {
        const activeId = followUpActivePointerId(state.data());
        const active =
          activeId === undefined
            ? undefined
            : (appointments.docs.find(({ id }) => id === activeId) ??
              (await transaction.get(
                this.db.collection(COLLECTIONS.appointments).doc(activeId)
              )));
        const effective = resolveEffectiveFollowUpState(
          state.data(),
          state.id,
          active?.data()
        );
        const updatedAt = stringField(state.data(), 'updatedAt');
        return {
          state,
          inForce:
            effective.kind === 'resolved'
              ? effective.state.required ||
                effective.state.activeFollowUpAppointmentId !== undefined
              : undefined,
          at:
            updatedAt !== undefined && isUtcIsoTimestamp(updatedAt)
              ? Date.parse(updatedAt)
              : undefined
        };
      })
    );
    const inForce = read.filter((side) => side.inForce === true);
    if (
      read.some((side) => side.inForce === undefined) ||
      inForce.length > 1 ||
      (inForce.length === 0 && read.some((side) => side.at === undefined))
    )
      throw new ConflictError(undefined, 'PATIENT_MERGE_FOLLOW_UPS_CONFLICT');
    return (
      inForce[0] ??
      read.reduce((kept, side) =>
        (side.at ?? 0) > (kept.at ?? 0) ? side : kept
      )
    ).state;
  }

  public async permanentlyDelete(
    command: PermanentlyDeletePatientCommand
  ): Promise<PatientPermanentlyDeletedResponse> {
    const action = 'permanent_delete';
    const hash = requestHash([action, command.patientId, command.reasonCode]);
    const requestId = `${OPAQUE_REQUEST_PREFIX}${sha256(`${action}:${command.idempotencyKey}`).slice(0, 40)}`;
    const logRef = this.db
      .collection(RETENTION_COLLECTIONS.log)
      .doc(logId(action, command.idempotencyKey));
    const patients = this.db.collection(PATIENT_COLLECTIONS.patients);
    const patientRef = patients.doc(command.patientId);

    return this.db.runTransaction(async (transaction) => {
      const confirmed = await command.check.confirm(transaction);
      const existingLog = await transaction.get(logRef);
      const replay = replayResult<PatientPermanentlyDeletedResponse>(
        existingLog,
        hash
      );
      if (replay.found) return replay.result;

      const patientSnapshot = await transaction.get(patientRef);
      if (!patientSnapshot.exists) throw new NotFoundException();
      planRetention({
        operation: 'permanent_delete',
        command,
        requestId,
        patient: patientSnapshot.data() ?? {},
        reauthenticated: confirmed.reauthenticated,
        dependenciesReconciled: true
      });
      const removal = await this.planRemoval(transaction, {
        patient: patientSnapshot,
        requestId,
        now: command.now
      });
      const response: PatientPermanentlyDeletedResponse = {
        patientId: command.patientId,
        state: 'deleted',
        layers: removal.layers
      };
      removal.apply();
      writeLog(transaction, logRef, {
        action,
        patientId: command.patientId,
        actorRef: command.actorRef,
        ...stepUpRecordFields(confirmed),
        at: command.now,
        requestHash: hash,
        reasonCode: command.reasonCode,
        result: response
      });
      return response;
    });
  }

  /**
   * Deletes again a patient whom a restored backup brought back
   * (OWNER-ANSWERS-2026-12-28). The caller has read the record of the first
   * deletion, so neither the archive nor its waiting time is asked for again; a
   * legal hold on any record of the person still refuses. `undefined` when the
   * record is not there, which is what a finished run finds. Not a route: only
   * the owner-approved script of the restore runbook calls it.
   */
  public async redoPermanentDeletion(command: {
    readonly patientId: string;
    /** The log entry of the first deletion. */
    readonly redoOf: string;
    /** Its time. A booking made or changed later keeps the whole person. */
    readonly deletedAt: string;
    readonly actorRef: string;
    readonly authorizedByRef: string;
    readonly now: string;
    /** `false` plans the same deletion and writes nothing. */
    readonly apply: boolean;
  }): Promise<
    | (PatientPermanentlyDeletedResponse & {
        /** The record and those joined into it, gone in the same write. */
        readonly deletedIds: readonly string[];
      })
    | undefined
  > {
    const action = 'permanent_delete';
    const identity = `redo:${command.redoOf}:${command.patientId}`;
    const hash = requestHash([action, command.patientId, command.redoOf]);
    return this.db.runTransaction(async (transaction) => {
      const patient = await transaction.get(
        this.db.collection(PATIENT_COLLECTIONS.patients).doc(command.patientId)
      );
      if (!patient.exists) return undefined;
      const removal = await this.planRemoval(transaction, {
        patient,
        requestId: `${OPAQUE_REQUEST_PREFIX}${sha256(`${action}:${identity}`).slice(0, 40)}`,
        now: command.now,
        redoes: { deletedAt: command.deletedAt }
      });
      const response: PatientPermanentlyDeletedResponse = {
        patientId: command.patientId,
        state: 'deleted',
        layers: removal.layers
      };
      if (command.apply) {
        removal.apply();
        writeLog(
          transaction,
          this.db
            .collection(RETENTION_COLLECTIONS.log)
            .doc(logId(action, identity)),
          {
            action,
            patientId: command.patientId,
            actorRef: command.actorRef,
            at: command.now,
            requestHash: hash,
            result: {
              ...response,
              redoOf: command.redoOf,
              authorizedByRef: command.authorizedByRef
            }
          }
        );
      }
      return { ...response, deletedIds: removal.deletedIds };
    });
  }

  /**
   * Everything a permanent deletion removes or cleans, read and counted;
   * `apply` writes it. Refuses a legal hold on any record of the person.
   */
  private async planRemoval(
    transaction: Transaction,
    input: {
      readonly patient: DocumentSnapshot;
      readonly requestId: string;
      readonly now: string;
      /**
       * The deletion is done again after a restore. An archived patient has no
       * booking ahead; one from a restored backup may, and its slot would stay
       * taken by a booking that is gone.
       */
      readonly redoes?: { readonly deletedAt: string };
    }
  ): Promise<{
    readonly layers: PatientPermanentlyDeletedResponse['layers'];
    readonly deletedIds: readonly string[];
    readonly apply: () => void;
  }> {
    const { patient: patientSnapshot, requestId, now } = input;
    const patientId = patientSnapshot.id;
    const patients = this.db.collection(PATIENT_COLLECTIONS.patients);
    const appointmentsQuery = this.db
      .collection(COLLECTIONS.appointments)
      .where('patientId', '==', patientId);
    const returnSessionsQuery = this.db
      .collection(PATIENT_COLLECTIONS.returnSessions)
      .where('patientId', '==', patientId);
    const followUpsQuery = this.db
      .collection(COLLECTIONS.followUps)
      .where('patientId', '==', patientId);
    const lookupQuery = this.db
      .collection(PATIENT_COLLECTIONS.lookupIndex)
      .where('patientIds', 'array-contains', patientId);
    const patientBookingGuardRef = this.db
      .collection(COLLECTIONS.patientBookingGuards)
      .doc(patientId);
    const patientFollowUpStateRef = this.db
      .collection(COLLECTIONS.followUpState)
      .doc(patientId);

    const appointments = await transaction.get(appointmentsQuery);
    if (input.redoes !== undefined)
      assertUnchangedSince(
        appointments.docs.map((row) => row.data()),
        input.redoes.deletedAt
      );
    const patientBookingGuard = await transaction.get(patientBookingGuardRef);
    const patientFollowUpState = await transaction.get(patientFollowUpStateRef);
    const returnSessions = await transaction.get(returnSessionsQuery);
    const followUps = await transaction.get(followUpsQuery);
    const lookupIndexes = await transaction.get(lookupQuery);
    // A past appointment nobody settled can still be on its phone's guard.
    const releasePhone = await planPhoneReleaseWithin(
      transaction,
      this.db,
      appointments.docs.map((appointment) => appointment.id),
      now
    );

    const slotIds =
      input.redoes !== undefined
        ? [
            ...new Set(
              appointments.docs.flatMap((appointment) => {
                const data = appointment.data();
                const slotId = stringField(data, 'slotId');
                return slotId !== undefined &&
                  OPEN_STATUSES.some((open) => open === data['status'])
                  ? [slotId]
                  : [];
              })
            )
          ]
        : [];
    const slots =
      slotIds.length === 0
        ? []
        : await transaction.getAll(
            ...slotIds.map((id) =>
              this.db.collection(COLLECTIONS.slots).doc(id)
            )
          );

    // The calendar jobs below are the projection reconciliation: every
    // appointment event and dated reminder is deleted by the worker.
    const calendarJobs = planRetentionCalendarProjections({
      operation: 'permanent_delete',
      requestId,
      at: now,
      ...(await calendarInputs(
        transaction,
        this.db,
        patientId,
        appointments,
        followUps,
        { removesEvents: true, at: now }
      ))
    });
    // Records retired into this one go with it. Every record joined with it
    // counts for the hold, also when a retired one is deleted on its own.
    const { retired, joined } = await readJoinedPatientRecords(
      transaction,
      this.db,
      patientSnapshot
    );
    const deletedIds = new Set([
      patientId,
      ...retired.map((record) => record.id)
    ]);
    if (isAnyRecordHeld(joined))
      throw new ConflictError(undefined, 'PATIENT_LEGAL_HOLD');
    // Other records that name a deleted id, once each.
    const referencing = new Map<string, DocumentSnapshot>();
    for (const id of deletedIds) {
      // Literal field names, so the index matrix check can read the queries.
      for (const query of [
        patients.where('pendingArchivedPatientIds', 'array-contains', id),
        patients.where('rejectedArchivedPatientIds', 'array-contains', id)
      ]) {
        const found = await transaction.get(query);
        for (const record of found.docs) {
          if (!deletedIds.has(record.id)) referencing.set(record.id, record);
        }
      }
    }
    // A return session opened before a record was retired stays on it.
    const sessions = [...returnSessions.docs];
    for (const record of retired) {
      const found = await transaction.get(
        this.db
          .collection(PATIENT_COLLECTIONS.returnSessions)
          .where('patientId', '==', record.id)
      );
      sessions.push(...found.docs);
    }
    // Not one of the reported layers: the cards stay, without the person.
    const reviewCards = await planReviewCardCleanupWithin(
      transaction,
      this.db,
      [patientSnapshot, ...retired],
      'all'
    );
    const layers = {
      patients: deletedIds.size,
      appointments: appointments.size,
      patient_booking_guards: patientBookingGuard.exists ? 1 : 0,
      patient_follow_up_states: patientFollowUpState.exists ? 1 : 0,
      return_sessions: sessions.length,
      follow_ups: followUps.size,
      patient_lookup_index_v2: lookupIndexes.size
    };
    const writeCount =
      deletedIds.size +
      referencing.size +
      appointments.size +
      layers.patient_booking_guards +
      layers.patient_follow_up_states +
      sessions.length +
      followUps.size +
      lookupIndexes.size +
      calendarJobs.length +
      reviewCards.size +
      slots.length +
      // The phone's booking guard and the log entry.
      2;
    assertWriteLimit(writeCount);

    return {
      layers,
      deletedIds: [...deletedIds],
      apply: () => {
        releasePhone();
        for (const slot of slots)
          for (const appointment of appointments.docs)
            releaseSlot(transaction, slot, appointment.id);
        reviewCards.apply();
        transaction.delete(patientSnapshot.ref);
        for (const record of retired) {
          transaction.delete(record.ref);
        }
        for (const record of referencing.values()) {
          const changes: Record<string, unknown> = {};
          for (const field of PATIENT_REFERENCE_LISTS) {
            const values: unknown = record.data()?.[field];
            if (!Array.isArray(values)) continue;
            const kept = (values as unknown[]).filter(
              (value) => typeof value !== 'string' || !deletedIds.has(value)
            );
            if (kept.length === values.length) continue;
            changes[field] = kept.length === 0 ? FieldValue.delete() : kept;
          }
          transaction.update(record.ref, {
            ...changes,
            updatedAt: now
          });
        }
        for (const appointment of appointments.docs) {
          transaction.delete(appointment.ref);
        }
        if (patientBookingGuard.exists) {
          transaction.delete(patientBookingGuardRef);
        }
        if (patientFollowUpState.exists) {
          transaction.delete(patientFollowUpStateRef);
        }
        for (const session of sessions) {
          transaction.delete(session.ref);
        }
        for (const followUp of followUps.docs) {
          transaction.delete(followUp.ref);
        }
        writeCalendarJobs(transaction, this.db, calendarJobs);
        for (const lookup of lookupIndexes.docs) {
          const patientIds = Array.isArray(lookup.data()['patientIds'])
            ? (lookup.data()['patientIds'] as unknown[]).filter(
                (id): id is string => typeof id === 'string'
              )
            : [];
          const remaining = patientIds.filter((id) => id !== patientId);
          if (remaining.length === 0) transaction.delete(lookup.ref);
          else
            transaction.update(lookup.ref, {
              patientIds: remaining,
              updatedAt: now
            });
        }
      }
    };
  }

  public async setLegalHold(
    command: SetPatientLegalHoldCommand
  ): Promise<PatientLegalHoldResponse> {
    const action = 'legal_hold';
    const hash = requestHash([
      action,
      command.patientId,
      command.hold,
      command.reasonCode
    ]);
    const logRef = this.db
      .collection(RETENTION_COLLECTIONS.log)
      .doc(logId(action, command.idempotencyKey));
    const patientRef = this.db
      .collection(PATIENT_COLLECTIONS.patients)
      .doc(command.patientId);

    return this.db.runTransaction(async (transaction) => {
      const confirmed = await command.check.confirm(transaction);
      const existingLog = await transaction.get(logRef);
      const replay = replayResult<PatientLegalHoldResponse>(existingLog, hash);
      if (replay.found) return replay.result;
      const patient = await transaction.get(patientRef);
      if (!patient.exists) throw new NotFoundException();
      const response: PatientLegalHoldResponse = {
        patientId: command.patientId,
        legalHold: command.hold
      };
      transaction.update(patientRef, {
        legalHold: command.hold,
        legalHoldReasonCode: command.reasonCode,
        legalHoldUpdatedAt: command.now,
        legalHoldUpdatedByRef: command.actorRef,
        updatedAt: command.now
      });
      writeLog(transaction, logRef, {
        action,
        patientId: command.patientId,
        actorRef: command.actorRef,
        ...stepUpRecordFields(confirmed),
        at: command.now,
        requestHash: hash,
        reasonCode: command.reasonCode,
        result: response
      });
      return response;
    });
  }

  /**
   * One bounded page of the manual-review list: the single-field
   * restorableUntil index already orders ties by document name in the same
   * direction. A value cursor resumes even after its document was removed or
   * restored, without rescanning a large equal-time prefix. Only read the
   * fields needed for the list; never read a patient's name here.
   */
  public async pendingDeletion(
    now: string,
    page: {
      readonly limit?: number;
      readonly after?: PendingDeletionPosition;
    } = {}
  ): Promise<PendingDeletionPage> {
    assertUtcTimestamp(now, 'now');
    const limit = page.limit ?? PENDING_DELETION_PAGE_SIZE;
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > PENDING_DELETION_PAGE_SIZE
    )
      throw new DomainError(
        'INVALID_VALUE',
        'Invalid pending deletion page size.'
      );
    const after = page.after;
    if (
      after !== undefined &&
      (!isUtcIsoTimestamp(after.restorableUntil) ||
        !OpaqueIdentifierSchema.safeParse(after.patientId).success)
    )
      throw new ConflictError();
    const ordered = this.db
      .collection(PATIENT_COLLECTIONS.patients)
      .where('restorableUntil', '<=', now)
      .orderBy('restorableUntil', 'asc')
      .orderBy('__name__', 'asc');
    const snapshot = await (
      after === undefined
        ? ordered
        : ordered.startAfter(after.restorableUntil, after.patientId)
    )
      .limit(limit + 1)
      .select('restorableUntil', 'archivedAt', 'legalHold')
      .get();

    const patients: PendingPatientDeletionResponse['patients'] = [];
    let last: PendingDeletionPosition | undefined;
    for (const document of snapshot.docs.slice(0, limit)) {
      const data = document.data();
      const restorableUntil = stringField(data, 'restorableUntil');
      if (
        restorableUntil === undefined ||
        !isUtcIsoTimestamp(restorableUntil) ||
        !OpaqueIdentifierSchema.safeParse(document.id).success
      )
        throw new ConflictError();
      last = { restorableUntil, patientId: document.id };
      // A stale timestamp on a non-archived record is not eligibility. The
      // valid position still allows a later page to continue.
      if (!hasArchivedAt(data)) continue;
      const archivedAt = stringField(data, 'archivedAt');
      const legalHold: unknown = data['legalHold'];
      if (
        archivedAt === undefined ||
        !isUtcIsoTimestamp(archivedAt) ||
        (legalHold !== undefined && typeof legalHold !== 'boolean')
      )
        throw new ConflictError();
      if (Date.parse(restorableUntil) > Date.parse(now)) continue;
      patients.push({
        patientId: document.id,
        archivedAt,
        restorableUntil,
        legalHold: legalHold === true
      });
    }
    return snapshot.size > limit && last !== undefined
      ? { patients, next: last }
      : { patients };
  }
}
