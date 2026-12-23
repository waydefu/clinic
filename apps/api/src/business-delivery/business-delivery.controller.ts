import {
  Body,
  Controller,
  Get,
  Headers,
  Inject,
  Param,
  Post,
  Query,
  Req,
  UseGuards
} from '@nestjs/common';
import {
  BusinessMilestoneIdSchema,
  BusinessMilestonesResponseSchema,
  MilestoneAcknowledgementResponseSchema,
  MonthlyUsageResponseSchema
} from '@beauessence/contracts';

import { pathParam } from '../platform/contracts/path-param.js';
import { admitResponse } from '../platform/contracts/response-contract.js';
import { CalendarPilotSessionGuard } from '../auth/calendar-pilot.guard.js';
import type { CalendarPilotAuthenticatedRequest } from '../calendar/calendar-pilot.controller.js';
import type { BusinessDeliveryApplicationService } from './business-delivery.application-service.js';
import { REAUTHENTICATION_HEADER } from './reauthentication.js';
import { BUSINESS_DELIVERY_APPLICATION } from './business-delivery.tokens.js';

/**
 * CP-03 routes. Every route needs the server-established Google + TOTP staff
 * session (and CSRF for POST) before the application service applies the
 * feature switch, RBAC and, for confirmations, fresh re-authentication.
 *
 * A malformed path id reaches the service as `undefined`, which answers it with
 * 404 after the role check; `pathParam` alone would answer 400 before it.
 */
@Controller('business-delivery')
@UseGuards(CalendarPilotSessionGuard)
export class BusinessDeliveryController {
  public constructor(
    @Inject(BUSINESS_DELIVERY_APPLICATION)
    private readonly application: BusinessDeliveryApplicationService
  ) {}

  @Get('monthly-usage')
  public async monthlyUsage(
    @Query() query: unknown,
    @Req() request: CalendarPilotAuthenticatedRequest
  ) {
    return admitResponse(
      MonthlyUsageResponseSchema,
      await this.application.monthlyUsage(
        query,
        request.calendarPilotAuthentication
      )
    );
  }

  @Get('milestones')
  public async milestones(@Req() request: CalendarPilotAuthenticatedRequest) {
    return admitResponse(
      BusinessMilestonesResponseSchema,
      await this.application.milestones(request.calendarPilotAuthentication)
    );
  }

  @Post('milestones/:milestoneId/acknowledgements')
  public async acknowledge(
    @Param('milestoneId') milestoneId: string,
    @Body() body: unknown,
    @Headers(REAUTHENTICATION_HEADER) reauthenticationToken: string | undefined,
    @Req() request: CalendarPilotAuthenticatedRequest
  ) {
    return admitResponse(
      MilestoneAcknowledgementResponseSchema,
      await this.application.acknowledge(
        pathParam(
          BusinessMilestoneIdSchema.optional().catch(undefined),
          milestoneId
        ),
        body,
        reauthenticationToken,
        request.calendarPilotAuthentication
      )
    );
  }

  @Post('milestones/formal_launch/corrections')
  public async correctLaunchDate(
    @Body() body: unknown,
    @Headers(REAUTHENTICATION_HEADER) reauthenticationToken: string | undefined,
    @Req() request: CalendarPilotAuthenticatedRequest
  ) {
    return admitResponse(
      MilestoneAcknowledgementResponseSchema,
      await this.application.correctLaunchDate(
        body,
        reauthenticationToken,
        request.calendarPilotAuthentication
      )
    );
  }
}
