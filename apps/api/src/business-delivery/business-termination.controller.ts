import {
  Body,
  Controller,
  Get,
  Headers,
  Inject,
  Param,
  Post,
  Req,
  UseGuards
} from '@nestjs/common';
import {
  BusinessTerminationListResponseSchema,
  BusinessTerminationResponseSchema
} from '@beauessence/contracts';

import { admitResponse } from '../platform/contracts/response-contract.js';
import { CalendarPilotSessionGuard } from '../auth/calendar-pilot.guard.js';
import type { CalendarPilotAuthenticatedRequest } from '../calendar/calendar-pilot.controller.js';
import { BUSINESS_TERMINATION_APPLICATION } from './business-delivery.tokens.js';
import type { BusinessTerminationApplicationService } from './business-termination.application-service.js';
import { REAUTHENTICATION_HEADER } from './reauthentication.js';

/** CP-07 endpoints; every write is session guarded, CSRF checked and reauthenticated. */
@Controller('business-delivery/terminations')
@UseGuards(CalendarPilotSessionGuard)
export class BusinessTerminationController {
  public constructor(
    @Inject(BUSINESS_TERMINATION_APPLICATION)
    private readonly application: BusinessTerminationApplicationService
  ) {}

  @Post()
  public async create(
    @Body() body: unknown,
    @Headers(REAUTHENTICATION_HEADER) reauthenticationToken: string | undefined,
    @Req() request: CalendarPilotAuthenticatedRequest
  ) {
    return admitResponse(
      BusinessTerminationResponseSchema,
      await this.application.create(
        body,
        reauthenticationToken,
        request.calendarPilotAuthentication
      )
    );
  }

  @Get()
  public async list(@Req() request: CalendarPilotAuthenticatedRequest) {
    return admitResponse(
      BusinessTerminationListResponseSchema,
      await this.application.list(request.calendarPilotAuthentication)
    );
  }

  @Get(':terminationId')
  public async get(
    @Param('terminationId') terminationId: string,
    @Req() request: CalendarPilotAuthenticatedRequest
  ) {
    return admitResponse(
      BusinessTerminationResponseSchema,
      await this.application.get(
        terminationId,
        request.calendarPilotAuthentication
      )
    );
  }

  @Post(':terminationId/acknowledgements')
  public async acknowledge(
    @Param('terminationId') terminationId: string,
    @Body() body: unknown,
    @Headers(REAUTHENTICATION_HEADER) reauthenticationToken: string | undefined,
    @Req() request: CalendarPilotAuthenticatedRequest
  ) {
    return admitResponse(
      BusinessTerminationResponseSchema,
      await this.application.acknowledge(
        terminationId,
        body,
        reauthenticationToken,
        request.calendarPilotAuthentication
      )
    );
  }

  @Post(':terminationId/close')
  public async close(
    @Param('terminationId') terminationId: string,
    @Body() body: unknown,
    @Headers(REAUTHENTICATION_HEADER) reauthenticationToken: string | undefined,
    @Req() request: CalendarPilotAuthenticatedRequest
  ) {
    return admitResponse(
      BusinessTerminationResponseSchema,
      await this.application.close(
        terminationId,
        body,
        reauthenticationToken,
        request.calendarPilotAuthentication
      )
    );
  }

  @Post(':terminationId/cancel')
  public async cancel(
    @Param('terminationId') terminationId: string,
    @Body() body: unknown,
    @Headers(REAUTHENTICATION_HEADER) reauthenticationToken: string | undefined,
    @Req() request: CalendarPilotAuthenticatedRequest
  ) {
    return admitResponse(
      BusinessTerminationResponseSchema,
      await this.application.cancel(
        terminationId,
        body,
        reauthenticationToken,
        request.calendarPilotAuthentication
      )
    );
  }
}
