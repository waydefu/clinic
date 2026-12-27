import { NotFoundException } from '@nestjs/common';
import {
  CreateBusinessExportRequestSchema,
  RevokeBusinessExportRequestSchema,
  type BusinessExportJob,
  type BusinessExportListQuery,
  type BusinessExportListResponse
} from '@beauessence/contracts';
import { isRole, taipeiDateRange } from '@beauessence/domain';

import type { AuthenticationContext } from '../auth/authentication-context.js';
import type {
  ExportDownload,
  FirestoreBusinessExportRepository
} from '../firestore/business-delivery-export.repository.js';
import { evaluateAccess } from '../platform/authorization/rbac.js';
import { AuthorizationDeniedError } from '../platform/errors/api-error.js';
import type { BusinessDeliveryConfig } from './business-delivery.config.js';
import {
  assertSensitive,
  assertSensitiveServerOnly,
  type SensitiveOperationCheck
} from '../auth/step-up/sensitive-operation-gate.js';
import { decodeListCursor, encodeListCursor } from './list-cursor.js';
import { actorRefForUid } from './usage-events.js';

/** Exports listed per page. */
const EXPORT_PAGE_SIZE = 10;

export type BusinessExportRepositoryPort = Pick<
  FirestoreBusinessExportRepository,
  'create' | 'get' | 'list' | 'download' | 'revoke'
>;

const EXPORT_STATUS_TEXT: Record<BusinessExportJob['status'], string> = {
  ready: '可下載',
  exhausted: '下載次數已用完',
  expired: '已到期',
  revoked: '已撤銷',
  purge_pending: '檔案已到清除期限，尚未確認清除',
  purged: '已確認主資料庫無檔案分塊'
};

function authorizeExport(authentication: AuthenticationContext): void {
  // Strict: a legacy alias must not widen a server session into a new role.
  const role: unknown = authentication.actorRole;
  if (!isRole(role)) throw new AuthorizationDeniedError();
  evaluateAccess(authentication, {
    role,
    accountActive: true,
    permission: 'export_business_data',
    scope: { kind: 'any' }
  });
}

/**
 * CP-04 safe export (BD-POLICY-2026-09-29 §1, OWNER-BATCH-2026-09-29B item 2).
 * Manager only; creating a file needs fresh Google + TOTP re-authentication.
 * The columns and scope are fixed on the server; the client picks dates only.
 * A disabled feature and an unknown or malformed ID both answer 404, so the
 * route cannot be used to probe for exports.
 */
export class BusinessExportApplicationService {
  public constructor(
    private readonly config: BusinessDeliveryConfig,
    private readonly repository: BusinessExportRepositoryPort,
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
  ): Promise<BusinessExportJob> {
    const config = this.enabledConfig();
    authorizeExport(authentication);
    const request = CreateBusinessExportRequestSchema.parse(body);
    const range = taipeiDateRange({
      from: request.from,
      to: request.to,
      maxDays: config.policy.export.maxRangeDays
    });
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
    return this.repository.create({
      idempotencyKey: request.idempotencyKey,
      from: request.from,
      to: request.to,
      startAt: range.startAt,
      endAt: range.endAt,
      actorRef: actorRefForUid(authentication.actorId),
      ...(stepUp === undefined ? {} : { stepUp }),
      now,
      policy: config.policy
    });
  }

  /**
   * Exports (newest first, a page at a time) so a manager picks one instead of
   * typing an ID. Feature and role are checked before `readQuery` is called.
   */
  public async list(
    authentication: AuthenticationContext,
    readQuery: () => BusinessExportListQuery = () => ({})
  ): Promise<BusinessExportListResponse> {
    this.enabledConfig();
    authorizeExport(authentication);
    const { cursor } = readQuery();
    const after = cursor === undefined ? undefined : decodeListCursor(cursor);
    const { jobs, next } = await this.repository.list(
      this.nowUtc(),
      EXPORT_PAGE_SIZE,
      after === undefined
        ? undefined
        : { createdAt: after.at, exportId: after.id }
    );
    return {
      exports: jobs.map((job) => ({
        exportId: job.exportId,
        label: `${job.from} 至 ${job.to}｜建立 ${new Date(Date.parse(job.createdAt) + 8 * 3_600_000).toISOString().slice(0, 16).replace('T', ' ')}｜${EXPORT_STATUS_TEXT[job.status]}`
      })),
      ...(next === undefined
        ? {}
        : {
            nextCursor: encodeListCursor({
              at: next.createdAt,
              id: next.exportId
            })
          })
    };
  }

  public async get(
    exportId: string | undefined,
    authentication: AuthenticationContext
  ): Promise<BusinessExportJob> {
    this.enabledConfig();
    authorizeExport(authentication);
    if (exportId === undefined) throw new NotFoundException();
    const job = await this.repository.get(exportId, this.nowUtc());
    if (job === undefined) throw new NotFoundException();
    return job;
  }

  /** Re-checks role, scope and expiry on every call; the ID alone grants nothing. */
  public async download(
    exportId: string | undefined,
    authentication: AuthenticationContext
  ): Promise<ExportDownload> {
    this.enabledConfig();
    authorizeExport(authentication);
    if (exportId === undefined) throw new NotFoundException();
    const now = this.nowUtc();
    // A file that was already made still asks for the code in `server` mode.
    const stepUp = await assertSensitiveServerOnly(
      this.reauthentication,
      { now },
      authentication
    );
    const result = await this.repository.download(
      exportId,
      actorRefForUid(authentication.actorId),
      now,
      ...(stepUp === undefined ? [] : [stepUp])
    );
    if (result === undefined) throw new NotFoundException();
    return result;
  }

  public async revoke(
    exportId: string | undefined,
    body: unknown,
    authentication: AuthenticationContext
  ): Promise<BusinessExportJob> {
    this.enabledConfig();
    authorizeExport(authentication);
    if (exportId === undefined) throw new NotFoundException();
    const request = RevokeBusinessExportRequestSchema.parse(body);
    const job = await this.repository.revoke(
      exportId,
      request.idempotencyKey,
      actorRefForUid(authentication.actorId),
      this.nowUtc()
    );
    if (job === undefined) throw new NotFoundException();
    return job;
  }
}
