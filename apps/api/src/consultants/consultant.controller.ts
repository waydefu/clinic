import {
  Body,
  Controller,
  Get,
  Inject,
  Param,
  Patch,
  Post,
  Req
} from '@nestjs/common';
import {
  ConsultantSchema,
  CreateConsultantRequestSchema,
  ListConsultantsResponseSchema,
  OpaqueIdentifierSchema,
  UpdateConsultantRequestSchema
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
  assertStaffWhilePaused,
  ReadableDuringMaintenance
} from '../platform/runtime/maintenance.guard.js';
import {
  WP_B2_RATE_LIMITER,
  WpB2RateLimiter
} from '../platform/runtime/wp-b2-rate-limiter.js';
import { ConsultantApplicationService } from './consultant.application-service.js';

export const CONSULTANT_APPLICATION = 'ConsultantApplicationService';

/** Staff roster behind the same IP-001 gate, session and limiter as bookings. */
@Controller('consultants')
export class ConsultantController {
  public constructor(
    @Inject(CONSULTANT_APPLICATION)
    private readonly consultants: ConsultantApplicationService,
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
      ListConsultantsResponseSchema,
      await this.consultants.list(authentication)
    );
  }

  @Post()
  public async create(
    @Body() body: unknown,
    @Req() request: AuthenticatableRequest
  ) {
    const authentication = await this.admit(request, true);
    return admitResponse(
      ConsultantSchema,
      await this.consultants.create(
        CreateConsultantRequestSchema.parse(body),
        authentication
      )
    );
  }

  @Patch(':consultantId')
  public async update(
    @Param('consultantId') consultantId: string,
    @Body() body: unknown,
    @Req() request: AuthenticatableRequest
  ) {
    const authentication = await this.admit(request, true);
    return admitResponse(
      ConsultantSchema,
      await this.consultants.update(
        pathParam(OpaqueIdentifierSchema, consultantId),
        UpdateConsultantRequestSchema.parse(body),
        authentication
      )
    );
  }
}
