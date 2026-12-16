import type {
  Consultant,
  CreateConsultantRequest,
  ListConsultantsResponse,
  UpdateConsultantRequest
} from '@beauessence/contracts';
import { assertUtcTimestamp, type AuditContext } from '@beauessence/domain';
import { NotFoundException } from '@nestjs/common';

import type {
  ApplicationClock,
  CorrelationIdGenerator
} from '../appointments/appointment.application-service.js';
import type { AuthenticationContext } from '../auth/authentication-context.js';
import {
  createConsultantIdempotency,
  updateConsultantIdempotency
} from '../idempotency/appointment-idempotency.js';
import type { ConsultantRepositoryPort } from './consultant.repository-port.js';

export interface ConsultantAuthorizationPolicy {
  assertCanRead(context: AuthenticationContext): Promise<void>;
  assertCanManage(context: AuthenticationContext): Promise<void>;
}

/** Consultant roster (DEMO-FOLLOWUP-2026-12-15). Every method denies before it reads. */
export class ConsultantApplicationService {
  public constructor(
    private readonly repository: ConsultantRepositoryPort,
    private readonly authorization: ConsultantAuthorizationPolicy,
    private readonly ids: { next(): string },
    private readonly clock: ApplicationClock,
    private readonly correlations: CorrelationIdGenerator
  ) {}

  public async list(
    authentication: AuthenticationContext
  ): Promise<ListConsultantsResponse> {
    await this.authorization.assertCanRead(authentication);
    return { consultants: [...(await this.repository.list())] };
  }

  public async create(
    command: CreateConsultantRequest,
    authentication: AuthenticationContext
  ): Promise<Consultant> {
    await this.authorization.assertCanManage(authentication);
    return this.repository.create({
      consultantId: this.ids.next(),
      displayName: command.displayName,
      ...this.writeContext(authentication),
      idempotency: createConsultantIdempotency({
        key: command.idempotencyKey,
        actorId: authentication.actorId,
        displayName: command.displayName
      })
    });
  }

  public async update(
    consultantId: string,
    command: UpdateConsultantRequest,
    authentication: AuthenticationContext
  ): Promise<Consultant> {
    await this.authorization.assertCanManage(authentication);
    const changes = {
      ...(command.displayName === undefined
        ? {}
        : { displayName: command.displayName }),
      ...(command.active === undefined ? {} : { active: command.active })
    };
    const updated = await this.repository.update({
      consultantId,
      changes,
      ...this.writeContext(authentication),
      idempotency: updateConsultantIdempotency({
        key: command.idempotencyKey,
        actorId: authentication.actorId,
        consultantId,
        ...changes
      })
    });
    if (updated === undefined) throw new NotFoundException();
    return updated;
  }

  private writeContext(authentication: AuthenticationContext): {
    readonly requestedAt: string;
    readonly audit: AuditContext;
  } {
    const requestedAt = this.clock.nowUtc();
    assertUtcTimestamp(requestedAt, 'clock.nowUtc');
    return {
      requestedAt,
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
