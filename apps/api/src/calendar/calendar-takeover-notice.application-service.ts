import { randomUUID } from 'node:crypto';

import type {
  AcknowledgeCalendarTakeoverResponse,
  CalendarTakeoverNoticesResponse
} from '@beauessence/contracts';
import { canReviewCalendarCandidate } from '@beauessence/domain';

import type { AuthenticationContext } from '../auth/authentication-context.js';
import { AuthorizationDeniedError } from '../platform/errors/api-error.js';

export interface CalendarTakeoverNoticeRepositoryPort {
  list(): Promise<CalendarTakeoverNoticesResponse>;
  acknowledge(input: {
    readonly appointmentId: string;
    readonly actorId: string;
    readonly actorRole: string;
    readonly correlationId: string;
    readonly occurredAt: string;
  }): Promise<AcknowledgeCalendarTakeoverResponse>;
}

/**
 * Bookings whose hand-made Calendar event the system could not take over (or
 * could not delete), for the staff who review the Calendar. Denies before it
 * reads or writes.
 */
export class CalendarTakeoverNoticeApplicationService {
  public constructor(
    private readonly repository: CalendarTakeoverNoticeRepositoryPort,
    private readonly nowUtc: () => string
  ) {}

  private assertReviewer(authentication: AuthenticationContext): void {
    const role = authentication.actorRole as Parameters<
      typeof canReviewCalendarCandidate
    >[0];
    if (!canReviewCalendarCandidate(role)) throw new AuthorizationDeniedError();
  }

  public list(
    authentication: AuthenticationContext
  ): Promise<CalendarTakeoverNoticesResponse> {
    this.assertReviewer(authentication);
    return this.repository.list();
  }

  public acknowledge(
    appointmentId: string,
    authentication: AuthenticationContext
  ): Promise<AcknowledgeCalendarTakeoverResponse> {
    this.assertReviewer(authentication);
    return this.repository.acknowledge({
      appointmentId,
      actorId: authentication.actorId,
      actorRole: authentication.actorRole,
      correlationId: randomUUID(),
      occurredAt: this.nowUtc()
    });
  }
}
