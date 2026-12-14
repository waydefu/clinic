import {
  Body,
  Controller,
  Get,
  Inject,
  Param,
  Post,
  Query,
  Req,
  UseGuards
} from '@nestjs/common';
import {
  ActivateCalendarSourceRequestSchema,
  CalendarAvailabilityResponseSchema,
  CalendarCandidateListResponseSchema,
  CalendarCommandBaseSchema,
  CalendarSourceCommandResponseSchema,
  CalendarSourceListResponseSchema,
  CalendarSourcePreflightResponseSchema,
  CalendarSyncStatusSchema,
  CancelSyntheticAppointmentRequestSchema,
  CompleteCalendarSourceSwitchRequestSchema,
  CorrectCalendarCandidateRequestSchema,
  OpaqueIdentifierSchema,
  CreateSyntheticAppointmentRequestSchema,
  RescheduleSyntheticAppointmentRequestSchema,
  ResolveCalendarCandidateRequestSchema,
  ReviewCalendarCandidateRequestSchema,
  ReviewCalendarCandidateResponseSchema,
  SyntheticAppointmentCommandResponseSchema,
  SyntheticAppointmentListResponseSchema,
  SyntheticPatientListResponseSchema
} from '@beauessence/contracts';

import type { AuthenticationContext } from '../auth/authentication-context.js';
import { CalendarPilotSyntheticSurfaceGuard } from './calendar-pilot-synthetic-surface.guard.js';
import { CalendarPilotSessionGuard } from '../auth/calendar-pilot.guard.js';
import { pathParam } from '../platform/contracts/path-param.js';
import { admitResponse } from '../platform/contracts/response-contract.js';
import type { CalendarPilotApplicationService } from './calendar-pilot.application-service.js';
import { CALENDAR_PILOT_APPLICATION } from './calendar-pilot.tokens.js';

export interface CalendarPilotAuthenticatedRequest {
  /** Set only by the server-side Google+TOTP session guard. */
  readonly calendarPilotAuthentication: AuthenticationContext;
}

/**
 * Synthetic-only route surface. Registration stays inside CalendarPilotModule;
 * every route is protected by the server-established Google+TOTP session guard.
 */
@Controller('calendar')
@UseGuards(CalendarPilotSessionGuard)
export class CalendarPilotController {
  public constructor(
    @Inject(CALENDAR_PILOT_APPLICATION)
    private readonly application: CalendarPilotApplicationService
  ) {}

  @Get('status')
  public async status(@Req() request: CalendarPilotAuthenticatedRequest) {
    return admitResponse(
      CalendarSyncStatusSchema,
      await this.application.status(request.calendarPilotAuthentication)
    );
  }

  @Get('sources')
  public async sources(@Req() request: CalendarPilotAuthenticatedRequest) {
    return admitResponse(
      CalendarSourceListResponseSchema,
      await this.application.sources(request.calendarPilotAuthentication)
    );
  }

  @Post('sources/:sourceId/preflight')
  public async preflight(
    @Param('sourceId') sourceId: string,
    @Body() body: unknown,
    @Req() request: CalendarPilotAuthenticatedRequest
  ) {
    const command = CalendarCommandBaseSchema.parse(body);
    return admitResponse(
      CalendarSourcePreflightResponseSchema,
      await this.application.preflightSource(
        ActivateCalendarSourceRequestSchema.parse({
          ...command,
          sourceId: pathParam(OpaqueIdentifierSchema, sourceId)
        }),
        request.calendarPilotAuthentication
      )
    );
  }

  @Post('sources/:sourceId/activate')
  public async activate(
    @Param('sourceId') sourceId: string,
    @Body() body: unknown,
    @Req() request: CalendarPilotAuthenticatedRequest
  ) {
    const command = CompleteCalendarSourceSwitchRequestSchema.parse(body);
    return admitResponse(
      CalendarSourceCommandResponseSchema,
      await this.application.activateSource(
        { ...command, sourceId: pathParam(OpaqueIdentifierSchema, sourceId) },
        request.calendarPilotAuthentication
      )
    );
  }

  @Get('sources/preflights/:preflightId')
  public async sourcePreflight(
    @Param('preflightId') preflightId: string,
    @Req() request: CalendarPilotAuthenticatedRequest
  ) {
    return admitResponse(
      CalendarSourcePreflightResponseSchema,
      await this.application.sourcePreflight(
        pathParam(OpaqueIdentifierSchema, preflightId),
        request.calendarPilotAuthentication
      )
    );
  }

  @Post('sources/rollback')
  public async rollback(
    @Body() body: unknown,
    @Req() request: CalendarPilotAuthenticatedRequest
  ) {
    return admitResponse(
      CalendarSourceCommandResponseSchema,
      await this.application.rollbackSource(
        CompleteCalendarSourceSwitchRequestSchema.parse(body),
        request.calendarPilotAuthentication
      )
    );
  }

  @Get('candidates')
  public async candidates(@Req() request: CalendarPilotAuthenticatedRequest) {
    return admitResponse(
      CalendarCandidateListResponseSchema,
      await this.application.candidates(request.calendarPilotAuthentication)
    );
  }

  @Post('candidates/:candidateId/accept')
  public async accept(
    @Param('candidateId') candidateId: string,
    @Body() body: unknown,
    @Req() request: CalendarPilotAuthenticatedRequest
  ) {
    return admitResponse(
      ReviewCalendarCandidateResponseSchema,
      await this.application.reviewCandidate(
        pathParam(OpaqueIdentifierSchema, candidateId),
        'accept',
        ReviewCalendarCandidateRequestSchema.parse(body),
        request.calendarPilotAuthentication
      )
    );
  }

  @Post('candidates/:candidateId/reject')
  public async reject(
    @Param('candidateId') candidateId: string,
    @Body() body: unknown,
    @Req() request: CalendarPilotAuthenticatedRequest
  ) {
    return admitResponse(
      ReviewCalendarCandidateResponseSchema,
      await this.application.reviewCandidate(
        pathParam(OpaqueIdentifierSchema, candidateId),
        'reject',
        ReviewCalendarCandidateRequestSchema.parse(body),
        request.calendarPilotAuthentication
      )
    );
  }

  @Post('candidates/:candidateId/resolve')
  public async resolve(
    @Param('candidateId') candidateId: string,
    @Body() body: unknown,
    @Req() request: CalendarPilotAuthenticatedRequest
  ) {
    return admitResponse(
      ReviewCalendarCandidateResponseSchema,
      await this.application.resolveCandidate(
        pathParam(OpaqueIdentifierSchema, candidateId),
        ResolveCalendarCandidateRequestSchema.parse(body),
        request.calendarPilotAuthentication
      )
    );
  }

  @Post('candidates/:candidateId/correct')
  public async correct(
    @Param('candidateId') candidateId: string,
    @Body() body: unknown,
    @Req() request: CalendarPilotAuthenticatedRequest
  ) {
    return admitResponse(
      ReviewCalendarCandidateResponseSchema,
      await this.application.correctCandidate(
        pathParam(OpaqueIdentifierSchema, candidateId),
        CorrectCalendarCandidateRequestSchema.parse(body),
        request.calendarPilotAuthentication
      )
    );
  }

  @Get('availability')
  public async availability(
    @Query('from') _from: string | undefined,
    @Query('to') _to: string | undefined,
    @Req() request: CalendarPilotAuthenticatedRequest
  ) {
    return admitResponse(
      CalendarAvailabilityResponseSchema,
      await this.application.availability(request.calendarPilotAuthentication)
    );
  }

  @Post('synthetic-appointments')
  @UseGuards(CalendarPilotSyntheticSurfaceGuard)
  public async createAppointment(
    @Body() body: unknown,
    @Req() request: CalendarPilotAuthenticatedRequest
  ) {
    return admitResponse(
      SyntheticAppointmentCommandResponseSchema,
      await this.application.createSyntheticAppointment(
        CreateSyntheticAppointmentRequestSchema.parse(body),
        request.calendarPilotAuthentication
      )
    );
  }

  @Get('synthetic-appointments')
  @UseGuards(CalendarPilotSyntheticSurfaceGuard)
  public async appointments(@Req() request: CalendarPilotAuthenticatedRequest) {
    return admitResponse(
      SyntheticAppointmentListResponseSchema,
      await this.application.appointments(request.calendarPilotAuthentication)
    );
  }

  @Get('synthetic-patients')
  @UseGuards(CalendarPilotSyntheticSurfaceGuard)
  public async patients(@Req() request: CalendarPilotAuthenticatedRequest) {
    return admitResponse(
      SyntheticPatientListResponseSchema,
      await this.application.patients(request.calendarPilotAuthentication)
    );
  }

  @Post('synthetic-appointments/:appointmentId/reschedule')
  @UseGuards(CalendarPilotSyntheticSurfaceGuard)
  public async rescheduleAppointment(
    @Param('appointmentId') appointmentId: string,
    @Body() body: unknown,
    @Req() request: CalendarPilotAuthenticatedRequest
  ) {
    return admitResponse(
      SyntheticAppointmentCommandResponseSchema,
      await this.application.rescheduleSyntheticAppointment(
        pathParam(OpaqueIdentifierSchema, appointmentId),
        RescheduleSyntheticAppointmentRequestSchema.parse(body),
        request.calendarPilotAuthentication
      )
    );
  }

  @Post('synthetic-appointments/:appointmentId/cancel')
  @UseGuards(CalendarPilotSyntheticSurfaceGuard)
  public async cancelAppointment(
    @Param('appointmentId') appointmentId: string,
    @Body() body: unknown,
    @Req() request: CalendarPilotAuthenticatedRequest
  ) {
    return admitResponse(
      SyntheticAppointmentCommandResponseSchema,
      await this.application.cancelSyntheticAppointment(
        pathParam(OpaqueIdentifierSchema, appointmentId),
        CancelSyntheticAppointmentRequestSchema.parse(body),
        request.calendarPilotAuthentication
      )
    );
  }
}
