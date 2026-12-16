import { randomUUID } from 'node:crypto';

import {
  IdempotencyRecordV1Schema,
  MAX_CONSULTANTS,
  type Consultant
} from '@beauessence/contracts';
import {
  assertIdempotencyContext,
  planAuditEvent,
  planIdempotencyRecord,
  resolveIdempotencyReplay,
  sanitizeStructuredLog,
  type AuditAction,
  type AuditConsultantState,
  type IdempotencyContext
} from '@beauessence/domain';
import type {
  DocumentSnapshot,
  Firestore,
  Transaction
} from 'firebase-admin/firestore';

import {
  parseStoredConsultant,
  type ConsultantRepositoryPort,
  type CreateConsultantCommand,
  type UpdateConsultantCommand
} from '../consultants/consultant.repository-port.js';
import { ConflictError } from '../platform/errors/api-error.js';
import {
  NOOP_STRUCTURED_LOGGER,
  type StructuredLogger
} from '../platform/runtime/structured-logger.js';
import { COLLECTIONS } from './booking/collections.js';

/**
 * `consultants/{consultantId}`: the one place a consultant's name is stored.
 * Appointments, audit events and idempotency records keep the opaque id only.
 */
export class FirestoreConsultantRepository implements ConsultantRepositoryPort {
  public constructor(
    private readonly db: Firestore,
    private readonly logger: StructuredLogger = NOOP_STRUCTURED_LOGGER
  ) {}

  public async list(): Promise<readonly Consultant[]> {
    const snapshot = await this.roster().limit(MAX_CONSULTANTS).get();
    return snapshot.docs.flatMap((document) => this.read(document) ?? []);
  }

  public async readNames(
    ids: readonly string[]
  ): Promise<ReadonlyMap<string, string>> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return new Map<string, string>();
    const documents = await this.db.getAll(
      ...unique.map((id) => this.roster().doc(id))
    );
    return new Map(
      documents.flatMap((document) => {
        // An assigned id with no roster entry is shown as "name unreadable".
        if (!document.exists) this.warn('CONSULTANT_RECORD_MISSING');
        const consultant = this.read(document);
        return consultant === undefined
          ? []
          : [[consultant.consultantId, consultant.displayName] as const];
      })
    );
  }

  public async create(command: CreateConsultantCommand): Promise<Consultant> {
    const idempotencyRef = this.idempotencyRef(command.idempotency, command);
    return this.db.runTransaction(async (transaction) => {
      const replayedId = this.replayOf(
        await transaction.get(idempotencyRef),
        command.idempotency
      );
      const consultant = {
        consultantId: replayedId ?? command.consultantId,
        displayName: command.displayName,
        active: true
      };
      if (replayedId !== undefined) return consultant;
      // A query read, so two creates racing for the last place conflict.
      const existing = await transaction.get(
        this.roster().limit(MAX_CONSULTANTS)
      );
      if (existing.size >= MAX_CONSULTANTS)
        throw new ConflictError(undefined, 'CONSULTANT_LIST_FULL');

      transaction.create(this.roster().doc(command.consultantId), {
        schemaVersion: 1,
        displayName: command.displayName,
        active: true,
        createdAt: command.requestedAt,
        updatedAt: command.requestedAt
      });
      this.writeEvidence(transaction, command, 'consultant_created', null, {
        active: true
      });
      return consultant;
    });
  }

  public async update(
    command: UpdateConsultantCommand
  ): Promise<Consultant | undefined> {
    const idempotencyRef = this.idempotencyRef(command.idempotency, command);
    const ref = this.roster().doc(command.consultantId);
    return this.db.runTransaction(async (transaction) => {
      const replayedId = this.replayOf(
        await transaction.get(idempotencyRef),
        command.idempotency
      );
      const current = this.read(await transaction.get(ref));
      if (current === undefined) return undefined;
      // On a replay the requested fields are answered as first written, even if
      // another update has changed them since.
      const updated = { ...current, ...command.changes };
      if (replayedId !== undefined) return updated;

      transaction.update(ref, {
        ...command.changes,
        updatedAt: command.requestedAt
      });
      this.writeEvidence(
        transaction,
        command,
        'consultant_updated',
        { active: current.active },
        { active: updated.active }
      );
      return updated;
    });
  }

  private roster() {
    return this.db.collection(COLLECTIONS.consultants);
  }

  private idempotencyRef(
    context: IdempotencyContext,
    command: Pick<CreateConsultantCommand, 'audit'>
  ) {
    assertIdempotencyContext(context, command.audit.actorId);
    return this.db
      .collection(COLLECTIONS.idempotencyKeys)
      .doc(context.recordId);
  }

  private replayOf(
    snapshot: DocumentSnapshot,
    context: IdempotencyContext
  ): string | undefined {
    return snapshot.exists
      ? resolveIdempotencyReplay(
          IdempotencyRecordV1Schema.parse(snapshot.data()),
          context
        )
      : undefined;
  }

  /** The audit event and the replay record, in the caller's transaction. */
  private writeEvidence(
    transaction: Transaction,
    command: Pick<
      CreateConsultantCommand,
      'consultantId' | 'audit' | 'requestedAt' | 'idempotency'
    >,
    action: Extract<AuditAction, 'consultant_created' | 'consultant_updated'>,
    before: AuditConsultantState | null,
    after: AuditConsultantState
  ): void {
    const event = planAuditEvent({
      eventId: `audit_${command.consultantId}_${action}_${command.idempotency.recordId}`,
      occurredAt: command.requestedAt,
      action,
      resourceType: 'consultant',
      resourceId: command.consultantId,
      before,
      after,
      context: command.audit
    });
    transaction.create(
      this.db.collection(COLLECTIONS.auditEvents).doc(event.eventId),
      event
    );
    transaction.create(
      this.db
        .collection(COLLECTIONS.idempotencyKeys)
        .doc(command.idempotency.recordId),
      planIdempotencyRecord(
        command.idempotency,
        command.consultantId,
        command.requestedAt,
        'consultant'
      )
    );
  }

  /** An unreadable entry is skipped and warned about, never guessed or fatal. */
  private read(document: DocumentSnapshot): Consultant | undefined {
    if (!document.exists) return undefined;
    const consultant = parseStoredConsultant(document.id, document.data());
    if (consultant === undefined) this.warn('CONSULTANT_RECORD_UNREADABLE');
    return consultant;
  }

  /** Never carries an id or a name. */
  private warn(errorCode: string): void {
    this.logger.emit(
      sanitizeStructuredLog({
        timestamp: new Date().toISOString(),
        environment: 'internal_test',
        service: 'api',
        correlationId: randomUUID(),
        operation: 'consultant_read',
        result: 'error',
        errorCode,
        durationMs: 0,
        retryState: 'none'
      })
    );
  }
}
