import { NotFoundException } from '@nestjs/common';
import {
  ConfirmArchivedIdentityRequestSchema,
  OpaqueIdentifierSchema,
  PatientSearchQuerySchema,
  PendingPatientDeletionQuerySchema,
  PermanentDeletePatientRequestSchema,
  RetentionPatientRequestSchema,
  SetPatientLegalHoldRequestSchema,
  type PatientArchivedResponse,
  type PatientIdentityReviewsResponse,
  type PatientSearchResponse,
  type PatientIdentityCandidatesResponse,
  type PatientIdentityConfirmedResponse,
  type PatientLegalHoldResponse,
  type PatientPermanentlyDeletedResponse,
  type PatientRestoredResponse,
  type PendingPatientDeletionResponse
} from '@beauessence/contracts';
import { isRole } from '@beauessence/domain';

import type { AuthenticationContext } from '../auth/authentication-context.js';
import type { FirestoreBusinessRetentionRepository } from '../firestore/business-delivery-retention.repository.js';
import { evaluateAccess } from '../platform/authorization/rbac.js';
import { AuthorizationDeniedError } from '../platform/errors/api-error.js';
import type { BusinessDeliveryConfig } from './business-delivery.config.js';
import {
  decodePendingDeletionCursor,
  encodePendingDeletionCursor
} from './pending-deletion-cursor.js';
import {
  assertSensitive,
  type SensitiveOperationCheck
} from '../auth/step-up/sensitive-operation-gate.js';
import { actorRefForUid } from './usage-events.js';

export type BusinessRetentionRepositoryPort = Pick<
  FirestoreBusinessRetentionRepository,
  | 'archive'
  | 'restore'
  | 'confirmArchivedIdentity'
  | 'identityCandidates'
  | 'permanentlyDelete'
  | 'setLegalHold'
  | 'pendingDeletion'
  | 'searchPatients'
  | 'identityReviews'
>;

function authorizeRetention(authentication: AuthenticationContext): void {
  const role: unknown = authentication.actorRole;
  if (!isRole(role)) throw new AuthorizationDeniedError();
  evaluateAccess(authentication, {
    role,
    accountActive: true,
    permission: 'manage_business_retention',
    scope: { kind: 'any' }
  });
}

/** Permanent deletion and legal hold: manager only (OWNER-CONFIRM-2026-12-23). */
function authorizeDeletionOrHold(authentication: AuthenticationContext): void {
  const role: unknown = authentication.actorRole;
  if (!isRole(role)) throw new AuthorizationDeniedError();
  evaluateAccess(authentication, {
    role,
    accountActive: true,
    permission: 'delete_or_hold_patient_records',
    scope: { kind: 'any' }
  });
}

/** CP-05 patient retention, restricted by policy/config and manager RBAC. */
export class BusinessRetentionApplicationService {
  public constructor(
    private readonly config: BusinessDeliveryConfig,
    private readonly repository: BusinessRetentionRepositoryPort,
    private readonly reauthentication: SensitiveOperationCheck,
    private readonly nowUtc: () => string
  ) {}

  private enabledConfig() {
    if (!this.config.enabled) throw new NotFoundException();
    return this.config;
  }

  public async archive(
    body: unknown,
    reauthenticationToken: string | undefined,
    authentication: AuthenticationContext
  ): Promise<PatientArchivedResponse> {
    const config = this.enabledConfig();
    authorizeRetention(authentication);
    const request = RetentionPatientRequestSchema.parse(body);
    const now = this.nowUtc();
    const check = await assertSensitive(
      this.reauthentication,
      {
        idToken: reauthenticationToken,
        now,
        maxAgeSeconds: config.policy.reauthenticationMaxAgeSeconds
      },
      authentication
    );
    return this.repository.archive({
      ...request,
      actorRef: actorRefForUid(authentication.actorId),
      check,
      now,
      scope: config.scope,
      policy: config.policy
    });
  }

  public async restore(
    body: unknown,
    authentication: AuthenticationContext
  ): Promise<PatientRestoredResponse> {
    const config = this.enabledConfig();
    authorizeRetention(authentication);
    const request = RetentionPatientRequestSchema.parse(body);
    return this.repository.restore({
      ...request,
      actorRef: actorRefForUid(authentication.actorId),
      now: this.nowUtc(),
      scope: config.scope,
      policy: config.policy
    });
  }

  /** Manager or system_admin (MAINTAINER-ROLE-2026-12-15); lists opaque archive candidates. */
  public async identityCandidates(
    patientId: unknown,
    authentication: AuthenticationContext
  ): Promise<PatientIdentityCandidatesResponse> {
    this.enabledConfig();
    authorizeRetention(authentication);
    return this.repository.identityCandidates(
      OpaqueIdentifierSchema.parse(patientId)
    );
  }

  /**
   * Manager/system_admin finder so forms need no hand-typed ID. At most 20 rows; an
   * empty or over-long query is refused before anything is read.
   */
  public async searchPatients(
    body: unknown,
    authentication: AuthenticationContext
  ): Promise<PatientSearchResponse> {
    this.enabledConfig();
    authorizeRetention(authentication);
    const parsed = PatientSearchQuerySchema.parse(body);
    return this.repository.searchPatients({
      query: parsed.q,
      actorRef: actorRefForUid(authentication.actorId),
      now: this.nowUtc()
    });
  }

  /** Manager-only list of new records waiting for identity confirmation. */
  public async identityReviews(
    authentication: AuthenticationContext
  ): Promise<PatientIdentityReviewsResponse> {
    this.enabledConfig();
    authorizeRetention(authentication);
    return this.repository.identityReviews();
  }

  /**
   * Manager-only restore-and-relink. Like the plain restore it needs no fresh
   * re-authentication; the actor and reason are recorded in the retention log.
   */
  public async confirmArchivedIdentity(
    body: unknown,
    authentication: AuthenticationContext
  ): Promise<PatientIdentityConfirmedResponse> {
    const config = this.enabledConfig();
    authorizeRetention(authentication);
    const request = ConfirmArchivedIdentityRequestSchema.parse(body);
    return this.repository.confirmArchivedIdentity({
      idempotencyKey: request.idempotencyKey,
      patientId: request.archivedPatientId,
      provisionalPatientId: request.provisionalPatientId,
      reasonCode: request.reasonCode,
      actorRef: actorRefForUid(authentication.actorId),
      now: this.nowUtc(),
      scope: config.scope,
      policy: config.policy
    });
  }

  public async permanentlyDelete(
    body: unknown,
    reauthenticationToken: string | undefined,
    authentication: AuthenticationContext
  ): Promise<PatientPermanentlyDeletedResponse> {
    const config = this.enabledConfig();
    authorizeDeletionOrHold(authentication);
    const request = PermanentDeletePatientRequestSchema.parse(body);
    const now = this.nowUtc();
    const check = await assertSensitive(
      this.reauthentication,
      {
        idToken: reauthenticationToken,
        now,
        maxAgeSeconds: config.policy.reauthenticationMaxAgeSeconds
      },
      authentication
    );
    return this.repository.permanentlyDelete({
      ...request,
      actorRef: actorRefForUid(authentication.actorId),
      check,
      now,
      scope: config.scope,
      policy: config.policy
    });
  }

  public async setLegalHold(
    body: unknown,
    reauthenticationToken: string | undefined,
    authentication: AuthenticationContext
  ): Promise<PatientLegalHoldResponse> {
    const config = this.enabledConfig();
    authorizeDeletionOrHold(authentication);
    const request = SetPatientLegalHoldRequestSchema.parse(body);
    const now = this.nowUtc();
    // Setting and clearing a hold are both checked, in either mode.
    const check = await assertSensitive(
      this.reauthentication,
      {
        idToken: reauthenticationToken,
        now,
        maxAgeSeconds: config.policy.reauthenticationMaxAgeSeconds,
        reauthRefusal: 'denied'
      },
      authentication
    );
    return this.repository.setLegalHold({
      ...request,
      actorRef: actorRefForUid(authentication.actorId),
      check,
      now,
      scope: config.scope,
      policy: config.policy
    });
  }

  public async pendingDeletion(
    authentication: AuthenticationContext
  ): Promise<PendingPatientDeletionResponse> {
    return (await this.pendingDeletionPage(authentication)).response;
  }

  /**
   * One page of the manual-review list plus, when more records follow, the
   * cursor for the next call. Feature and role are checked before the query is
   * looked at; the body stays `{ patients }`.
   */
  public async pendingDeletionPage(
    authentication: AuthenticationContext,
    query: unknown = {}
  ): Promise<{
    readonly response: PendingPatientDeletionResponse;
    readonly nextCursor?: string;
  }> {
    this.enabledConfig();
    authorizeRetention(authentication);
    const parsed = PendingPatientDeletionQuerySchema.parse(query);
    const after =
      parsed.cursor === undefined
        ? undefined
        : decodePendingDeletionCursor(parsed.cursor);
    const page = await this.repository.pendingDeletion(this.nowUtc(), {
      ...(parsed.limit === undefined ? {} : { limit: parsed.limit }),
      ...(after === undefined ? {} : { after })
    });
    return {
      response: { patients: page.patients },
      ...(page.next === undefined
        ? {}
        : { nextCursor: encodePendingDeletionCursor(page.next) })
    };
  }
}
