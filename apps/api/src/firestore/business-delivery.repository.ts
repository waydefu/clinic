import { createHash } from 'node:crypto';

import {
  assertMilestoneAcknowledgementAllowed,
  DomainError,
  launchDateCorrectionRefusal,
  type ApprovedBusinessDeliveryPolicy,
  type BusinessMilestoneAcknowledgements,
  type BusinessMilestoneId,
  type BusinessReportEvent
} from '@beauessence/domain';
import {
  BusinessFirstEligibleUseRecordSchema,
  BusinessMilestoneRecordSchema,
  type LaunchDateCorrectionReason
} from '@beauessence/contracts';
import type { DocumentSnapshot, Firestore } from 'firebase-admin/firestore';
import type { z } from 'zod';

import {
  BUSINESS_DELIVERY_COLLECTIONS,
  FIRST_ELIGIBLE_USE_DOC,
  MILESTONE_ACKNOWLEDGEMENTS_DOC,
  staffUsageCaptureGapDocumentId
} from '../business-delivery/usage-events.js';
import { ConflictError } from '../platform/errors/api-error.js';
import { parseStoredRecord } from './stored-record.js';

import {
  stepUpRecordFields,
  type PassedSensitiveCheck
} from '../auth/step-up/sensitive-operation-gate.js';
export const MILESTONE_ACKNOWLEDGEMENT_LOG = 'bd_milestone_acknowledgement_log';

export interface MilestoneState {
  readonly revision: number;
  readonly firstEligibleUseAt?: string;
  readonly acknowledgements: BusinessMilestoneAcknowledgements;
}

export interface AcknowledgeMilestoneCommand {
  readonly milestoneId: BusinessMilestoneId;
  readonly idempotencyKey: string;
  readonly expectedVersion: number;
  readonly evidenceRef: string;
  readonly launchDate?: string;
  /** sha256 of the server-verified staff UID. */
  readonly actorRef: string;
  /** Confirmed again as the first read of the transaction. */
  readonly check: PassedSensitiveCheck;
  readonly now: string;
  readonly policy: ApprovedBusinessDeliveryPolicy;
}

export interface CorrectLaunchDateCommand {
  readonly idempotencyKey: string;
  readonly expectedVersion: number;
  readonly launchDate: string;
  readonly reasonCode: LaunchDateCorrectionReason;
  /** sha256 of the server-verified staff UID. */
  readonly actorRef: string;
  /** Confirmed again as the first read of the transaction. */
  readonly check: PassedSensitiveCheck;
  readonly now: string;
  readonly policy: ApprovedBusinessDeliveryPolicy;
}

interface StoredAcknowledgement {
  readonly evidenceRef: string;
  readonly launchDate?: string;
  readonly acknowledgedAt: string;
  readonly actorRef: string;
  readonly idempotencyKey: string;
  readonly requestHash: string;
  readonly policyVersion: string;
}

interface StoredLaunchCorrection {
  readonly launchDate: string;
  readonly previousLaunchDate: string;
  readonly reasonCode: LaunchDateCorrectionReason;
  readonly correctedAt: string;
  readonly actorRef: string;
  readonly idempotencyKey: string;
  readonly requestHash: string;
  readonly policyVersion: string;
}

type StoredAcknowledgements = z.infer<typeof BusinessMilestoneRecordSchema>;

function readAcknowledgements(
  snapshot: DocumentSnapshot
): StoredAcknowledgements | undefined {
  return snapshot.exists
    ? parseStoredRecord(BusinessMilestoneRecordSchema, snapshot.data())
    : undefined;
}

function requestHash(command: AcknowledgeMilestoneCommand): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        command.milestoneId,
        command.evidenceRef,
        command.launchDate ?? null
      ])
    )
    .digest('hex');
}

function toDomain(
  stored: StoredAcknowledgements | undefined
): BusinessMilestoneAcknowledgements {
  const confirmedDate = stored?.formal_launch?.launchDate;
  const correctedDate = stored?.launch_corrections?.at(-1)?.launchDate;
  const acknowledgedAt = stored?.final_payment?.acknowledgedAt;
  return {
    ...(confirmedDate === undefined
      ? {}
      : {
          formalLaunch:
            correctedDate === undefined
              ? { launchDate: confirmedDate }
              : { launchDate: correctedDate, originalLaunchDate: confirmedDate }
        }),
    ...(acknowledgedAt === undefined
      ? {}
      : { finalPayment: { acknowledgedAt } })
  };
}

function isUsageEvent(value: unknown): value is {
  readonly eventId: string;
  readonly kind: 'staff_login' | 'booking_created';
  readonly eventClass: 'runtime' | 'maintenance';
  readonly occurredAt: string;
  readonly actorRef?: string;
} {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    record['schemaVersion'] === 1 &&
    typeof record['eventId'] === 'string' &&
    (record['kind'] === 'staff_login' ||
      record['kind'] === 'booking_created') &&
    (record['eventClass'] === 'runtime' ||
      record['eventClass'] === 'maintenance') &&
    typeof record['occurredAt'] === 'string'
  );
}

/**
 * Reads CP-03 usage and milestone state and applies owner confirmations.
 * Holds no business rule: completeness, classification and milestone
 * preconditions come from `@beauessence/domain`.
 */
export class FirestoreBusinessDeliveryRepository {
  public constructor(private readonly db: Firestore) {}

  /** Events in `[startAt, endAt)`; an unreadable record fails the report. */
  public async usageEventsBetween(
    startAt: string,
    endAt: string
  ): Promise<BusinessReportEvent[]> {
    const snapshot = await this.db
      .collection(BUSINESS_DELIVERY_COLLECTIONS.usageEvents)
      .where('occurredAt', '>=', startAt)
      .where('occurredAt', '<', endAt)
      .get();
    return snapshot.docs.map((document) => {
      const data: unknown = document.data();
      if (!isUsageEvent(data) || data.eventId !== document.id) {
        throw new Error('Unreadable business-delivery usage event.');
      }
      return {
        eventId: data.eventId,
        occurredAt: data.occurredAt,
        kind: data.kind,
        eventClass: data.eventClass,
        ...(data.actorRef === undefined ? {} : { actorId: data.actorRef })
      };
    });
  }

  /**
   * Capture-gap markers are presence-only evidence. Any existing document,
   * including a malformed one, makes that month incomplete.
   */
  public async hasStaffUsageCaptureGap(month: string): Promise<boolean> {
    const snapshot = await this.db
      .collection(BUSINESS_DELIVERY_COLLECTIONS.milestones)
      .doc(staffUsageCaptureGapDocumentId(month))
      .get();
    return snapshot.exists;
  }

  public async milestoneState(): Promise<MilestoneState> {
    const collection = this.db.collection(
      BUSINESS_DELIVERY_COLLECTIONS.milestones
    );
    const [firstUse, acknowledgements] = await Promise.all([
      collection.doc(FIRST_ELIGIBLE_USE_DOC).get(),
      collection.doc(MILESTONE_ACKNOWLEDGEMENTS_DOC).get()
    ]);
    const firstUseAt = firstUse.exists
      ? parseStoredRecord(BusinessFirstEligibleUseRecordSchema, firstUse.data())
          .occurredAt
      : undefined;
    const stored = readAcknowledgements(acknowledgements);
    return {
      revision: stored?.revision ?? 0,
      ...(firstUseAt === undefined ? {} : { firstEligibleUseAt: firstUseAt }),
      acknowledgements: toDomain(stored)
    };
  }

  /**
   * One transaction: optimistic version check, idempotent replay, domain
   * precondition, the acknowledgement itself and an append-only log record.
   */
  public async acknowledge(
    command: AcknowledgeMilestoneCommand
  ): Promise<{ readonly revision: number; readonly replayed: boolean }> {
    const ref = this.db
      .collection(BUSINESS_DELIVERY_COLLECTIONS.milestones)
      .doc(MILESTONE_ACKNOWLEDGEMENTS_DOC);
    const hash = requestHash(command);
    return this.db.runTransaction(async (transaction) => {
      const confirmed = await command.check.confirm(transaction);
      const snapshot = await transaction.get(ref);
      const stored = readAcknowledgements(snapshot);
      const existing = stored?.[command.milestoneId];
      if (existing?.idempotencyKey === command.idempotencyKey) {
        if (existing.requestHash !== hash) throw new ConflictError();
        return { revision: stored?.revision ?? 0, replayed: true };
      }
      const revision = stored?.revision ?? 0;
      if (revision !== command.expectedVersion) throw new ConflictError();
      assertMilestoneAcknowledgementAllowed({
        milestoneId: command.milestoneId,
        policy: command.policy,
        now: command.now,
        ...(command.launchDate === undefined
          ? {}
          : { launchDate: command.launchDate }),
        acknowledgements: toDomain(stored)
      });
      if (existing !== undefined) throw new ConflictError();

      const entry: StoredAcknowledgement = {
        evidenceRef: command.evidenceRef,
        ...(command.launchDate === undefined
          ? {}
          : { launchDate: command.launchDate }),
        acknowledgedAt: command.now,
        actorRef: command.actorRef,
        idempotencyKey: command.idempotencyKey,
        requestHash: hash,
        policyVersion: command.policy.version
      };
      const next = revision + 1;
      transaction.set(ref, {
        schemaVersion: 1,
        ...stored,
        revision: next,
        [command.milestoneId]: entry
      });
      transaction.create(
        this.db
          .collection(MILESTONE_ACKNOWLEDGEMENT_LOG)
          .doc(`${command.milestoneId}_${command.idempotencyKey}`),
        {
          schemaVersion: 1,
          milestoneId: command.milestoneId,
          revision: next,
          ...entry,
          ...stepUpRecordFields(confirmed)
        }
      );
      return { revision: next, replayed: false };
    });
  }

  /**
   * One transaction, same shape as `acknowledge`. `formal_launch` is never
   * rewritten: the correction is appended beside it and to the log.
   */
  public async correctLaunchDate(
    command: CorrectLaunchDateCommand
  ): Promise<{ readonly revision: number; readonly replayed: boolean }> {
    const ref = this.db
      .collection(BUSINESS_DELIVERY_COLLECTIONS.milestones)
      .doc(MILESTONE_ACKNOWLEDGEMENTS_DOC);
    const hash = createHash('sha256')
      .update(JSON.stringify([command.launchDate, command.reasonCode]))
      .digest('hex');
    return this.db.runTransaction(async (transaction) => {
      const confirmed = await command.check.confirm(transaction);
      const stored = readAcknowledgements(await transaction.get(ref));
      const corrections = stored?.launch_corrections ?? [];
      const revision = stored?.revision ?? 0;
      const existing = corrections.find(
        (entry) => entry.idempotencyKey === command.idempotencyKey
      );
      if (existing !== undefined) {
        if (existing.requestHash !== hash) throw new ConflictError();
        return { revision, replayed: true };
      }
      const acknowledgements = toDomain(stored);
      const refusal = launchDateCorrectionRefusal({
        now: command.now,
        launchDate: command.launchDate,
        acknowledgements
      });
      // Before the version check: a payment confirmed meanwhile also moved the
      // version, and "reload and retry" would be the wrong advice.
      if (refusal === 'final_payment_acknowledged')
        throw new ConflictError(
          undefined,
          'LAUNCH_DATE_FINAL_PAYMENT_CONFIRMED'
        );
      const current = acknowledgements.formalLaunch;
      if (current === undefined || revision !== command.expectedVersion)
        throw new ConflictError();
      if (refusal !== undefined)
        throw new DomainError(
          'INVALID_VALUE',
          'the corrected launch date must differ and not be in the future.'
        );

      const entry: StoredLaunchCorrection = {
        launchDate: command.launchDate,
        previousLaunchDate: current.launchDate,
        reasonCode: command.reasonCode,
        correctedAt: command.now,
        actorRef: command.actorRef,
        idempotencyKey: command.idempotencyKey,
        requestHash: hash,
        policyVersion: command.policy.version
      };
      const next = revision + 1;
      transaction.update(ref, {
        revision: next,
        launch_corrections: [...corrections, entry]
      });
      transaction.create(
        this.db
          .collection(MILESTONE_ACKNOWLEDGEMENT_LOG)
          .doc(`launch_correction_${command.idempotencyKey}`),
        {
          schemaVersion: 1,
          milestoneId: 'formal_launch',
          action: 'launch_date_corrected',
          revision: next,
          ...entry,
          ...stepUpRecordFields(confirmed)
        }
      );
      return { revision: next, replayed: false };
    });
  }
}
