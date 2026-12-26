import {
  Inject,
  type CanActivate,
  type ExecutionContext
} from '@nestjs/common';

import type { CalendarPilotAuthenticatedRequest } from '../calendar/calendar-pilot.controller.js';
import {
  readCalendarPilotSessionCookie,
  type CalendarPilotSessionService
} from './calendar-pilot-session.js';
import { AuthenticationRequiredError } from '../platform/errors/api-error.js';
import type { AuthenticationContext } from './authentication-context.js';
import { authenticateRequest } from './authentication-rate-limit.js';
import { deriveClientIp } from '../platform/runtime/client-ip.js';
import {
  WP_B2_RATE_LIMITER,
  WpB2RateLimiter
} from '../platform/runtime/wp-b2-rate-limiter.js';
import { CALENDAR_PILOT_SESSIONS } from '../calendar/calendar-pilot.tokens.js';

interface ProtectedRequest extends CalendarPilotAuthenticatedRequest {
  readonly method: string;
  authentication?: AuthenticationContext;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  calendarPilotAuthentication: CalendarPilotAuthenticatedRequest['calendarPilotAuthentication'];
}

export class CalendarPilotSessionGuard implements CanActivate {
  public constructor(
    @Inject(CALENDAR_PILOT_SESSIONS)
    private readonly sessions: CalendarPilotSessionService,
    @Inject(WP_B2_RATE_LIMITER) private readonly rateLimiter: WpB2RateLimiter
  ) {}

  /** The step-up routes need the session id in every mode. */
  protected readonly alwaysCarrySessionId: boolean = false;

  public async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<ProtectedRequest>();
    const write = request.method.toUpperCase() !== 'GET';
    const authentication = await authenticateRequest(
      this.rateLimiter,
      request,
      async () => {
        if (
          request.headers['authorization'] !== undefined ||
          request.headers['x-return-session'] !== undefined
        )
          throw new AuthenticationRequiredError();
        const sessionCookie = readCalendarPilotSessionCookie(
          request.headers['cookie']
        );
        if (sessionCookie === undefined)
          throw new AuthenticationRequiredError();
        const verified = await this.sessions.authenticate(sessionCookie);
        if (write) {
          const csrf = request.headers['x-csrf-token'];
          if (typeof csrf !== 'string') throw new AuthenticationRequiredError();
          await this.sessions.assertCsrf(verified.sessionId, csrf);
        }
        return {
          actorId: verified.actorId,
          actorRole: verified.actorRole,
          // Only the server step-up check reads it; `firebase` mode keeps the
          // context exactly as it was.
          ...(this.alwaysCarrySessionId || this.sessions.stepUpMode === 'server'
            ? { sessionId: verified.sessionId }
            : {})
        };
      },
      { requiresCredential: true }
    );
    request.authentication = authentication;
    request.calendarPilotAuthentication = authentication;
    // The same per-account write limit as the booking routes. Reads are not
    // counted: these pages refresh by themselves.
    if (write)
      await this.rateLimiter.assertRequest({
        ip: deriveClientIp(request),
        actorId: authentication.actorId,
        actorRole: authentication.actorRole,
        write
      });
    return true;
  }
}

/** Same checks as the session guard; also hands the session id to the route. */
export class StepUpSessionGuard extends CalendarPilotSessionGuard {
  protected override readonly alwaysCarrySessionId = true;
}
