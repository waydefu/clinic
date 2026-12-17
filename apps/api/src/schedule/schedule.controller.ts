import {
  Body,
  Controller,
  Get,
  Inject,
  Post,
  Query,
  Req
} from '@nestjs/common';
import {
  PublishScheduleRequestSchema,
  GetPublishedScheduleResponseSchema,
  ListSlotsQuerySchema,
  ListSlotsResponseSchema,
  PublishScheduleResponseSchema,
  type GetPublishedScheduleResponse,
  type ListSlotsResponse,
  type PublishScheduleResponse
} from '@beauessence/contracts';

import type { AuthenticatableRequest } from '../appointments/appointment.controller.js';
import { APPOINTMENT_AUTHENTICATOR } from '../appointments/appointment.controller.js';
import type { AppointmentAuthenticator } from '../appointments/appointment.controller.js';
import {
  assertInternalTestBookingWritable,
  type InternalTestBookingSettings
} from '../internal-test-booking/internal-test-booking.gate.js';
import {
  INTERNAL_TEST_BOOKING_CLOCK,
  INTERNAL_TEST_BOOKING_SETTINGS,
  type InternalTestBookingClock
} from '../internal-test-booking/internal-test-booking.tokens.js';
import { authenticateRequest } from '../auth/authentication-rate-limit.js';
import { deriveClientIp } from '../platform/runtime/client-ip.js';
import {
  assertStaffWhilePaused,
  ReadableDuringMaintenance
} from '../platform/runtime/maintenance.guard.js';
import { admitResponse } from '../platform/contracts/response-contract.js';
import {
  WP_B2_RATE_LIMITER,
  WpB2RateLimiter
} from '../platform/runtime/wp-b2-rate-limiter.js';
import { ScheduleApplicationService } from './schedule.application-service.js';

export const SCHEDULE_APPLICATION = 'ScheduleApplicationService';

@Controller()
export class ScheduleController {
  public constructor(
    @Inject(SCHEDULE_APPLICATION)
    private readonly schedules: ScheduleApplicationService,
    @Inject(APPOINTMENT_AUTHENTICATOR)
    private readonly authenticator: AppointmentAuthenticator,
    @Inject(INTERNAL_TEST_BOOKING_SETTINGS)
    private readonly internalTestSettings: InternalTestBookingSettings,
    @Inject(INTERNAL_TEST_BOOKING_CLOCK)
    private readonly internalTestClock: InternalTestBookingClock,
    @Inject(WP_B2_RATE_LIMITER)
    private readonly rateLimiter: WpB2RateLimiter
  ) {}

  private assertInternalTestGate(): void {
    assertInternalTestBookingWritable(
      this.internalTestClock.nowUtc(),
      this.internalTestSettings
    );
  }

  private async authenticateAndLimit(
    request: AuthenticatableRequest,
    write: boolean
  ) {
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

  @Get('slots')
  public async listSlots(
    @Query() query: unknown,
    @Req() request: AuthenticatableRequest
  ): Promise<ListSlotsResponse> {
    this.assertInternalTestGate();
    const authentication = await this.authenticateAndLimit(request, false);
    return admitResponse(
      ListSlotsResponseSchema,
      await this.schedules.listSlots(
        authentication,
        ListSlotsQuerySchema.parse(query)
      )
    );
  }

  @Get('schedule')
  @ReadableDuringMaintenance()
  public async read(
    @Req() request: AuthenticatableRequest
  ): Promise<GetPublishedScheduleResponse> {
    this.assertInternalTestGate();
    const authentication = await this.authenticateAndLimit(request, false);
    return admitResponse(
      GetPublishedScheduleResponseSchema,
      await this.schedules.read(authentication)
    );
  }

  @Post('schedule/publish')
  public async publish(
    @Body() body: unknown,
    @Req() request: AuthenticatableRequest
  ): Promise<PublishScheduleResponse> {
    this.assertInternalTestGate();
    const authentication = await this.authenticateAndLimit(request, true);
    return admitResponse(
      PublishScheduleResponseSchema,
      await this.schedules.publish(
        PublishScheduleRequestSchema.parse(body),
        authentication
      )
    );
  }
}
