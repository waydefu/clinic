import { Body, Controller, Inject, Post, Req } from '@nestjs/common';
import {
  ReturnLookupRequestSchema,
  ReturnLookupResponseSchema
} from '@beauessence/contracts';
import { admitResponse } from '../platform/contracts/response-contract.js';

import {
  APPOINTMENT_APPLICATION,
  APPOINTMENT_AUTHENTICATOR,
  type AppointmentAuthenticator,
  type AuthenticatableRequest
} from '../appointments/appointment.controller.js';
import { AppointmentApplicationService } from '../appointments/appointment.application-service.js';
import {
  assertInternalTestBookingWritable,
  type InternalTestBookingSettings
} from './internal-test-booking.gate.js';
import {
  INTERNAL_TEST_BOOKING_CLOCK,
  INTERNAL_TEST_BOOKING_SETTINGS,
  type InternalTestBookingClock
} from './internal-test-booking.tokens.js';
import { authenticateRequest } from '../auth/authentication-rate-limit.js';
import { deriveClientIp } from '../platform/runtime/client-ip.js';
import {
  WP_B2_RATE_LIMITER,
  WpB2RateLimiter
} from '../platform/runtime/wp-b2-rate-limiter.js';

@Controller('return-lookup')
export class ReturnLookupController {
  public constructor(
    @Inject(APPOINTMENT_APPLICATION)
    private readonly appointments: AppointmentApplicationService,
    @Inject(APPOINTMENT_AUTHENTICATOR)
    private readonly authenticator: AppointmentAuthenticator,
    @Inject(INTERNAL_TEST_BOOKING_SETTINGS)
    private readonly internalTestSettings: InternalTestBookingSettings,
    @Inject(INTERNAL_TEST_BOOKING_CLOCK)
    private readonly internalTestClock: InternalTestBookingClock,
    @Inject(WP_B2_RATE_LIMITER)
    private readonly rateLimiter: WpB2RateLimiter
  ) {}

  @Post()
  public async lookup(
    @Body() body: unknown,
    @Req() request: AuthenticatableRequest
  ) {
    assertInternalTestBookingWritable(
      this.internalTestClock.nowUtc(),
      this.internalTestSettings
    );
    const ip = deriveClientIp(request);
    // Every lookup is an IP-counted read, so consume its quota before any
    // credential provider work, even for a subsequently denied credential.
    await this.rateLimiter.assertUnauthenticatedIp(ip);
    const authentication = await authenticateRequest(
      this.rateLimiter,
      request,
      () => this.authenticator.authenticate(request),
      { ipAlreadyCounted: true }
    );
    request.authentication = authentication;
    return admitResponse(
      ReturnLookupResponseSchema,
      await this.appointments.lookupReturn(
        ReturnLookupRequestSchema.parse(body),
        ip,
        this.rateLimiter
      )
    );
  }
}
