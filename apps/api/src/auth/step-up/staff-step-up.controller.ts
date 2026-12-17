import {
  Body,
  Controller,
  Get,
  Headers,
  Inject,
  Post,
  Req,
  UseGuards
} from '@nestjs/common';
import {
  StaffStepUpEnrollConfirmRequestSchema,
  StaffStepUpEnrollConfirmResponseSchema,
  StaffStepUpEnrollStartRequestSchema,
  StaffStepUpEnrollStartResponseSchema,
  StaffStepUpStatusResponseSchema,
  StaffStepUpVerifyRequestSchema
} from '@beauessence/contracts';

import type { CalendarPilotAuthenticatedRequest } from '../../calendar/calendar-pilot.controller.js';
import { admitResponse } from '../../platform/contracts/response-contract.js';
import { AuthenticationRequiredError } from '../../platform/errors/api-error.js';
import { StepUpSessionGuard } from '../calendar-pilot.guard.js';
import { REAUTHENTICATION_HEADER } from '../../business-delivery/reauthentication.js';
import { STAFF_STEP_UP_SERVICE } from './step-up.tokens.js';
import type {
  StaffStepUpService,
  StepUpActor
} from './staff-step-up.service.js';

/**
 * Staff step-up routes. The session guard (cookie, 7-day session, and CSRF on
 * every POST) runs first. Responses are `no-store` through the global
 * interceptor; the secret appears only in the enrollment start response.
 */
@Controller('staff-step-up')
@UseGuards(StepUpSessionGuard)
export class StaffStepUpController {
  public constructor(
    @Inject(STAFF_STEP_UP_SERVICE)
    private readonly service: StaffStepUpService
  ) {}

  private actor(request: CalendarPilotAuthenticatedRequest): StepUpActor {
    const { actorId, actorRole, sessionId } =
      request.calendarPilotAuthentication;
    if (sessionId === undefined) throw new AuthenticationRequiredError();
    return { actorId, actorRole, sessionId };
  }

  @Get()
  public async status(@Req() request: CalendarPilotAuthenticatedRequest) {
    return admitResponse(
      StaffStepUpStatusResponseSchema,
      await this.service.status(this.actor(request))
    );
  }

  @Post('enrollment/start')
  public async enrollStart(
    @Body() body: unknown,
    @Headers(REAUTHENTICATION_HEADER) reauthenticationToken: string | undefined,
    @Req() request: CalendarPilotAuthenticatedRequest
  ) {
    this.service.assertEnrollmentOpen();
    const { permit } = StaffStepUpEnrollStartRequestSchema.parse(body);
    return admitResponse(
      StaffStepUpEnrollStartResponseSchema,
      await this.service.enrollStart(
        this.actor(request),
        permit,
        reauthenticationToken
      )
    );
  }

  @Post('enrollment/confirm')
  public async enrollConfirm(
    @Body() body: unknown,
    @Headers(REAUTHENTICATION_HEADER) reauthenticationToken: string | undefined,
    @Req() request: CalendarPilotAuthenticatedRequest
  ) {
    this.service.assertEnrollmentOpen();
    const { permit, code } = StaffStepUpEnrollConfirmRequestSchema.parse(body);
    await this.service.enrollConfirm(
      this.actor(request),
      permit,
      code,
      reauthenticationToken
    );
    return admitResponse(StaffStepUpEnrollConfirmResponseSchema, {
      enrolled: true
    });
  }

  @Post('verify')
  public async verify(
    @Body() body: unknown,
    @Req() request: CalendarPilotAuthenticatedRequest
  ) {
    const { code } = StaffStepUpVerifyRequestSchema.parse(body);
    return admitResponse(
      StaffStepUpStatusResponseSchema,
      await this.service.verify(this.actor(request), code)
    );
  }

  @Post('end')
  public async end(@Req() request: CalendarPilotAuthenticatedRequest) {
    return admitResponse(
      StaffStepUpStatusResponseSchema,
      await this.service.end(this.actor(request))
    );
  }
}
