import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Req
} from '@nestjs/common';
import {
  AcknowledgeCalendarTakeoverRequestSchema,
  AcknowledgeCalendarTakeoverResponseSchema,
  CalendarTakeoverNoticesResponseSchema,
  OpaqueIdentifierSchema
} from '@beauessence/contracts';

import {
  APPOINTMENT_AUTHENTICATOR,
  type AppointmentAuthenticator,
  type AuthenticatableRequest
} from '../appointments/appointment.controller.js';
import { authenticateRequest } from '../auth/authentication-rate-limit.js';
import {
  assertInternalTestBookingWritable,
  type InternalTestBookingSettings
} from '../internal-test-booking/internal-test-booking.gate.js';
import {
  INTERNAL_TEST_BOOKING_CLOCK,
  INTERNAL_TEST_BOOKING_SETTINGS,
  type InternalTestBookingClock
} from '../internal-test-booking/internal-test-booking.tokens.js';
import { pathParam } from '../platform/contracts/path-param.js';
import { admitResponse } from '../platform/contracts/response-contract.js';
import { deriveClientIp } from '../platform/runtime/client-ip.js';
import {
  WP_B2_RATE_LIMITER,
  WpB2RateLimiter
} from '../platform/runtime/wp-b2-rate-limiter.js';
import { CalendarTakeoverNoticeApplicationService } from './calendar-takeover-notice.application-service.js';

export const CALENDAR_TAKEOVER_NOTICE_APPLICATION =
  'CalendarTakeoverNoticeApplicationService';

/**
 * The hand-made events the system could not take over, and the "知道了" that
 * clears one. Calendar-review roles. Behind the same IP-001 gate, session and
 * limiter as bookings.
 */
@Controller('appointments')
export class CalendarTakeoverNoticeController {
  public constructor(
    @Inject(CALENDAR_TAKEOVER_NOTICE_APPLICATION)
    private readonly notices: CalendarTakeoverNoticeApplicationService,
    @Inject(APPOINTMENT_AUTHENTICATOR)
    private readonly authenticator: AppointmentAuthenticator,
    @Inject(INTERNAL_TEST_BOOKING_SETTINGS)
    private readonly internalTestSettings: InternalTestBookingSettings,
    @Inject(INTERNAL_TEST_BOOKING_CLOCK)
    private readonly internalTestClock: InternalTestBookingClock,
    @Inject(WP_B2_RATE_LIMITER)
    private readonly rateLimiter: WpB2RateLimiter
  ) {}

  private async admit(request: AuthenticatableRequest, write: boolean) {
    assertInternalTestBookingWritable(
      this.internalTestClock.nowUtc(),
      this.internalTestSettings
    );
    const authentication = await authenticateRequest(
      this.rateLimiter,
      request,
      () => this.authenticator.authenticate(request)
    );
    request.authentication = authentication;
    await this.rateLimiter.assertRequest({
      ip: deriveClientIp(request),
      actorId: authentication.actorId,
      actorRole: authentication.actorRole,
      write
    });
    return authentication;
  }

  @Get('calendar-takeover-notices')
  public async list(@Req() request: AuthenticatableRequest) {
    const authentication = await this.admit(request, false);
    return admitResponse(
      CalendarTakeoverNoticesResponseSchema,
      await this.notices.list(authentication)
    );
  }

  @HttpCode(200)
  @Post('calendar-takeover-notices/:appointmentId/acknowledge')
  public async acknowledge(
    @Param('appointmentId') appointmentId: string,
    @Body() body: unknown,
    @Req() request: AuthenticatableRequest
  ) {
    const authentication = await this.admit(request, true);
    AcknowledgeCalendarTakeoverRequestSchema.parse(body);
    return admitResponse(
      AcknowledgeCalendarTakeoverResponseSchema,
      await this.notices.acknowledge(
        pathParam(OpaqueIdentifierSchema, appointmentId),
        authentication
      )
    );
  }
}
