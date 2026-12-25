import type {
  CalendarAvailabilityResponse,
  CalendarChangeCandidate,
  CalendarEventProjection,
  CalendarSourceCommandResponse,
  CalendarSourcePreflightResponse,
  CalendarSourceSummary,
  CalendarSyncStatus,
  CreateSyntheticAppointmentRequest,
  SyntheticAppointment,
  SyntheticAppointmentCommandResponse,
  SyntheticPatientSummary
} from '@beauessence/contracts';
import type { Firestore } from 'firebase-admin/firestore';

import type {
  CalendarCandidateReviewCommand,
  CalendarCandidateCorrectionCommand,
  CalendarPilotRepositoryPort,
  CalendarSourceCommand
} from '../calendar/calendar-pilot.repository-port.js';
import type { ScheduleRepositoryPort } from '../schedule/schedule.repository-port.js';
import { correctCandidate } from './calendar-pilot/correct-candidate.js';
import { listCandidates } from './calendar-pilot/list-candidates.js';
import type { CalendarPilotContext } from './calendar-pilot/pilot-context.js';
import { reviewCandidate } from './calendar-pilot/review-candidate.js';
import {
  getSourcePreflight,
  getStatus,
  listSources,
  requestSourcePreflight,
  switchSource
} from './calendar-pilot/sources.js';
import {
  cancelSyntheticAppointment,
  createSyntheticAppointment,
  getAvailability,
  listSyntheticAppointments,
  listSyntheticPatients,
  rescheduleSyntheticAppointment
} from './calendar-pilot/synthetic-appointments.js';
import { FirestoreScheduleRepository } from './schedule.repository.js';

export { parsePilotIdempotencyRecord } from './calendar-pilot/records.js';

/**
 * Server-only Firestore adapter. Browser rules deny all direct access.
 * Each operation lives in its own file under `calendar-pilot/`.
 */
export class FirestoreCalendarPilotRepository implements CalendarPilotRepositoryPort {
  private readonly context: CalendarPilotContext;

  public constructor(
    db: Firestore,
    schedules: ScheduleRepositoryPort = new FirestoreScheduleRepository(db),
    /** The gate `POST /v1/schedule/publish` runs: throws while bookings are off. */
    assertScheduleWritable: (nowUtc: string) => void = () => undefined
  ) {
    this.context = { db, schedules, assertScheduleWritable };
  }

  public getStatus(now: string): Promise<CalendarSyncStatus> {
    return getStatus(this.context, now);
  }

  public listSources(): Promise<readonly CalendarSourceSummary[]> {
    return listSources(this.context);
  }

  public listCandidates(): Promise<readonly CalendarChangeCandidate[]> {
    return listCandidates(this.context);
  }

  public getAvailability(now: string): Promise<CalendarAvailabilityResponse> {
    return getAvailability(this.context, now);
  }

  public listSyntheticAppointments(): Promise<readonly SyntheticAppointment[]> {
    return listSyntheticAppointments(this.context);
  }

  public listSyntheticPatients(): Promise<readonly SyntheticPatientSummary[]> {
    return listSyntheticPatients(this.context);
  }

  public getSourcePreflight(
    preflightId: string
  ): Promise<CalendarSourcePreflightResponse> {
    return getSourcePreflight(this.context, preflightId);
  }

  public requestSourcePreflight(
    command: CalendarSourceCommand
  ): Promise<CalendarSourcePreflightResponse> {
    return requestSourcePreflight(this.context, command);
  }

  public activateSource(
    command: CalendarSourceCommand & { readonly preflightId: string }
  ): Promise<CalendarSourceCommandResponse> {
    return switchSource(this.context, command, command.sourceId);
  }

  public rollbackSource(
    command: Omit<CalendarSourceCommand, 'sourceId'> & {
      readonly preflightId: string;
    }
  ): Promise<CalendarSourceCommandResponse> {
    return switchSource(this.context, command, undefined);
  }

  public reviewCandidate(command: CalendarCandidateReviewCommand): Promise<{
    readonly candidate: CalendarChangeCandidate;
    readonly projection: CalendarEventProjection | null;
  }> {
    return reviewCandidate(this.context, command);
  }

  public correctCandidate(
    command: CalendarCandidateCorrectionCommand
  ): Promise<{
    readonly candidate: CalendarChangeCandidate;
    readonly projection: CalendarEventProjection | null;
  }> {
    return correctCandidate(this.context, command);
  }

  public createSyntheticAppointment(
    command: CreateSyntheticAppointmentRequest & {
      readonly actorId: string;
      readonly occurredAt: string;
    }
  ): Promise<SyntheticAppointmentCommandResponse> {
    return createSyntheticAppointment(this.context, command);
  }

  public rescheduleSyntheticAppointment(
    appointmentId: string,
    command: {
      readonly startsAt: string;
      readonly idempotencyKey: string;
      readonly expectedVersion: number;
      readonly actorId: string;
      readonly occurredAt: string;
    }
  ): Promise<SyntheticAppointmentCommandResponse> {
    return rescheduleSyntheticAppointment(this.context, appointmentId, command);
  }

  public cancelSyntheticAppointment(
    appointmentId: string,
    command: {
      readonly idempotencyKey: string;
      readonly expectedVersion: number;
      readonly actorId: string;
      readonly occurredAt: string;
    }
  ): Promise<SyntheticAppointmentCommandResponse> {
    return cancelSyntheticAppointment(this.context, appointmentId, command);
  }
}
