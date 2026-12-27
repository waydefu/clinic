import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Post,
  Query,
  Req,
  Res,
  UseGuards
} from '@nestjs/common';
import {
  PatientArchivedResponseSchema,
  PatientIdentityCandidatesResponseSchema,
  PatientIdentityConfirmedResponseSchema,
  PatientIdentityReviewsResponseSchema,
  PatientLegalHoldResponseSchema,
  PatientPermanentlyDeletedResponseSchema,
  PatientRestoredResponseSchema,
  PatientSearchResponseSchema,
  PendingPatientDeletionResponseSchema
} from '@beauessence/contracts';

import { admitResponse } from '../platform/contracts/response-contract.js';
import { CalendarPilotSessionGuard } from '../auth/calendar-pilot.guard.js';
import type { CalendarPilotAuthenticatedRequest } from '../calendar/calendar-pilot.controller.js';
import type { BusinessRetentionApplicationService } from './business-retention.application-service.js';
import { BUSINESS_RETENTION_APPLICATION } from './business-delivery.tokens.js';
import { PENDING_DELETION_NEXT_CURSOR_HEADER } from './pending-deletion-cursor.js';
import { REAUTHENTICATION_HEADER } from './reauthentication.js';

interface HeaderReply {
  header(name: string, value: string): void;
}

/** CP-05 retention routes; all writes also pass the session guard's CSRF check. */
@Controller('business-delivery/retention')
@UseGuards(CalendarPilotSessionGuard)
export class BusinessRetentionController {
  public constructor(
    @Inject(BUSINESS_RETENTION_APPLICATION)
    private readonly application: BusinessRetentionApplicationService
  ) {}

  @Post('archive')
  public async archive(
    @Body() body: unknown,
    @Headers(REAUTHENTICATION_HEADER) reauthenticationToken: string | undefined,
    @Req() request: CalendarPilotAuthenticatedRequest
  ) {
    return admitResponse(
      PatientArchivedResponseSchema,
      await this.application.archive(
        body,
        reauthenticationToken,
        request.calendarPilotAuthentication
      )
    );
  }

  @Post('restore')
  public async restore(
    @Body() body: unknown,
    @Req() request: CalendarPilotAuthenticatedRequest
  ) {
    return admitResponse(
      PatientRestoredResponseSchema,
      await this.application.restore(body, request.calendarPilotAuthentication)
    );
  }

  // POST keeps patient search text out of URLs and requires the session CSRF token.
  @Post('patient-search')
  @HttpCode(200)
  public async searchPatients(
    @Body() body: unknown,
    @Req() request: CalendarPilotAuthenticatedRequest
  ) {
    return admitResponse(
      PatientSearchResponseSchema,
      await this.application.searchPatients(
        body,
        request.calendarPilotAuthentication
      )
    );
  }

  @Get('identity-reviews')
  public async identityReviews(
    @Req() request: CalendarPilotAuthenticatedRequest
  ) {
    return admitResponse(
      PatientIdentityReviewsResponseSchema,
      await this.application.identityReviews(
        request.calendarPilotAuthentication
      )
    );
  }

  @Get('identity-candidates')
  public async identityCandidates(
    @Query('patientId') patientId: unknown,
    @Req() request: CalendarPilotAuthenticatedRequest
  ) {
    return admitResponse(
      PatientIdentityCandidatesResponseSchema,
      await this.application.identityCandidates(
        patientId,
        request.calendarPilotAuthentication
      )
    );
  }

  @Post('confirm-identity')
  public async confirmArchivedIdentity(
    @Body() body: unknown,
    @Req() request: CalendarPilotAuthenticatedRequest
  ) {
    return admitResponse(
      PatientIdentityConfirmedResponseSchema,
      await this.application.confirmArchivedIdentity(
        body,
        request.calendarPilotAuthentication
      )
    );
  }

  @Post('permanent-delete')
  public async permanentlyDelete(
    @Body() body: unknown,
    @Headers(REAUTHENTICATION_HEADER) reauthenticationToken: string | undefined,
    @Req() request: CalendarPilotAuthenticatedRequest
  ) {
    return admitResponse(
      PatientPermanentlyDeletedResponseSchema,
      await this.application.permanentlyDelete(
        body,
        reauthenticationToken,
        request.calendarPilotAuthentication
      )
    );
  }

  @Post('legal-hold')
  public async setLegalHold(
    @Body() body: unknown,
    @Headers(REAUTHENTICATION_HEADER) reauthenticationToken: string | undefined,
    @Req() request: CalendarPilotAuthenticatedRequest
  ) {
    return admitResponse(
      PatientLegalHoldResponseSchema,
      await this.application.setLegalHold(
        body,
        reauthenticationToken,
        request.calendarPilotAuthentication
      )
    );
  }

  @Get('pending-deletion')
  public async pendingDeletion(
    @Query() query: Record<string, unknown>,
    @Req() request: CalendarPilotAuthenticatedRequest,
    @Res({ passthrough: true }) reply: HeaderReply
  ) {
    const page = await this.application.pendingDeletionPage(
      request.calendarPilotAuthentication,
      query
    );
    if (page.nextCursor !== undefined)
      reply.header(PENDING_DELETION_NEXT_CURSOR_HEADER, page.nextCursor);
    return admitResponse(PendingPatientDeletionResponseSchema, page.response);
  }
}
