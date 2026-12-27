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
  Res
} from '@nestjs/common';
import {
  AssignConsultantRequestSchema,
  AssignConsultantResponseSchema,
  CancelAppointmentRequestSchema,
  CancelAppointmentRouteRequestSchema,
  CorrectArrivalRequestSchema,
  CorrectArrivalResponseSchema,
  CorrectNoShowRequestSchema,
  CorrectNoShowResponseSchema,
  CreateAppointmentRequestSchema,
  ListAppointmentsQuerySchema,
  RecordFollowUpRequestSchema,
  SetNhiCardMissingRequestSchema,
  SetNhiCardMissingResponseSchema,
  UpdateAppointmentNotesRequestSchema,
  UpdateAppointmentNotesResponseSchema,
  DeleteAppointmentRequestSchema,
  RescheduleAppointmentRequestSchema,
  CancelAppointmentResponseSchema,
  CreateAppointmentResponseSchema,
  DeleteAppointmentResponseSchema,
  GetAppointmentResponseSchema,
  ListAppointmentsResponseSchema,
  OpaqueIdentifierSchema,
  RecordFollowUpResponseSchema,
  RescheduleAppointmentResponseSchema,
  SetPatientFlagRequestSchema,
  SetPatientFlagResponseSchema,
  ResolveIdentityReviewRequestSchema,
  ResolveIdentityReviewResponseSchema,
  TransitionAppointmentResponseSchema,
  type GetAppointmentResponse
} from '@beauessence/contracts';

import type { AuthenticationContext } from '../auth/authentication-context.js';
import { AppointmentApplicationService } from './appointment.application-service.js';
import { LIST_NEXT_CURSOR_HEADER } from './list-cursor.js';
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
import { REAUTHENTICATION_HEADER } from '../business-delivery/reauthentication.js';
import { deriveClientIp } from '../platform/runtime/client-ip.js';
import {
  assertStaffWhilePaused,
  ReadableDuringMaintenance
} from '../platform/runtime/maintenance.guard.js';
import { admitResponse } from '../platform/contracts/response-contract.js';
import { pathParam } from '../platform/contracts/path-param.js';
import {
  WP_B2_RATE_LIMITER,
  WpB2RateLimiter
} from '../platform/runtime/wp-b2-rate-limiter.js';

export const APPOINTMENT_AUTHENTICATOR = 'AppointmentAuthenticator';
export const APPOINTMENT_AUTHORIZATION = 'AppointmentAuthorizationPolicy';
export const APPOINTMENT_APPLICATION = 'AppointmentApplicationService';

interface HeaderReply {
  header(name: string, value: string): void;
}

export interface AuthenticatableRequest {
  readonly headers: Record<string, unknown>;
  readonly method?: string;
  readonly ip?: string;
  readonly socket?: { readonly remoteAddress?: string };
  authentication?: AuthenticationContext;
}

export interface AppointmentAuthenticator {
  authenticate(request: AuthenticatableRequest): Promise<AuthenticationContext>;
}

/**
 * Appointment write surface. Production public traffic stays refused:
 * `InternalTestBookingModule` supplies fail-closed IP-001 settings so
 * `/v1/bookings` is 503 unless the isolated-test gate is explicitly open.
 * Settings are required: missing configuration is a boot failure, and a
 * closed gate is HTTP 503. Test harnesses inject an explicit open fixture.
 */
@Controller('bookings')
export class AppointmentController {
  public constructor(
    @Inject(APPOINTMENT_APPLICATION)
    private readonly appointments: AppointmentApplicationService,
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
  ): Promise<AuthenticationContext> {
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

  @Post()
  public async create(
    @Body() body: unknown,
    @Req() request: AuthenticatableRequest
  ) {
    this.assertInternalTestGate();
    const authentication = await this.authenticateAndLimit(request, true);
    return admitResponse(
      CreateAppointmentResponseSchema,
      await this.appointments.create(
        CreateAppointmentRequestSchema.parse(body),
        authentication,
        this.rateLimiter
      )
    );
  }

  @Get()
  @ReadableDuringMaintenance()
  public async list(
    @Query() query: Record<string, unknown>,
    @Req() request: AuthenticatableRequest,
    @Res({ passthrough: true }) reply: HeaderReply
  ) {
    this.assertInternalTestGate();
    const authentication = await this.authenticateAndLimit(request, false);
    const parsed = ListAppointmentsQuerySchema.parse(query);
    const scope =
      parsed.scope ??
      (authentication.actorRole === 'patient' ? 'mine' : 'clinic');
    const page = await this.appointments.listPage(scope, authentication, {
      limit: parsed.limit,
      cursor: parsed.cursor,
      range: parsed.range,
      month: parsed.month
    });
    if (page.nextCursor !== undefined)
      reply.header(LIST_NEXT_CURSOR_HEADER, page.nextCursor);
    return admitResponse(ListAppointmentsResponseSchema, page.response);
  }

  @Get(':appointmentId')
  @ReadableDuringMaintenance()
  public async get(
    @Param('appointmentId') appointmentId: string,
    @Req() request: AuthenticatableRequest
  ): Promise<GetAppointmentResponse> {
    this.assertInternalTestGate();
    const authentication = await this.authenticateAndLimit(request, false);
    return admitResponse(
      GetAppointmentResponseSchema,
      await this.appointments.get(
        pathParam(OpaqueIdentifierSchema, appointmentId),
        authentication
      )
    );
  }

  @Post(':appointmentId/cancel')
  public async cancel(
    @Param('appointmentId') appointmentId: string,
    @Body() body: unknown,
    @Req() request: AuthenticatableRequest
  ) {
    this.assertInternalTestGate();
    const authentication = await this.authenticateAndLimit(request, true);
    return admitResponse(
      CancelAppointmentResponseSchema,
      await this.appointments.cancel(
        pathParam(OpaqueIdentifierSchema, appointmentId),
        CancelAppointmentRouteRequestSchema.parse(body),
        authentication
      )
    );
  }

  @Post(':appointmentId/reschedule')
  public async reschedule(
    @Param('appointmentId') appointmentId: string,
    @Body() body: unknown,
    @Req() request: AuthenticatableRequest
  ) {
    this.assertInternalTestGate();
    const authentication = await this.authenticateAndLimit(request, true);
    return admitResponse(
      RescheduleAppointmentResponseSchema,
      await this.appointments.reschedule(
        pathParam(OpaqueIdentifierSchema, appointmentId),
        RescheduleAppointmentRequestSchema.parse(body),
        authentication
      )
    );
  }

  @Post(':appointmentId/arrive')
  public async arrive(
    @Param('appointmentId') appointmentId: string,
    @Body() body: unknown,
    @Req() request: AuthenticatableRequest
  ) {
    this.assertInternalTestGate();
    const authentication = await this.authenticateAndLimit(request, true);
    return admitResponse(
      TransitionAppointmentResponseSchema,
      await this.appointments.arrive(
        pathParam(OpaqueIdentifierSchema, appointmentId),
        CancelAppointmentRequestSchema.parse(body),
        authentication
      )
    );
  }

  @Post(':appointmentId/complete')
  public async complete(
    @Param('appointmentId') appointmentId: string,
    @Body() body: unknown,
    @Req() request: AuthenticatableRequest
  ) {
    this.assertInternalTestGate();
    const authentication = await this.authenticateAndLimit(request, true);
    return admitResponse(
      TransitionAppointmentResponseSchema,
      await this.appointments.complete(
        pathParam(OpaqueIdentifierSchema, appointmentId),
        CancelAppointmentRequestSchema.parse(body),
        authentication
      )
    );
  }

  @Post(':appointmentId/complete-without-card')
  public async completeWithoutCard(
    @Param('appointmentId') appointmentId: string,
    @Body() body: unknown,
    @Req() request: AuthenticatableRequest
  ) {
    this.assertInternalTestGate();
    const authentication = await this.authenticateAndLimit(request, true);
    return admitResponse(
      TransitionAppointmentResponseSchema,
      await this.appointments.completeWithoutCard(
        pathParam(OpaqueIdentifierSchema, appointmentId),
        CancelAppointmentRequestSchema.parse(body),
        authentication
      )
    );
  }

  @Post(':appointmentId/no-show')
  public async markNoShow(
    @Param('appointmentId') appointmentId: string,
    @Body() body: unknown,
    @Req() request: AuthenticatableRequest
  ) {
    this.assertInternalTestGate();
    const authentication = await this.authenticateAndLimit(request, true);
    return admitResponse(
      TransitionAppointmentResponseSchema,
      await this.appointments.markNoShow(
        pathParam(OpaqueIdentifierSchema, appointmentId),
        CancelAppointmentRequestSchema.parse(body),
        authentication
      )
    );
  }

  @Post(':appointmentId/correct-no-show')
  public async correctNoShow(
    @Param('appointmentId') appointmentId: string,
    @Body() body: unknown,
    @Req() request: AuthenticatableRequest
  ) {
    this.assertInternalTestGate();
    const authentication = await this.authenticateAndLimit(request, true);
    return admitResponse(
      CorrectNoShowResponseSchema,
      await this.appointments.correctNoShow(
        pathParam(OpaqueIdentifierSchema, appointmentId),
        CorrectNoShowRequestSchema.parse(body),
        authentication
      )
    );
  }

  @Post(':appointmentId/arrival-correction')
  public async correctArrival(
    @Param('appointmentId') appointmentId: string,
    @Body() body: unknown,
    @Req() request: AuthenticatableRequest
  ) {
    this.assertInternalTestGate();
    const authentication = await this.authenticateAndLimit(request, true);
    return admitResponse(
      CorrectArrivalResponseSchema,
      await this.appointments.correctArrival(
        pathParam(OpaqueIdentifierSchema, appointmentId),
        CorrectArrivalRequestSchema.parse(body),
        authentication
      )
    );
  }

  @Post(':appointmentId/nhi-card')
  public async setNhiCardMissing(
    @Param('appointmentId') appointmentId: string,
    @Body() body: unknown,
    @Req() request: AuthenticatableRequest
  ) {
    this.assertInternalTestGate();
    const authentication = await this.authenticateAndLimit(request, true);
    return admitResponse(
      SetNhiCardMissingResponseSchema,
      await this.appointments.setNhiCardMissing(
        pathParam(OpaqueIdentifierSchema, appointmentId),
        SetNhiCardMissingRequestSchema.parse(body),
        authentication
      )
    );
  }

  @Post(':appointmentId/notes')
  public async updateNotes(
    @Param('appointmentId') appointmentId: string,
    @Body() body: unknown,
    @Req() request: AuthenticatableRequest
  ) {
    this.assertInternalTestGate();
    const authentication = await this.authenticateAndLimit(request, true);
    return admitResponse(
      UpdateAppointmentNotesResponseSchema,
      await this.appointments.updateNotes(
        pathParam(OpaqueIdentifierSchema, appointmentId),
        UpdateAppointmentNotesRequestSchema.parse(body),
        authentication
      )
    );
  }

  @Post(':appointmentId/consultant')
  public async assignConsultant(
    @Param('appointmentId') appointmentId: string,
    @Body() body: unknown,
    @Req() request: AuthenticatableRequest
  ) {
    this.assertInternalTestGate();
    const authentication = await this.authenticateAndLimit(request, true);
    return admitResponse(
      AssignConsultantResponseSchema,
      await this.appointments.assignConsultant(
        pathParam(OpaqueIdentifierSchema, appointmentId),
        AssignConsultantRequestSchema.parse(body),
        authentication
      )
    );
  }

  @Post(':appointmentId/patient-flag')
  public async setPatientFlag(
    @Param('appointmentId') appointmentId: string,
    @Body() body: unknown,
    @Req() request: AuthenticatableRequest
  ) {
    this.assertInternalTestGate();
    const authentication = await this.authenticateAndLimit(request, true);
    return admitResponse(
      SetPatientFlagResponseSchema,
      await this.appointments.setPatientFlag(
        pathParam(OpaqueIdentifierSchema, appointmentId),
        SetPatientFlagRequestSchema.parse(body),
        authentication
      )
    );
  }

  @Post(':appointmentId/identity-review')
  public async resolveIdentityReview(
    @Param('appointmentId') appointmentId: string,
    @Body() body: unknown,
    @Req() request: AuthenticatableRequest
  ) {
    this.assertInternalTestGate();
    const authentication = await this.authenticateAndLimit(request, true);
    return admitResponse(
      ResolveIdentityReviewResponseSchema,
      await this.appointments.resolveIdentityReview(
        pathParam(OpaqueIdentifierSchema, appointmentId),
        ResolveIdentityReviewRequestSchema.parse(body),
        authentication
      )
    );
  }

  @Post(':appointmentId/follow-up')
  public async recordFollowUp(
    @Param('appointmentId') appointmentId: string,
    @Body() body: unknown,
    @Req() request: AuthenticatableRequest
  ) {
    this.assertInternalTestGate();
    const authentication = await this.authenticateAndLimit(request, true);
    return admitResponse(
      RecordFollowUpResponseSchema,
      await this.appointments.recordFollowUp(
        pathParam(OpaqueIdentifierSchema, appointmentId),
        RecordFollowUpRequestSchema.parse(body),
        authentication
      )
    );
  }

  @Post(':appointmentId/delete')
  public async delete(
    @Param('appointmentId') appointmentId: string,
    @Body() body: unknown,
    @Headers(REAUTHENTICATION_HEADER) reauthenticationToken: string | undefined,
    @Req() request: AuthenticatableRequest
  ) {
    this.assertInternalTestGate();
    const authentication = await this.authenticateAndLimit(request, true);
    return admitResponse(
      DeleteAppointmentResponseSchema,
      await this.appointments.delete(
        pathParam(OpaqueIdentifierSchema, appointmentId),
        DeleteAppointmentRequestSchema.parse(body),
        reauthenticationToken,
        authentication
      )
    );
  }
}
