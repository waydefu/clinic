import { randomUUID } from 'node:crypto';

import { IdempotencyRecordV1Schema } from '@beauessence/contracts';
import {
  assertIdempotencyContext,
  DomainError,
  planAuditEvent,
  planIdempotencyRecord,
  resolveIdempotencyReplay,
  sanitizeStructuredLog,
  type AuditAnnouncementState
} from '@beauessence/domain';
import type { Firestore } from 'firebase-admin/firestore';

import {
  parseStoredAnnouncement,
  type AnnouncementRepositoryPort,
  type SaveAnnouncementCommand,
  type StoredAnnouncement
} from '../announcement/announcement.repository-port.js';
import {
  NOOP_STRUCTURED_LOGGER,
  type StructuredLogger
} from '../platform/runtime/structured-logger.js';
import { COLLECTIONS } from './booking/collections.js';

/** The resource id in audit and idempotency records: there is only one. */
const ANNOUNCEMENT_ID = 'current';

const lengthOf = (title: string, body: string): number =>
  [...title].length + [...body].length;

/** `announcements/current`: server-only, one document, never listed. */
export class FirestoreAnnouncementRepository implements AnnouncementRepositoryPort {
  public constructor(
    private readonly db: Firestore,
    private readonly logger: StructuredLogger = NOOP_STRUCTURED_LOGGER
  ) {}

  public async read(): Promise<StoredAnnouncement | undefined> {
    const snapshot = await this.ref().get();
    return snapshot.exists ? this.parse(snapshot.data()) : undefined;
  }

  public async save(
    command: SaveAnnouncementCommand
  ): Promise<StoredAnnouncement> {
    assertIdempotencyContext(command.idempotency, command.audit.actorId);
    const idempotencyRef = this.db
      .collection(COLLECTIONS.idempotencyKeys)
      .doc(command.idempotency.recordId);
    return this.db.runTransaction(async (transaction) => {
      const recorded = await transaction.get(idempotencyRef);
      const snapshot = await transaction.get(this.ref());
      const current = snapshot.exists ? this.parse(snapshot.data()) : undefined;

      if (recorded.exists) {
        // An exact replay is answered with where the announcement stands now;
        // the same key with other content is refused here.
        resolveIdempotencyReplay(
          IdempotencyRecordV1Schema.parse(recorded.data()),
          command.idempotency
        );
        if (current !== undefined) return current;
        // Saved before, unreadable since: its audit event already exists, so
        // this key cannot write again. Reload and save with a new one.
        throw new DomainError(
          'SCHEDULE_VERSION_CONFLICT',
          'The saved announcement cannot be read; reload before saving.'
        );
      }

      // A record that cannot be read counts as revision 0, so a manager can
      // write over it instead of being locked out.
      const currentRevision = current?.revision ?? 0;
      if (command.expectedRevision !== currentRevision)
        throw new DomainError(
          'SCHEDULE_VERSION_CONFLICT',
          'The announcement was changed by someone else; reload before saving.'
        );

      const saved: StoredAnnouncement = {
        status: command.status,
        title: command.title,
        body: command.body,
        revision: currentRevision + 1,
        updatedAt: command.requestedAt
      };
      transaction.set(this.ref(), {
        schemaVersion: 1,
        ...saved,
        updatedByActorId: command.audit.actorId
      });
      const event = planAuditEvent({
        eventId: `audit_${ANNOUNCEMENT_ID}_${saved.revision}_${command.idempotency.recordId}`,
        occurredAt: command.requestedAt,
        action: 'announcement_saved',
        resourceType: 'announcement',
        resourceId: ANNOUNCEMENT_ID,
        before: current === undefined ? null : stateOf(current),
        after: stateOf(saved),
        context: command.audit
      });
      transaction.create(
        this.db.collection(COLLECTIONS.auditEvents).doc(event.eventId),
        event
      );
      transaction.create(
        idempotencyRef,
        planIdempotencyRecord(
          command.idempotency,
          ANNOUNCEMENT_ID,
          command.requestedAt,
          'announcement'
        )
      );
      return saved;
    });
  }

  private ref() {
    return this.db.collection(COLLECTIONS.announcements).doc(ANNOUNCEMENT_ID);
  }

  /** An unreadable record is warned about and read as "nothing saved". */
  private parse(data: unknown): StoredAnnouncement | undefined {
    const stored = parseStoredAnnouncement(data);
    if (stored === undefined) this.warn('ANNOUNCEMENT_RECORD_UNREADABLE');
    return stored;
  }

  /** Never carries the words. */
  private warn(errorCode: string): void {
    this.logger.emit(
      sanitizeStructuredLog({
        timestamp: new Date().toISOString(),
        environment: 'internal_test',
        service: 'api',
        correlationId: randomUUID(),
        operation: 'announcement_read',
        result: 'error',
        errorCode,
        durationMs: 0,
        retryState: 'none'
      })
    );
  }
}

function stateOf(announcement: StoredAnnouncement): AuditAnnouncementState {
  return {
    status: announcement.status,
    revision: announcement.revision,
    characters: lengthOf(announcement.title, announcement.body)
  };
}
