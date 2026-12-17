import type {
  GetPublishedScheduleResponse,
  ListSlotsQuery,
  ListSlotsResponse,
  PublishScheduleRequest,
  PublishScheduleResponse,
  Schedule as ContractSchedule
} from '@beauessence/contracts';
import { ScheduleSchema } from '@beauessence/contracts';
import {
  internalTestSlotGeneration,
  listPublishedGrid,
  normaliseRole,
  slotListingWindow,
  SLOT_DURATION_MINUTES,
  type AuditContext,
  type Schedule as DomainSchedule
} from '@beauessence/domain';

import type { AuthenticationContext } from '../auth/authentication-context.js';
import type { ApplicationClock } from '../appointments/appointment.application-service.js';
import { publishScheduleIdempotency } from '../idempotency/schedule-idempotency.js';
import type { ScheduleAuthorizationPolicy } from './schedule.policy.js';
import type { ScheduleRepositoryPort } from './schedule.repository-port.js';

export interface ScheduleCorrelationIdGenerator {
  next(): string;
}

function auditContext(
  authentication: AuthenticationContext,
  correlationId: string
): AuditContext {
  return {
    actorId: authentication.actorId,
    actorRole: authentication.actorRole,
    correlationId,
    source: 'api',
    reasonCode: null,
    policyVersion: null
  };
}

function toDomainSchedule(schedule: ContractSchedule): DomainSchedule {
  return {
    timeZone: schedule.timeZone,
    weeklyAvailability: schedule.weeklyAvailability,
    dateExceptions: schedule.dateExceptions.map((entry) =>
      entry.intervals === undefined
        ? { date: entry.date, kind: entry.kind }
        : { date: entry.date, kind: entry.kind, intervals: entry.intervals }
    ),
    ...(schedule.blockedTimes === undefined
      ? {}
      : { blockedTimes: schedule.blockedTimes }),
    ...(schedule.closures === undefined
      ? {}
      : {
          closures: schedule.closures.map(
            ({ calendarBlockId, ...closure }) => ({
              ...closure,
              ...(calendarBlockId === undefined ? {} : { calendarBlockId })
            })
          )
        })
  };
}

// Staff always get `closures` (`[]` when none) so the page knows the server
// supports it; everyone else never sees the key.
function toContractSchedule(
  schedule: DomainSchedule | null,
  staff: boolean
): ContractSchedule | null {
  if (schedule === null) return null;
  return ScheduleSchema.parse({
    timeZone: 'Asia/Taipei',
    weeklyAvailability: schedule.weeklyAvailability,
    dateExceptions: schedule.dateExceptions.map((entry) =>
      entry.intervals === undefined
        ? { date: entry.date, kind: entry.kind }
        : {
            date: entry.date,
            kind: entry.kind,
            intervals: [...entry.intervals]
          }
    ),
    ...(schedule.blockedTimes === undefined
      ? {}
      : {
          blockedTimes: {
            initial: [...(schedule.blockedTimes.initial ?? [])],
            follow_up: [...(schedule.blockedTimes.follow_up ?? [])]
          }
        }),
    ...(staff
      ? {
          closures: (schedule.closures ?? []).map((closure) => ({
            ...closure
          }))
        }
      : {})
  });
}

/**
 * Closures and their reasons are staff-only (SCHEDULE-CLOSURE-2026-12-17).
 * Default-deny: a known non-patient role, no verified patient, not anonymous.
 * Both patient shapes (anonymous and return session) carry role `patient`.
 */
function isStaff(authentication: AuthenticationContext): boolean {
  const role = normaliseRole(authentication.actorRole);
  return (
    role !== undefined &&
    role !== 'patient' &&
    authentication.verifiedPatientId === undefined &&
    authentication.actorId !== 'anonymous'
  );
}

export class ScheduleApplicationService {
  public constructor(
    private readonly repository: ScheduleRepositoryPort,
    private readonly authorization: ScheduleAuthorizationPolicy,
    private readonly clock: ApplicationClock,
    private readonly correlations: ScheduleCorrelationIdGenerator
  ) {}

  public async publish(
    command: PublishScheduleRequest,
    authentication: AuthenticationContext
  ): Promise<PublishScheduleResponse> {
    await this.authorization.assertCanPublish(authentication);
    const requestedAt = this.clock.nowUtc();
    const draft = toDomainSchedule(command.schedule);
    const result = await this.repository.publish({
      draft,
      expectedVersion: command.expectedVersion,
      slotGeneration: internalTestSlotGeneration(requestedAt),
      audit: auditContext(authentication, this.correlations.next()),
      requestedAt,
      idempotency: publishScheduleIdempotency({
        key: command.idempotencyKey,
        actorId: authentication.actorId,
        expectedVersion: command.expectedVersion,
        schedule: draft
      })
    });
    return {
      publishedVersion: result.publishedVersion,
      publishedAt: result.publishedAt,
      slotCount: result.slotCount
    };
  }

  public async read(
    authentication: AuthenticationContext
  ): Promise<GetPublishedScheduleResponse> {
    await this.authorization.assertCanReadGrid(authentication);
    const published = await this.repository.readPublished();
    return {
      publishedVersion: published.publishedVersion,
      publishedAt: published.publishedAt,
      schedule: toContractSchedule(published.schedule, isStaff(authentication))
    };
  }

  public async listSlots(
    authentication: AuthenticationContext,
    query: ListSlotsQuery = {}
  ): Promise<ListSlotsResponse> {
    await this.authorization.assertCanReadGrid(authentication);
    const requestedAt = this.clock.nowUtc();
    const window = slotListingWindow(requestedAt, {
      ...(query.month === undefined ? {} : { month: query.month }),
      actorRole: authentication.actorRole
    });
    const { months, lastMonth } = window;
    const published = await this.repository.readPublished();
    if (published.schedule === null || window.dayCount === 0)
      return { slots: [], months, lastMonth };
    const startMs = Date.parse(`${window.startDate}T00:00:00+08:00`);
    const occupied = await this.repository.listOccupiedSlots({
      startsAtFrom: new Date(startMs).toISOString(),
      startsAtBefore: new Date(
        startMs + window.dayCount * 86_400_000
      ).toISOString()
    });
    return {
      slots: listPublishedGrid(
        published.schedule,
        occupied,
        requestedAt,
        window,
        query.kind,
        authentication.actorRole
      ).map((slot) => ({
        slotId: slot.id,
        kind: slot.kind,
        startsAt: slot.startsAt,
        endsAt: new Date(
          Date.parse(slot.startsAt) + SLOT_DURATION_MINUTES * 60_000
        ).toISOString(),
        available: slot.reservationId === undefined
      })),
      months,
      lastMonth
    };
  }
}
