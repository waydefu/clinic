import { assertUtcTimestamp } from '@beauessence/domain';
import type {
  ActivateCalendarSourceRequest,
  CalendarAvailabilityResponse,
  CalendarChangeCandidate,
  CalendarSourceCommandResponse,
  CalendarSourcePreflightResponse,
  CalendarSourceSummary,
  CalendarSyncStatus,
  CancelSyntheticAppointmentRequest,
  CreateSyntheticAppointmentRequest,
  CorrectCalendarCandidateRequest,
  RescheduleSyntheticAppointmentRequest,
  ResolveCalendarCandidateRequest,
  ReviewCalendarCandidateRequest,
  ReviewCalendarCandidateResponse,
  SyntheticAppointmentCommandResponse
} from '@beauessence/contracts';

import type { AuthenticationContext } from '../auth/authentication-context.js';
import type { CalendarPilotStaffRole } from '../auth/calendar-pilot-session.js';
import {
  AuthenticationRequiredError,
  AuthorizationDeniedError
} from '../platform/errors/api-error.js';
import type { CalendarPilotRepositoryPort } from './calendar-pilot.repository-port.js';
import type { ClinicCalendarReviewApplicationService } from './clinic-calendar-review.application-service.js';

export interface CalendarPilotClock {
  nowUtc(): string;
}

/**
 * MAINTAINER-ROLE-2026-12-15: sync status, candidates, approved slots and
 * review (and the synthetic patient list its correction dialog needs) are for
 * all staff; Calendar sources and the synthetic appointment tools are for the
 * maintainer (`system_admin`) only.
 */
const REVIEWERS: readonly CalendarPilotStaffRole[] = [
  'manager',
  'front_desk',
  'system_admin'
];
const MAINTAINER: readonly CalendarPilotStaffRole[] = ['system_admin'];

function requireRole(
  authentication: AuthenticationContext,
  allowed: readonly CalendarPilotStaffRole[]
): CalendarPilotStaffRole {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(authentication.actorId))
    throw new AuthenticationRequiredError();
  const role = allowed.find((item) => item === authentication.actorRole);
  if (role === undefined) throw new AuthorizationDeniedError();
  return role;
}

/**
 * Synthetic-only application boundary. It receives a server-established
 * identity and never accepts an actor, role, Calendar identifier or Google
 * event identifier from the browser.
 */
export class CalendarPilotApplicationService {
  public constructor(
    private readonly repository: CalendarPilotRepositoryPort,
    private readonly clock: CalendarPilotClock,
    private readonly clinicReview?: ClinicCalendarReviewApplicationService
  ) {}

  private nowUtc(): string {
    const now = this.clock.nowUtc();
    assertUtcTimestamp(now, 'calendarPilot.nowUtc');
    return now;
  }

  public status(
    authentication: AuthenticationContext
  ): Promise<CalendarSyncStatus> {
    requireRole(authentication, REVIEWERS);
    return this.repository.getStatus(this.nowUtc());
  }

  public sources(
    authentication: AuthenticationContext
  ): Promise<readonly CalendarSourceSummary[]> {
    requireRole(authentication, MAINTAINER);
    return this.repository.listSources();
  }

  public candidates(
    authentication: AuthenticationContext
  ): Promise<readonly CalendarChangeCandidate[]> {
    requireRole(authentication, REVIEWERS);
    return this.repository.listCandidates();
  }

  public availability(
    authentication: AuthenticationContext
  ): Promise<CalendarAvailabilityResponse> {
    requireRole(authentication, REVIEWERS);
    return this.repository.getAvailability(this.nowUtc());
  }

  public appointments(authentication: AuthenticationContext) {
    requireRole(authentication, MAINTAINER);
    return this.repository.listSyntheticAppointments();
  }

  public patients(authentication: AuthenticationContext) {
    // The correction dialog picks a synthetic patient code, so reviewers read
    // the list; creating and managing synthetic appointments stays maintainer-only.
    requireRole(authentication, REVIEWERS);
    return this.repository.listSyntheticPatients();
  }

  public sourcePreflight(
    preflightId: string,
    authentication: AuthenticationContext
  ) {
    requireRole(authentication, MAINTAINER);
    return this.repository.getSourcePreflight(preflightId);
  }

  public preflightSource(
    command: ActivateCalendarSourceRequest,
    authentication: AuthenticationContext
  ): Promise<CalendarSourcePreflightResponse> {
    requireRole(authentication, MAINTAINER);
    return this.repository.requestSourcePreflight({
      ...command,
      actorId: authentication.actorId,
      occurredAt: this.nowUtc()
    });
  }

  public activateSource(
    command: ActivateCalendarSourceRequest & { readonly preflightId: string },
    authentication: AuthenticationContext
  ): Promise<CalendarSourceCommandResponse> {
    requireRole(authentication, MAINTAINER);
    return this.repository.activateSource({
      ...command,
      actorId: authentication.actorId,
      occurredAt: this.nowUtc()
    });
  }

  public rollbackSource(
    command: ReviewCalendarCandidateRequest & {
      readonly preflightId: string;
    },
    authentication: AuthenticationContext
  ): Promise<CalendarSourceCommandResponse> {
    requireRole(authentication, MAINTAINER);
    return this.repository.rollbackSource({
      ...command,
      actorId: authentication.actorId,
      occurredAt: this.nowUtc()
    });
  }

  public async reviewCandidate(
    candidateId: string,
    action: 'accept' | 'reject',
    command: ReviewCalendarCandidateRequest,
    authentication: AuthenticationContext
  ): Promise<ReviewCalendarCandidateResponse> {
    const role = requireRole(authentication, REVIEWERS);
    if (this.clinicReview !== undefined) {
      const clinic = await this.clinicReview.tryReview({
        candidateId,
        action,
        command,
        authentication
      });
      if (clinic !== undefined) return clinic;
    }
    return this.repository.reviewCandidate({
      candidateId,
      action,
      ...command,
      actorId: authentication.actorId,
      actorRole: role,
      occurredAt: this.nowUtc()
    });
  }

  public async resolveCandidate(
    candidateId: string,
    command: ResolveCalendarCandidateRequest,
    authentication: AuthenticationContext
  ): Promise<ReviewCalendarCandidateResponse> {
    const role = requireRole(authentication, REVIEWERS);
    if (this.clinicReview !== undefined) {
      const clinic = await this.clinicReview.tryResolve({
        candidateId,
        resolution: command.resolution,
        command: {
          expectedVersion: command.expectedVersion,
          idempotencyKey: command.idempotencyKey
        },
        authentication
      });
      if (clinic !== undefined) return clinic;
    }
    return this.repository.reviewCandidate({
      candidateId,
      action:
        command.resolution === 'system' ? 'resolve_system' : 'resolve_google',
      expectedVersion: command.expectedVersion,
      idempotencyKey: command.idempotencyKey,
      actorId: authentication.actorId,
      actorRole: role,
      occurredAt: this.nowUtc()
    });
  }

  public correctCandidate(
    candidateId: string,
    command: CorrectCalendarCandidateRequest,
    authentication: AuthenticationContext
  ): Promise<ReviewCalendarCandidateResponse> {
    const role = requireRole(authentication, REVIEWERS);
    return this.repository.correctCandidate({
      candidateId,
      ...command,
      actorId: authentication.actorId,
      actorRole: role,
      occurredAt: this.nowUtc()
    });
  }

  public createSyntheticAppointment(
    command: CreateSyntheticAppointmentRequest,
    authentication: AuthenticationContext
  ): Promise<SyntheticAppointmentCommandResponse> {
    requireRole(authentication, MAINTAINER);
    return this.repository.createSyntheticAppointment({
      ...command,
      actorId: authentication.actorId,
      occurredAt: this.nowUtc()
    });
  }

  public rescheduleSyntheticAppointment(
    appointmentId: string,
    command: RescheduleSyntheticAppointmentRequest,
    authentication: AuthenticationContext
  ): Promise<SyntheticAppointmentCommandResponse> {
    requireRole(authentication, MAINTAINER);
    return this.repository.rescheduleSyntheticAppointment(appointmentId, {
      ...command,
      actorId: authentication.actorId,
      occurredAt: this.nowUtc()
    });
  }

  public cancelSyntheticAppointment(
    appointmentId: string,
    command: CancelSyntheticAppointmentRequest,
    authentication: AuthenticationContext
  ): Promise<SyntheticAppointmentCommandResponse> {
    requireRole(authentication, MAINTAINER);
    return this.repository.cancelSyntheticAppointment(appointmentId, {
      ...command,
      actorId: authentication.actorId,
      occurredAt: this.nowUtc()
    });
  }
}
