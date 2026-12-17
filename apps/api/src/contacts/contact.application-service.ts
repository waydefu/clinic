import type {
  AssignContactOwnerRequest,
  ContactChangeResponse,
  ListContactsResponse,
  RecordContactOutcomeRequest
} from '@beauessence/contracts';
import { assertUtcTimestamp, type AuditContext } from '@beauessence/domain';

import type {
  ApplicationClock,
  CorrelationIdGenerator
} from '../appointments/appointment.application-service.js';
import type { AuthenticationContext } from '../auth/authentication-context.js';
import {
  assignContactOwnerIdempotency,
  recordContactOutcomeIdempotency
} from '../idempotency/appointment-idempotency.js';
import type { ContactRepositoryPort } from './contact.repository-port.js';

export interface ContactAuthorizationPolicy {
  /** `manage_contacts`: reading the list and writing to it are one permission. */
  assertCanManage(context: AuthenticationContext): Promise<void>;
}

/** Customers to call (CONTACT-TASKS-2026-12-17). Every method denies before it reads. */
export class ContactApplicationService {
  public constructor(
    private readonly repository: ContactRepositoryPort,
    private readonly authorization: ContactAuthorizationPolicy,
    private readonly clock: ApplicationClock,
    private readonly correlations: CorrelationIdGenerator
  ) {}

  public async list(
    authentication: AuthenticationContext
  ): Promise<ListContactsResponse> {
    await this.authorization.assertCanManage(authentication);
    return this.repository.list(this.nowUtc());
  }

  public async recordOutcome(
    command: RecordContactOutcomeRequest,
    authentication: AuthenticationContext
  ): Promise<ContactChangeResponse> {
    await this.authorization.assertCanManage(authentication);
    return this.repository.recordOutcome({
      target: command.target,
      expectedRevision: command.expectedRevision,
      ...(command.openedAt === undefined ? {} : { openedAt: command.openedAt }),
      outcome: command.outcome,
      ...(command.nextCallOn === undefined
        ? {}
        : { nextCallOn: command.nextCallOn }),
      ...this.writeContext(authentication),
      idempotency: recordContactOutcomeIdempotency({
        key: command.idempotencyKey,
        actorId: authentication.actorId,
        targetKind: command.target.kind,
        targetId: command.target.id,
        expectedRevision: command.expectedRevision,
        openedAt: command.openedAt,
        outcome: command.outcome,
        ...(command.nextCallOn === undefined
          ? {}
          : { nextCallOn: command.nextCallOn })
      })
    });
  }

  public async assignOwner(
    command: AssignContactOwnerRequest,
    authentication: AuthenticationContext
  ): Promise<ContactChangeResponse> {
    await this.authorization.assertCanManage(authentication);
    return this.repository.assignOwner({
      target: command.target,
      expectedRevision: command.expectedRevision,
      ...(command.openedAt === undefined ? {} : { openedAt: command.openedAt }),
      consultantId: command.consultantId,
      ...this.writeContext(authentication),
      idempotency: assignContactOwnerIdempotency({
        key: command.idempotencyKey,
        actorId: authentication.actorId,
        targetKind: command.target.kind,
        targetId: command.target.id,
        expectedRevision: command.expectedRevision,
        openedAt: command.openedAt,
        consultantId: command.consultantId
      })
    });
  }

  private nowUtc(): string {
    const now = this.clock.nowUtc();
    assertUtcTimestamp(now, 'clock.nowUtc');
    return now;
  }

  private writeContext(authentication: AuthenticationContext): {
    readonly requestedAt: string;
    readonly audit: AuditContext;
  } {
    return {
      requestedAt: this.nowUtc(),
      audit: {
        actorId: authentication.actorId,
        actorRole: authentication.actorRole,
        correlationId: this.correlations.next(),
        source: 'api',
        reasonCode: null,
        policyVersion: null
      }
    };
  }
}
