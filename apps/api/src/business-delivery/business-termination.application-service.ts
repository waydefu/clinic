import { NotFoundException } from '@nestjs/common';
import {
  BusinessExportIdSchema,
  BusinessTerminationAcknowledgementRequestSchema,
  CancelBusinessTerminationRequestSchema,
  CloseBusinessTerminationRequestSchema,
  CreateBusinessTerminationRequestSchema,
  type BusinessTerminationListResponse,
  type BusinessTerminationResponse
} from '@beauessence/contracts';
import { isRole } from '@beauessence/domain';

import type { AuthenticationContext } from '../auth/authentication-context.js';
import type {
  AcknowledgeTerminationCommand,
  CancelTerminationCommand,
  CloseTerminationCommand,
  CreateTerminationCommand,
  FirestoreBusinessTerminationRepository
} from '../firestore/business-delivery-termination.repository.js';
import { evaluateAccess } from '../platform/authorization/rbac.js';
import {
  AuthorizationDeniedError,
  ConflictError
} from '../platform/errors/api-error.js';
import type { BusinessDeliveryConfig } from './business-delivery.config.js';
import {
  assertSensitive,
  type SensitiveOperationCheck
} from '../auth/step-up/sensitive-operation-gate.js';
import { actorRefForUid } from './usage-events.js';

export type BusinessTerminationRepositoryPort = Pick<
  FirestoreBusinessTerminationRepository,
  'create' | 'get' | 'list' | 'acknowledge' | 'close' | 'cancel'
>;

function authorizeTermination(authentication: AuthenticationContext): void {
  const role: unknown = authentication.actorRole;
  if (!isRole(role)) throw new AuthorizationDeniedError();
  evaluateAccess(authentication, {
    role,
    accountActive: true,
    permission: 'manage_business_termination',
    scope: { kind: 'any' }
  });
}

/** CP-07 manager-only termination evidence; no service or account executor. */
export class BusinessTerminationApplicationService {
  public constructor(
    private readonly config: BusinessDeliveryConfig,
    private readonly repository: BusinessTerminationRepositoryPort,
    private readonly reauthentication: SensitiveOperationCheck,
    private readonly nowUtc: () => string
  ) {}

  private enabledConfig() {
    if (!this.config.enabled) throw new NotFoundException();
    return this.config;
  }

  public async create(
    body: unknown,
    reauthenticationToken: string | undefined,
    authentication: AuthenticationContext
  ): Promise<BusinessTerminationResponse> {
    const config = this.enabledConfig();
    authorizeTermination(authentication);
    const request = CreateBusinessTerminationRequestSchema.parse(body);
    const now = this.nowUtc();
    const stepUp = await assertSensitive(
      this.reauthentication,
      {
        idToken: reauthenticationToken,
        now,
        maxAgeSeconds: config.policy.reauthenticationMaxAgeSeconds
      },
      authentication
    );
    const command: CreateTerminationCommand = {
      ...request,
      actorRef: actorRefForUid(authentication.actorId),
      ...(stepUp === undefined ? {} : { stepUp }),
      now,
      scope: config.scope,
      policy: config.policy
    };
    return this.repository.create(command);
  }

  public async get(
    terminationId: string | undefined,
    authentication: AuthenticationContext
  ): Promise<BusinessTerminationResponse> {
    const config = this.enabledConfig();
    authorizeTermination(authentication);
    if (terminationId === undefined) throw new NotFoundException();
    const response = await this.repository.get(
      terminationId,
      this.nowUtc(),
      config.scope
    );
    if (response === undefined) throw new NotFoundException();
    return response;
  }

  public async list(
    authentication: AuthenticationContext
  ): Promise<BusinessTerminationListResponse> {
    const config = this.enabledConfig();
    authorizeTermination(authentication);
    return {
      terminations: await this.repository.list(config.scope, 20)
    };
  }

  public async acknowledge(
    terminationId: string | undefined,
    body: unknown,
    reauthenticationToken: string | undefined,
    authentication: AuthenticationContext
  ): Promise<BusinessTerminationResponse> {
    const config = this.enabledConfig();
    authorizeTermination(authentication);
    if (terminationId === undefined) throw new NotFoundException();
    const request = BusinessTerminationAcknowledgementRequestSchema.parse(body);
    if (
      request.receiptKind === 'data_return' &&
      !BusinessExportIdSchema.safeParse(request.exportId).success
    ) {
      throw new ConflictError();
    }
    const now = this.nowUtc();
    const stepUp = await assertSensitive(
      this.reauthentication,
      {
        idToken: reauthenticationToken,
        now,
        maxAgeSeconds: config.policy.reauthenticationMaxAgeSeconds
      },
      authentication
    );
    const command: AcknowledgeTerminationCommand = {
      terminationId,
      request,
      actorRef: actorRefForUid(authentication.actorId),
      ...(stepUp === undefined ? {} : { stepUp }),
      now,
      scope: config.scope,
      policy: config.policy
    };
    return this.repository.acknowledge(command);
  }

  public async close(
    terminationId: string | undefined,
    body: unknown,
    reauthenticationToken: string | undefined,
    authentication: AuthenticationContext
  ): Promise<BusinessTerminationResponse> {
    const config = this.enabledConfig();
    authorizeTermination(authentication);
    if (terminationId === undefined) throw new NotFoundException();
    const request = CloseBusinessTerminationRequestSchema.parse(body);
    const now = this.nowUtc();
    const stepUp = await assertSensitive(
      this.reauthentication,
      {
        idToken: reauthenticationToken,
        now,
        maxAgeSeconds: config.policy.reauthenticationMaxAgeSeconds
      },
      authentication
    );
    const command: CloseTerminationCommand = {
      terminationId,
      ...request,
      actorRef: actorRefForUid(authentication.actorId),
      ...(stepUp === undefined ? {} : { stepUp }),
      now,
      scope: config.scope,
      policy: config.policy
    };
    return this.repository.close(command);
  }

  public async cancel(
    terminationId: string | undefined,
    body: unknown,
    reauthenticationToken: string | undefined,
    authentication: AuthenticationContext
  ): Promise<BusinessTerminationResponse> {
    const config = this.enabledConfig();
    authorizeTermination(authentication);
    if (terminationId === undefined) throw new NotFoundException();
    const request = CancelBusinessTerminationRequestSchema.parse(body);
    const now = this.nowUtc();
    const stepUp = await assertSensitive(
      this.reauthentication,
      {
        idToken: reauthenticationToken,
        now,
        maxAgeSeconds: config.policy.reauthenticationMaxAgeSeconds
      },
      authentication
    );
    const command: CancelTerminationCommand = {
      terminationId,
      ...request,
      actorRef: actorRefForUid(authentication.actorId),
      ...(stepUp === undefined ? {} : { stepUp }),
      now,
      scope: config.scope,
      policy: config.policy
    };
    return this.repository.cancel(command);
  }
}
