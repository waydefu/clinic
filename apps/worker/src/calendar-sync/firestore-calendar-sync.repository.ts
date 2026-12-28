import { randomUUID } from 'node:crypto';

import {
  FieldValue,
  type DocumentSnapshot,
  type Firestore,
  type Query,
  type QueryDocumentSnapshot,
  type QuerySnapshot,
  type Transaction
} from 'firebase-admin/firestore';
import {
  CalendarPilotAppointmentRecordSchema,
  CalendarPilotCandidateSyncRecordSchema,
  CalendarPilotLeaseConfigurationRecordSchema,
  CalendarPilotMirrorRecordSchema,
  CalendarPilotParsedEntrySchema,
  CalendarPilotSourceConfigurationSchema,
  CalendarPilotSourceRecordSchema,
  CalendarPilotSyncStateRecordSchema,
  CalendarSourcePreflightResponseSchema,
  CalendarTakeoverLinkRecordSchema,
  hasCalendarPilotWorkerLease,
  parseCalendarPilotRecord
} from '@beauessence/contracts';
import {
  CALENDAR_INBOUND_AUDIT_ACTIONS,
  calendarEventIdForAppointment,
  formatSyntheticAppointmentTitle,
  FREE_PROJECTED_STATUSES,
  isCalendarLinkId,
  isUtcIsoTimestamp,
  parseCalendarEntry,
  type ParsedCalendarEntry
} from '@beauessence/domain';
import {
  CALENDAR_JOB_NOT_SENT,
  CALENDAR_REVIEW_JOB_PREFIX,
  didWriteCalendarEvent
} from '@beauessence/domain/calendar-invariants.node';
import { opaqueLookupIdentity } from '@beauessence/domain/patient-lookup-identity.node';

import {
  invariantStore,
  unresolvedFailedJobs
} from '../calendar-invariants.js';
import {
  CALENDAR_PILOT_COLLECTIONS,
  CLINIC_COLLECTIONS
} from '../collections.js';
import { decideRetentionProjection } from '../retention-projection-gate.js';
import {
  MAX_CALENDAR_SYNC_MUTATIONS,
  warnUnreadableRecord
} from './sync-engine.js';
import type {
  AuthoritativeAppointmentProjection,
  CalendarCandidateDraft,
  CalendarCardState,
  CalendarStoredMirror,
  CalendarSyncCommit,
  CalendarMirrorMutation,
  CalendarRemoval,
  CalendarRemovesAgain,
  CalendarSyncConfiguration,
  CalendarSyncRepository,
  CalendarSyncState,
  UnreadableAppointment
} from './sync-engine.js';
import { CALENDAR_CHANGE_UNREAD } from '../calendar-port.js';
import { newestFirst } from './calendar-pilot-reconcile-store.js';
import {
  findReleasedTakeover,
  findTakeover,
  mayBeTakenOver
} from './takeover-link.js';
import {
  assertCalendarPilotWorkerLease,
  type CalendarPilotWorkerLease
} from './calendar-pilot-worker-lease.js';
import type {
  CalendarSourceConfiguration,
  CalendarSourcePreflightResult,
  CalendarSourceRecord,
  CalendarSourceSwitchRepository,
  CalendarSourceSwitchResult
} from './source-switch.js';

const CONFIGURATION = CALENDAR_PILOT_COLLECTIONS.configuration;
const SOURCES = CALENDAR_PILOT_COLLECTIONS.sources;
const CANDIDATES = CALENDAR_PILOT_COLLECTIONS.candidates;
const PREFLIGHTS = CALENDAR_PILOT_COLLECTIONS.preflights;
const APPOINTMENTS = CALENDAR_PILOT_COLLECTIONS.appointments;
const PROJECTIONS = CALENDAR_PILOT_COLLECTIONS.projections;
const AUDITS = CALENDAR_PILOT_COLLECTIONS.auditEvents;
const PATIENT_LOOKUP_INDEX = 'patient_lookup_index_v2';
const MAX_SUGGESTION_PATIENT_READS = 100;
const LEGACY_RESYNC_REASON = 'legacy_candidate_requires_resync';
const NEWER_REVISION_REASON = 'newer_event_revision';
const SYNC_WORKER_ACTOR = 'calendar_sync_worker';
const OPEN_CANDIDATE_STATUSES: readonly unknown[] = [
  'pending',
  'conflict',
  'unmatched'
];

/** An old card without a version, closed so that the sync makes it anew. */
const isAskedOnceMore = (card: Readonly<Record<string, unknown>>): boolean =>
  card['status'] === 'superseded' &&
  card['supersededReason'] === LEGACY_RESYNC_REASON &&
  (typeof card['expectedEtag'] !== 'string' ||
    card['expectedEtag'].trim() === '');

/** Both times are of the store, so no two clocks are compared. */
const isSettledSince = (
  job: QueryDocumentSnapshot,
  readAt: CalendarSyncState['readAt']
): boolean =>
  readAt !== undefined &&
  (job.updateTime.seconds - readAt.seconds ||
    job.updateTime.nanoseconds - readAt.nanoseconds) > 0;

interface SuggestedPatient {
  readonly patientId: string;
}

function indexedPatientIds(
  data: Record<string, unknown> | undefined
): string[] {
  const value = data?.['patientIds'];
  return Array.isArray(value)
    ? [
        ...new Set(
          value.filter(
            (item): item is string => typeof item === 'string' && item !== ''
          )
        )
      ]
    : [];
}

/** Matches no rewrite rule in commitSync, so the stored candidate stays. */
const UNREADABLE_CANDIDATE: ReturnType<
  typeof CalendarPilotCandidateSyncRecordSchema.parse
> = {};

/** The appointment fields the sync compares; undefined when unreadable. */
function authoritativeFields(
  data: Record<string, unknown> | undefined
):
  | Pick<
      AuthoritativeAppointmentProjection,
      'status' | 'startsAt' | 'bookingKind'
    >
  | undefined {
  const status = data?.['status'];
  const startsAt = data?.['startsAt'];
  const bookingKind = data?.['bookingKind'];
  return typeof status === 'string' &&
    typeof startsAt === 'string' &&
    isUtcIsoTimestamp(startsAt) &&
    (bookingKind === 'initial' || bookingKind === 'follow_up')
    ? { status, startsAt, bookingKind }
    : undefined;
}

/** The link on a mirror; an unreadable one counts as none. */
function mirrorLink(
  data: Record<string, unknown> | undefined
): string | undefined {
  return CalendarPilotMirrorRecordSchema.shape.linkId.safeParse(
    data?.['linkId']
  ).data;
}

/** What still parses in a mirror that failed as a whole; never throws. */
function salvageMirror(
  sourceId: string,
  externalEventId: string,
  data: unknown
): CalendarStoredMirror {
  const raw =
    typeof data === 'object' && data !== null
      ? (data as Record<string, unknown>)
      : {};
  const fields = CalendarPilotMirrorRecordSchema.shape;
  const etag = fields.etag.safeParse(raw['etag']);
  const status = fields.externalStatus.safeParse(raw['externalStatus']);
  const version = fields.sourceVersion.safeParse(raw['sourceVersion']);
  const parsed = fields.parsed.safeParse(raw['parsed']);
  return {
    mirrorId: '',
    sourceId,
    externalEventId,
    etag: etag.success ? etag.data : '',
    externalStatus: status.success ? status.data : 'confirmed',
    sourceVersion: version.success ? version.data : 0,
    parsed: parsed.success
      ? parsed.data
      : { ok: false, errors: ['title_missing'] },
    // Unknown counts as edited here, so a later change is reviewed as a
    // conflict instead of as a plain update.
    localDirty: raw['localDirty'] !== false,
    updatedAt: '',
    unreadable: true
  };
}

type StoredConfiguration = ReturnType<
  typeof CalendarPilotSourceConfigurationSchema.parse
>;

function publicCandidate(
  candidate: CalendarCandidateDraft,
  suggestion?: SuggestedPatient,
  eventRange?: { readonly startsAt: string; readonly endsAt: string },
  deletedInGoogle = false
) {
  const parsed = candidate.parsed;
  const previous = candidate.previousParsed;
  const status =
    candidate.kind === 'conflict'
      ? 'conflict'
      : candidate.kind === 'unmatched'
        ? 'unmatched'
        : 'pending';
  return {
    ...candidate,
    status,
    // A clinic event never parses as a CAL-PILOT title; only a real
    // invalid_format candidate is a title the staff must correct.
    displayLabel: parsed.ok
      ? parsed.displayLabel
      : candidate.kind === 'unmatched'
        ? deletedInGoogle
          ? 'Google 上已刪除的事件'
          : '未對應事件'
        : candidate.kind === 'invalid_format'
          ? '格式需修正'
          : '診所預約',
    startsAt: parsed.ok ? parsed.startsAt : (eventRange?.startsAt ?? null),
    endsAt: parsed.ok ? parsed.endsAt : (eventRange?.endsAt ?? null),
    appointmentId: candidate.localRecordId ?? null,
    ...(suggestion === undefined
      ? {}
      : {
          suggestedPatientId: suggestion.patientId,
          suggestionMethod: 'phone_month_day' as const
        }),
    ...(candidate.changedFields === undefined
      ? {}
      : { changedFields: candidate.changedFields }),
    before:
      previous?.ok === true
        ? {
            kind: previous.kind,
            displayLabel: previous.displayLabel,
            startsAt: previous.startsAt,
            endsAt: previous.endsAt
          }
        : null
  };
}

/** Transactional persistence for incremental sync and source generation fencing. */
export class FirestoreCalendarSyncRepository
  implements CalendarSyncRepository, CalendarSourceSwitchRepository
{
  public constructor(
    private readonly db: Firestore,
    private readonly pseudonymKey: string,
    private readonly workerLease?: CalendarPilotWorkerLease
  ) {
    if (pseudonymKey.length < 32)
      throw new Error(
        'CAL-PILOT pseudonym key must be at least 32 characters.'
      );
  }

  private configRef() {
    return this.db.collection(CONFIGURATION).doc('active');
  }

  private async configuration(): Promise<StoredConfiguration> {
    const document = await this.configRef().get();
    if (!document.exists)
      throw new Error('CAL-PILOT configuration is missing.');
    return parseCalendarPilotRecord(
      CalendarPilotSourceConfigurationSchema,
      document.data()
    );
  }

  public async loadSourceConfiguration(): Promise<CalendarSourceConfiguration> {
    const configuration = await this.configuration();
    return {
      activeSourceId: configuration.activeSourceId,
      ...(typeof configuration.previousSourceId === 'string'
        ? { previousSourceId: configuration.previousSourceId }
        : {}),
      version: configuration.version,
      expiresAt: configuration.expiresAt
    };
  }

  public async loadConfiguration(): Promise<
    CalendarSyncConfiguration & CalendarSourceConfiguration
  > {
    const [configuration, patients] = await Promise.all([
      this.loadSourceConfiguration(),
      this.db
        .collection(CALENDAR_PILOT_COLLECTIONS.patients)
        .where('enabled', '==', true)
        .select()
        .get()
    ]);
    return {
      activeSourceId: configuration.activeSourceId,
      ...(typeof configuration.previousSourceId === 'string'
        ? { previousSourceId: configuration.previousSourceId }
        : {}),
      sourceVersion: configuration.version,
      version: configuration.version,
      expiresAt: configuration.expiresAt,
      pseudonymKey: this.pseudonymKey,
      knownPatientCodes: new Set(patients.docs.map((document) => document.id))
    };
  }

  public async loadSyncState(sourceId: string): Promise<CalendarSyncState> {
    const document = await this.db.collection(SOURCES).doc(sourceId).get();
    if (!document.exists) throw new Error('CAL-PILOT source is missing.');
    const data = parseCalendarPilotRecord(
      CalendarPilotSyncStateRecordSchema,
      document.data()
    );
    return {
      sourceId,
      readAt: document.readTime,
      ...(typeof data['syncToken'] === 'string'
        ? { syncToken: data['syncToken'] }
        : {}),
      ...(typeof data['lastSyncedAt'] === 'string'
        ? { lastSuccessfulSyncAt: data['lastSyncedAt'] }
        : {}),
      ...(typeof data['lastFullSyncAt'] === 'string'
        ? { lastFullSyncAt: data['lastFullSyncAt'] }
        : {})
    };
  }

  public async findMirror(
    sourceId: string,
    externalEventId: string
  ): Promise<CalendarStoredMirror | undefined> {
    const query = await this.db
      .collection(CALENDAR_PILOT_COLLECTIONS.mirrors)
      .where('sourceId', '==', sourceId)
      .where('externalEventId', '==', externalEventId)
      .get();
    // The link may be on another one than the newest: staff can still decide a
    // card they had before the pseudonym key changed.
    const [newest, ...others] = newestFirst(query.docs);
    if (newest === undefined) return undefined;
    const links = new Map(
      [newest, ...others].map((mirror) => [
        mirror.id,
        mirrorLink(mirror.data())
      ])
    );
    const linkId = [...links.values()].find((link) => link !== undefined);
    const continuesEventId = [newest, ...others]
      .map((mirror): unknown => mirror.data()?.['continuesEventId'])
      .find((id) => typeof id === 'string' && id !== '');
    const ofEvent = {
      links,
      ...(linkId === undefined ? {} : { linkId }),
      ...(typeof continuesEventId === 'string' ? { continuesEventId } : {}),
      ...(others.some(
        (mirror) =>
          mirror.get('linkId') !== undefined &&
          links.get(mirror.id) === undefined
      )
        ? { isLinkUnclear: true as const }
        : {})
    };
    // An unreadable stored mirror keeps the fields that still parse, so a
    // deleted event is not mistaken for one never seen; the next commit
    // rewrites it. The read itself still fails on a storage error above.
    const data: unknown = newest.data();
    const stored = CalendarPilotMirrorRecordSchema.safeParse(data);
    if (!stored.success) {
      warnUnreadableRecord('calendar_sync_mirror_unreadable');
      return { ...salvageMirror(sourceId, externalEventId, data), ...ofEvent };
    }
    const {
      linkId: _link,
      continuesEventId: _continues,
      ...mirror
    } = stored.data;
    return { ...mirror, ...ofEvent };
  }

  public async findContinuation(
    sourceId: string,
    externalEventId: string
  ): Promise<CalendarStoredMirror | undefined> {
    const found = await this.db
      .collection(CALENDAR_PILOT_COLLECTIONS.mirrors)
      .where('continuesEventId', '==', externalEventId)
      .get();
    const [newest] = newestFirst(
      found.docs.filter((mirror) => mirror.get('sourceId') === sourceId)
    );
    const eventId: unknown = newest?.get('externalEventId');
    return typeof eventId === 'string'
      ? this.findMirror(sourceId, eventId)
      : undefined;
  }

  public async knownStarts({
    linkId,
    links
  }: CalendarStoredMirror): Promise<readonly string[]> {
    const [kept, ...cards] = await Promise.all([
      linkId === undefined
        ? undefined
        : this.db.collection(PROJECTIONS).doc(linkId).get(),
      ...[...(links?.keys() ?? [])].map((mirrorId) =>
        this.db.collection(CANDIDATES).where('mirrorId', '==', mirrorId).get()
      )
    ]);
    return [
      kept?.get('startsAt') as unknown,
      ...cards.flatMap(({ docs }) =>
        docs
          .filter((card) =>
            OPEN_CANDIDATE_STATUSES.includes(card.get('status'))
          )
          .map((card): unknown => card.get('startsAt'))
      )
    ].filter((start): start is string => typeof start === 'string');
  }

  public async matchesManagedProjection(
    linkId: string,
    parsed: ParsedCalendarEntry,
    deleted = false
  ) {
    const appointment = await this.db
      .collection(APPOINTMENTS)
      .doc(linkId)
      .get();
    if (!appointment.exists) return { matches: false };
    const readVersion =
      appointment.updateTime === undefined
        ? undefined
        : {
            seconds: appointment.updateTime.seconds,
            nanoseconds: appointment.updateTime.nanoseconds
          };
    const stored = CalendarPilotAppointmentRecordSchema.safeParse(
      appointment.data()
    );
    if (!stored.success) {
      // One unreadable linked record sends its event to review; it must not
      // stop the batch. The version still guards the commit.
      warnUnreadableRecord('calendar_sync_appointment_unreadable');
      return {
        matches: false,
        unreadable: true as const,
        ...(readVersion === undefined ? {} : { readVersion })
      };
    }
    const data = stored.data;
    const shows = (entry: ParsedCalendarEntry): boolean =>
      entry.ok &&
      entry.kind === 'appointment' &&
      data['patientCode'] === entry.patientCode &&
      data['bookingKind'] === entry.bookingKind &&
      data['serviceId'] === entry.serviceId &&
      data['startsAt'] === entry.startsAt &&
      data['endsAt'] === entry.endsAt;
    const version = readVersion === undefined ? {} : { readVersion };
    if (data['status'] === 'cancelled')
      return { matches: deleted || !parsed.ok, ...version };
    return {
      matches: !deleted && shows(parsed),
      ...version,
      booking: parseCalendarEntry(
        {
          summary: formatSyntheticAppointmentTitle(data),
          start: { dateTime: data.startsAt },
          end: { dateTime: data.endsAt }
        },
        new Set([data.patientCode])
      )
    };
  }

  public async loadAdoptedBusy(
    linkId: string
  ): Promise<ParsedCalendarEntry | 'absent' | 'unreadable' | undefined> {
    const projection = await this.db.collection(PROJECTIONS).doc(linkId).get();
    if (!projection.exists) return 'absent';
    const data: Record<string, unknown> = projection.data() ?? {};
    if (data['kind'] !== 'busy') return undefined;
    const stored = CalendarPilotParsedEntrySchema.safeParse({
      ok: true,
      kind: 'busy',
      busyReason: data['busyReason'],
      displayLabel: data['displayLabel'],
      startsAt: data['startsAt'],
      endsAt: data['endsAt']
    });
    if (stored.success) return stored.data;
    warnUnreadableRecord('calendar_sync_projection_unreadable');
    return 'unreadable';
  }

  /** No busy time and no booking, readable or not, is kept under the link. */
  public async isReleasedLink(linkId: string): Promise<boolean> {
    const kept = await this.db.getAll(
      this.db.collection(PROJECTIONS).doc(linkId),
      this.db.collection(APPOINTMENTS).doc(linkId),
      this.db.collection(CLINIC_COLLECTIONS.appointments).doc(linkId)
    );
    return !kept.some((document) => document.exists);
  }

  public async hasPendingClinicProjection(
    appointmentId: string,
    readAt: CalendarSyncState['readAt']
  ): Promise<boolean> {
    const jobs = await this.projectionJobs(appointmentId);
    if (
      jobs.some(
        (job) =>
          ['pending', 'in_progress'].includes(String(job.get('status'))) &&
          !job.id.startsWith(CALENDAR_REVIEW_JOB_PREFIX)
      )
    )
      return true;
    // The reminder of the visit is another event.
    const settled = jobs.filter(
      (job) =>
        job.get('idempotencyKey') ===
          calendarEventIdForAppointment(appointmentId) &&
        isSettledSince(job, readAt)
    );
    return (
      settled.some((job) => didWriteCalendarEvent(job.data())) &&
      // Nobody writes what came after the one that was given up.
      !settled.some((job) => job.get('status') === 'dead_letter')
    );
  }

  /**
   * One query, so that a job is not missed between two while it ends. One field
   * needs no composite index, and one appointment has a handful of jobs.
   */
  private async projectionJobs(
    appointmentId: string
  ): Promise<readonly QueryDocumentSnapshot[]> {
    return (
      await this.db
        .collection(CLINIC_COLLECTIONS.outboxJobs)
        .where('appointmentId', '==', appointmentId)
        .get()
    ).docs.filter((job) => job.get('type') === 'calendar_projection_requested');
  }

  public async isBeingPutBack(
    appointmentId: string,
    readAt: CalendarSyncState['readAt']
  ): Promise<boolean> {
    return (await this.projectionJobs(appointmentId)).some(
      (job) =>
        job.get('retentionOperation') === 'restore' &&
        job.get('followUpSourceId') === undefined &&
        (['pending', 'in_progress'].includes(String(job.get('status'))) ||
          (didWriteCalendarEvent(job.data()) && isSettledSince(job, readAt)))
    );
  }

  public async findRemoval(
    appointmentId: string
  ): Promise<CalendarRemoval | undefined> {
    const appointment = await this.db
      .collection(CLINIC_COLLECTIONS.appointments)
      .doc(appointmentId)
      .get();
    if (!appointment.exists)
      return (await this.projectionJobs(appointmentId)).some(
        (job) =>
          job.get('appointmentStatus') === 'deleted' &&
          job.get('followUpSourceId') === undefined
      )
        ? { reason: 'deleted' }
        : undefined;
    const patientId: unknown = appointment.data()?.['patientId'];
    if (!isCalendarLinkId(patientId)) return undefined;
    const archivedAt: unknown = (
      await this.db.collection(CLINIC_COLLECTIONS.patients).doc(patientId).get()
    ).get('archivedAt');
    return typeof archivedAt === 'string'
      ? { reason: 'archived', patientId, archivedAt }
      : undefined;
  }

  public findReleasedTakeover(
    sourceId: string,
    externalEventId: string
  ): Promise<string | undefined> {
    return findReleasedTakeover(this.db, sourceId, externalEventId);
  }

  public async hasOtherEvent(
    sourceId: string,
    linkId: string,
    mirrorId: string
  ): Promise<boolean> {
    // The mirrors the reconciliation takes for the booking's events. One field
    // is enough to find them: a booking has a handful.
    const mirrors = await this.db
      .collection(CALENDAR_PILOT_COLLECTIONS.mirrors)
      .where('linkId', '==', linkId)
      .get();
    return mirrors.docs.some(
      (mirror) =>
        mirror.id !== mirrorId && mirror.data()['sourceId'] === sourceId
    );
  }

  public async isLinkOfAnotherEvent(
    linkId: string,
    externalEventId: string
  ): Promise<boolean> {
    // Of any source: the event may have been adopted while the same calendar
    // was read under another name.
    const mirrors = await this.db
      .collection(CALENDAR_PILOT_COLLECTIONS.mirrors)
      .where('linkId', '==', linkId)
      .get();
    const events = mirrors.docs.map(
      (mirror): unknown => mirror.data()['externalEventId']
    );
    if (events.includes(externalEventId)) return false;
    if (events.some((event) => typeof event !== 'string'))
      throw new Error('A calendar mirror does not say whose event it is.');
    return events.length > 0;
  }

  public async cardState(
    candidateId: string,
    sourceVersion: number
  ): Promise<CalendarCardState | undefined> {
    const card = await this.db.collection(CANDIDATES).doc(candidateId).get();
    if (!card.exists) return undefined;
    const { data } = CalendarPilotCandidateSyncRecordSchema.safeParse(
      card.data()
    );
    // An unreadable card may hold a decision.
    if (data === undefined) return 'decided';
    if (OPEN_CANDIDATE_STATUSES.includes(data.status))
      return data['sourceVersion'] === sourceVersion ? 'open' : 'closed';
    if (data.status !== 'superseded') return 'decided';
    if (isAskedOnceMore(data)) return undefined;
    return data.supersededReason === NEWER_REVISION_REASON
      ? 'closed'
      : 'decided';
  }

  public async isUnadoptedAddition(
    mirrorIds: readonly string[],
    get: (query: Query) => Promise<QuerySnapshot> = (query) => query.get()
  ): Promise<boolean> {
    // Whatever staff adopt closes a card of the event as accepted, corrections
    // included, and that card is never reopened. One field finds the cards: an
    // event has a handful.
    const found = await Promise.all(
      mirrorIds.map((mirrorId) =>
        get(this.db.collection(CANDIDATES).where('mirrorId', '==', mirrorId))
      )
    );
    const cards = found.flatMap((query) =>
      query.docs.map((card) => card.data())
    );
    return (
      cards.some((card) =>
        [
          'create_appointment',
          'create_block',
          // Its title said less, or nothing, when it was read first.
          'invalid_format',
          'unmatched'
        ].includes(String(card['kind']))
      ) &&
      // A card without a readable decision may be the accepted one.
      cards.every((card) => {
        const { data } = CalendarPilotCandidateSyncRecordSchema.safeParse(card);
        return data?.status !== undefined && data.status !== 'accepted';
      })
    );
  }

  public async loadAuthoritativeAppointment(
    appointmentId: string
  ): Promise<
    AuthoritativeAppointmentProjection | UnreadableAppointment | undefined
  > {
    const document = await this.db
      .collection(CLINIC_COLLECTIONS.appointments)
      .doc(appointmentId)
      .get();
    if (!document.exists) return undefined;
    const appointment = document.data();
    const fields = authoritativeFields(appointment);
    const version = document.updateTime;
    if (version === undefined)
      throw new Error('Calendar appointment read version is missing.');
    const readVersion = {
      seconds: version.seconds,
      nanoseconds: version.nanoseconds
    };
    if (fields === undefined) return { unreadable: true, readVersion };
    // An id that names no document would fail the read, and the whole sync.
    const patientId: unknown = appointment?.['patientId'];
    const [patient] = isCalendarLinkId(patientId)
      ? await this.db.getAll(
          this.db.collection(CLINIC_COLLECTIONS.patients).doc(patientId),
          { fieldMask: ['archivedAt'] }
        )
      : [];
    const isArchived =
      decideRetentionProjection(
        {},
        { appointment, patient: patient?.data() }
      ) === 'remove';
    return {
      appointmentId,
      ...fields,
      ...(isArchived ? { isArchived } : {}),
      readVersion
    };
  }

  public loadTakeover(
    sourceId: string,
    externalEventId: string
  ): Promise<{ readonly appointmentId: string } | undefined> {
    return findTakeover(this.db, sourceId, externalEventId);
  }

  public mayBeTakenOver(
    sourceId: string,
    externalEventId: string
  ): Promise<boolean> {
    return mayBeTakenOver(this.db, sourceId, externalEventId);
  }

  /** Some documents of one collection, by id; an id that is none is left out. */
  private async documents(
    collection: 'appointments' | 'patients' | 'calendar_event_takeovers',
    ids: readonly unknown[],
    fieldMask?: string[]
  ): Promise<ReadonlyMap<string, DocumentSnapshot>> {
    const references = [...new Set(ids)]
      .filter(isCalendarLinkId)
      .map((id) => this.db.collection(collection).doc(id));
    const found =
      references.length === 0
        ? []
        : await this.db.getAll(
            ...references,
            fieldMask === undefined ? {} : { fieldMask }
          );
    return new Map(found.map((document) => [document.id, document]));
  }

  /** Those of the events whose deletion the sync has read before. */
  private async deletedBefore(
    sourceId: string,
    eventIds: readonly string[]
  ): Promise<ReadonlySet<string>> {
    // One field needs no composite index, and takes 30 values at most.
    const chunks = Array.from(
      { length: Math.ceil(eventIds.length / 30) },
      (_, nth) => eventIds.slice(nth * 30, (nth + 1) * 30)
    );
    const found = await Promise.all(
      chunks.map((ids) =>
        this.db
          .collection(CALENDAR_PILOT_COLLECTIONS.mirrors)
          .where('externalEventId', 'in', ids)
          .get()
      )
    );
    return new Set(
      found
        .flatMap(({ docs }) => docs)
        .filter(
          (mirror) =>
            mirror.get('sourceId') === sourceId &&
            mirror.get('externalStatus') === 'cancelled'
        )
        .map((mirror) => String(mirror.get('externalEventId')))
    );
  }

  /**
   * The bookings with a refusal that is not done, whatever its last attempt
   * said, or with a change of the clinic that waits for the sync: what they
   * wait for may be one that no sync has read. A dead
   * letter stays one for good, so it counts until a later job made it good.
   */
  private async awaitedBookings(): Promise<readonly unknown[]> {
    const refusals = (
      await this.db
        .collection(CLINIC_COLLECTIONS.outboxJobs)
        .where('status', 'in', ['pending', 'in_progress', 'dead_letter'])
        .get()
    ).docs.filter(
      (job) =>
        job.id.startsWith(CALENDAR_REVIEW_JOB_PREFIX) ||
        job.get('lastError') === CALENDAR_CHANGE_UNREAD
    );
    const isGivenUp = (job: DocumentSnapshot) =>
      job.get('status') === 'dead_letter';
    return [
      ...refusals.filter((job) => !isGivenUp(job)),
      ...(await unresolvedFailedJobs(
        invariantStore(this.db),
        refusals.filter(isGivenUp)
      ))
    ].map((job): unknown => job.get('appointmentId'));
  }

  public async findUnlistedEvents({
    sourceId,
    from,
    to,
    now,
    listed
  }: Parameters<
    NonNullable<CalendarSyncRepository['findUnlistedEvents']>
  >[0]): Promise<readonly string[]> {
    const bookingFields = [
      'status',
      'startsAt',
      'patientId',
      'patientArchived'
    ];
    // A clinic event says its time in no mirror, so the booking tells. Ranges
    // over one field need no composite index.
    const [inWindow, awaited, adopted] = await Promise.all([
      this.db
        .collection(CLINIC_COLLECTIONS.appointments)
        .where('startsAt', '>=', from)
        .where('startsAt', '<', to)
        .select(...bookingFields)
        .get(),
      this.awaitedBookings().then((ids) =>
        this.documents(CLINIC_COLLECTIONS.appointments, ids, bookingFields)
      ),
      this.db.collection(PROJECTIONS).where('endsAt', '>', from).get()
    ]);
    // Its own event is listed for nearly every booking. The others may have one
    // that staff typed by hand, or none: an archived patient keeps no event.
    const bookings = [
      ...new Map([
        ...awaited,
        ...inWindow.docs.map((booking) => [booking.id, booking] as const)
      ]).values()
    ].filter(
      (booking) =>
        booking.exists &&
        !FREE_PROJECTED_STATUSES.includes(String(booking.get('status'))) &&
        !listed.has(calendarEventIdForAppointment(booking.id))
    );
    const [patients, takeovers] = await Promise.all([
      this.documents(
        CLINIC_COLLECTIONS.patients,
        bookings.map((booking): unknown => booking.get('patientId')),
        ['archivedAt']
      ),
      this.documents(
        CLINIC_COLLECTIONS.calendarTakeovers,
        bookings.map((booking) => booking.id)
      )
    ]);
    const clinicEvents = bookings.flatMap((booking) => {
      const patient = patients.get(String(booking.get('patientId')))?.data();
      if (
        decideRetentionProjection(
          {},
          { appointment: booking.data(), patient }
        ) === 'remove'
      )
        return [];
      const { data } = CalendarTakeoverLinkRecordSchema.safeParse(
        takeovers.get(booking.id)?.data()
      );
      const isTakenOver =
        data?.sourceId === sourceId &&
        (data.state === 'pending' || data.state === 'taken_over');
      return [
        {
          eventId: isTakenOver
            ? data.externalEventId
            : calendarEventIdForAppointment(booking.id),
          startsAt: String(booking.get('startsAt')),
          isAwaited: awaited.has(booking.id)
        }
      ];
    });
    // A busy time was adopted from Google and has the event its mirror names.
    const busyEvents = await Promise.all(
      adopted.docs
        .filter(
          (busy) =>
            busy.get('kind') === 'busy' && String(busy.get('startsAt')) < to
        )
        .map(async (busy) => {
          const mirrors = await this.db
            .collection(CALENDAR_PILOT_COLLECTIONS.mirrors)
            .where('linkId', '==', busy.id)
            .get();
          return mirrors.docs
            .filter((mirror) => mirror.get('sourceId') === sourceId)
            .map((mirror) => ({
              eventId: String(mirror.get('externalEventId')),
              startsAt: String(busy.get('startsAt')),
              isAwaited: false
            }));
        })
    );
    // An event with a mirror of an earlier pseudonym key is found twice.
    const events = [...clinicEvents, ...busyEvents.flat()];
    const candidates = events.filter(
      ({ eventId }, nth) =>
        !listed.has(eventId) &&
        nth === events.findIndex((event) => event.eventId === eventId)
    );
    // Only some are read on one day, those of visits that are over after the
    // others. Staff are asked about a deletion once, so an event that was read
    // as deleted never takes the place of one that was not. It is still read
    // when there is room: somebody may have put it back on a day far on.
    const deleted =
      candidates.length > MAX_CALENDAR_SYNC_MUTATIONS
        ? await this.deletedBefore(
            sourceId,
            candidates.map(({ eventId }) => eventId)
          )
        : new Set<string>();
    const unlisted = candidates
      .map((event) => ({
        ...event,
        rank: event.isAwaited
          ? 0
          : (event.startsAt >= now ? 1 : 2) +
            (deleted.has(event.eventId) ? 2 : 0)
      }))
      .sort(
        (one, other) =>
          one.rank - other.rank ||
          Date.parse(one.startsAt) - Date.parse(other.startsAt)
      );
    const left = unlisted
      .slice(MAX_CALENDAR_SYNC_MUTATIONS)
      .filter(({ rank }) => rank < 3).length;
    if (left > 0)
      warnUnreadableRecord('calendar_sync_unlisted_events_left', {
        count: left
      });
    return unlisted
      .slice(0, MAX_CALENDAR_SYNC_MUTATIONS)
      .map(({ eventId }) => eventId);
  }

  public commitSync(commit: CalendarSyncCommit): Promise<void> {
    if (commit.mutations.length > MAX_CALENDAR_SYNC_MUTATIONS)
      return Promise.reject(
        new Error('Calendar mutation batch exceeds its resource bound.')
      );
    return this.db.runTransaction(async (transaction) => {
      const configurationDocument = await transaction.get(this.configRef());
      if (!configurationDocument.exists)
        throw new Error('CAL-PILOT configuration is missing.');
      const configuration = parseCalendarPilotRecord(
        CalendarPilotSourceConfigurationSchema,
        configurationDocument.data()
      );
      if (
        configuration.activeSourceId !== commit.sourceId ||
        configuration.version !== commit.expectedSourceVersion
      )
        throw new Error('CAL-PILOT source generation changed.');

      const guards = commit.mutations.flatMap((mutation) =>
        mutation.appointmentGuard === undefined
          ? []
          : [mutation.appointmentGuard]
      );
      const appointmentIds = [
        ...new Set(guards.map((guard) => guard.appointmentId))
      ];
      const appointments =
        appointmentIds.length === 0
          ? []
          : await transaction.getAll(
              ...appointmentIds.map((id) =>
                this.db.collection(CLINIC_COLLECTIONS.appointments).doc(id)
              )
            );
      const liveAppointments = new Map(
        appointments.map((document) => [document.id, document])
      );
      for (const guard of guards) {
        const live = liveAppointments.get(guard.appointmentId);
        const data: Record<string, unknown> | undefined = live?.data();
        const expected = guard.expected;
        const version = expected?.readVersion ?? guard.unreadableVersion;
        const sameVersion =
          live?.exists === true &&
          live.updateTime?.seconds === version?.seconds &&
          live.updateTime?.nanoseconds === version?.nanoseconds;
        // An unreadable record has no fields to compare, only its version.
        const unchanged =
          expected !== undefined
            ? sameVersion &&
              data?.['status'] === expected.status &&
              data['startsAt'] === expected.startsAt &&
              data['bookingKind'] === expected.bookingKind
            : guard.unreadableVersion !== undefined
              ? sameVersion
              : live?.exists === false;
        if (!unchanged)
          throw new Error('Calendar appointment changed before sync commit.');
      }
      // Revalidate the exact pilot documents the projection match read.
      // Keyed by version too: two events reading different versions of one
      // document must both be revalidated, so the stale one fails the commit.
      const projectionGuards = [
        ...new Map(
          commit.mutations.flatMap((mutation) =>
            mutation.managedProjectionGuard === undefined
              ? []
              : [
                  [
                    `${mutation.managedProjectionGuard.linkId}:${mutation.managedProjectionGuard.readVersion?.seconds}:${mutation.managedProjectionGuard.readVersion?.nanoseconds}`,
                    mutation.managedProjectionGuard
                  ] as const
                ]
          )
        ).values()
      ];
      const projectionIds = [
        ...new Set(projectionGuards.map((guard) => guard.linkId))
      ];
      if (projectionGuards.length > 0) {
        const projections = new Map(
          (
            await transaction.getAll(
              ...projectionIds.map((id) =>
                this.db.collection(APPOINTMENTS).doc(id)
              )
            )
          ).map((document) => [document.id, document])
        );
        projectionGuards.forEach((guard) => {
          const live = projections.get(guard.linkId);
          const unchanged =
            guard.readVersion === undefined
              ? live?.exists === false
              : live?.exists === true &&
                live.updateTime?.seconds === guard.readVersion.seconds &&
                live.updateTime?.nanoseconds === guard.readVersion.nanoseconds;
          if (!unchanged)
            throw new Error('Calendar appointment changed before sync commit.');
        });
      }
      // A review links or releases the mirror in its own transaction. Reading
      // the mirrors here keeps this rewrite from dropping that link.
      const mirrorLinks = commit.mutations.flatMap((mutation) => [
        ...(mutation.mirrorLinks ?? [])
      ]);
      if (mirrorLinks.length > 0) {
        const stored = await transaction.getAll(
          ...mirrorLinks.map(([id]) =>
            this.db.collection(CALENDAR_PILOT_COLLECTIONS.mirrors).doc(id)
          )
        );
        // Same reading as findMirror: an unreadable link counts as none.
        if (
          mirrorLinks.some(
            ([, linkId], nth) => mirrorLink(stored[nth]?.data()) !== linkId
          )
        )
          throw new Error('Calendar mirror changed before sync commit.');
      }
      const releasedLinks = new Set(
        commit.mutations.flatMap((mutation) => mutation.releasedLinkIds ?? [])
      );
      if (releasedLinks.size > 0) {
        const kept = await transaction.getAll(
          ...[...releasedLinks].flatMap((id) => [
            this.db.collection(PROJECTIONS).doc(id),
            this.db.collection(APPOINTMENTS).doc(id)
          ])
        );
        if (kept.some((document) => document.exists))
          throw new Error('Calendar mirror changed before sync commit.');
      }
      // Staff may have added one of these events since it was read as refused,
      // and then what happened to it is a question about what they added.
      const stillUnadopted = await Promise.all(
        commit.mutations.flatMap(({ unadoptedMirrorIds }) =>
          unadoptedMirrorIds === undefined
            ? []
            : [
                this.isUnadoptedAddition(unadoptedMirrorIds, (query) =>
                  transaction.get(query)
                )
              ]
        )
      );
      if (stillUnadopted.includes(false))
        throw new Error('Calendar card changed before sync commit.');
      // The worker may have given up one of these events since it was read as a
      // booking's own, and then nobody could decide what happened to it.
      const stillTakenOver = await Promise.all(
        commit.mutations.flatMap(({ mirror, takenOverBy }) =>
          takenOverBy === undefined
            ? []
            : [
                findTakeover(
                  this.db,
                  commit.sourceId,
                  mirror.externalEventId,
                  (reference) => transaction.get(reference)
                ).then((found) => found?.appointmentId === takenOverBy)
              ]
        )
      );
      // Nor may a booking have taken over one that was deleted with nothing kept.
      const takenOverSince = await Promise.all(
        commit.mutations.flatMap(({ mirror, isNotTakenOver }) =>
          isNotTakenOver === true
            ? [
                mayBeTakenOver(
                  this.db,
                  commit.sourceId,
                  mirror.externalEventId,
                  (reference) => transaction.get(reference)
                )
              ]
            : []
        )
      );
      if (stillTakenOver.includes(false) || takenOverSince.includes(true))
        throw new Error('Calendar takeover changed before sync commit.');
      const removals = await Promise.all(
        commit.mutations.flatMap((mutation) =>
          mutation.removesAgain === undefined
            ? []
            : [
                this.readRemoval(
                  commit.sourceId,
                  mutation,
                  mutation.removesAgain,
                  transaction
                )
              ]
        )
      );
      const candidateDocuments = await Promise.all(
        commit.mutations
          .filter((mutation) => mutation.candidate !== undefined)
          .map((mutation) =>
            transaction.get(
              this.db
                .collection(CANDIDATES)
                .doc(mutation.candidate!.candidateId)
            )
          )
      );
      // An unreadable candidate is left exactly as stored: it may hold a
      // decision. The review list tells staff that some entries are missing.
      const existingCandidates = new Map(
        candidateDocuments
          .filter((document) => document.exists)
          .map((document) => {
            const stored = CalendarPilotCandidateSyncRecordSchema.safeParse(
              document.data()
            );
            if (!stored.success)
              warnUnreadableRecord('calendar_sync_candidate_unreadable');
            return [
              document.id,
              stored.success ? stored.data : UNREADABLE_CANDIDATE
            ] as const;
          })
      );

      // A new card asks staff about a booking's event again, so what they
      // refused about an earlier state of it may not reach Google any more. Only
      // the jobs of those refusals: what the clinic changes itself still goes
      // out. A job that is being sent looks again before its next attempt. One
      // field finds them, a booking has a handful.
      const askedAgainAt = new Map(
        commit.mutations.flatMap((mutation) =>
          mutation.candidate === undefined ||
          mutation.candidate.kind === 'unmatched' ||
          mutation.appointmentGuard === undefined ||
          existingCandidates.has(mutation.candidate.candidateId)
            ? []
            : [
                [
                  mutation.appointmentGuard.appointmentId,
                  mutation.candidate.createdAt
                ] as const
              ]
        )
      );
      const outdatedRefusals = (
        await Promise.all(
          [...askedAgainAt].map(async ([appointmentId, settledAt]) => {
            const jobs = await transaction.get(
              this.db
                .collection(CLINIC_COLLECTIONS.outboxJobs)
                .where('appointmentId', '==', appointmentId)
            );
            return jobs.docs
              .filter(
                (job) =>
                  job.id.startsWith(CALENDAR_REVIEW_JOB_PREFIX) &&
                  job.data()['status'] === 'pending'
              )
              .map((job) => ({ job: job.ref, settledAt }));
          })
        )
      ).flat();

      const supersededAt = new Map(
        commit.mutations.flatMap((mutation) =>
          mutation.supersedesCandidateId === undefined
            ? []
            : [
                [
                  mutation.supersedesCandidateId,
                  mutation.mirror.updatedAt
                ] as const
              ]
        )
      );
      const replaced = commit.mutations.flatMap(
        ({ mirror, replacesMirrorIds = [] }) =>
          replacesMirrorIds.map((mirrorId) => ({ mirrorId, mirror }))
      );
      for (const { mirrorId, mirror } of replaced)
        for (const card of (
          await transaction.get(
            this.db.collection(CANDIDATES).where('mirrorId', '==', mirrorId)
          )
        ).docs)
          supersededAt.set(card.id, mirror.updatedAt);
      const supersededDocuments = await Promise.all(
        [...supersededAt.keys()].map((candidateId) =>
          transaction.get(this.db.collection(CANDIDATES).doc(candidateId))
        )
      );

      const suggestionLookupReads = await Promise.all(
        commit.mutations.map(async (mutation) => {
          if (
            mutation.candidate?.kind !== 'unmatched' ||
            mutation.suggestionContact === undefined
          )
            return undefined;
          const lookupId = opaqueLookupIdentity(
            mutation.suggestionContact.phoneDigits,
            mutation.suggestionContact.birthMonthDay
          );
          const lookup = await transaction.get(
            this.db.collection(PATIENT_LOOKUP_INDEX).doc(lookupId)
          );
          const ids = indexedPatientIds(lookup.data());
          // The index keeps archived patients' IDs (PR #208), so several IDs
          // can still mean a single active patient. A malformed ID means a
          // corrupt entry: fail closed rather than guess around it.
          return ids.length === 0 ||
            ids.length > MAX_SUGGESTION_PATIENT_READS ||
            ids.some((id) => !/^[A-Za-z0-9_-]{1,128}$/.test(id))
            ? undefined
            : { candidateId: mutation.candidate.candidateId, patientIds: ids };
        })
      );
      // Contact suggestions are optional hints, not patient selection. Never
      // truncate an index and guess; omit any hint whose complete candidate
      // set cannot fit this transaction's fixed read budget.
      const patientBudget = new Set<string>();
      const boundedSuggestionReads = suggestionLookupReads.map((read) => {
        if (read === undefined) return undefined;
        const added = read.patientIds.filter((id) => !patientBudget.has(id));
        if (patientBudget.size + added.length > MAX_SUGGESTION_PATIENT_READS)
          return undefined;
        for (const id of added) patientBudget.add(id);
        return read;
      });
      const patientIdsToRead = [...patientBudget];
      const patientDocuments =
        patientIdsToRead.length === 0
          ? []
          : await transaction.getAll(
              ...patientIdsToRead.map((patientId) =>
                this.db.collection(CLINIC_COLLECTIONS.patients).doc(patientId)
              )
            );
      const activePatientIds = new Set(
        patientDocuments.flatMap((patient) => {
          const data = patient.data();
          return patient.exists && data?.['archivedAt'] == null
            ? [patient.id]
            : [];
        })
      );
      // Suggest only when exactly one indexed ID is an existing, non-archived
      // patient; zero or several active patients leave the choice to staff.
      const suggestions = new Map(
        boundedSuggestionReads.flatMap((read) => {
          if (read === undefined) return [];
          const active = read.patientIds.filter((patientId) =>
            activePatientIds.has(patientId)
          );
          const [patientId] = active;
          return active.length === 1 && patientId !== undefined
            ? [[read.candidateId, { patientId }] as const]
            : [];
        })
      );

      // Inspect the live clock after all reads and immediately before writes.
      if (this.workerLease !== undefined)
        assertCalendarPilotWorkerLease(
          parseCalendarPilotRecord(
            CalendarPilotLeaseConfigurationRecordSchema,
            configurationDocument.data()
          ),
          this.workerLease
        );
      for (const { job, settledAt } of outdatedRefusals)
        transaction.update(job, {
          status: 'completed',
          needsOperator: false,
          leaseExpiresAt: null,
          lastError: CALENDAR_JOB_NOT_SENT,
          settledAt
        });
      // Every open status is fenced to the mirror's ETag at review, so each
      // one is closed; a decided candidate keeps its decision.
      for (const document of supersededDocuments) {
        const data = document.data();
        if (
          data === undefined ||
          !OPEN_CANDIDATE_STATUSES.includes(data['status']) ||
          typeof data['expectedVersion'] !== 'number' ||
          typeof data['kind'] !== 'string'
        )
          continue;
        const occurredAt = supersededAt.get(document.id)!;
        transaction.update(document.ref, {
          status: 'superseded',
          expectedVersion: data['expectedVersion'] + 1,
          reviewedBy: SYNC_WORKER_ACTOR,
          reviewedAt: occurredAt,
          supersededReason: NEWER_REVISION_REASON,
          titlePrefill: FieldValue.delete()
        });
        transaction.create(this.db.collection(AUDITS).doc(randomUUID()), {
          action: CALENDAR_INBOUND_AUDIT_ACTIONS.superseded,
          actorId: SYNC_WORKER_ACTOR,
          candidateId: document.id,
          kind: data['kind'],
          occurredAt
        });
      }
      for (const write of removals) write();
      for (const { mirrorId } of replaced)
        transaction.update(
          this.db.collection(CALENDAR_PILOT_COLLECTIONS.mirrors).doc(mirrorId),
          {
            linkId: FieldValue.delete(),
            continuesEventId: FieldValue.delete()
          }
        );
      for (const mutation of commit.mutations) {
        transaction.set(
          this.db
            .collection(CALENDAR_PILOT_COLLECTIONS.mirrors)
            .doc(mutation.mirror.mirrorId),
          mutation.mirror
        );
        if (mutation.candidate !== undefined) {
          const candidateRef = this.db
            .collection(CANDIDATES)
            .doc(mutation.candidate.candidateId);
          const existingCandidate = existingCandidates.get(
            mutation.candidate.candidateId
          );
          const suggestion = suggestions.get(mutation.candidate.candidateId);
          if (existingCandidate === undefined) {
            transaction.create(
              candidateRef,
              publicCandidate(
                mutation.candidate,
                suggestion,
                mutation.unmatchedRange ?? mutation.proposedRange,
                mutation.mirror.externalStatus === 'cancelled'
              )
            );
            transaction.create(this.db.collection(AUDITS).doc(randomUUID()), {
              action:
                mutation.candidate.kind === 'unmatched'
                  ? CALENDAR_INBOUND_AUDIT_ACTIONS.unmatched
                  : CALENDAR_INBOUND_AUDIT_ACTIONS.candidateCreated,
              candidateId: mutation.candidate.candidateId,
              kind: mutation.candidate.kind,
              occurredAt: mutation.candidate.createdAt
            });
          } else if (isAskedOnceMore(existingCandidate)) {
            transaction.set(
              candidateRef,
              publicCandidate(
                mutation.candidate,
                suggestion,
                mutation.unmatchedRange ?? mutation.proposedRange,
                mutation.mirror.externalStatus === 'cancelled'
              )
            );
            transaction.create(this.db.collection(AUDITS).doc(randomUUID()), {
              action: CALENDAR_INBOUND_AUDIT_ACTIONS.candidateCreated,
              candidateId: mutation.candidate.candidateId,
              kind: mutation.candidate.kind,
              occurredAt: mutation.candidate.createdAt
            });
          }
        }
      }

      const sourceUpdate = {
        ...(commit.nextSyncToken === undefined
          ? {}
          : { syncToken: commit.nextSyncToken }),
        ...(commit.completedAt === undefined
          ? {}
          : {
              lastSyncedAt: commit.completedAt,
              lastErrorCode: null,
              ...(commit.fullSync ? { lastFullSyncAt: commit.completedAt } : {})
            })
      };
      if (Object.keys(sourceUpdate).length > 0)
        transaction.update(
          this.db.collection(SOURCES).doc(commit.sourceId),
          sourceUpdate
        );
      if (commit.completedAt !== undefined)
        transaction.update(this.configRef(), {
          health: 'healthy',
          lastSuccessfulSyncAt: commit.completedAt,
          nextScheduledSyncAt: new Date(
            Date.parse(commit.completedAt) + 5 * 60_000
          ).toISOString()
        });
    });
  }

  /**
   * Queues the removal of an event that was put back, as the clinic itself does
   * when it deletes the booking or archives the patient. Reads what that rests
   * on and gives back the writes, which come after every read.
   */
  private async readRemoval(
    sourceId: string,
    { mirror, appointmentGuard }: CalendarMirrorMutation,
    { jobId, removal, isTyped }: CalendarRemovesAgain,
    transaction: Transaction
  ): Promise<() => void> {
    const appointmentId = appointmentGuard?.appointmentId;
    if (appointmentId === undefined)
      throw new Error('Calendar removal names no appointment.');
    const jobRef = this.db.collection(CLINIC_COLLECTIONS.outboxJobs).doc(jobId);
    const isKnown = (await transaction.get(jobRef)).exists;
    if (removal.reason === 'archived') {
      const patient = await transaction.get(
        this.db.collection(CLINIC_COLLECTIONS.patients).doc(removal.patientId)
      );
      if (patient.get('archivedAt') !== removal.archivedAt)
        throw new Error('Calendar patient changed before sync commit.');
    }
    if (
      isTyped &&
      (await findReleasedTakeover(
        this.db,
        sourceId,
        mirror.externalEventId,
        (reference) => transaction.get(reference)
      )) !== appointmentId
    )
      throw new Error('Calendar takeover changed before sync commit.');
    return () => {
      if (isKnown) return;
      const occurredAt = mirror.updatedAt;
      const auditId = randomUUID();
      transaction.create(jobRef, {
        type: 'calendar_projection_requested',
        appointmentId,
        appointmentStatus:
          removal.reason === 'deleted'
            ? 'deleted'
            : appointmentGuard?.expected?.status,
        ...(removal.reason === 'archived'
          ? {
              retentionOperation: 'archive',
              retentionArchivedAt: removal.archivedAt
            }
          : {}),
        correlationId: jobId,
        causationId: auditId,
        idempotencyKey: calendarEventIdForAppointment(appointmentId),
        status: 'pending',
        attempts: 0,
        createdAt: occurredAt,
        nextAttemptAt: occurredAt
      });
      // The booking has the event staff had typed once more, until the job
      // removes it as it did before.
      if (isTyped)
        transaction.update(
          this.db
            .collection(CLINIC_COLLECTIONS.calendarTakeovers)
            .doc(appointmentId),
          {
            state: 'taken_over',
            lastEtag: mirror.etag,
            updatedAt: occurredAt
          }
        );
      transaction.create(this.db.collection(AUDITS).doc(auditId), {
        action: CALENDAR_INBOUND_AUDIT_ACTIONS.projectionRemovedAgain,
        actorId: SYNC_WORKER_ACTOR,
        appointmentId,
        reason: removal.reason,
        occurredAt
      });
    };
  }

  public clearSyncToken(
    sourceId: string,
    expectedSourceVersion: number,
    occurredAt: string
  ): Promise<void> {
    return this.db.runTransaction(async (transaction) => {
      const configuration = await transaction.get(this.configRef());
      if (!configuration.exists)
        throw new Error('CAL-PILOT source generation changed.');
      const configurationData = parseCalendarPilotRecord(
        CalendarPilotSourceConfigurationSchema,
        configuration.data()
      );
      if (
        configurationData.activeSourceId !== sourceId ||
        configurationData.version !== expectedSourceVersion
      )
        throw new Error('CAL-PILOT source generation changed.');
      if (this.workerLease !== undefined)
        assertCalendarPilotWorkerLease(
          parseCalendarPilotRecord(
            CalendarPilotLeaseConfigurationRecordSchema,
            configuration.data()
          ),
          this.workerLease
        );
      transaction.update(this.db.collection(SOURCES).doc(sourceId), {
        syncToken: null,
        lastFullSyncAt: null,
        lastErrorCode: 'sync_token_expired'
      });
      transaction.create(this.db.collection(AUDITS).doc(randomUUID()), {
        action: CALENDAR_INBOUND_AUDIT_ACTIONS.goneRecovered,
        sourceId,
        occurredAt
      });
    });
  }

  public async findSource(
    sourceId: string
  ): Promise<CalendarSourceRecord | undefined> {
    const document = await this.db.collection(SOURCES).doc(sourceId).get();
    if (!document.exists) return undefined;
    const data = parseCalendarPilotRecord(
      CalendarPilotSourceRecordSchema,
      document.data()
    );
    return {
      sourceId,
      displayName: String(data['displayName']),
      enabled: data['enabled'] === true
    };
  }

  public async savePreflight(
    result: CalendarSourcePreflightResult
  ): Promise<void> {
    await this.db
      .collection(PREFLIGHTS)
      .doc(result.preflightId)
      .set({
        ...result,
        status: result.readable && result.writable ? 'passed' : 'failed'
      });
  }

  public async findPreflight(
    preflightId: string
  ): Promise<CalendarSourcePreflightResult | undefined> {
    const document = await this.db
      .collection(PREFLIGHTS)
      .doc(preflightId)
      .get();
    return document.exists
      ? parseCalendarPilotRecord(
          CalendarSourcePreflightResponseSchema,
          document.data()
        )
      : undefined;
  }

  public activate(input: {
    readonly sourceId: string;
    readonly expectedVersion: number;
    readonly preflightId: string;
    readonly activatedAt: string;
  }): Promise<CalendarSourceSwitchResult> {
    return this.db.runTransaction(async (transaction) => {
      const document = await transaction.get(this.configRef());
      if (!document.exists)
        throw new Error('CAL-PILOT configuration is missing.');
      const configuration = parseCalendarPilotRecord(
        CalendarPilotSourceConfigurationSchema,
        document.data()
      );
      if (configuration.version !== input.expectedVersion)
        throw new Error('CAL-PILOT source generation changed.');
      if (hasCalendarPilotWorkerLease(configuration))
        throw new Error('CAL-PILOT worker lease is held.');
      transaction.update(this.configRef(), {
        activeSourceId: input.sourceId,
        previousSourceId: configuration.activeSourceId,
        version: configuration.version + 1,
        health: 'syncing',
        lastSuccessfulSyncAt: null
      });
      return {
        activeSourceId: input.sourceId,
        previousSourceId: configuration.activeSourceId,
        version: configuration.version + 1
      };
    });
  }
}
