import { Controller, Get, Inject, Req } from '@nestjs/common';
import { CalendarDeliveryFailuresResponseSchema } from '@beauessence/contracts';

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
import { admitResponse } from '../platform/contracts/response-contract.js';
import { deriveClientIp } from '../platform/runtime/client-ip.js';
import {
  WP_B2_RATE_LIMITER,
  WpB2RateLimiter
} from '../platform/runtime/wp-b2-rate-limiter.js';
import { CalendarDeliveryApplicationService } from './calendar-delivery.application-service.js';

export const CALENDAR_DELIVERY_APPLICATION =
  'CalendarDeliveryApplicationService';

/**
 * Appointments that never reached Google Calendar (OWNER-ANSWERS-2026-12-17).
 * Read only, manager and maintainer. Behind the same IP-001 gate, session and
 * limiter as bookings. Not readable while the booking page is paused: it is a
 * repair list, not a day-to-day list.
 */
@Controller('appointments')
export class CalendarDeliveryController {
  public constructor(
    @Inject(CALENDAR_DELIVERY_APPLICATION)
    private readonly failures: CalendarDeliveryApplicationService,
    @Inject(APPOINTMENT_AUTHENTICATOR)
    private readonly authenticator: AppointmentAuthenticator,
    @Inject(INTERNAL_TEST_BOOKING_SETTINGS)
    private readonly internalTestSettings: InternalTestBookingSettings,
    @Inject(INTERNAL_TEST_BOOKING_CLOCK)
    private readonly internalTestClock: InternalTestBookingClock,
    @Inject(WP_B2_RATE_LIMITER)
    private readonly rateLimiter: WpB2RateLimiter
  ) {}

  @Get('calendar-delivery-failures')
  public async list(@Req() request: AuthenticatableRequest) {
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
      write: false
    });
    return admitResponse(
      CalendarDeliveryFailuresResponseSchema,
      await this.failures.list(authentication)
    );
  }
}
