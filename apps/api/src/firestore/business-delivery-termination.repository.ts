import { createHash, randomUUID } from 'node:crypto';

import {
  assertUtcTimestamp,
  BUSINESS_TERMINATION_IN_PROGRESS_STATES,
  DomainError,
  planBusinessTerminationOperation,
  sanitizeStructuredLog,
  summarizeBusinessReturnCoverage,
  taipeiCalendarDateOf,
  type ApprovedBusinessDeliveryPolicy,
  type BusinessTerminationState
} from '@beauessence/domain';
import {
  BusinessExportIdSchema,
  BusinessTerminationOperationLogRecordSchema,
  BusinessTerminationRecordSchema
} from '@beauessence/contracts';
import type {
  ApiErrorReason,
  BusinessTerminationAcknowledgementRequest,
  BusinessTerminationCancelReason,
  BusinessTerminationChecklistItem,
  BusinessTerminationReceipt,
  BusinessTerminationListResponse,
  BusinessTerminationResponse
} from '@beauessence/contracts';
import { NotFoundException } from '@nestjs/common';
import {
  type DocumentReference,
  type DocumentSnapshot,
  type QueryDocumentSnapshot,
  type Firestore,
  type Transaction
} from 'firebase-admin/firestore';

import {
  ConflictError,
  ServiceUnavailableError
} from '../platform/errors/api-error.js';
import {
  NOOP_STRUCTURED_LOGGER,
  type StructuredLogger
} from '../platform/runtime/structured-logger.js';
import {
  decodeStoredExportJob,
  EXPORT_COLLECTIONS
} from './business-delivery-export.repository.js';
import { parseStoredRecord } from './stored-record.js';

export const TERMINATION_COLLECTIONS = {
  records: 'bd_terminations',
  log: 'bd_termination_log',
  exportReceipts: 'bd_termination_export_receipts',
  /** One document per scope; see `create`. */
  guards: 'bd_termination_guards'
} as const;

import {
  stepUpRecordFields,
  type PassedSensitiveCheck
} from '../auth/step-up/sensitive-operation-gate.js';
const TERMINATION_ID = /^term_[a-f0-9]{40}$/;
export interface CreateTerminationCommand {
  /** Confirmed again as the first read of the transaction. */
  readonly check: PassedSensitiveCheck;
  readonly idempotencyKey: string;
  readonly noticeDate: string;
  readonly actorRef: string;
  readonly now: string;
  readonly scope: 'internal_synthetic' | 'production';
  readonly policy: ApprovedBusinessDeliveryPolicy;
}

export interface AcknowledgeTerminationCommand {
  /** Confirmed again as the first read of the transaction. */
  readonly check: PassedSensitiveCheck;
  readonly terminationId: string;
  readonly request: BusinessTerminationAcknowledgementRequest;
  readonly actorRef: string;
  readonly now: string;
  readonly scope: 'internal_synthetic' | 'production';
  readonly policy: ApprovedBusinessDeliveryPolicy;
}

export interface CloseTerminationCommand {
  /** Confirmed again as the first read of the transaction. */
  readonly check: PassedSensitiveCheck;
  readonly terminationId: string;
  readonly idempotencyKey: string;
  readonly expectedVersion: number;
  readonly actorRef: string;
  readonly now: string;
  readonly scope: 'internal_synthetic' | 'production';
  readonly policy: ApprovedBusinessDeliveryPolicy;
}

export interface CancelTerminationCommand {
  /** Confirmed again as the first read of the transaction. */
  readonly check: PassedSensitiveCheck;
  readonly terminationId: string;
  readonly idempotencyKey: string;
  readonly expectedVersion: number;
  readonly reasonCode: BusinessTerminationCancelReason;
  readonly actorRef: string;
  readonly now: string;
  readonly scope: 'internal_synthetic' | 'production';
  readonly policy: ApprovedBusinessDeliveryPolicy;
}

interface StoredTerminationReceipt {
  readonly receiptKind: 'data_return' | BusinessTerminationChecklistItem;
  readonly actorRef: string;
  readonly acknowledgedAt: string;
  readonly exportId?: string;
  readonly evidenceRef?: string;
  readonly sha256?: string;
  /**
   * What the returned export covered, copied from the export job. Absent on
   * receipts stored before these fields were recorded.
   */
  readonly from?: string;
  readonly to?: string;
  readonly rowCount?: number;
  readonly byteLength?: number;
}

interface StoredTermination {
  readonly schemaVersion: 1;
  readonly terminationId: string;
  readonly state: BusinessTerminationState;
  readonly noticeDate: string;
  readonly noticeStartedAt: string;
  readonly noticeDueAt: string;
  readonly noticeExceptionReference: null;
  readonly returnManifestReference: string | null;
  readonly recipientConfirmationReference: string | null;
  readonly returnCompletedAt: string | null;
  readonly controlledRetentionUntil: string | null;
  readonly receipts: readonly StoredTerminationReceipt[];
  readonly version: number;
  readonly createdAt: string;
  readonly createdByRef: string;
  readonly updatedAt: string;
  readonly closeReviewRequestedAt: string | null;
  /** Written once, when the notice is cancelled. */
  readonly cancellation?: {
    readonly cancelledAt: string;
    readonly cancelledByRef: string;
    readonly reasonCode: BusinessTerminationCancelReason;
  };
  readonly policyVersion: string;
  readonly scope: 'internal_synthetic' | 'production';
}

interface StoredOperationLog {
  readonly schemaVersion: 1;
  readonly terminationId: string;
  readonly action:
    'created' | 'acknowledged' | 'close_review_requested' | 'cancelled';
  readonly actorRef: string;
  readonly at: string;
  readonly idempotencyKeyHash: string;
  readonly version: number;
  readonly requestHash: string;
  readonly result: BusinessTerminationResponse;
  readonly stepUpId?: string;
  readonly factorVersion?: number;
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function requestHash(value: unknown): string {
  return sha256(JSON.stringify(value));
}

function assertPolicyScope(
  policy: ApprovedBusinessDeliveryPolicy,
  scope: 'internal_synthetic' | 'production'
): void {
  if (!(policy.applicableScopes as readonly string[]).includes(scope)) {
    throw new ConflictError();
  }
}

function terminationIdFor(idempotencyKey: string): string {
  return `term_${sha256(`bd-termination:${idempotencyKey}`).slice(0, 40)}`;
}

function operationLogId(
  action: string,
  terminationId: string,
  idempotencyKey: string
): string {
  return `${action}_${sha256(`${terminationId}:${idempotencyKey}`).slice(0, 40)}`;
}

function operationRequestId(
  action: string,
  terminationId: string,
  idempotencyKey: string
): string {
  return `termreq_${sha256(`${action}:${terminationId}:${idempotencyKey}`).slice(0, 48)}`;
}

function readTermination(snapshot: DocumentSnapshot): StoredTermination {
  // Legacy documents may lack schemaVersion; nothing reads it.
  return parseStoredRecord(
    BusinessTerminationRecordSchema,
    snapshot.data()
  ) as StoredTermination;
}

function replay<T>(
  snapshot: DocumentSnapshot,
  expectedHash: string
): { readonly found: false } | { readonly found: true; readonly result: T } {
  if (!snapshot.exists) return { found: false };
  const existing = parseStoredRecord(
    BusinessTerminationOperationLogRecordSchema,
    snapshot.data()
  );
  if (existing.requestHash !== expectedHash) throw new ConflictError();
  return { found: true, result: existing.result as T };
}

/** Undefined when the stored job cannot be read; the caller refuses it. */
function exportForAcknowledgement(data: unknown, exportId: string) {
  try {
    return decodeStoredExportJob(data, exportId);
  } catch (error) {
    // Firestore reads happen outside this decoder catch.
    if (error instanceof DomainError || error instanceof ConflictError)
      return undefined;
    throw error;
  }
}

const isClosed = (record: StoredTermination) =>
  record.state === 'manual_close_review' || record.state === 'cancelled';

/** `2030年11月19日 12:00`, Taipei, as the case shows its own dates. */
function taipeiMinute(isoUtc: string): string {
  const [date, time] = new Date(Date.parse(isoUtc) + 8 * 60 * 60 * 1000)
    .toISOString()
    .split('T') as [string, string];
  const [year, month, day] = date.split('-').map(Number);
  return `${year}年${month}月${day}日 ${time.slice(0, 5)}`;
}

/** Why this case takes no acknowledgement at all now, or undefined. */
function caseRefusal(
  record: StoredTermination,
  now: string,
  policy: ApprovedBusinessDeliveryPolicy
): ConflictError | undefined {
  if (isClosed(record))
    return new ConflictError(undefined, 'TERMINATION_CASE_CLOSED');
  if (
    record.state === 'termination_pending' &&
    Date.parse(now) < Date.parse(record.noticeDueAt)
  )
    return new ConflictError(
      undefined,
      'TERMINATION_NOTICE_NOT_DUE',
      `通知期還沒滿，${taipeiMinute(record.noticeDueAt)} 起才能登記。匯出檔要在匯出後 ${policy.export.fileRetentionDays} 天內登記簽收，太早匯出的，期滿後請重新匯出一份。`
    );
  return undefined;
}

/**
 * Why this export cannot be signed for on this case, or undefined. What staff
 * cannot put right themselves comes first, and an export already signed for is
 * never answered with "export again": a further receipt restarts retention.
 */
function exportReceiptRefusal(
  exportData: ReturnType<typeof decodeStoredExportJob>,
  now: string,
  existingReceipt: StoredTerminationReceipt | undefined,
  signedElsewhere: boolean
): ApiErrorReason | undefined {
  if (
    existingReceipt !== undefined &&
    existingReceipt.sha256 !== exportData.sha256
  )
    return 'TERMINATION_EXPORT_MISMATCH';
  const unusable =
    exportData.revokedAt !== null
      ? 'TERMINATION_EXPORT_REVOKED'
      : Date.parse(now) >= exportData.purgeAt.toMillis()
        ? 'TERMINATION_EXPORT_PURGED'
        : exportData.downloadCount < 1
          ? 'TERMINATION_EXPORT_NOT_DOWNLOADED'
          : undefined;
  if (existingReceipt !== undefined)
    return unusable && 'TERMINATION_EXPORT_ALREADY_SIGNED';
  return signedElsewhere ? 'TERMINATION_EXPORT_ALREADY_SIGNED' : unusable;
}

const LIST_PAGE = 50;
const LIST_SCAN_CAP = 500;
/** Stable code: the case list stopped at the scan cap and may be incomplete. */
export const TERMINATION_LIST_SCAN_CAPPED_CODE = 'TERMINATION_LIST_SCAN_CAPPED';
export const TERMINATION_LIST_UNREADABLE_CODE =
  'TERMINATION_LIST_RECORD_UNREADABLE';

function receiptsFor(record: StoredTermination): BusinessTerminationReceipt[] {
  return record.receipts.map((receipt) =>
    receipt.receiptKind === 'data_return'
      ? {
          receiptKind: 'data_return',
          exportId: receipt.exportId!,
          actorRef: receipt.actorRef,
          acknowledgedAt: receipt.acknowledgedAt,
          sha256: receipt.sha256!,
          ...(receipt.from === undefined ? {} : { from: receipt.from }),
          ...(receipt.to === undefined ? {} : { to: receipt.to }),
          ...(receipt.rowCount === undefined
            ? {}
            : { rowCount: receipt.rowCount }),
          ...(receipt.byteLength === undefined
            ? {}
            : { byteLength: receipt.byteLength })
        }
      : {
          receiptKind: receipt.receiptKind,
          evidenceRef: receipt.evidenceRef!,
          actorRef: receipt.actorRef,
          acknowledgedAt: receipt.acknowledgedAt
        }
  );
}

const CHECKLIST_ITEMS: readonly BusinessTerminationChecklistItem[] = [
  'backup_disposition',
  'audit_disposition',
  'access_revocation'
];

function closeMissingSteps(
  record: StoredTermination,
  now: string
): BusinessTerminationResponse['closeReadiness']['missingSteps'] {
  const missing: BusinessTerminationResponse['closeReadiness']['missingSteps'] =
    [];
  if (!record.receipts.some((receipt) => receipt.receiptKind === 'data_return'))
    missing.push('data_return');
  if (record.controlledRetentionUntil === null) {
    missing.push('controlled_copy_retention');
  } else {
    assertUtcTimestamp(now, 'now');
    assertUtcTimestamp(
      record.controlledRetentionUntil,
      'controlledRetentionUntil'
    );
    if (Date.parse(now) < Date.parse(record.controlledRetentionUntil))
      missing.push('controlled_copy_retention');
  }
  for (const item of CHECKLIST_ITEMS) {
    if (!record.receipts.some((receipt) => receipt.receiptKind === item))
      missing.push(item);
  }
  return missing;
}

function view(
  record: StoredTermination,
  now: string,
  replayed?: boolean
): BusinessTerminationResponse {
  const missingSteps = closeMissingSteps(record, now);
  return {
    terminationId: record.terminationId,
    state: record.state as BusinessTerminationResponse['state'],
    noticeDate: record.noticeDate,
    noticeStartedAt: record.noticeStartedAt,
    noticeDueAt: record.noticeDueAt,
    controlledRetentionUntil: record.controlledRetentionUntil,
    version: record.version,
    receipts: receiptsFor(record),
    closeReadiness: {
      ready: missingSteps.length === 0,
      missingSteps
    },
    ...(record.cancellation === undefined
      ? {}
      : {
          cancellation: {
            cancelledAt: record.cancellation.cancelledAt,
            reasonCode: record.cancellation.reasonCode
          }
        }),
    ...(replayed === undefined ? {} : { replayed })
  };
}

function planProof(input: {
  readonly scope: 'internal_synthetic' | 'production';
  readonly requestId: string;
  readonly actorRef: string;
  readonly reauthenticated: boolean;
}) {
  return {
    scopeId: input.scope,
    requestId: input.requestId,
    authorizationReference: input.actorRef,
    reauthenticationReference: input.actorRef,
    authorized: true,
    reauthenticated: input.reauthenticated
  } as const;
}

function terminationPlan(input: {
  readonly operation:
    | 'open_notice'
    | 'cancel_notice'
    | 'record_return'
    | 'record_additional_return'
    | 'start_controlled_retention'
    | 'request_manual_close_review';
  readonly record: StoredTermination;
  readonly requestId: string;
  readonly now: string;
  readonly scope: 'internal_synthetic' | 'production';
  readonly actorRef: string;
  readonly reauthenticated: boolean;
  readonly policy: ApprovedBusinessDeliveryPolicy;
  readonly returnManifestReference?: string | null;
  readonly recipientConfirmationReference?: string | null;
  readonly returnCompletedAt?: string | null;
  readonly backupDispositionConfirmed?: boolean;
  readonly auditDispositionConfirmed?: boolean;
}) {
  try {
    return planBusinessTerminationOperation({
      operation: input.operation,
      terminationId: input.record.terminationId,
      requestId: input.requestId,
      state: input.record.state,
      nowAt: input.now,
      noticeStartedAt: input.record.noticeStartedAt,
      noticeDueAt: input.record.noticeDueAt,
      noticeExceptionReference: null,
      returnManifestReference:
        input.returnManifestReference ?? input.record.returnManifestReference,
      recipientConfirmationReference:
        input.recipientConfirmationReference ??
        input.record.recipientConfirmationReference,
      returnCompletedAt:
        input.returnCompletedAt ?? input.record.returnCompletedAt,
      controlledRetentionUntil: input.record.controlledRetentionUntil,
      ...(input.backupDispositionConfirmed === undefined
        ? {}
        : { backupDispositionConfirmed: input.backupDispositionConfirmed }),
      ...(input.auditDispositionConfirmed === undefined
        ? {}
        : { auditDispositionConfirmed: input.auditDispositionConfirmed }),
      policy: input.policy.termination,
      proof: planProof({
        scope: input.scope,
        requestId: input.requestId,
        actorRef: input.actorRef,
        reauthenticated: input.reauthenticated
      })
    });
  } catch (error) {
    if (error instanceof DomainError) throw new ConflictError();
    throw error;
  }
}

function writeOperationLog(
  transaction: Transaction,
  reference: DocumentReference,
  input: Omit<StoredOperationLog, 'schemaVersion'>
): void {
  transaction.create(reference, { schemaVersion: 1, ...input });
}

/** CP-07 state, receipts, optimistic version and append-only audit in Firestore transactions. */
export class FirestoreBusinessTerminationRepository {
  public constructor(
    private readonly db: Firestore,
    private readonly logger: StructuredLogger = NOOP_STRUCTURED_LOGGER
  ) {}

  /**
   * One case in progress per scope. The case documents are the only truth, so
   * cases stored before this rule count as they are and are never changed
   * here. Every create also reads and writes the scope's guard document:
   * Firestore locks the documents a transaction reads, and a case another
   * request is still adding is not one of them.
   */
  public async create(
    command: CreateTerminationCommand
  ): Promise<BusinessTerminationResponse> {
    assertPolicyScope(command.policy, command.scope);
    const terminationId = terminationIdFor(command.idempotencyKey);
    const recordRef = this.db
      .collection(TERMINATION_COLLECTIONS.records)
      .doc(terminationId);
    const logRef = this.db
      .collection(TERMINATION_COLLECTIONS.log)
      .doc(operationLogId('create', terminationId, command.idempotencyKey));
    const guardRef = this.db
      .collection(TERMINATION_COLLECTIONS.guards)
      .doc(command.scope);
    const hash = requestHash(['create', command.noticeDate]);

    return this.db.runTransaction(async (transaction) => {
      const confirmed = await command.check.confirm(transaction);
      const [existingLog, existingRecord] = await transaction.getAll(
        logRef,
        recordRef,
        guardRef
      );
      if (existingRecord!.exists) {
        const stored = readTermination(existingRecord!);
        if (
          stored.terminationId !== terminationId ||
          stored.scope !== command.scope
        ) {
          throw new ConflictError();
        }
      }
      const previous = replay<BusinessTerminationResponse>(existingLog!, hash);
      if (previous.found) {
        if (!existingRecord!.exists) throw new ConflictError();
        // Cancelled since: the first answer would name a notice that is not
        // running any more.
        const current = readTermination(existingRecord!);
        return current.state === 'cancelled'
          ? view(current, command.now, true)
          : { ...previous.result, replayed: true };
      }
      if (existingRecord!.exists) throw new ConflictError();
      if (command.noticeDate !== taipeiCalendarDateOf(command.now)) {
        throw new DomainError(
          'INVALID_VALUE',
          'noticeDate must be the current Taipei calendar date.'
        );
      }
      // Filtered here so no composite index is needed. The fields are read
      // as stored: a damaged case in progress still blocks a second one.
      const inProgress = await transaction.get(
        this.db
          .collection(TERMINATION_COLLECTIONS.records)
          .where('state', 'in', [...BUSINESS_TERMINATION_IN_PROGRESS_STATES])
      );
      if (inProgress.docs.some((doc) => doc.get('scope') === command.scope))
        throw new ConflictError(undefined, 'TERMINATION_ALREADY_OPEN');

      const requestId = operationRequestId(
        'create',
        terminationId,
        command.idempotencyKey
      );
      const planned = planBusinessTerminationOperation({
        operation: 'open_notice',
        terminationId,
        requestId,
        state: 'active',
        nowAt: command.now,
        policy: command.policy.termination,
        proof: planProof({
          scope: command.scope,
          requestId,
          actorRef: command.actorRef,
          reauthenticated: confirmed.reauthenticated
        })
      });
      const record: StoredTermination = {
        schemaVersion: 1,
        terminationId,
        state: planned.resultingState,
        noticeDate: command.noticeDate,
        noticeStartedAt: planned.noticeStartedAt!,
        noticeDueAt: planned.noticeDueAt!,
        noticeExceptionReference: null,
        returnManifestReference: null,
        recipientConfirmationReference: null,
        returnCompletedAt: null,
        controlledRetentionUntil: null,
        receipts: [],
        version: 1,
        createdAt: command.now,
        createdByRef: command.actorRef,
        updatedAt: command.now,
        closeReviewRequestedAt: null,
        policyVersion: command.policy.version,
        scope: command.scope
      };
      const response = view(record, command.now);
      transaction.create(recordRef, record);
      transaction.set(guardRef, {
        schemaVersion: 1,
        scope: command.scope,
        terminationId,
        updatedAt: command.now
      });
      writeOperationLog(transaction, logRef, {
        terminationId,
        action: 'created',
        actorRef: command.actorRef,
        ...stepUpRecordFields(confirmed),
        at: command.now,
        idempotencyKeyHash: sha256(command.idempotencyKey),
        version: record.version,
        requestHash: hash,
        result: response
      });
      return response;
    });
  }

  public async get(
    terminationId: string,
    now: string,
    scope: 'internal_synthetic' | 'production'
  ): Promise<BusinessTerminationResponse | undefined> {
    if (!TERMINATION_ID.test(terminationId)) return undefined;
    const snapshot = await this.db
      .collection(TERMINATION_COLLECTIONS.records)
      .doc(terminationId)
      .get();
    if (!snapshot.exists) return undefined;
    const record = readTermination(snapshot);
    if (record.scope !== scope) return undefined;
    const returns = record.receipts.filter(
      (receipt) => receipt.receiptKind === 'data_return'
    );
    // Only here: a derived summary does not belong in the stored log results.
    return {
      ...view(record, now),
      ...(returns.length === 0
        ? {}
        : { returnCoverage: summarizeBusinessReturnCoverage(returns) })
    };
  }

  /**
   * Newest first, one-field order (no composite index). The scope is filtered
   * in memory, so the read continues page by page until `limit` cases of this
   * scope are found or the collection ends. When more records remain after
   * LIST_SCAN_CAP documents it returns the cases found so far and logs that
   * the list may be short; with none found it fails, because an empty list
   * would read as "no such case". One damaged record is left out the same way,
   * so it cannot hide the readable cases; opening it directly still fails.
   */
  public async list(
    scope: 'internal_synthetic' | 'production',
    limit: number
  ): Promise<BusinessTerminationListResponse['terminations']> {
    const found: StoredTermination[] = [];
    let scanned = 0;
    let unreadable = false;
    let last: QueryDocumentSnapshot | undefined;
    while (found.length < limit) {
      const ordered = this.db
        .collection(TERMINATION_COLLECTIONS.records)
        .orderBy('createdAt', 'desc');
      const snapshot = await (
        last === undefined ? ordered : ordered.startAfter(last)
      )
        .limit(LIST_PAGE)
        .get();
      if (scanned >= LIST_SCAN_CAP && snapshot.docs.length > 0) {
        if (found.length === 0) throw new ServiceUnavailableError();
        this.warnListShort(TERMINATION_LIST_SCAN_CAPPED_CODE);
        break;
      }
      for (const doc of snapshot.docs) {
        scanned += 1;
        last = doc;
        let record: StoredTermination;
        try {
          record = readTermination(doc);
        } catch {
          unreadable = true;
          continue;
        }
        if (record.scope === scope && found.length < limit) found.push(record);
      }
      if (snapshot.docs.length < LIST_PAGE) break;
    }
    if (unreadable) {
      if (found.length === 0) throw new ConflictError();
      this.warnListShort(TERMINATION_LIST_UNREADABLE_CODE);
    }
    return found.map((record) => ({
      terminationId: record.terminationId,
      state: record.state as BusinessTerminationResponse['state'],
      noticeDate: record.noticeDate,
      noticeDueAt: record.noticeDueAt
    }));
  }

  /** Stable code only: no case id, date or count. */
  private warnListShort(errorCode: string): void {
    try {
      this.logger.emit(
        sanitizeStructuredLog({
          timestamp: new Date().toISOString(),
          environment: 'internal_test',
          service: 'api',
          correlationId: randomUUID(),
          operation: 'business_termination_list',
          result: 'error',
          errorCode,
          durationMs: 0,
          retryState: 'none'
        })
      );
    } catch {
      // Logging must never change the list response.
    }
  }

  public async acknowledge(
    command: AcknowledgeTerminationCommand
  ): Promise<BusinessTerminationResponse> {
    assertPolicyScope(command.policy, command.scope);
    if (!TERMINATION_ID.test(command.terminationId))
      throw new NotFoundException();
    const request = command.request;
    const actionHash = requestHash([
      'acknowledge',
      request.receiptKind,
      request.receiptKind === 'data_return'
        ? request.exportId
        : request.evidenceRef
    ]);
    const requestId = operationRequestId(
      'acknowledge',
      command.terminationId,
      request.idempotencyKey
    );
    const recordRef = this.db
      .collection(TERMINATION_COLLECTIONS.records)
      .doc(command.terminationId);
    const logRef = this.db
      .collection(TERMINATION_COLLECTIONS.log)
      .doc(
        operationLogId('ack', command.terminationId, request.idempotencyKey)
      );
    const exportRef =
      request.receiptKind === 'data_return' &&
      BusinessExportIdSchema.safeParse(request.exportId).success
        ? this.db.collection(EXPORT_COLLECTIONS.jobs).doc(request.exportId)
        : undefined;
    const exportReceiptRef =
      request.receiptKind === 'data_return' &&
      BusinessExportIdSchema.safeParse(request.exportId).success
        ? this.db
            .collection(TERMINATION_COLLECTIONS.exportReceipts)
            .doc(request.exportId)
        : undefined;
    if (request.receiptKind === 'data_return' && exportRef === undefined)
      throw new ConflictError(undefined, 'TERMINATION_EXPORT_NOT_FOUND');

    return this.db.runTransaction(async (transaction) => {
      const confirmed = await command.check.confirm(transaction);
      const references = [recordRef, logRef];
      if (exportRef !== undefined) references.push(exportRef);
      if (exportReceiptRef !== undefined) references.push(exportReceiptRef);
      const snapshots = await transaction.getAll(...references);
      const [recordSnapshot, logSnapshot, exportSnapshot] = snapshots;
      if (!recordSnapshot!.exists) throw new NotFoundException();
      const record = readTermination(recordSnapshot!);
      if (
        record.terminationId !== command.terminationId ||
        record.scope !== command.scope
      ) {
        throw new ConflictError();
      }
      const previous = replay<BusinessTerminationResponse>(
        logSnapshot!,
        actionHash
      );
      if (previous.found) return { ...previous.result, replayed: true };

      if (request.receiptKind !== 'data_return') {
        if (
          record.state !== 'controlled_retention' ||
          record.returnCompletedAt === null
        ) {
          throw (
            caseRefusal(record, command.now, command.policy) ??
            new ConflictError(
              undefined,
              record.state === 'termination_pending'
                ? 'TERMINATION_RETURN_REQUIRED'
                : undefined
            )
          );
        }
        const existingReceipt = record.receipts.find(
          (receipt) => receipt.receiptKind === request.receiptKind
        );
        if (existingReceipt !== undefined) {
          // Receipts are only ever added, so there is no way to correct one.
          if (existingReceipt.evidenceRef !== request.evidenceRef)
            throw new ConflictError(undefined, 'TERMINATION_RECEIPT_EXISTS');
          const response = view(record, command.now, true);
          writeOperationLog(transaction, logRef, {
            terminationId: command.terminationId,
            action: 'acknowledged',
            actorRef: command.actorRef,
            ...stepUpRecordFields(confirmed),
            at: command.now,
            idempotencyKeyHash: sha256(request.idempotencyKey),
            version: response.version,
            requestHash: actionHash,
            result: response
          });
          return response;
        }
        const receipt: StoredTerminationReceipt = {
          receiptKind: request.receiptKind,
          evidenceRef: request.evidenceRef,
          actorRef: command.actorRef,
          acknowledgedAt: command.now
        };
        const updated: StoredTermination = {
          ...record,
          receipts: [...record.receipts, receipt],
          version: record.version + 1,
          updatedAt: command.now
        };
        const response = view(updated, command.now);
        transaction.update(recordRef, {
          receipts: updated.receipts,
          version: updated.version,
          updatedAt: updated.updatedAt
        });
        writeOperationLog(transaction, logRef, {
          terminationId: command.terminationId,
          action: 'acknowledged',
          actorRef: command.actorRef,
          ...stepUpRecordFields(confirmed),
          at: command.now,
          idempotencyKeyHash: sha256(request.idempotencyKey),
          version: response.version,
          requestHash: actionHash,
          result: response
        });
        return response;
      }

      // New acknowledgement evidence uses the same persisted-job decoder as
      // export reads and writes. The exact operation replay above stays valid
      // even after the file is purged; no new download is required to sign an
      // already downloaded export whose download window has expired.
      // What staff cannot put right comes first: a closed case, an unreadable
      // export, a notice still running. Then what they can: the export itself.
      const refusedCase = caseRefusal(record, command.now, command.policy);
      if (!exportSnapshot?.exists)
        throw (
          refusedCase ??
          new ConflictError(undefined, 'TERMINATION_EXPORT_NOT_FOUND')
        );
      const exportData = exportForAcknowledgement(
        exportSnapshot.data(),
        request.exportId
      );
      if (exportData === undefined)
        throw new ConflictError(
          undefined,
          isClosed(record)
            ? 'TERMINATION_CASE_CLOSED'
            : 'TERMINATION_EXPORT_UNREADABLE'
        );
      const { from, to, rowCount, byteLength } = exportData;
      const coverage = { from, to, rowCount, byteLength };

      // Data too long for one export is returned in several. The same export
      // sent again is the receipt already on file, not another one.
      const returns = record.receipts.filter(
        (receipt) => receipt.receiptKind === 'data_return'
      );
      const existingReceipt = returns.find(
        (receipt) => receipt.exportId === request.exportId
      );
      const refusal = exportReceiptRefusal(
        exportData,
        command.now,
        existingReceipt,
        snapshots[3]?.exists === true
      );
      if (existingReceipt !== undefined && refusal === undefined) {
        const response = view(record, command.now, true);
        writeOperationLog(transaction, logRef, {
          terminationId: command.terminationId,
          action: 'acknowledged',
          actorRef: command.actorRef,
          ...stepUpRecordFields(confirmed),
          at: command.now,
          idempotencyKeyHash: sha256(request.idempotencyKey),
          version: response.version,
          requestHash: actionHash,
          result: response
        });
        return response;
      }
      if (refusedCase !== undefined) throw refusedCase;

      const recipientConfirmationReference = `receipt_${sha256(`${command.terminationId}:${request.idempotencyKey}`).slice(0, 40)}`;
      const common = {
        requestId,
        now: command.now,
        scope: command.scope,
        actorRef: command.actorRef,
        reauthenticated: confirmed.reauthenticated,
        policy: command.policy,
        returnManifestReference: request.exportId,
        recipientConfirmationReference
      } as const;
      let planned;
      if (returns.length > 0) {
        planned = terminationPlan({
          ...common,
          record,
          operation: 'record_additional_return'
        });
      } else {
        const returned = terminationPlan({
          ...common,
          record,
          returnCompletedAt: command.now,
          operation: 'record_return'
        });
        planned = terminationPlan({
          ...common,
          record: {
            ...record,
            state: returned.resultingState,
            returnCompletedAt: returned.returnCompletedAt
          },
          operation: 'start_controlled_retention'
        });
      }
      if (refusal !== undefined) throw new ConflictError(undefined, refusal);
      const receipt: StoredTerminationReceipt = {
        receiptKind: 'data_return',
        exportId: request.exportId,
        actorRef: command.actorRef,
        acknowledgedAt: command.now,
        sha256: exportData.sha256,
        ...coverage
      };
      const updated: StoredTermination = {
        ...record,
        state: planned.resultingState,
        returnManifestReference: planned.returnManifestReference,
        recipientConfirmationReference: planned.recipientConfirmationReference,
        returnCompletedAt: planned.returnCompletedAt,
        controlledRetentionUntil: planned.controlledRetentionUntil,
        receipts: [...record.receipts, receipt],
        version: record.version + 1,
        updatedAt: command.now
      };
      const response = view(updated, command.now);
      transaction.update(recordRef, {
        state: updated.state,
        returnManifestReference: updated.returnManifestReference,
        recipientConfirmationReference: updated.recipientConfirmationReference,
        returnCompletedAt: updated.returnCompletedAt,
        controlledRetentionUntil: updated.controlledRetentionUntil,
        receipts: updated.receipts,
        version: updated.version,
        updatedAt: updated.updatedAt
      });
      transaction.create(exportReceiptRef!, {
        schemaVersion: 1,
        exportId: request.exportId,
        terminationId: command.terminationId,
        actorRef: command.actorRef,
        acknowledgedAt: command.now,
        sha256: exportData.sha256,
        ...coverage
      });
      writeOperationLog(transaction, logRef, {
        terminationId: command.terminationId,
        action: 'acknowledged',
        actorRef: command.actorRef,
        ...stepUpRecordFields(confirmed),
        at: command.now,
        idempotencyKeyHash: sha256(request.idempotencyKey),
        version: response.version,
        requestHash: actionHash,
        result: response
      });
      return response;
    });
  }

  public async close(
    command: CloseTerminationCommand
  ): Promise<BusinessTerminationResponse> {
    assertPolicyScope(command.policy, command.scope);
    if (!TERMINATION_ID.test(command.terminationId))
      throw new NotFoundException();
    const recordRef = this.db
      .collection(TERMINATION_COLLECTIONS.records)
      .doc(command.terminationId);
    const logRef = this.db
      .collection(TERMINATION_COLLECTIONS.log)
      .doc(
        operationLogId('close', command.terminationId, command.idempotencyKey)
      );
    const hash = requestHash(['close', command.expectedVersion]);

    return this.db.runTransaction(async (transaction) => {
      const confirmed = await command.check.confirm(transaction);
      const [recordSnapshot, logSnapshot] = await transaction.getAll(
        recordRef,
        logRef
      );
      if (!recordSnapshot!.exists) throw new NotFoundException();
      const record = readTermination(recordSnapshot!);
      if (
        record.terminationId !== command.terminationId ||
        record.scope !== command.scope
      ) {
        throw new ConflictError();
      }
      const previous = replay<BusinessTerminationResponse>(logSnapshot!, hash);
      if (previous.found) return { ...previous.result, replayed: true };
      if (record.version !== command.expectedVersion) {
        throw new ConflictError();
      }
      const missingSteps = closeMissingSteps(record, command.now);
      if (missingSteps.length > 0) throw new ConflictError(missingSteps);

      const requestId = operationRequestId(
        'close',
        command.terminationId,
        command.idempotencyKey
      );
      const planned = terminationPlan({
        operation: 'request_manual_close_review',
        record,
        requestId,
        now: command.now,
        scope: command.scope,
        actorRef: command.actorRef,
        reauthenticated: confirmed.reauthenticated,
        policy: command.policy,
        backupDispositionConfirmed: record.receipts.some(
          (receipt) => receipt.receiptKind === 'backup_disposition'
        ),
        auditDispositionConfirmed: record.receipts.some(
          (receipt) => receipt.receiptKind === 'audit_disposition'
        )
      });
      if (planned.idempotency === 'already_applied') {
        const response = view(record, command.now, true);
        writeOperationLog(transaction, logRef, {
          terminationId: command.terminationId,
          action: 'close_review_requested',
          actorRef: command.actorRef,
          ...stepUpRecordFields(confirmed),
          at: command.now,
          idempotencyKeyHash: sha256(command.idempotencyKey),
          version: response.version,
          requestHash: hash,
          result: response
        });
        return response;
      }
      const updated: StoredTermination = {
        ...record,
        state: planned.resultingState,
        version: record.version + 1,
        updatedAt: command.now,
        closeReviewRequestedAt: command.now
      };
      const response = view(updated, command.now);
      transaction.update(recordRef, {
        state: updated.state,
        version: updated.version,
        updatedAt: updated.updatedAt,
        closeReviewRequestedAt: updated.closeReviewRequestedAt
      });
      writeOperationLog(transaction, logRef, {
        terminationId: command.terminationId,
        action: 'close_review_requested',
        actorRef: command.actorRef,
        ...stepUpRecordFields(confirmed),
        at: command.now,
        idempotencyKeyHash: sha256(command.idempotencyKey),
        version: response.version,
        requestHash: hash,
        result: response
      });
      return response;
    });
  }

  /** Only a notice whose data return has not started can be cancelled. */
  public async cancel(
    command: CancelTerminationCommand
  ): Promise<BusinessTerminationResponse> {
    assertPolicyScope(command.policy, command.scope);
    if (!TERMINATION_ID.test(command.terminationId))
      throw new NotFoundException();
    const recordRef = this.db
      .collection(TERMINATION_COLLECTIONS.records)
      .doc(command.terminationId);
    const logRef = this.db
      .collection(TERMINATION_COLLECTIONS.log)
      .doc(
        operationLogId('cancel', command.terminationId, command.idempotencyKey)
      );
    const hash = requestHash([
      'cancel',
      command.expectedVersion,
      command.reasonCode
    ]);

    return this.db.runTransaction(async (transaction) => {
      const confirmed = await command.check.confirm(transaction);
      const [recordSnapshot, logSnapshot] = await transaction.getAll(
        recordRef,
        logRef
      );
      if (!recordSnapshot!.exists) throw new NotFoundException();
      const record = readTermination(recordSnapshot!);
      if (
        record.terminationId !== command.terminationId ||
        record.scope !== command.scope
      ) {
        throw new ConflictError();
      }
      const previous = replay<BusinessTerminationResponse>(logSnapshot!, hash);
      if (previous.found) return { ...previous.result, replayed: true };
      if (record.state === 'cancelled') throw new ConflictError();
      // Before the version, so a return recorded meanwhile gives its reason.
      if (record.state !== 'termination_pending' || record.receipts.length > 0)
        throw new ConflictError(undefined, 'TERMINATION_NOT_CANCELLABLE');
      if (record.version !== command.expectedVersion) throw new ConflictError();

      const planned = terminationPlan({
        operation: 'cancel_notice',
        record,
        requestId: operationRequestId(
          'cancel',
          command.terminationId,
          command.idempotencyKey
        ),
        now: command.now,
        scope: command.scope,
        actorRef: command.actorRef,
        reauthenticated: confirmed.reauthenticated,
        policy: command.policy
      });
      const cancellation = {
        cancelledAt: command.now,
        cancelledByRef: command.actorRef,
        reasonCode: command.reasonCode
      };
      const updated: StoredTermination = {
        ...record,
        state: planned.resultingState,
        version: record.version + 1,
        updatedAt: command.now,
        cancellation
      };
      const response = view(updated, command.now);
      transaction.update(recordRef, {
        state: updated.state,
        version: updated.version,
        updatedAt: updated.updatedAt,
        cancellation
      });
      writeOperationLog(transaction, logRef, {
        terminationId: command.terminationId,
        action: 'cancelled',
        actorRef: command.actorRef,
        ...stepUpRecordFields(confirmed),
        at: command.now,
        idempotencyKeyHash: sha256(command.idempotencyKey),
        version: response.version,
        requestHash: hash,
        result: response
      });
      return response;
    });
  }
}
