import type {
  ContactChangeResponse,
  ContactTarget,
  ListContactsResponse,
  RecordContactOutcomeRequest
} from '@beauessence/contracts';
import type { AuditContext, IdempotencyContext } from '@beauessence/domain';

interface ContactWrite {
  readonly target: ContactTarget;
  readonly expectedRevision: number;
  /** The listed row's `openedAt`; follow-up targets only. */
  readonly openedAt?: string;
  readonly audit: AuditContext;
  readonly requestedAt: string;
  readonly idempotency: IdempotencyContext;
}

export interface RecordContactOutcomeCommand extends ContactWrite {
  readonly outcome: RecordContactOutcomeRequest['outcome'];
  readonly nextCallOn?: string;
}

export interface AssignContactOwnerCommand extends ContactWrite {
  /** `null` clears the owner. */
  readonly consultantId: string | null;
}

/**
 * The "customers to call" list (CONTACT-TASKS-2026-12-17). The contact state
 * lives on existing documents, so there is no collection of its own: a write is
 * the one document, its audit event and its idempotency record, in one
 * transaction. No outbox job: nothing here is projected to Calendar.
 */
export interface ContactRepositoryPort {
  /** Rows as of `now`; an unreadable document is skipped, never fatal. */
  list(now: string): Promise<ListContactsResponse>;
  /** 404 for a missing target, 409 for a stale row, an ended or archived one. */
  recordOutcome(
    command: RecordContactOutcomeCommand
  ): Promise<ContactChangeResponse>;
  assignOwner(
    command: AssignContactOwnerCommand
  ): Promise<ContactChangeResponse>;
}
