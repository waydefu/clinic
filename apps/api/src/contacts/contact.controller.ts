import { Body, Controller, Get, Inject, Post, Req } from '@nestjs/common';
import {
  AssignContactOwnerRequestSchema,
  ContactChangeResponseSchema,
  ListContactsResponseSchema,
  RecordContactOutcomeRequestSchema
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
import { admitResponse } from '../platform/contracts/response-contract.js';
import { deriveClientIp } from '../platform/runtime/client-ip.js';
import {
  assertStaffWhilePaused,
  ReadableDuringMaintenance
} from '../platform/runtime/maintenance.guard.js';
import {
  WP_B2_RATE_LIMITER,
  WpB2RateLimiter
} from '../platform/runtime/wp-b2-rate-limiter.js';
import { ContactApplicationService } from './contact.application-service.js';

export const CONTACT_APPLICATION = 'ContactApplicationService';

/**
 * Customers to call (CONTACT-TASKS-2026-12-17), behind the same IP-001 gate,
 * session and limiter as bookings. The target travels in the body, so no URL
 * carries a patient id.
 */
@Controller('contacts')
export class ContactController {
  public constructor(
    @Inject(CONTACT_APPLICATION)
    private readonly contacts: ContactApplicationService,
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
    assertStaffWhilePaused(request, authentication);
    await this.rateLimiter.assertRequest({
      ip: deriveClientIp(request),
      actorId: authentication.actorId,
      actorRole: authentication.actorRole,
      write
    });
    return authentication;
  }

  @Get()
  @ReadableDuringMaintenance()
  public async list(@Req() request: AuthenticatableRequest) {
    const authentication = await this.admit(request, false);
    return admitResponse(
      ListContactsResponseSchema,
      await this.contacts.list(authentication)
    );
  }

  @Post('outcome')
  public async recordOutcome(
    @Body() body: unknown,
    @Req() request: AuthenticatableRequest
  ) {
    const authentication = await this.admit(request, true);
    return admitResponse(
      ContactChangeResponseSchema,
      await this.contacts.recordOutcome(
        RecordContactOutcomeRequestSchema.parse(body),
        authentication
      )
    );
  }

  @Post('owner')
  public async assignOwner(
    @Body() body: unknown,
    @Req() request: AuthenticatableRequest
  ) {
    const authentication = await this.admit(request, true);
    return admitResponse(
      ContactChangeResponseSchema,
      await this.contacts.assignOwner(
        AssignContactOwnerRequestSchema.parse(body),
        authentication
      )
    );
  }
}
