import { randomUUID } from 'node:crypto';

import {
  CalendarPilotCandidateRecordSchema,
  CalendarPilotMirrorRecordSchema,
  CalendarPilotSourceConfigurationSchema,
  CalendarTakeoverClaimRecordSchema,
  CalendarTakeoverLinkRecordSchema,
  type ApiErrorReason
} from '@beauessence/contracts';
import { CALENDAR_INBOUND_AUDIT_ACTIONS } from '@beauessence/domain';
import {
  planTakeoverEligibility,
  takeoverClaimId,
  type TakeoverRefusal
} from '@beauessence/domain/calendar-takeover.node';
import { FieldValue, type Transaction } from 'firebase-admin/firestore';

import {
  ConflictError,
  ServiceUnavailableError
} from '../../platform/errors/api-error.js';
import type { BookingContext } from './booking-context.js';

export const CALENDAR_TAKEOVER_COLLECTIONS = {
  links: 'calendar_event_takeovers',
  claims: 'calendar_event_takeover_events',
  candidates: 'calendar_pilot_candidates',
  mirrors: 'calendar_pilot_mirrors',
  configuration: 'calendar_pilot_configuration',
  audits: 'calendar_pilot_audit_events'
} as const;

const REASON_BY_REFUSAL: Record<TakeoverRefusal, ApiErrorReason> = {
  candidate_not_open: 'CALENDAR_TAKEOVER_NOT_AVAILABLE',
  source_changed: 'CALENDAR_TAKEOVER_EVENT_CHANGED',
  event_changed: 'CALENDAR_TAKEOVER_EVENT_CHANGED',
  event_cancelled: 'CALENDAR_TAKEOVER_NOT_AVAILABLE',
  event_in_use: 'CALENDAR_TAKEOVER_EVENT_IN_USE',
  no_time: 'CALENDAR_TAKEOVER_NOT_AVAILABLE',
  time_differs: 'CALENDAR_TAKEOVER_TIME_DIFFERS',
  event_id_unsupported: 'CALENDAR_TAKEOVER_NOT_AVAILABLE',
  already_taken_over: 'CALENDAR_TAKEOVER_NOT_AVAILABLE'
};

/** What the reserve transaction reads before it writes anything. */
export interface TakeoverPlan {
  readonly candidateId: string;
  readonly sourceId: string;
  readonly externalEventId: string;
  readonly etagAtLink: string;
  readonly candidateVersion: number;
}

function refuse(reason: ApiErrorReason): never {
  throw new ConflictError(undefined, reason);
}

/**
 * Reads and checks the hand-made event a staff booking takes over, inside the
 * booking transaction. Any refusal throws before a single write, so a refused
 * takeover leaves no booking, no link and an untouched candidate. Nothing here
 * calls Calendar (ADR-0002): whether the event is recurring is the worker's
 * question.
 */
export async function readTakeover(
  booking: BookingContext,
  transaction: Transaction,
  candidateId: string,
  slotStartsAt: string,
  occurredAt: string
): Promise<TakeoverPlan> {
  const { db } = booking;
  const candidateDocument = await transaction.get(
    db.collection(CALENDAR_TAKEOVER_COLLECTIONS.candidates).doc(candidateId)
  );
  const candidate = CalendarPilotCandidateRecordSchema.safeParse(
    candidateDocument.data()
  );
  if (!candidate.success || candidate.data.candidateId !== candidateDocument.id)
    return refuse('CALENDAR_TAKEOVER_NOT_AVAILABLE');

  // The same live authority the review path checks: an expired or paused
  // Calendar window takes no new takeover.
  const configurationDocument = await transaction.get(
    db.collection(CALENDAR_TAKEOVER_COLLECTIONS.configuration).doc('active')
  );
  const configuration = CalendarPilotSourceConfigurationSchema.safeParse(
    configurationDocument.data()
  );
  if (
    !configuration.success ||
    configurationDocument.data()?.['inboundEnabled'] !== true ||
    configurationDocument.data()?.['outboundEnabled'] !== true ||
    Date.parse(occurredAt) >= Date.parse(configuration.data.expiresAt)
  )
    throw new ServiceUnavailableError();

  const mirrorDocument = await transaction.get(
    db
      .collection(CALENDAR_TAKEOVER_COLLECTIONS.mirrors)
      .doc(candidate.data.mirrorId)
  );
  const mirror = CalendarPilotMirrorRecordSchema.safeParse(
    mirrorDocument.data()
  );
  const claimDocument = mirror.success
    ? await transaction.get(
        db
          .collection(CALENDAR_TAKEOVER_COLLECTIONS.claims)
          .doc(
            takeoverClaimId(
              candidate.data.sourceId,
              mirror.data.externalEventId
            )
          )
      )
    : undefined;

  const eligibility = planTakeoverEligibility({
    candidate: {
      kind: candidate.data.kind,
      status: candidate.data.status,
      sourceId: candidate.data.sourceId,
      sourceVersion: candidate.data.sourceVersion,
      expectedEtag: candidate.data.expectedEtag,
      startsAt: candidate.data.startsAt,
      endsAt: candidate.data.endsAt
    },
    activeSource: {
      sourceId: configuration.data.activeSourceId,
      version: configuration.data.version
    },
    mirror: mirror.success
      ? {
          sourceId: mirror.data.sourceId,
          sourceVersion: mirror.data.sourceVersion,
          etag: mirror.data.etag,
          externalEventId: mirror.data.externalEventId,
          externalStatus: mirror.data.externalStatus,
          linkId: mirror.data.linkId
        }
      : undefined,
    slotStartsAt,
    alreadyClaimed: claimDocument?.exists === true
  });
  if (!eligibility.eligible)
    return refuse(REASON_BY_REFUSAL[eligibility.reason]);
  return {
    candidateId,
    sourceId: candidate.data.sourceId,
    externalEventId: eligibility.externalEventId,
    etagAtLink: eligibility.etagAtLink,
    candidateVersion: candidate.data.expectedVersion
  };
}

/**
 * The takeover's own writes, in the booking's transaction: the link, the
 * one-takeover-per-event claim, the candidate accepted and a calendar audit
 * event. The Calendar write itself is the booking's outbox job, which finds the
 * link when the worker runs.
 */
export function writeTakeover(
  booking: BookingContext,
  transaction: Transaction,
  plan: TakeoverPlan,
  input: {
    readonly appointmentId: string;
    readonly actorId: string;
    readonly actorRole: string;
    readonly occurredAt: string;
  }
): void {
  const { db } = booking;
  const link = CalendarTakeoverLinkRecordSchema.parse({
    appointmentId: input.appointmentId,
    candidateId: plan.candidateId,
    sourceId: plan.sourceId,
    externalEventId: plan.externalEventId,
    etagAtLink: plan.etagAtLink,
    state: 'pending',
    linkedBy: input.actorId,
    linkedAt: input.occurredAt,
    updatedAt: input.occurredAt
  });
  const claim = CalendarTakeoverClaimRecordSchema.parse({
    appointmentId: input.appointmentId,
    candidateId: plan.candidateId,
    sourceId: plan.sourceId,
    externalEventId: plan.externalEventId,
    claimedAt: input.occurredAt
  });
  transaction.create(
    db.collection(CALENDAR_TAKEOVER_COLLECTIONS.links).doc(input.appointmentId),
    link
  );
  // `create` fails when the claim exists: two staff taking over the same event
  // at once can not both commit.
  transaction.create(
    db
      .collection(CALENDAR_TAKEOVER_COLLECTIONS.claims)
      .doc(takeoverClaimId(plan.sourceId, plan.externalEventId)),
    claim
  );
  transaction.update(
    db
      .collection(CALENDAR_TAKEOVER_COLLECTIONS.candidates)
      .doc(plan.candidateId),
    {
      status: 'accepted',
      expectedVersion: plan.candidateVersion + 1,
      localRecordId: input.appointmentId,
      reviewedBy: input.actorId,
      reviewedAt: input.occurredAt,
      // Name, phone and birth month-day: not needed once the candidate is decided.
      titlePrefill: FieldValue.delete()
    }
  );
  transaction.create(
    db.collection(CALENDAR_TAKEOVER_COLLECTIONS.audits).doc(randomUUID()),
    {
      action: CALENDAR_INBOUND_AUDIT_ACTIONS.approved,
      actorId: input.actorId,
      actorRole: input.actorRole,
      candidateId: plan.candidateId,
      appointmentId: input.appointmentId,
      occurredAt: input.occurredAt
    }
  );
}
