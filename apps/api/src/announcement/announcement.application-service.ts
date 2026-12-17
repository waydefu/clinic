import { randomUUID } from 'node:crypto';

import {
  AnnouncementPublicResponseSchema,
  type AnnouncementDraftResponse,
  type AnnouncementPublicResponse,
  type SaveAnnouncementRequest
} from '@beauessence/contracts';
import {
  assertUtcTimestamp,
  sanitizeStructuredLog,
  type AuditContext
} from '@beauessence/domain';

import type {
  ApplicationClock,
  CorrelationIdGenerator
} from '../appointments/appointment.application-service.js';
import type { AuthenticationContext } from '../auth/authentication-context.js';
import { saveAnnouncementIdempotency } from '../idempotency/appointment-idempotency.js';
import {
  NOOP_STRUCTURED_LOGGER,
  type StructuredLogger
} from '../platform/runtime/structured-logger.js';
import type { AnnouncementRepositoryPort } from './announcement.repository-port.js';

export interface AnnouncementAuthorizationPolicy {
  assertCanManage(context: AuthenticationContext): Promise<void>;
}

/** The one announcement on the customer booking page (OWNER-ANSWERS-2026-12-17). */
export class AnnouncementApplicationService {
  public constructor(
    private readonly repository: AnnouncementRepositoryPort,
    private readonly authorization: AnnouncementAuthorizationPolicy,
    private readonly clock: ApplicationClock,
    private readonly correlations: CorrelationIdGenerator,
    private readonly logger: StructuredLogger = NOOP_STRUCTURED_LOGGER
  ) {}

  /**
   * Anyone may read the published words. Whatever goes wrong while reading, the
   * answer is "no announcement", so the booking page never breaks over it.
   */
  public async readPublic(): Promise<AnnouncementPublicResponse> {
    try {
      const stored = await this.repository.read();
      if (stored?.status !== 'published') return { announcement: null };
      // Checked here so that a bad record is "no announcement", not a 500.
      const shown = AnnouncementPublicResponseSchema.safeParse({
        announcement: {
          title: stored.title,
          body: stored.body,
          updatedAt: stored.updatedAt
        }
      });
      if (shown.success) return shown.data;
      this.warn('ANNOUNCEMENT_RECORD_UNREADABLE');
      return { announcement: null };
    } catch {
      this.warn('ANNOUNCEMENT_READ_FAILED');
      return { announcement: null };
    }
  }

  public async readDraft(
    authentication: AuthenticationContext
  ): Promise<AnnouncementDraftResponse> {
    await this.authorization.assertCanManage(authentication);
    const stored = await this.repository.read();
    return (
      stored ?? {
        status: 'draft',
        title: '',
        body: '',
        revision: 0,
        updatedAt: null
      }
    );
  }

  public async save(
    command: SaveAnnouncementRequest,
    authentication: AuthenticationContext
  ): Promise<AnnouncementDraftResponse> {
    await this.authorization.assertCanManage(authentication);
    const requestedAt = this.clock.nowUtc();
    assertUtcTimestamp(requestedAt, 'clock.nowUtc');
    const audit: AuditContext = {
      actorId: authentication.actorId,
      actorRole: authentication.actorRole,
      correlationId: this.correlations.next(),
      source: 'api',
      reasonCode: null,
      policyVersion: null
    };
    return this.repository.save({
      expectedRevision: command.expectedRevision,
      status: command.status,
      title: command.title,
      body: command.body,
      audit,
      requestedAt,
      idempotency: saveAnnouncementIdempotency({
        key: command.idempotencyKey,
        actorId: authentication.actorId,
        expectedRevision: command.expectedRevision,
        status: command.status,
        title: command.title,
        body: command.body
      })
    });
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
