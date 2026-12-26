import { createHash } from 'node:crypto';

import { SLOT_DURATION_MINUTES } from './schedule.js';

/**
 * A hand-made Google Calendar event that staff turn into a real booking: the
 * system takes over that cell instead of creating a second one (PHASE1-
 * CALENDAR-DELIVERY-2026-12-01, HANDMADE-TITLE-2026-12-14, OWNER-S1S4-2026-12-09
 * O10-O12). Pure decisions only; storage and Calendar calls live in the API and
 * the worker.
 *
 * Server-only (`.node.ts`): the claim id needs `node:crypto`, and the browser
 * must never load this.
 */

export const TAKEOVER_STATES = [
  'pending',
  'taken_over',
  'manual_required',
  'released'
] as const;
export type TakeoverState = (typeof TAKEOVER_STATES)[number];

/** Why a takeover needs a person; a closed set, never an error text. */
export const TAKEOVER_MANUAL_REASONS = [
  'recurring_or_all_day',
  'event_gone',
  'changed_since_approval',
  'forbidden',
  'not_ours',
  'delete_blocked',
  'never_taken_over'
] as const;
export type TakeoverManualReason = (typeof TAKEOVER_MANUAL_REASONS)[number];

/**
 * The "one event is taken over once" document id. One document per Calendar
 * event, so two staff taking the same event over at the same moment can not
 * both create it.
 */
export function takeoverClaimId(
  sourceId: string,
  externalEventId: string
): string {
  return createHash('sha256')
    .update(`${sourceId}|${externalEventId}`)
    .digest('hex');
}

export type TakeoverRefusal =
  | 'candidate_not_open'
  | 'source_changed'
  | 'event_changed'
  | 'event_cancelled'
  | 'event_in_use'
  | 'no_time'
  | 'time_differs'
  | 'event_id_unsupported'
  | 'already_taken_over';

export interface TakeoverEligibilityInput {
  readonly candidate: {
    readonly kind: string;
    readonly status: string;
    readonly sourceId: string;
    readonly sourceVersion: number;
    readonly expectedEtag: string;
    readonly startsAt: string | null;
    readonly endsAt: string | null;
  };
  /** The source the sync is reading now. */
  readonly activeSource: {
    readonly sourceId: string;
    readonly version: number;
  };
  /** The stored copy of the event the candidate describes. */
  readonly mirror:
    | {
        readonly sourceId: string;
        readonly sourceVersion: number;
        readonly etag: string;
        readonly externalEventId: string;
        readonly externalStatus: string;
        /** Set when the event is already tied to a booking or a closed time. */
        readonly linkId: string | undefined;
      }
    | undefined;
  /** The chosen slot's start (UTC ISO). */
  readonly slotStartsAt: string;
  readonly alreadyClaimed: boolean;
}

export type TakeoverEligibility =
  | {
      readonly eligible: true;
      readonly externalEventId: string;
      readonly etagAtLink: string;
    }
  | { readonly eligible: false; readonly reason: TakeoverRefusal };

const EVENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,1024}$/;

/**
 * Whether an approved, unmatched candidate may be taken over by a booking in
 * `slotStartsAt`. Any refusal means nothing is written. The event must be the
 * slot exactly (start and end, O10); whether the slot itself is a valid
 * initial or follow-up cell, inside opening hours and not closed, is the
 * booking rules' job, not repeated here.
 *
 * A recurring event can not be told from the stored copy; the worker finds out
 * from Calendar and asks for a person (`planTakeoverProbe`).
 */
export function planTakeoverEligibility(
  input: TakeoverEligibilityInput
): TakeoverEligibility {
  const { candidate, mirror } = input;
  const refuse = (reason: TakeoverRefusal): TakeoverEligibility => ({
    eligible: false,
    reason
  });
  if (candidate.kind !== 'unmatched' || candidate.status !== 'unmatched')
    return refuse('candidate_not_open');
  if (
    candidate.sourceId !== input.activeSource.sourceId ||
    candidate.sourceVersion !== input.activeSource.version
  )
    return refuse('source_changed');
  if (
    mirror === undefined ||
    mirror.sourceId !== candidate.sourceId ||
    mirror.sourceVersion !== candidate.sourceVersion ||
    mirror.etag !== candidate.expectedEtag
  )
    return refuse('event_changed');
  if (mirror.externalStatus === 'cancelled') return refuse('event_cancelled');
  // A closed time adopted from this event, or a booking, already uses it: it
  // has to be released first, so the two never contradict each other.
  if (mirror.linkId !== undefined) return refuse('event_in_use');
  if (candidate.startsAt === null || candidate.endsAt === null)
    return refuse('no_time');
  const slotEndsAt = new Date(
    Date.parse(input.slotStartsAt) + SLOT_DURATION_MINUTES * 60_000
  ).toISOString();
  if (
    candidate.startsAt !== input.slotStartsAt ||
    candidate.endsAt !== slotEndsAt
  )
    return refuse('time_differs');
  if (!EVENT_ID_PATTERN.test(mirror.externalEventId))
    return refuse('event_id_unsupported');
  if (input.alreadyClaimed) return refuse('already_taken_over');
  return {
    eligible: true,
    externalEventId: mirror.externalEventId,
    etagAtLink: mirror.etag
  };
}

export type TakeoverIntent = 'upsert' | 'remove';

export type TakeoverStep =
  /** Not ours to touch: the normal projection runs. */
  | 'none'
  /** First write: bring the hand-made event under the system. */
  | 'take_over'
  /** Already ours: every later update goes to that event. */
  | 'update'
  /** Delete the event (permanent delete, archive), guarded by its etag. */
  | 'remove';

/** What the worker does for a link in `state`, before it asks Calendar. */
export function planTakeoverWork(
  state: TakeoverState,
  intent: TakeoverIntent
): TakeoverStep {
  if (intent === 'upsert') {
    if (state === 'pending') return 'take_over';
    return state === 'taken_over' ? 'update' : 'none';
  }
  // A pending link may already have written the event: the write can succeed
  // and its record be lost. So a pending link is looked at too, never assumed
  // untouched.
  // A link a person has to look at may still point at an event we wrote.
  return state === 'released' ? 'none' : 'remove';
}

export type TakeoverProbe =
  | { readonly kind: 'not_found' }
  | {
      readonly kind: 'found';
      readonly etag: string;
      readonly recurring: boolean;
      readonly allDay: boolean;
      /** Our link marker names this booking. */
      readonly ours: boolean;
    };

export type TakeoverProbeDecision =
  /** Write to the event, guarded by this etag. */
  | { readonly action: 'patch'; readonly ifMatch: string }
  /** Delete the event, guarded by this etag. */
  | { readonly action: 'delete'; readonly ifMatch: string }
  /** Nothing left of the event: the link is done, the normal projection runs. */
  | { readonly action: 'release' }
  /** A person has to look; the normal projection still runs. */
  | { readonly action: 'manual'; readonly reason: TakeoverManualReason }
  /** Write nothing, neither the event nor the link. */
  | { readonly action: 'none' };

/**
 * What to do with the event Calendar answered with. A write is only ever
 * guarded by an etag we hold: the one seen at approval for the first write
 * (O12: an event changed since is never taken over at its latest version), the
 * one just read for later updates and for a delete of an event still marked ours.
 */
export function planTakeoverProbe(input: {
  readonly step: 'take_over' | 'update' | 'remove';
  readonly probe: TakeoverProbe;
  readonly etagAtLink: string;
  readonly lastEtag: string | undefined;
  /** The link's state; a `released` link never reaches a probe. */
  readonly linkState: 'pending' | 'taken_over' | 'manual_required';
  /** Why a `manual_required` link was listed for staff. */
  readonly manualReason?: TakeoverManualReason | undefined;
}): TakeoverProbeDecision {
  const { step, probe } = input;
  if (probe.kind === 'not_found')
    return step === 'take_over'
      ? { action: 'manual', reason: 'event_gone' }
      : { action: 'release' };
  if (step === 'remove') {
    if (probe.ours && !probe.recurring)
      return { action: 'delete', ifMatch: probe.etag };
    // Staff made it repeat: the series is more than the cell of this booking,
    // so they are asked, once, to delete it themselves.
    if (probe.ours && input.manualReason !== 'delete_blocked')
      return { action: 'manual', reason: 'delete_blocked' };
    // Staff already have the notice; writing it again would bring it back.
    if (input.linkState === 'manual_required') return { action: 'none' };
    // A pending link whose event carries no marker never wrote it: the
    // hand-made event is still there, untouched, and a person must know.
    return {
      action: 'manual',
      reason: input.linkState === 'pending' ? 'never_taken_over' : 'not_ours'
    };
  }
  if (probe.recurring || probe.allDay)
    return { action: 'manual', reason: 'recurring_or_all_day' };
  if (step === 'update')
    return probe.ours
      ? { action: 'patch', ifMatch: probe.etag }
      : { action: 'manual', reason: 'not_ours' };
  // First write. Our own marker means an earlier run wrote it and stopped
  // before recording it: carry on from what is there, not a 412.
  return probe.ours
    ? { action: 'patch', ifMatch: probe.etag }
    : { action: 'patch', ifMatch: input.etagAtLink };
}

export interface HandmadeTitlePrefill {
  readonly bookingKind: 'initial' | 'follow_up';
  readonly serviceId?: 'service_snoring' | 'service_aesthetic';
  readonly name: string;
  readonly phoneDigits: string;
  /** `--MM-DD`, like the intake's birth month and day. */
  readonly birthMonthDay: string;
}

// Staff copy a follow-up reminder to book the visit, so its 「待約」 is skipped.
const TITLE_PATTERN =
  /^(?:待約｜)?(止鼾|醫美)?(初診|回診)\/([^/\r\n\d]{1,30}?)(\d{8,20}) (\d{2})(\d{2})(?:\/.{0,200})?$/u;

/**
 * The reverse of `formatClinicAppointmentTitle`, for the approval screen to
 * pre-fill. Anything that does not read back exactly (wrong shape, impossible
 * date) gives `undefined`: the staff fills the form themselves. The note after
 * the last `/` is not returned.
 */
export function parseHandmadeTitle(
  title: unknown
): HandmadeTitlePrefill | undefined {
  if (typeof title !== 'string') return undefined;
  const match = TITLE_PATTERN.exec(title.trim());
  if (match === null) return undefined;
  const [, service, kind, name, phoneDigits, month, day] = match;
  if (
    kind === undefined ||
    name === undefined ||
    phoneDigits === undefined ||
    month === undefined ||
    day === undefined
  )
    return undefined;
  const trimmedName = name.trim();
  const date = new Date(Date.UTC(2000, Number(month) - 1, Number(day)));
  if (
    trimmedName === '' ||
    date.getUTCMonth() !== Number(month) - 1 ||
    date.getUTCDate() !== Number(day)
  )
    return undefined;
  return {
    bookingKind: kind === '初診' ? 'initial' : 'follow_up',
    ...(service === '止鼾'
      ? { serviceId: 'service_snoring' as const }
      : service === '醫美'
        ? { serviceId: 'service_aesthetic' as const }
        : {}),
    name: trimmedName,
    phoneDigits,
    birthMonthDay: `--${month}-${day}`
  };
}
