import { Body, Controller, Get, Inject, Put, Req } from '@nestjs/common';
import {
  AnnouncementDraftResponseSchema,
  AnnouncementPublicResponseSchema,
  SaveAnnouncementRequestSchema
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
import { AnnouncementApplicationService } from './announcement.application-service.js';

export const ANNOUNCEMENT_APPLICATION = 'AnnouncementApplicationService';

/**
 * `GET` is the customer's read and so is anonymous; it is not marked readable
 * during a pause, so a paused booking page also hides it. The draft and the
 * save are for managers and maintainers only; during a pause they can still
 * read the draft, not save it (OWNER-ANSWERS-2026-12-17).
 */
@Controller('announcement')
export class AnnouncementController {
  public constructor(
    @Inject(ANNOUNCEMENT_APPLICATION)
    private readonly announcement: AnnouncementApplicationService,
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
  public async readPublic(@Req() request: AuthenticatableRequest) {
    await this.admit(request, false);
    return admitResponse(
      AnnouncementPublicResponseSchema,
      await this.announcement.readPublic()
    );
  }

  @Get('draft')
  @ReadableDuringMaintenance()
  public async readDraft(@Req() request: AuthenticatableRequest) {
    const authentication = await this.admit(request, false);
    return admitResponse(
      AnnouncementDraftResponseSchema,
      await this.announcement.readDraft(authentication)
    );
  }

  @Put()
  public async save(
    @Body() body: unknown,
    @Req() request: AuthenticatableRequest
  ) {
    const authentication = await this.admit(request, true);
    return admitResponse(
      AnnouncementDraftResponseSchema,
      await this.announcement.save(
        SaveAnnouncementRequestSchema.parse(body),
        authentication
      )
    );
  }
}
