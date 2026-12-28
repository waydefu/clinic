import { createHmac } from 'node:crypto';

import {
  type ExternalCalendarProjectionEvent,
  CALENDAR_LINK_PROPERTY,
  CALENDAR_PROJECTION_SOURCE,
  CALENDAR_PROJECTION_VERSION_PROPERTY,
  CALENDAR_SOURCE_PROPERTY,
  CALENDAR_STATUS_PROPERTY,
  clinicProjectionVersion,
  extractCalendarAllDay,
  extractCalendarContact,
  extractCalendarEventRange,
  isCalendarLinkId,
  isRescheduleHistoryEvent,
  isSelfProjectedCalendarEcho,
  isSelfProjectedFollowUpReminder,
  isUtcIsoTimestamp,
  parseCalendarEntry,
  parseRfc3339Timestamp,
  planCalendarInboundDetection,
  privateCalendarProperty,
  resolveCalendarEventIdentity,
  showsCalendarStatus,
  type CalendarAllDay,
  type CalendarEntryValidationCode,
  type CalendarContactSuggestion,
  type CalendarInboundMutableField,
  type ParsedCalendarEntry
} from '@beauessence/domain';
import {
  parseHandmadeTitle,
  type HandmadeTitlePrefill
} from '@beauessence/domain/calendar-takeover.node';

import { calendarEventId } from './calendar-pilot-event-id.js';
import { deletionEtag } from './deletion-etag.js';

export interface ExternalCalendarEvent {
  readonly id: string;
  readonly etag: string;
  readonly status: 'confirmed' | 'tentative' | 'cancelled';
  readonly summary?: unknown;
  /** Absent when the event is busy. */
  readonly transparency?: unknown;
  readonly start?: {
    readonly dateTime?: unknown;
    readonly date?: unknown;
  };
  readonly end?: {
    readonly dateTime?: unknown;
    readonly date?: unknown;
  };
  readonly extendedProperties?: {
    readonly private?: Readonly<Record<string, unknown>>;
  };
  /** A series. A list never shows one, only its days; reading it alone does. */
  readonly repeats?: true;
  /**
   * For a day of a series, the id of that series, and when the day starts in it
   * whatever it was moved to. Google promises both for a day that was deleted
   * from a series that is still there, and neither once the series is gone:
   * https://developers.google.com/workspace/calendar/api/v3/reference/events
   */
  readonly recurringEventId?: string;
  readonly originalStartTime?:
    { readonly dateTime?: unknown; readonly date?: unknown } | undefined;
}

export const MAX_CALENDAR_SYNC_MUTATIONS = 20;

export interface CalendarEventPage {
  readonly events: readonly ExternalCalendarEvent[];
  /** Events the reader dropped: no usable id, etag or status. */
  readonly malformedEvents?: number;
  readonly nextPageToken?: string;
  readonly nextSyncToken?: string;
}

export interface CalendarListRequest {
  readonly pageToken?: string;
  readonly syncToken?: string;
  readonly timeMin?: string;
  readonly timeMax?: string;
}

export interface CalendarEventReader {
  listEvents(request: CalendarListRequest): Promise<CalendarEventPage>;
  /**
   * The version of a deletion that was listed without one; nothing when Google
   * has none for it either, when the event is no longer deleted, or when Google
   * will not let us read that event: it must not stop the others. Any other
   * failure is thrown, and the sync starts again. A reader that cannot read one
   * event leaves it out.
   */
  getDeletedEventVersion?(eventId: string): Promise<string | undefined>;
  /**
   * One event that a list left out, deleted or not. `not_found`: Google does
   * not know it, or lets nobody see the calendar. `unreadable`: Google refuses
   * to show this one, or shows it without what a list has to say. Any other
   * failure is thrown. A reader that cannot read one event leaves it out.
   */
  readEvent?(
    eventId: string
  ): Promise<ExternalCalendarEvent | 'not_found' | 'unreadable'>;
}

export class CalendarSyncTokenExpiredError extends Error {
  public readonly name = 'CalendarSyncTokenExpiredError';
}

export interface CalendarSyncConfiguration {
  readonly activeSourceId: string;
  readonly sourceVersion: number;
  readonly expiresAt: string;
  readonly pseudonymKey: string;
  readonly knownPatientCodes: ReadonlySet<string>;
}

export interface CalendarSyncState {
  readonly sourceId: string;
  readonly syncToken?: string;
  readonly lastSuccessfulSyncAt?: string;
  readonly lastFullSyncAt?: string;
  /** When this was read, by the clock of the store and not of this worker. */
  readonly readAt?: {
    readonly seconds: number;
    readonly nanoseconds: number;
  };
}

export type CalendarCandidateKind =
  | 'create_appointment'
  | 'create_block'
  | 'update_appointment'
  | 'update_block'
  | 'cancel_appointment'
  | 'release_block'
  | 'invalid_format'
  | 'conflict'
  | 'unmatched';

export interface CalendarMirrorRecord {
  readonly mirrorId: string;
  readonly sourceId: string;
  /** Server-only. Never expose this persistence shape through an API. */
  readonly externalEventId: string;
  readonly etag: string;
  readonly externalStatus: 'confirmed' | 'tentative' | 'cancelled';
  readonly sourceVersion: number;
  readonly parsed: ParsedCalendarEntry;
  readonly linkId?: string;
  /**
   * The event this one took the place of: the first day of a series that of the
   * event before it repeated, and that event the day's once it repeats no more.
   * What the clinic keeps goes along, so only one of the two has the link.
   */
  readonly continuesEventId?: string;
  readonly localDirty: boolean;
  readonly updatedAt: string;
}

/** A stored mirror; `unreadable` keeps only the fields that could be read. */
export interface CalendarStoredMirror extends CalendarMirrorRecord {
  /** Set when the record failed to parse; `etag` may then be blank. */
  readonly unreadable?: true;
  /**
   * The link on every mirror of the event, by the mirror's id: a new pseudonym
   * key gives an event one more. `linkId` is the first there is.
   */
  readonly links?: ReadonlyMap<string, string | undefined>;
  /** Set when another mirror of the event has a link that cannot be read. */
  readonly isLinkUnclear?: true;
}

export interface CalendarCandidateDraft {
  readonly candidateId: string;
  readonly mirrorId: string;
  readonly expectedEtag: string;
  readonly kind: CalendarCandidateKind;
  readonly sourceId: string;
  readonly sourceVersion: number;
  readonly expectedVersion: number;
  readonly parsed: ParsedCalendarEntry;
  readonly validationErrors: readonly CalendarEntryValidationCode[];
  readonly createdAt: string;
  readonly previousParsed?: ParsedCalendarEntry;
  readonly localRecordId?: string;
  readonly changedFields?: readonly CalendarInboundMutableField[];
  /**
   * The clinic appointment's status when this change was detected. The review
   * compares it with the live status, so an appointment cancelled or finished
   * after detection makes the candidate stale. Internal: not served to staff.
   */
  readonly appointmentStatusAtDetection?: string;
  /**
   * The clinic appointment's start time when this change was detected. A
   * candidate made from an event the mirror had never seen has no earlier
   * Calendar entry to compare the appointment with, so this is its only
   * baseline: the review compares it with the live start, and an appointment
   * moved in the app after detection makes the candidate stale. Internal: not
   * served to staff.
   */
  readonly appointmentStartsAtAtDetection?: string;
  /**
   * An unmatched event whose title reads back as the standard format
   * (HANDMADE-TITLE-2026-12-14): what the approval form pre-fills. Only
   * reviewers are served it; the booking never trusts it.
   */
  readonly titlePrefill?: HandmadeTitlePrefill;
  /**
   * The days of an all-day event the card has no clock time for. A busy time
   * that reads back keeps its own days in `parsed`.
   */
  readonly allDay?: CalendarAllDay;
}

/** Why no event of a booking may be in Google. */
export type CalendarRemoval =
  | { readonly reason: 'deleted' }
  | {
      readonly reason: 'archived';
      readonly patientId: string;
      readonly archivedAt: string;
    };

export interface CalendarRemovesAgain {
  /** One for every time it is put back. */
  readonly jobId: string;
  readonly removal: CalendarRemoval;
  /** Staff had typed the event, and the booking had taken it over. */
  readonly isTyped: boolean;
}

export interface CalendarMirrorMutation {
  readonly mirror: CalendarMirrorRecord;
  /**
   * Somebody put back the event we removed, as it was. The commit queues its
   * removal once more, for the booking of the `appointmentGuard`.
   */
  readonly removesAgain?: CalendarRemovesAgain;
  /** Transient database baseline, never persisted or exposed through the API. */
  readonly appointmentGuard?: {
    readonly appointmentId: string;
    readonly expected?: AuthoritativeAppointmentProjection;
    /** Version of a record that was there but could not be read. */
    readonly unreadableVersion?: AuthoritativeAppointmentProjection['readVersion'];
  };
  /**
   * Version of the `calendar_pilot_appointments` document the managed-projection
   * match read (absent: it did not exist). Revalidated inside the commit.
   */
  readonly managedProjectionGuard?: {
    readonly linkId: string;
    readonly readVersion?: {
      readonly seconds: number;
      readonly nanoseconds: number;
    };
  };
  /**
   * The link every mirror of the event had when this run read it, by the
   * mirror's id. A review that adopted or released the event since then is not
   * overwritten: the commit fails and the next run reads it again. Transient,
   * never persisted.
   */
  readonly mirrorLinks?: ReadonlyMap<string, string | undefined>;
  /**
   * The links this mutation leaves out because nothing is kept under them any
   * more. The commit fails when a review closed a time under one since that
   * read: the closed time would have no event left to release it with.
   * Transient, never persisted.
   */
  readonly releasedLinkIds?: readonly string[];
  /**
   * The mirrors of an event read as one that staff never took anything from.
   * The commit fails when they have since: what became of the event is a
   * question about what they added. Transient, never persisted.
   */
  readonly unadoptedMirrorIds?: readonly string[];
  /**
   * The booking this event was read as belonging to, because staff had typed it
   * by hand and the booking took it over. The commit fails when the worker has
   * given it up since: nobody would be asked about the event the booking has
   * now. Transient, never persisted.
   */
  readonly takenOverBy?: string;
  /** Nothing is asked about the event only while no booking takes it over. */
  readonly isNotTakenOver?: true;
  readonly candidate?: CalendarCandidateDraft;
  /**
   * The mirrors of the event this one takes the place of. They lose their link,
   * and staff cannot decide a card about it any more.
   */
  readonly replacesMirrorIds?: readonly string[];
  /** Transient contact data for a server-side lookup; never persisted. */
  readonly suggestionContact?: CalendarContactSuggestion;
  /**
   * The event's valid range when its title says nothing usable (unmatched or
   * invalid_format), so the card can name the time staff have to look at.
   */
  readonly unmatchedRange?: {
    readonly startsAt: string;
    readonly endsAt: string;
  };
  /**
   * The moved event's target range for a clinic reschedule candidate. The
   * clinic title is not a CAL-PILOT title, so the parsed entry carries no time;
   * without this the persisted candidate has no target for review to apply.
   */
  readonly proposedRange?: {
    readonly startsAt: string;
    readonly endsAt: string;
  };
  /**
   * The candidate of the mirror revision this mutation replaces. Review is
   * fenced to the mirror's current ETag, so a still-pending candidate for the
   * replaced revision can never be decided; the commit marks it superseded.
   */
  readonly supersedesCandidateId?: string;
}

export interface CalendarSyncCommit {
  readonly sourceId: string;
  readonly expectedSourceVersion: number;
  readonly mutations: readonly CalendarMirrorMutation[];
  readonly nextSyncToken?: string;
  readonly completedAt?: string;
  readonly fullSync: boolean;
}

export interface AuthoritativeAppointmentProjection {
  readonly appointmentId: string;
  readonly status: string;
  readonly startsAt: string;
  readonly bookingKind: 'initial' | 'follow_up';
  /**
   * Its patient is archived. Archiving and restoring write every booking of
   * the patient, so `readVersion` guards this too.
   */
  readonly isArchived?: true;
  readonly readVersion?: {
    readonly seconds: number;
    readonly nanoseconds: number;
  };
}

/** A stored appointment that exists but could not be read. */
export interface UnreadableAppointment {
  readonly unreadable: true;
  readonly readVersion: {
    readonly seconds: number;
    readonly nanoseconds: number;
  };
}

/**
 * `open`: staff can decide it. `decided`: they did, or an operator closed it.
 * `closed`: a sync closed it for a newer state, or its source generation is
 * over, so nobody decided it and nobody can.
 */
export type CalendarCardState = 'open' | 'decided' | 'closed';

export interface CalendarSyncRepository {
  loadConfiguration(): Promise<CalendarSyncConfiguration>;
  loadSyncState(sourceId: string): Promise<CalendarSyncState>;
  findMirror(
    sourceId: string,
    externalEventId: string
  ): Promise<CalendarStoredMirror | undefined>;
  /**
   * Whether the booking kept under the link is what `parsed` says, and that
   * booking unless the clinic cancelled it. For a deleted event what it said
   * last does not count: only a booking the clinic cancelled matches.
   */
  matchesManagedProjection(
    linkId: string,
    parsed: ParsedCalendarEntry,
    deleted?: boolean
  ): Promise<{
    readonly matches: boolean;
    readonly readVersion?: {
      readonly seconds: number;
      readonly nanoseconds: number;
    };
    /** The linked record could not be read, so it never counts as a match. */
    readonly unreadable?: true;
    /** The booking as the clinic keeps it; absent when it is cancelled. */
    readonly booking?: ParsedCalendarEntry;
  }>;
  /**
   * The busy time the clinic adopted under this link, as adopted. `absent` when
   * nothing is kept there any more (released), `unreadable` when a busy time is
   * kept there but cannot be read, nothing when what is kept there is no busy
   * time.
   */
  loadAdoptedBusy(
    linkId: string
  ): Promise<ParsedCalendarEntry | 'absent' | 'unreadable' | undefined>;
  loadAuthoritativeAppointment(
    appointmentId: string
  ): Promise<
    AuthoritativeAppointmentProjection | UnreadableAppointment | undefined
  >;
  /**
   * The booking that took this hand-made event over and still owns it
   * (`pending` or `taken_over`), so the event is the booking's own and never a
   * new unmatched one. A repository without takeovers leaves it out.
   */
  loadTakeover?(
    sourceId: string,
    externalEventId: string
  ): Promise<{ readonly appointmentId: string } | undefined>;
  /** As `loadTakeover`, or nobody can tell because a record is unreadable. */
  mayBeTakenOver?(sourceId: string, externalEventId: string): Promise<boolean>;
  /**
   * Whether what this sync read of the event may be older than what the clinic
   * writes: a Calendar projection job for the appointment is still waiting to
   * be delivered (`pending` or `in_progress`), or wrote the event since
   * `readAt`, so a later sync reads that. A job that was given up does not
   * count, nor one that ended without a write. Nor does the job of a refusal
   * that waits: it may leave the event to the sync, and then neither would do
   * anything.
   */
  hasPendingClinicProjection(
    appointmentId: string,
    readAt: CalendarSyncState['readAt']
  ): Promise<boolean>;
  /**
   * Whether the clinic puts the event of the booking back itself, because the
   * patient is in use again, or did since `readAt`. A repository without
   * removals leaves these three out.
   */
  isBeingPutBack?(
    appointmentId: string,
    readAt: CalendarSyncState['readAt']
  ): Promise<boolean>;
  /**
   * Why no event of the booking may be in Google. Nothing for a booking that is
   * in use, and nothing for one the clinic knows nothing of: after a restore
   * that may be one made since the backup.
   */
  findRemoval?(appointmentId: string): Promise<CalendarRemoval | undefined>;
  /** The booking that had taken this event over, and has it no more. */
  findReleasedTakeover?(
    sourceId: string,
    externalEventId: string
  ): Promise<string | undefined>;
  /** Whether another event of the source belongs to the same booking. */
  hasOtherEvent(
    sourceId: string,
    linkId: string,
    mirrorId: string
  ): Promise<boolean>;
  /** Whether neither a busy time nor a booking is kept under the link. */
  isReleasedLink(linkId: string): Promise<boolean>;
  /**
   * Whether the link is what another event stands for, and not this one: a copy
   * carries the marker of the event it was made from. Fails when a mirror of
   * the link does not say whose it is, because then nobody can tell.
   */
  isLinkOfAnotherEvent(
    linkId: string,
    externalEventId: string
  ): Promise<boolean>;
  /**
   * When the event was, as far as staff were told: the time the clinic keeps
   * for it, and those of its open cards. A repository without it leaves it out.
   */
  knownStarts?(mirror: CalendarStoredMirror): Promise<readonly string[]>;
  /** The event that took the place of this one, by its mirror. */
  findContinuation?(
    sourceId: string,
    externalEventId: string
  ): Promise<CalendarStoredMirror | undefined>;
  /** The card about one state of an event; absent when staff were not asked. */
  cardState(
    candidateId: string,
    sourceVersion: number
  ): Promise<CalendarCardState | undefined>;
  /**
   * Whether staff were asked to add the event of these mirrors and never took
   * anything from it. Without any card nothing is known, so it is not.
   */
  isUnadoptedAddition(mirrorIds: readonly string[]): Promise<boolean>;
  /**
   * The events of what the clinic keeps between two times, and of any booking
   * with a refusal that waits, that are not in `listed`. Nearly always there is
   * none. One batch at most, because each is read on its own while the lease
   * lasts: those that staff most likely have to be asked about. An event may
   * never have been written. A repository without it leaves it out.
   */
  findUnlistedEvents?(input: {
    readonly sourceId: string;
    readonly from: string;
    readonly to: string;
    readonly now: string;
    readonly listed: ReadonlySet<string>;
  }): Promise<readonly string[]>;
  commitSync(commit: CalendarSyncCommit): Promise<void>;
  /** Also forgets the last full read, so that one follows until it is done. */
  clearSyncToken(
    sourceId: string,
    expectedSourceVersion: number,
    occurredAt: string
  ): Promise<void>;
}

export interface CalendarSyncSummary {
  readonly mode: 'full' | 'incremental';
  readonly pages: number;
  readonly seen: number;
  readonly candidates: number;
  readonly skipped: number;
  /** Non-cancelled events whose title or time did not parse (invalid_format). */
  readonly parseFailures: number;
  /** Events dropped because id or etag was blank or the event was unreadable. */
  readonly malformed: number;
  readonly rebuiltAfterExpiredToken: boolean;
  readonly completedAt: string;
}

const PAST_WINDOW_DAYS = 30;
const FUTURE_WINDOW_DAYS = 60;

const repositoryErrors = new WeakSet<object>();

/** Marks a failed read, so per-event isolation never swallows it. */
async function fromRepository<T>(read: Promise<T>): Promise<T> {
  try {
    return await read;
  } catch (error) {
    if (typeof error === 'object' && error !== null)
      repositoryErrors.add(error);
    throw error;
  }
}

function isInfrastructureError(error: unknown): boolean {
  return typeof error !== 'object' || error === null
    ? true
    : repositoryErrors.has(error);
}

/** Shared by every skipped-record warning, so one log filter finds them all. */
export const CALENDAR_SYNC_UNREADABLE_CODE = 'calendar_record_unreadable';

/** Names the record kind and the error class only, never its content. */
export function warnUnreadableRecord(
  event: string,
  details: {
    readonly errorName?: string;
    readonly count?: number;
    /** Opaque document id, for a record that someone has to repair by hand. */
    readonly appointmentId?: string;
  } = {}
): void {
  console.warn(
    JSON.stringify({
      severity: 'WARNING',
      service: 'calendar-pilot-worker',
      errorCode: CALENDAR_SYNC_UNREADABLE_CODE,
      event,
      ...details
    })
  );
}

function opaqueId(key: string, namespace: string, value: string): string {
  return createHmac('sha256', key)
    .update(`${namespace}\u0000${value}`)
    .digest('hex')
    .slice(0, 32);
}

function invalidCancelledEntry(): ParsedCalendarEntry {
  // A cancelled event often omits title and time. Preserve no raw payload and
  // use a closed error solely as an internal placeholder; the candidate kind
  // is derived from the existing mirror.
  return { ok: false, errors: ['title_missing'] };
}

function looksLikePilotTitle(summary: unknown): boolean {
  return (
    typeof summary === 'string' &&
    (summary.startsWith('[預約]') || summary.startsWith('[忙碌]'))
  );
}

/** A title that a booking can be made from, or a patient suggested for. */
function namesPatient(summary: unknown): boolean {
  return (
    typeof summary === 'string' &&
    (parseHandmadeTitle(summary) !== undefined ||
      extractCalendarContact(summary) !== undefined)
  );
}

/**
 * The event still carries the time our worker last wrote: its projection
 * version embeds appointment, status and start, so a Google-side move no
 * longer matches the (unchanged) private markers.
 */
export function isUntouchedProjection(
  event: ExternalCalendarProjectionEvent,
  appointmentId: string,
  range: { readonly startsAt: string } | undefined
): boolean {
  const status = privateCalendarProperty(event, CALENDAR_STATUS_PROPERTY);
  return (
    event.status !== 'cancelled' &&
    range !== undefined &&
    status !== undefined &&
    privateCalendarProperty(event, CALENDAR_SOURCE_PROPERTY) ===
      CALENDAR_PROJECTION_SOURCE &&
    privateCalendarProperty(event, CALENDAR_LINK_PROPERTY) === appointmentId &&
    privateCalendarProperty(event, CALENDAR_PROJECTION_VERSION_PROPERTY) ===
      clinicProjectionVersion({
        appointmentId,
        appointmentStatus: status,
        startsAt: range.startsAt
      })
  );
}

/** The instant of a Google time, that of a whole day in Taipei. */
function instantOf(time: ExternalCalendarEvent['originalStartTime']): number {
  const { dateTime, date } = time ?? {};
  return typeof dateTime === 'string'
    ? parseRfc3339Timestamp(dateTime)
    : typeof date === 'string'
      ? parseRfc3339Timestamp(`${date}T00:00:00+08:00`)
      : Number.NaN;
}

/** The same busy time, whatever else changed on the event. */
function saysTheSame(
  parsed: ParsedCalendarEntry,
  busy: ParsedCalendarEntry
): boolean {
  return (
    parsed.ok &&
    busy.ok &&
    parsed.kind === 'busy' &&
    busy.kind === 'busy' &&
    parsed.busyReason === busy.busyReason &&
    parsed.startsAt === busy.startsAt &&
    parsed.endsAt === busy.endsAt
  );
}

function candidateKind(
  existing: CalendarMirrorRecord | undefined,
  status: ExternalCalendarEvent['status'],
  parsed: ParsedCalendarEntry
): CalendarCandidateKind | undefined {
  if (status === 'cancelled') {
    if (existing?.parsed.ok !== true) return undefined;
    return existing.parsed.kind === 'appointment'
      ? 'cancel_appointment'
      : 'release_block';
  }
  if (!parsed.ok) return 'invalid_format';
  if (existing?.localDirty === true) return 'conflict';
  if (existing === undefined || existing.externalStatus === 'cancelled')
    return parsed.kind === 'appointment'
      ? 'create_appointment'
      : 'create_block';
  return parsed.kind === 'appointment' ? 'update_appointment' : 'update_block';
}

type CalendarEventIdentity = ReturnType<typeof resolveCalendarEventIdentity>;

/** The booking whose event is back at the time we last wrote, though it had to go. */
interface RemovedBooking {
  readonly appointmentId: string;
  readonly isTyped: boolean;
  readonly removal: CalendarRemoval;
  /** Nor do its title and its busy time say anything else. */
  readonly isAsWritten: boolean;
}

export class CalendarSyncEngine {
  public constructor(
    private readonly reader: CalendarEventReader,
    private readonly repository: CalendarSyncRepository
  ) {}

  /**
   * Which deletion this is. Google mostly lists one without a version, so the
   * event is read for it: it may have been written back and deleted again since
   * the last sync, by staff in Google or by any of our writers. A version that
   * was asked about before is still that deletion, whatever became of its card.
   *
   * Without a version nobody can tell, and Google will not list the deletion
   * again, so it counts as a new one: the card staff have, about the booking as
   * it was, makes way for one about the booking as it is. They may be asked
   * twice, but never not at all. A card that was closed is not used again,
   * because staff may have decided the one that replaced it.
   *
   * So the stored version is always the state read last, or says that it had no
   * version. The outbox relies on that to know whether staff will be asked.
   */
  private async deletionVersion(
    listed: ExternalCalendarEvent,
    existing: CalendarStoredMirror | undefined,
    { pseudonymKey, sourceVersion }: CalendarSyncConfiguration,
    cardId: (etag: string) => string
  ): Promise<string> {
    const stored =
      existing?.externalStatus === 'cancelled' ? existing.etag : '';
    const given =
      listed.etag === deletionEtag(listed.id) ? undefined : listed.etag;
    const { appointmentId, linkId } = resolveCalendarEventIdentity(listed);
    if ((existing?.linkId ?? linkId ?? appointmentId) === undefined)
      // The clinic keeps nothing under this event, so it need not be read, and
      // no version of its deletion asks anything new.
      return stored === ''
        ? (given ?? deletionEtag(listed.id, existing?.etag))
        : stored;
    const version =
      given ??
      (await fromRepository(
        this.reader.getDeletedEventVersion?.(listed.id) ??
          Promise.resolve(undefined)
      ));
    const cardAbout = (etag: string): Promise<CalendarCardState | undefined> =>
      fromRepository(this.repository.cardState(cardId(etag), sourceVersion));
    if (version !== undefined) {
      if ((await cardAbout(version)) === undefined) return version;
      if (stored !== '' && (await cardAbout(stored)) !== 'closed')
        return stored;
    }
    const next = (etag: string) =>
      deletionEtag(listed.id, opaqueId(pseudonymKey, 'deletion', etag));
    let unread =
      stored === '' ? deletionEtag(listed.id, existing?.etag) : next(stored);
    while ((await cardAbout(unread)) !== undefined) unread = next(unread);
    return unread;
  }

  /**
   * The event whose place this one takes with this read, if it does; with its
   * link only while the clinic keeps something under it.
   *
   * An event that starts to repeat is listed by its days from then on, each
   * with an id of its own. One of them is the time staff already know: the day
   * that starts in the series when the event did. It goes on as that event, so
   * that moving or deleting it is a question about what the clinic keeps. Once
   * the series is one event again, that event goes on as the day.
   */
  private async replacedEvent(
    sourceId: string,
    listed: ExternalCalendarEvent,
    own: CalendarStoredMirror | undefined
  ): Promise<CalendarStoredMirror | undefined> {
    const { recurringEventId: seriesId } = listed;
    if (own?.etag === listed.etag && own.externalStatus === listed.status)
      return undefined;
    if (
      seriesId === undefined
        ? own === undefined || listed.status === 'cancelled'
        : own?.continuesEventId === seriesId
    )
      return undefined;
    const other = await fromRepository(
      seriesId === undefined
        ? (this.repository.findContinuation?.(sourceId, listed.id) ??
            Promise.resolve(undefined))
        : this.repository.findMirror(sourceId, seriesId)
    );
    if (
      other === undefined ||
      (seriesId !== undefined && !(await this.isFirstDay(listed, other)))
    )
      return undefined;
    const { linkId, ...rest } = other;
    const isReleased = async (link: string | undefined): Promise<boolean> =>
      link === undefined ||
      (await fromRepository(this.repository.isReleasedLink(link)));
    if (linkId === undefined || (await isReleased(linkId))) return rest;
    const busy = await fromRepository(this.repository.loadAdoptedBusy(linkId));
    // A booking stays with its event, which the clinic writes back. And two
    // times that the clinic keeps are two events, whatever Google calls them.
    return busy === undefined ||
      busy === 'absent' ||
      !(await isReleased(own?.linkId))
      ? undefined
      : other;
  }

  /** The booking whose event we removed, when somebody put it back as it was. */
  private async removedBooking(
    sourceId: string,
    event: ExternalCalendarEvent,
    { appointmentId, logicalKind, linkId }: CalendarEventIdentity,
    range: { readonly startsAt: string } | undefined
  ): Promise<RemovedBooking | undefined> {
    if (linkId === undefined || !isUntouchedProjection(event, linkId, range))
      return undefined;
    // The marker alone proves nothing: a copy has it as well.
    const isTyped = logicalKind === undefined;
    const owner = isTyped
      ? await fromRepository(
          this.repository.findReleasedTakeover?.(sourceId, event.id) ??
            Promise.resolve(undefined)
        )
      : logicalKind === 'appointment'
        ? appointmentId
        : undefined;
    if (owner !== linkId) return undefined;
    const removal = await fromRepository(
      this.repository.findRemoval?.(owner) ?? Promise.resolve(undefined)
    );
    return removal === undefined
      ? undefined
      : {
          appointmentId: owner,
          isTyped,
          removal,
          isAsWritten: showsCalendarStatus(
            event,
            privateCalendarProperty(event, CALENDAR_STATUS_PROPERTY) ?? ''
          )
        };
  }

  /** Whether the event was at this time of the series before it repeated. */
  private async isFirstDay(
    listed: ExternalCalendarEvent,
    series: CalendarStoredMirror
  ): Promise<boolean> {
    const startsAt = instantOf(listed.originalStartTime);
    if (
      Number.isNaN(startsAt) ||
      // The event of a booking stays its event: the clinic writes it back.
      resolveCalendarEventIdentity({ id: series.externalEventId })
        .logicalKind !== undefined ||
      (await fromRepository(
        this.repository.mayBeTakenOver?.(
          series.sourceId,
          series.externalEventId
        ) ?? Promise.resolve(false)
      ))
    )
      return false;
    const starts = [
      ...(series.parsed.ok ? [series.parsed.startsAt] : []),
      ...(await fromRepository(
        this.repository.knownStarts?.(series) ?? Promise.resolve([])
      ))
    ];
    return starts.some((start) => Date.parse(start) === startsAt);
  }

  /**
   * The events that a full read did not list, one by one, as one more page.
   *
   * The calendar was listed just before, so Google mostly knows them. Those it
   * does not are read again after one more list, because an event it did not
   * find once and a calendar we may not see any more get the same answer.
   *
   * One failure may be about that event: it is read once more after the others,
   * and then left to the next full read. When another event fails too it is
   * Google, and the round ends.
   */
  private async readUnlisted(
    sourceId: string,
    eventIds: readonly string[],
    syncToken: string
  ): Promise<CalendarEventPage> {
    const events: ExternalCalendarEvent[] = [];
    const missing: string[] = [];
    let malformedEvents = 0;
    let failed: string | undefined;
    const read = async (id: string) =>
      [id, (await this.reader.readEvent?.(id)) ?? 'unreadable'] as const;
    const readEach = async (ids: readonly string[]) => {
      const found: Awaited<ReturnType<typeof read>>[] = [];
      let again: string | undefined;
      for (const id of ids)
        try {
          found.push(await read(id));
        } catch (error) {
          if (failed !== undefined && failed !== id) throw error;
          failed = again = id;
        }
      if (again !== undefined)
        found.push(
          await read(again).catch(() => [again, 'unreadable'] as const)
        );
      return found;
    };
    for (const [id, found] of await readEach(eventIds)) {
      if (found === 'unreadable') malformedEvents += 1;
      else if (found !== 'not_found' && found.etag !== deletionEtag(id))
        events.push(found);
      else {
        // Without a version a deletion that was read before would count as a
        // new one on every day. One never read may just not be written yet.
        const known = await this.repository.findMirror(sourceId, id);
        if (known?.externalStatus === 'cancelled') continue;
        if (found !== 'not_found') events.push(found);
        else if (known !== undefined) missing.push(id);
      }
    }
    if (missing.length > 0) await this.reader.listEvents({ syncToken });
    for (const [id, found] of await readEach(missing)) {
      if (found === 'unreadable') malformedEvents += 1;
      else
        events.push(
          found === 'not_found'
            ? { id, etag: deletionEtag(id), status: 'cancelled' }
            : found
        );
    }
    return { events, malformedEvents, nextSyncToken: syncToken };
  }

  private async runOnce(
    now: string,
    forceFull: boolean,
    rebuiltAfterExpiredToken: boolean
  ): Promise<CalendarSyncSummary> {
    const configuration = await this.repository.loadConfiguration();
    if (!isUtcIsoTimestamp(configuration.expiresAt))
      throw new Error('CAL-PILOT sync expiry must be a UTC timestamp.');
    if (Date.parse(now) >= Date.parse(configuration.expiresAt))
      throw new Error('CAL-PILOT sync has expired.');

    const state = await this.repository.loadSyncState(
      configuration.activeSourceId
    );
    const syncToken = forceFull ? undefined : state.syncToken;
    const fullSync = syncToken === undefined;
    const nowMs = Date.parse(now);
    const window = {
      timeMin: new Date(
        nowMs - PAST_WINDOW_DAYS * 24 * 60 * 60 * 1000
      ).toISOString(),
      timeMax: new Date(
        nowMs + FUTURE_WINDOW_DAYS * 24 * 60 * 60 * 1000
      ).toISOString()
    };
    const baseRequest: CalendarListRequest = fullSync ? window : { syncToken };
    const listedIds = new Set<string>();
    // When the days that were listed start in their series; NaN is unreadable.
    const seriesStarts = new Map<string, Set<number>>();
    // What a full read left out, while that is read after its last page.
    let unlisted: readonly string[] = [];

    let pageToken: string | undefined;
    const pageTokens = new Set<string>();
    let pages = 0;
    let seen = 0;
    let candidates = 0;
    let skipped = 0;
    let parseFailures = 0;
    let malformed = 0;
    let finalSyncToken: string | undefined;

    do {
      let page: CalendarEventPage;
      try {
        page =
          unlisted.length > 0 && finalSyncToken !== undefined
            ? await this.readUnlisted(
                configuration.activeSourceId,
                unlisted,
                finalSyncToken
              )
            : await this.reader.listEvents({
                ...baseRequest,
                ...(pageToken === undefined ? {} : { pageToken })
              });
      } catch (error) {
        if (
          error instanceof CalendarSyncTokenExpiredError &&
          !fullSync &&
          !rebuiltAfterExpiredToken
        ) {
          await this.repository.clearSyncToken(
            configuration.activeSourceId,
            configuration.sourceVersion,
            now
          );
          return this.runOnce(now, true, true);
        }
        throw error;
      }

      pages += 1;
      if (page.nextPageToken !== undefined) {
        if (
          page.nextPageToken.trim() === '' ||
          pageTokens.has(page.nextPageToken) ||
          page.nextSyncToken !== undefined
        )
          throw new Error('Calendar page token is invalid or repeated.');
        pageTokens.add(page.nextPageToken);
      } else if (
        page.nextSyncToken === undefined ||
        page.nextSyncToken.trim() === ''
      ) {
        throw new Error('Calendar terminal page has no valid nextSyncToken.');
      }
      if (page.malformedEvents !== undefined && page.malformedEvents > 0) {
        seen += page.malformedEvents;
        skipped += page.malformedEvents;
        malformed += page.malformedEvents;
        warnUnreadableRecord('calendar_sync_event_malformed', {
          count: page.malformedEvents
        });
      }
      let mutations: CalendarMirrorMutation[] = [];
      const commitSoFar = async () => {
        const batch = mutations;
        mutations = [];
        await this.repository.commitSync({
          sourceId: configuration.activeSourceId,
          expectedSourceVersion: configuration.sourceVersion,
          mutations: batch,
          fullSync
        });
      };
      for (const listed of page.events) {
        listedIds.add(listed.id);
        if (listed.recurringEventId !== undefined)
          seriesStarts.set(
            listed.recurringEventId,
            (seriesStarts.get(listed.recurringEventId) ?? new Set()).add(
              instantOf(listed.originalStartTime)
            )
          );
        // What one event left to another is read again from the store.
        if (
          mutations.length === MAX_CALENDAR_SYNC_MUTATIONS ||
          mutations.at(-1)?.replacesMirrorIds !== undefined
        )
          await fromRepository(commitSoFar());
        seen += 1;
        try {
          if (listed.id.trim() === '' || listed.etag.trim() === '') {
            skipped += 1;
            malformed += 1;
            continue;
          }
          const readOwn = () =>
            fromRepository(
              this.repository.findMirror(
                configuration.activeSourceId,
                listed.id
              )
            );
          let own = await readOwn();
          let replaced = await this.replacedEvent(
            configuration.activeSourceId,
            listed,
            own
          );
          if (replaced !== undefined && mutations.length > 0) {
            // An earlier change of this page may be about either of the two.
            await fromRepository(commitSoFar());
            own = await readOwn();
            replaced = await this.replacedEvent(
              configuration.activeSourceId,
              listed,
              own
            );
          }
          // From here on the two are one event, with what the clinic keeps.
          const existing =
            replaced?.linkId === undefined
              ? own
              : {
                  ...replaced,
                  links: new Map([
                    ...(own?.links ?? []),
                    ...(replaced.links ?? [])
                  ]),
                  continuesEventId: replaced.externalEventId
                };
          const continuesEventId =
            replaced?.externalEventId ?? own?.continuesEventId;
          const mirrorId = opaqueId(
            configuration.pseudonymKey,
            'mirror',
            `${configuration.activeSourceId}:${listed.id}`
          );
          const cardId = (etag: string, status: string) =>
            opaqueId(
              configuration.pseudonymKey,
              'candidate',
              `${mirrorId}:${etag}:${status}`
            );
          // The card of the state this run may replace.
          const previousCandidateId =
            own === undefined || own.etag === ''
              ? undefined
              : cardId(own.etag, own.externalStatus);
          // A series that still has the link has no day any more at the time the
          // clinic keeps, if it starts at another one or its days say so: that
          // day would have the link.
          const keptForSeries =
            listed.repeats === true && isCalendarLinkId(existing?.linkId)
              ? await fromRepository(
                  this.repository.loadAdoptedBusy(existing.linkId)
                )
              : undefined;
          const keptAt =
            typeof keptForSeries === 'object' && keptForSeries.ok
              ? Date.parse(keptForSeries.startsAt)
              : undefined;
          const days = seriesStarts.get(listed.id);
          const isLeftBehind =
            keptAt !== undefined &&
            (keptAt !== instantOf(listed.start) ||
              (days !== undefined &&
                !days.has(Number.NaN) &&
                !days.has(keptAt)));
          const read: ExternalCalendarEvent = isLeftBehind
            ? { ...listed, status: 'cancelled' }
            : listed;
          const event =
            read.status === 'cancelled'
              ? {
                  ...read,
                  etag: await this.deletionVersion(
                    read,
                    existing,
                    configuration,
                    (etag) => cardId(etag, 'cancelled')
                  )
                }
              : read;
          const unchanged =
            replaced === undefined &&
            existing?.etag === event.etag &&
            existing.externalStatus === event.status;
          if (unchanged && existing.unreadable !== true) {
            skipped += 1;
            continue;
          }
          if (existing?.unreadable === true) malformed += 1;

          // The free "改期" event is not a booking or a busy time: no mirror,
          // no candidate, whatever staff move, rename or delete.
          if (isRescheduleHistoryEvent(event)) {
            skipped += 1;
            continue;
          }
          const stored = resolveCalendarEventIdentity(event);
          // A hand-made event a booking took over carries our markers now but
          // not our event id: it is that booking's event, not a new one.
          const takenOver =
            stored.appointmentId === undefined &&
            this.repository.loadTakeover !== undefined
              ? await fromRepository(
                  this.repository.loadTakeover(
                    configuration.activeSourceId,
                    event.id
                  )
                )
              : undefined;
          const range = extractCalendarEventRange(event);
          const removed =
            takenOver === undefined
              ? await this.removedBooking(
                  configuration.activeSourceId,
                  event,
                  stored,
                  range
                )
              : undefined;
          const typedOwner =
            takenOver?.appointmentId ??
            (removed?.isTyped === true ? removed.appointmentId : undefined);
          const identity =
            typedOwner === undefined
              ? stored
              : {
                  appointmentId: typedOwner,
                  logicalKind: 'appointment' as const,
                  linkId: typedOwner
                };
          // Any event but our own that names something the clinic keeps is one
          // more, until staff adopt it. Nothing that happens to it says anything
          // about what the clinic keeps, even after staff refused it.
          const namedLinks = [identity.linkId, existing?.linkId].filter(
            (link) => isCalendarLinkId(link)
          );
          const replacedLinks = new Map(
            replaced?.links ??
              (replaced === undefined
                ? []
                : [[replaced.mirrorId, replaced.linkId] as const])
          );
          const mirrorLinks = new Map([
            [mirrorId, undefined],
            ...replacedLinks,
            ...(existing?.links ??
              (existing === undefined || existing.mirrorId === ''
                ? []
                : [[existing.mirrorId, existing.linkId] as const]))
          ]);
          const eventMirrorIds = [...mirrorLinks.keys()];
          // A copy carries the marker of the event it was made from, which only
          // says something about that other event. A clinic booking is told
          // apart by its event id instead.
          const marker = identity.linkId;
          const isCopy =
            identity.logicalKind === undefined &&
            marker !== undefined &&
            marker !== existing?.linkId &&
            event.id !== calendarEventId(marker) &&
            (await fromRepository(
              this.repository.isLinkOfAnotherEvent(marker, event.id)
            )) &&
            (await fromRepository(
              this.repository.loadAuthoritativeAppointment(marker)
            )) === undefined;
          // Staff who adopt an event give it a link, or a booking takes it over.
          // Without either the clinic keeps nothing of a copy, nor of an event
          // that is deleted: Google promises only the id of that one, so its
          // marker may be missing.
          const isReadable =
            existing !== undefined &&
            existing.unreadable !== true &&
            existing.isLinkUnclear !== true &&
            identity.logicalKind === undefined;
          const isGone =
            isReadable &&
            event.status === 'cancelled' &&
            marker === undefined &&
            (existing.linkId === undefined ||
              (await fromRepository(
                this.repository.isReleasedLink(existing.linkId)
              ))) &&
            (await fromRepository(
              this.repository.mayBeTakenOver?.(
                configuration.activeSourceId,
                event.id
              ) ?? Promise.resolve(false)
            )) === false;
          const isNotKept =
            isGone || (isReadable && isCopy && existing.linkId === undefined);
          const isUnadopted =
            !isNotKept &&
            existing !== undefined &&
            // The link of another event, unless it came along with its place.
            (existing.linkId === undefined ||
              existing.continuesEventId === undefined) &&
            identity.logicalKind === undefined &&
            namedLinks.length > 0 &&
            !namedLinks.some((link) => event.id === calendarEventId(link)) &&
            (await fromRepository(
              this.repository.isUnadoptedAddition(eventMirrorIds)
            ));
          const isOneMore = isNotKept || isUnadopted;
          // The busy time the clinic adopted from this event and keeps closed.
          // The mirror only knows the last Google state, which nobody may have
          // reviewed.
          const adopted =
            identity.appointmentId === undefined &&
            isCalendarLinkId(existing?.linkId)
              ? await fromRepository(
                  this.repository.loadAdoptedBusy(existing.linkId)
                )
              : undefined;
          const closedInClinic =
            typeof adopted === 'object' && !isOneMore ? adopted : undefined;
          // What a deletion takes back is what the clinic adopted. The event's
          // last title may no longer say so (renamed first, then deleted), and
          // an adopted busy time keeps customers out until it is released. One
          // that cannot be read is known only by what the event said last.
          const adoptedBusy =
            event.status !== 'cancelled'
              ? undefined
              : adopted === 'unreadable' &&
                  !isOneMore &&
                  existing?.parsed.ok === true
                ? existing.parsed
                : closedInClinic;
          let parsed =
            event.status === 'cancelled'
              ? (adoptedBusy ?? existing?.parsed ?? invalidCancelledEntry())
              : parseCalendarEntry(event, configuration.knownPatientCodes);
          if (event.status !== 'cancelled' && !parsed.ok) parseFailures += 1;
          // Some time is still closed for the event, and nothing says which.
          const unknownBusy =
            event.status === 'cancelled' &&
            adopted === 'unreadable' &&
            !isOneMore &&
            !parsed.ok;
          const clinicAppointmentId =
            identity.logicalKind === 'appointment'
              ? identity.appointmentId
              : undefined;
          const storedAppointment =
            clinicAppointmentId === undefined
              ? undefined
              : await fromRepository(
                  this.repository.loadAuthoritativeAppointment(
                    clinicAppointmentId
                  )
                );
          const unreadableAppointment =
            storedAppointment !== undefined && 'unreadable' in storedAppointment
              ? storedAppointment
              : undefined;
          const liveAppointment =
            storedAppointment !== undefined && 'unreadable' in storedAppointment
              ? undefined
              : storedAppointment;
          if (
            unreadableAppointment !== undefined &&
            clinicAppointmentId !== undefined
          ) {
            malformed += 1;
            warnUnreadableRecord(
              'calendar_sync_clinic_appointment_unreadable',
              {
                appointmentId: clinicAppointmentId
              }
            );
          }
          const appointmentGuard =
            clinicAppointmentId === undefined
              ? {}
              : {
                  appointmentGuard: {
                    appointmentId: clinicAppointmentId,
                    ...(liveAppointment === undefined
                      ? {}
                      : { expected: liveAppointment }),
                    ...(unreadableAppointment === undefined
                      ? {}
                      : {
                          unreadableVersion: unreadableAppointment.readVersion
                        })
                  }
                };
          const selfProjectedEcho =
            identity.logicalKind === 'follow_up_reminder'
              ? identity.appointmentId !== undefined &&
                isSelfProjectedFollowUpReminder({
                  event,
                  sourceAppointmentId: identity.appointmentId
                })
              : liveAppointment !== undefined &&
                isSelfProjectedCalendarEcho({
                  event,
                  appointmentId: liveAppointment.appointmentId,
                  appointmentStatus: liveAppointment.status,
                  startsAt: liveAppointment.startsAt
                });
          const detection = planCalendarInboundDetection({
            selfProjectedEcho,
            ...(clinicAppointmentId === undefined
              ? {}
              : { appointmentId: clinicAppointmentId }),
            ...(identity.logicalKind === undefined
              ? {}
              : { logicalKind: identity.logicalKind }),
            eventCancelled: event.status === 'cancelled',
            ...(liveAppointment === undefined
              ? {}
              : {
                  liveAppointment: {
                    appointmentId: liveAppointment.appointmentId,
                    status: liveAppointment.status,
                    startsAt: liveAppointment.startsAt,
                    isArchived: liveAppointment.isArchived === true
                  }
                }),
            ...(range === undefined ? {} : { proposedStartsAt: range.startsAt })
          });
          // F-W12-43: the clinic already moved or cancelled the booking and the
          // outbox has not told Google yet, or only since Google was read, so an
          // event that is still an untouched projection of an earlier state is
          // our own stale write, not a Google edit. Read after the live
          // appointment: the job is written in the same transaction as the
          // change, so a job read here is never older than that read, and a
          // change after both reads fails the appointmentGuard at commit. An event without our markers, or moved
          // away from the time they record, still opens a candidate. If the
          // job later dead-letters, the outbox alert reports it, not this review.
          const stalePendingProjection =
            detection.action === 'candidate' &&
            detection.status === 'pending' &&
            detection.changeType === 'reschedule' &&
            isUntouchedProjection(event, detection.appointmentId, range) &&
            (await fromRepository(
              this.repository.hasPendingClinicProjection(
                detection.appointmentId,
                state.readAt
              )
            ));
          let kind =
            adoptedBusy === undefined
              ? candidateKind(
                  isOneMore ? undefined : existing,
                  event.status,
                  parsed
                )
              : 'release_block';
          // Our own removal, or the write after it, may not have got through.
          const isStillAtWork =
            removed !== undefined
              ? await fromRepository(
                  this.repository.hasPendingClinicProjection(
                    removed.appointmentId,
                    state.readAt
                  )
                )
              : detection.action === 'candidate' &&
                detection.status === 'pending' &&
                detection.changeType === 'delete' &&
                (await fromRepository(
                  this.repository.isBeingPutBack?.(
                    detection.appointmentId,
                    state.readAt
                  ) ?? Promise.resolve(false)
                ));
          // Nothing says what became of a booking that cannot be read.
          const isPutBack =
            removed !== undefined &&
            unreadableAppointment === undefined &&
            !isStillAtWork;
          if (
            detection.action === 'skip_echo' ||
            stalePendingProjection ||
            isStillAtWork
          )
            kind = undefined;
          else if (
            detection.status === 'unmatched' &&
            event.status !== 'cancelled' &&
            !looksLikePilotTitle(event.summary) &&
            existing?.parsed.ok !== true &&
            // Staff can still correct the title and move the closed time.
            closedInClinic === undefined
          )
            kind = 'unmatched';
          else if (
            detection.action === 'candidate' &&
            detection.status === 'pending' &&
            detection.changeType === 'reschedule'
          )
            kind = 'update_appointment';
          else if (
            detection.action === 'candidate' &&
            detection.status === 'pending' &&
            detection.changeType === 'delete'
          )
            kind = 'cancel_appointment';
          // The event id is the identity proof when it decodes; a stored link
          // that names another appointment is not used.
          const storedLink =
            isCalendarLinkId(existing?.linkId) &&
            (identity.appointmentId === undefined ||
              existing.linkId === identity.appointmentId)
              ? existing.linkId
              : undefined;
          // Neither a busy time nor a booking is kept under the link: staff
          // released it. An event restored in Google afterwards is a new one,
          // and a card that kept the link would name a clinic booking that
          // cannot be read. An event that did not change gets no new card, so
          // its mirror keeps the link the card has.
          const isReleased = async (link: string): Promise<boolean> => {
            const isStored = link === existing?.linkId;
            if (identity.logicalKind !== undefined || (isStored && unchanged))
              return false;
            const busy = isStored
              ? adopted
              : await fromRepository(this.repository.loadAdoptedBusy(link));
            if (busy !== 'absent') return false;
            const booking = await fromRepository(
              this.repository.matchesManagedProjection(link, parsed)
            );
            return (
              booking.readVersion === undefined &&
              booking.unreadable !== true &&
              (await fromRepository(
                this.repository.loadAuthoritativeAppointment(link)
              )) === undefined
            );
          };
          // An earlier version stored the link of the other event for a copy
          // that staff never took.
          const isAnothers = async (link: string): Promise<boolean> =>
            (isCopy && link === marker) ||
            (isUnadopted &&
              (await fromRepository(
                this.repository.loadAuthoritativeAppointment(link)
              )) === undefined);
          // The marker a correction wrote on the event outlives the release.
          // The link the event was given since then counts instead.
          const releasedLinkIds: string[] = [];
          let managedLink: string | undefined;
          for (const link of new Set([
            identity.linkId,
            storedLink,
            clinicAppointmentId
          ])) {
            if (link === undefined || (await isAnothers(link))) continue;
            if (!(await isReleased(link))) {
              managedLink = link;
              break;
            }
            releasedLinkIds.push(link);
          }
          // A link without a decodable event id belongs to the legacy records
          // only. If it names a clinic appointment, the event stays unmatched
          // and carries no appointment id.
          if (
            identity.appointmentId === undefined &&
            managedLink !== undefined &&
            (await fromRepository(
              this.repository.loadAuthoritativeAppointment(managedLink)
            )) !== undefined
          ) {
            managedLink = undefined;
            if (kind !== undefined)
              kind = event.status === 'cancelled' ? undefined : 'unmatched';
          }
          // What the event said last is only a change of something when the
          // clinic keeps it. Before staff adopt it, it is still one to add.
          const isKept =
            managedLink !== undefined || clinicAppointmentId !== undefined;
          if (!isKept)
            kind =
              kind === 'update_appointment'
                ? 'create_appointment'
                : kind === 'update_block'
                  ? 'create_block'
                  : // A place holder that has the name of a patient now can be
                    // booked. Any other title can still be corrected.
                    kind === 'invalid_format' && namesPatient(event.summary)
                    ? 'unmatched'
                    : kind;
          // The stored mirror no longer says what the deleted event was, so
          // whether it was a booking is unknown. Staff decide instead of the
          // deletion passing unseen.
          const unknownDeletion =
            unknownBusy ||
            (existing?.unreadable === true &&
              !isOneMore &&
              !parsed.ok &&
              existing.externalStatus !== 'cancelled' &&
              event.status === 'cancelled' &&
              identity.logicalKind === undefined);
          if (unknownDeletion) kind = 'unmatched';
          // Without the booking nothing can be compared, deletion included:
          // staff decide, and the rest of the batch goes on. An event that is
          // still what the clinic wrote has nothing to decide; the warning
          // above names the record to repair.
          if (
            unreadableAppointment !== undefined &&
            clinicAppointmentId !== undefined
          )
            kind = isUntouchedProjection(event, clinicAppointmentId, range)
              ? undefined
              : 'unmatched';
          // It goes again as long as it is what we wrote. Staff decide about one
          // that says something else now.
          if (isPutBack) kind = removed.isAsWritten ? undefined : 'unmatched';
          // Nothing changed since the mirror and its candidate were committed
          // together: only the mirror is rewritten. Nor is there anything to
          // decide about a deletion that was read before, once staff released
          // what the clinic kept, whatever version Google lists it in now.
          if (
            unchanged ||
            (event.status === 'cancelled' &&
              existing?.externalStatus === 'cancelled' &&
              managedLink === undefined &&
              releasedLinkIds.length > 0)
          )
            kind = undefined;
          // An adopted busy time is released, whatever booking had its id.
          const deletesBooking =
            event.status === 'cancelled' &&
            adoptedBusy === undefined &&
            !unknownBusy &&
            !isOneMore;
          const projection =
            managedLink === undefined
              ? undefined
              : await fromRepository(
                  this.repository.matchesManagedProjection(
                    managedLink,
                    parsed,
                    deletesBooking
                  )
                );
          if (projection?.unreadable === true) malformed += 1;
          const managedProjectionMatch =
            (projection?.matches === true && !unknownBusy) ||
            (event.status !== 'cancelled' &&
              closedInClinic !== undefined &&
              saysTheSame(parsed, closedInClinic));
          // An event back in Google after staff refused its deletion is a change
          // of what the clinic keeps under it, not something to add, and so is
          // the event we wrote for the booking when it is read for the first
          // time. Any other event that names the booking is one more.
          if (
            (existing === undefined
              ? managedLink !== undefined &&
                event.id === calendarEventId(managedLink)
              : existing.externalStatus === 'cancelled' && !isOneMore) &&
            (projection?.booking !== undefined ||
              closedInClinic !== undefined ||
              adopted === 'unreadable')
          )
            kind =
              kind === 'create_appointment'
                ? 'update_appointment'
                : kind === 'create_block'
                  ? 'update_block'
                  : kind;
          // The reconciliation removes our event of a booking that has another
          // one, sometimes before the event was ever read here. That deletion is
          // nobody's request, whatever version Google lists it in later.
          const removedDuplicate =
            deletesBooking &&
            projection?.booking !== undefined &&
            managedLink !== undefined &&
            (existing === undefined ||
              (existing.externalStatus === 'cancelled' &&
                !existing.parsed.ok &&
                previousCandidateId !== undefined &&
                (await fromRepository(
                  this.repository.cardState(
                    previousCandidateId,
                    configuration.sourceVersion
                  )
                )) === undefined)) &&
            (await fromRepository(
              this.repository.hasOtherEvent(
                configuration.activeSourceId,
                managedLink,
                mirrorId
              )
            ));
          // What a deletion takes back is the booking as the clinic keeps it,
          // whatever the event was renamed or moved to.
          const lostBooking =
            !deletesBooking || removedDuplicate || unchanged || unknownDeletion
              ? undefined
              : projection?.booking;
          if (lostBooking !== undefined) {
            kind = 'cancel_appointment';
            if (lostBooking.ok) parsed = lostBooking;
          }
          // The match read happened outside the commit transaction; carry its
          // version so the commit can revalidate the same document.
          const managedProjectionGuard =
            managedLink === undefined || projection === undefined
              ? {}
              : {
                  managedProjectionGuard: {
                    linkId: managedLink,
                    ...(projection.readVersion === undefined
                      ? {}
                      : { readVersion: projection.readVersion })
                  }
                };
          const mirror: CalendarMirrorRecord = {
            mirrorId,
            sourceId: configuration.activeSourceId,
            externalEventId: event.id,
            etag: event.etag,
            externalStatus: event.status,
            sourceVersion: configuration.sourceVersion,
            parsed,
            ...(managedLink === undefined ? {} : { linkId: managedLink }),
            ...(continuesEventId === undefined ? {} : { continuesEventId }),
            localDirty:
              managedProjectionMatch || selfProjectedEcho
                ? false
                : (existing?.localDirty ?? false),
            updatedAt: now
          };
          const mirrorGuards = {
            mirrorLinks,
            ...(replaced === undefined
              ? {}
              : { replacesMirrorIds: [...replacedLinks.keys()] }),
            ...(releasedLinkIds.length === 0 ? {} : { releasedLinkIds }),
            ...(takenOver === undefined
              ? {}
              : { takenOverBy: takenOver.appointmentId }),
            ...(isGone ? { isNotTakenOver: true as const } : {}),
            ...(isUnadopted ? { unadoptedMirrorIds: eventMirrorIds } : {})
          };
          const supersedes =
            previousCandidateId === undefined || unchanged
              ? {}
              : { supersedesCandidateId: previousCandidateId };
          if (
            kind === undefined ||
            managedProjectionMatch ||
            (selfProjectedEcho && !isPutBack)
          ) {
            mutations.push({
              mirror,
              ...(isPutBack && removed.isAsWritten && !unchanged
                ? {
                    removesAgain: {
                      jobId: `outbox_calendar_put_back_${cardId(event.etag, event.status)}`,
                      removal: removed.removal,
                      isTyped: removed.isTyped
                    }
                  }
                : {}),
              ...mirrorGuards,
              ...appointmentGuard,
              ...managedProjectionGuard,
              ...supersedes
            });
            skipped += 1;
            continue;
          }

          // An event that belongs to a booking now, readable or not, is no new
          // booking: its card offers neither a pre-fill nor a patient to book
          // for. An event whose takeover was given up is hand-made again.
          const bookable =
            kind === 'unmatched' &&
            event.status !== 'cancelled' &&
            clinicAppointmentId === undefined;
          const titlePrefill = bookable
            ? parseHandmadeTitle(event.summary)
            : undefined;
          // Same cards as the two ranges below, for an event with no time.
          const allDay =
            parsed.ok || range !== undefined || kind === 'cancel_appointment'
              ? undefined
              : extractCalendarAllDay(event);
          const candidateId = cardId(event.etag, event.status);
          // The clinic side of the card is what the clinic keeps, not the last
          // Google time. An event to add has none.
          const clinicSide = isOneMore
            ? undefined
            : lostBooking !== undefined
              ? parsed
              : (closedInClinic ??
                (kind === 'create_appointment'
                  ? undefined
                  : projection?.booking) ??
                (isKept || event.status === 'cancelled'
                  ? existing?.parsed
                  : undefined));
          const candidate: CalendarCandidateDraft = {
            candidateId,
            mirrorId,
            expectedEtag: event.etag,
            kind,
            sourceId: configuration.activeSourceId,
            sourceVersion: configuration.sourceVersion,
            expectedVersion: existing === undefined ? 0 : 1,
            parsed,
            // The errors describe the CAL-PILOT title grammar. Clinic events are
            // identified by event id, never by their ADR-0002 title.
            validationErrors:
              kind === 'invalid_format' && !parsed.ok ? parsed.errors : [],
            createdAt: now,
            ...(titlePrefill === undefined ? {} : { titlePrefill }),
            ...(allDay === undefined ? {} : { allDay }),
            ...(clinicSide === undefined ? {} : { previousParsed: clinicSide }),
            ...(managedLink === undefined || unknownDeletion
              ? {}
              : { localRecordId: managedLink }),
            ...(liveAppointment === undefined
              ? {}
              : {
                  appointmentStatusAtDetection: liveAppointment.status,
                  appointmentStartsAtAtDetection: liveAppointment.startsAt
                }),
            ...(detection.action === 'candidate' &&
            detection.changedFields.length > 0
              ? { changedFields: detection.changedFields }
              : {})
          };
          const suggestionContact =
            bookable && typeof event.summary === 'string'
              ? extractCalendarContact(event.summary)
              : undefined;
          mutations.push({
            mirror,
            ...mirrorGuards,
            ...appointmentGuard,
            ...managedProjectionGuard,
            ...supersedes,
            candidate,
            ...(suggestionContact === undefined ? {} : { suggestionContact }),
            ...((kind === 'unmatched' || kind === 'invalid_format') &&
            range !== undefined
              ? { unmatchedRange: range }
              : {}),
            ...(detection.action === 'candidate' &&
            detection.status === 'pending' &&
            detection.changeType === 'reschedule' &&
            range !== undefined
              ? { proposedRange: range }
              : {})
          });
          candidates += 1;
        } catch (error) {
          // Only a record this code could not read is skipped. A storage or
          // network failure from the repository is rethrown so no change is lost.
          if (isInfrastructureError(error)) throw error;
          skipped += 1;
          malformed += 1;
          warnUnreadableRecord('calendar_sync_event_unreadable', {
            errorName: error instanceof Error ? error.name : typeof error
          });
        }
      }

      finalSyncToken = page.nextSyncToken ?? finalSyncToken;
      unlisted =
        fullSync &&
        unlisted.length === 0 &&
        page.nextPageToken === undefined &&
        this.reader.readEvent !== undefined
          ? ((await this.repository.findUnlistedEvents?.({
              sourceId: configuration.activeSourceId,
              from: window.timeMin,
              to: window.timeMax,
              now,
              listed: listedIds
            })) ?? [])
          : [];
      // The new token is kept before anything is read alone, so that nothing
      // there holds the next rounds back. The full read is done after that.
      await this.repository.commitSync({
        sourceId: configuration.activeSourceId,
        expectedSourceVersion: configuration.sourceVersion,
        mutations,
        fullSync: fullSync && unlisted.length === 0,
        ...(page.nextSyncToken === undefined
          ? {}
          : { nextSyncToken: page.nextSyncToken }),
        ...(page.nextPageToken === undefined ? { completedAt: now } : {})
      });
      pageToken = unlisted.length > 0 ? 'unlisted' : page.nextPageToken;
    } while (pageToken !== undefined);

    if (finalSyncToken === undefined)
      throw new Error('Calendar sync completed without a nextSyncToken.');

    return {
      mode: fullSync ? 'full' : 'incremental',
      pages,
      seen,
      candidates,
      skipped,
      parseFailures,
      malformed,
      rebuiltAfterExpiredToken,
      completedAt: now
    };
  }

  /**
   * The daily full read covers a limited window and replaces the sync token, so
   * the changes the old token still holds are read first: a booking moved
   * beyond the window would otherwise be missed until its day comes near. A
   * failed incremental read ends the run and keeps its token for the next one.
   */
  public async run(
    now = new Date().toISOString()
  ): Promise<CalendarSyncSummary> {
    if (!isUtcIsoTimestamp(now))
      throw new Error('Calendar sync clock must be a UTC timestamp.');
    const configuration = await this.repository.loadConfiguration();
    const state = await this.repository.loadSyncState(
      configuration.activeSourceId
    );
    const dailyFullDue =
      state.syncToken !== undefined &&
      (state.lastFullSyncAt === undefined ||
        Date.parse(now) - Date.parse(state.lastFullSyncAt) >=
          24 * 60 * 60 * 1000);
    const first = await this.runOnce(now, false, false);
    // An expired token has already been answered with a full read.
    if (!dailyFullDue || first.mode === 'full') return first;
    const full = await this.runOnce(now, true, false);
    return {
      ...full,
      pages: first.pages + full.pages,
      seen: first.seen + full.seen,
      candidates: first.candidates + full.candidates,
      skipped: first.skipped + full.skipped,
      parseFailures: first.parseFailures + full.parseFailures,
      malformed: first.malformed + full.malformed
    };
  }
}
