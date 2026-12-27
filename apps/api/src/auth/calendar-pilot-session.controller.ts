import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Inject,
  Post,
  Req,
  Res
} from '@nestjs/common';
import {
  StaffSessionClientConfigResponseSchema,
  StaffSessionCreateResponseSchema,
  StaffSessionDestroyResponseSchema,
  StaffSessionMeResponseSchema,
  StaffSessionRequestSchema
} from '@beauessence/contracts';

import {
  calendarPilotSessionClearCookie,
  calendarPilotSessionSetCookie,
  readCalendarPilotSessionCookie,
  type CalendarPilotSessionService,
  type StaffAuthenticationContext
} from './calendar-pilot-session.js';
import type { AuthenticatableRequest } from '../appointments/appointment.controller.js';
import {
  authenticateRequest,
  opaqueAuthenticationIdentity
} from './authentication-rate-limit.js';
import { deriveClientIp } from '../platform/runtime/client-ip.js';
import {
  WP_B2_RATE_LIMITER,
  WpB2RateLimiter
} from '../platform/runtime/wp-b2-rate-limiter.js';
import { AuthenticationRequiredError } from '../platform/errors/api-error.js';
import {
  isAuthorizedC1FirebaseAuthDomain,
  isIsolatedC1ProjectId
} from '../platform/runtime/c1-firebase-auth-domain.js';
import { CALENDAR_PILOT_SESSIONS } from '../calendar/calendar-pilot.tokens.js';
import { admitResponse } from '../platform/contracts/response-contract.js';
import {
  ReadableDuringMaintenance,
  SignOutDuringMaintenance
} from '../platform/runtime/maintenance.guard.js';

interface HeaderReply {
  header(name: string, value: string): void;
}

function isJsonRequest(request: AuthenticatableRequest): boolean {
  const type = request.headers['content-type'];
  return typeof type === 'string' && /^application\/json\s*(?:;|$)/i.test(type);
}

@Controller('calendar-session')
export class CalendarPilotSessionController {
  public constructor(
    @Inject(CALENDAR_PILOT_SESSIONS)
    private readonly sessions: CalendarPilotSessionService,
    @Inject(WP_B2_RATE_LIMITER) private readonly rateLimiter: WpB2RateLimiter
  ) {}

  @Get('client-config')
  @ReadableDuringMaintenance()
  public clientConfig() {
    const apiKey = process.env['CALENDAR_PILOT_FIREBASE_WEB_API_KEY'];
    const authDomain = process.env['CALENDAR_PILOT_FIREBASE_AUTH_DOMAIN'];
    const projectId = process.env['GOOGLE_CLOUD_PROJECT'];
    if (
      apiKey === undefined ||
      authDomain === undefined ||
      projectId === undefined
    )
      throw new AuthenticationRequiredError();
    if (
      !isIsolatedC1ProjectId(projectId) ||
      !isAuthorizedC1FirebaseAuthDomain(authDomain)
    ) {
      throw new AuthenticationRequiredError();
    }
    return admitResponse(StaffSessionClientConfigResponseSchema, {
      apiKey,
      authDomain: authDomain.trim(),
      projectId: projectId.trim(),
      loginSecondFactor:
        this.sessions.stepUpMode === 'server' ? 'none' : 'firebase'
    });
  }

  @Get('me')
  @ReadableDuringMaintenance()
  public async me(
    @Headers('cookie') cookie: string | undefined,
    @Headers('x-csrf-token') csrf: string | undefined,
    @Req() request: AuthenticatableRequest
  ) {
    const { actorId, actorRole } = await authenticateRequest(
      this.rateLimiter,
      request,
      async () => {
        if (
          request.headers['authorization'] !== undefined ||
          request.headers['x-return-session'] !== undefined
        )
          throw new AuthenticationRequiredError();
        const value = readCalendarPilotSessionCookie(cookie);
        if (value === undefined || csrf === undefined)
          throw new AuthenticationRequiredError();
        const context = await this.sessions.authenticate(value);
        await this.sessions.assertCsrf(context.sessionId, csrf);
        const authentication: StaffAuthenticationContext = {
          actorId: context.actorId,
          actorRole: context.actorRole
        };
        request.authentication = authentication;
        return authentication;
      },
      { requiresCredential: true }
    );
    return admitResponse(StaffSessionMeResponseSchema, { actorId, actorRole });
  }

  @Post()
  public async create(
    @Body() body: unknown,
    @Res({ passthrough: true }) reply: HeaderReply,
    @Req() request: AuthenticatableRequest,
    @Headers('cookie') cookieHeader?: string
  ) {
    // A malformed cookie must not block login; it is simply not superseded.
    let previousCookie: string | undefined;
    try {
      previousCookie = readCalendarPilotSessionCookie(cookieHeader);
    } catch {
      previousCookie = undefined;
    }
    // Nest also parses form bodies; anything but JSON fails like a missing body.
    const { idToken } = StaffSessionRequestSchema.parse(
      isJsonRequest(request) ? body : undefined
    );
    // A failed attempt is charged to the shared IP quota and the credential's
    // failure lock; a successful one is not (WP-B2-2026-09-15).
    const session = await this.rateLimiter.authenticateAttempt(
      {
        ip: deriveClientIp(request),
        identity: opaqueAuthenticationIdentity('bearer', idToken)
      },
      () =>
        this.sessions.create(
          idToken,
          undefined,
          (actorId) => this.rateLimiter.assertIdentifiedWrite(actorId),
          previousCookie
        )
    );
    reply.header(
      'Set-Cookie',
      calendarPilotSessionSetCookie(
        session.cookieValue,
        session.cookieMaxAgeSeconds
      )
    );
    return admitResponse(StaffSessionCreateResponseSchema, {
      csrfToken: session.csrfToken,
      role: session.authentication.actorRole
    });
  }

  @Delete()
  @SignOutDuringMaintenance()
  public async destroy(
    @Headers('cookie') cookieHeader: string | undefined,
    @Res({ passthrough: true }) reply: HeaderReply
  ) {
    let sessionCookie: string | undefined;
    try {
      sessionCookie = readCalendarPilotSessionCookie(cookieHeader);
    } catch (error) {
      // Invalid input cannot be retried as a valid server credential.
      reply.header('Set-Cookie', calendarPilotSessionClearCookie());
      throw error;
    }
    // SIGNOUT-CLEAR-ON-FAILURE-2026-12-21: always clear this browser's
    // HttpOnly cookie, even when server revocation fails. A failure is still
    // reported (the error propagates) so the page never claims a full logout.
    try {
      if (sessionCookie !== undefined)
        await this.sessions.revoke(sessionCookie);
    } finally {
      reply.header('Set-Cookie', calendarPilotSessionClearCookie());
    }
    return admitResponse(StaffSessionDestroyResponseSchema, {
      signedOut: true
    });
  }
}
