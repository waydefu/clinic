import type { CalendarDeliveryFailuresResponse } from '@beauessence/contracts';

import type { AuthenticationContext } from '../auth/authentication-context.js';

export interface CalendarDeliveryAuthorizationPolicy {
  /** `read_calendar_delivery_failures`: manager and maintainer. */
  assertCanRead(context: AuthenticationContext): Promise<void>;
}

export interface CalendarDeliveryRepositoryPort {
  list(): Promise<CalendarDeliveryFailuresResponse>;
}

/** Appointments that never reached Google Calendar. Denies before it reads. */
export class CalendarDeliveryApplicationService {
  public constructor(
    private readonly repository: CalendarDeliveryRepositoryPort,
    private readonly authorization: CalendarDeliveryAuthorizationPolicy
  ) {}

  public async list(
    authentication: AuthenticationContext
  ): Promise<CalendarDeliveryFailuresResponse> {
    await this.authorization.assertCanRead(authentication);
    return this.repository.list();
  }
}
