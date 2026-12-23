import { createHash, randomUUID } from 'node:crypto';

import type { z } from 'zod';
import {
  CalendarAvailabilityResponseSchema,
  CalendarPilotAppointmentIdentityRecordSchema,
  CalendarPilotAppointmentRecordSchema,
  CalendarPilotAvailabilityOverlapRecordSchema,
  CalendarPilotAvailabilityRecordSchema,
  CalendarPilotCandidateRecordSchema,
  CalendarPilotGuardRecordSchema,
  CalendarPilotConfigurationRecordSchema,
  CalendarPilotEnabledRecordSchema,
  CalendarPilotIdempotencyRecordSchema,
  CalendarPilotMirrorReviewRecordSchema,
  CalendarPilotSourceSummaryRecordSchema,
  CalendarSourceCommandResponseSchema,
  CalendarSourcePreflightResponseSchema,
  ReviewCalendarCandidateResponseSchema,
  SyntheticAppointmentCommandResponseSchema,
  SyntheticPatientSummarySchema,
  MAX_SCHEDULE_CLOSURES,
  hasCalendarPilotWorkerLease,
  isUtcIsoTimestamp,
  parseCalendarPilotRecord
} from '@beauessence/contracts';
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
import {
  OPEN_STATUSES,
  SLOT_DURATION_MINUTES,
  formatBusyTitle,
  formatSyntheticAppointmentTitle,
  closuresForCalendarBlock,
  internalTestSlotGeneration,
  parseCalendarEntry,
  taipeiCalendarDate,
  withCalendarClosures,
  type ParsedCalendarEntry,
  type ScheduleClosure
} from '@beauessence/domain';
import {
  FieldValue,
  type DocumentData,
  type DocumentReference,
  type DocumentSnapshot,
  type Firestore,
  type QueryDocumentSnapshot,
  type Transaction
} from 'firebase-admin/firestore';

import type {
  CalendarCandidateReviewCommand,
  CalendarCandidateCorrectionCommand,
  CalendarPilotRepositoryPort,
  CalendarSourceCommand
} from '../calendar/calendar-pilot.repository-port.js';
import {
  ConflictError,
  ServiceUnavailableError
} from '../platform/errors/api-error.js';
import { publishScheduleIdempotency } from '../idempotency/schedule-idempotency.js';
import { explainCalendarOrphans } from '../schedule/schedule-orphan-error.js';
import { explainCalendarOverlap } from '../schedule/schedule-overlap-error.js';
import type { ScheduleRepositoryPort } from '../schedule/schedule.repository-port.js';
import { FirestoreScheduleRepository } from './schedule.repository.js';

/** Who is adopting, for the schedule publication that adoption may cause. */
interface AdoptionReview {
  readonly actorId: string;
  readonly actorRole: string;
  readonly idempotencyKey: string;
}

const COLLECTIONS = {
  configuration: 'calendar_pilot_configuration',
  sources: 'calendar_pilot_sources',
  preflights: 'calendar_pilot_preflights',
  candidates: 'calendar_pilot_candidates',
  mirrors: 'calendar_pilot_mirrors',
  projections: 'calendar_pilot_projections',
  blocks: 'calendar_pilot_availability_blocks',
  appointments: 'calendar_pilot_appointments',
  patientGuards: 'calendar_pilot_patient_guards',
  patients: 'calendar_pilot_patients',
  idempotency: 'calendar_pilot_idempotency',
  audits: 'calendar_pilot_audit_events',
  outbox: 'calendar_pilot_outbox'
} as const;

const CANDIDATE_LIST_LIMIT = 100;
// Read past the page so unreadable records do not use up its places.
const CANDIDATE_READ_LIMIT = 150;
// Cards of an earlier source stay stored after a switch. The queue reads past
// them, up to this many pages, so the read stays bounded.
const CANDIDATE_READ_PAGES = 10;
const LINKED_APPOINTMENT_KINDS: ReadonlySet<string> = new Set([
  'update_appointment',
  'cancel_appointment',
  'conflict'
]);

type ConfigurationRecord = z.infer<
  typeof CalendarPilotConfigurationRecordSchema
>;

type CandidateRecord = z.infer<typeof CalendarPilotCandidateRecordSchema>;

interface IdempotencyRecord<T> {
  readonly fingerprint: string;
  readonly response: T;
}

export function parsePilotIdempotencyRecord<T>(
  data: unknown,
  responseSchema: z.ZodType<T>
): IdempotencyRecord<T> {
  if (data === null || typeof data !== 'object' || Array.isArray(data))
    throw new ConflictError();
  const record = data as {
    readonly fingerprint?: unknown;
    readonly response?: unknown;
  };
  if (
    typeof record.fingerprint !== 'string' ||
    record.fingerprint.length === 0 ||
    !('response' in record) ||
    record.response === undefined
  )
    throw new ConflictError();
  parseCalendarPilotRecord(CalendarPilotIdempotencyRecordSchema, data);
  return {
    fingerprint: record.fingerprint,
    response: parseCalendarPilotRecord(responseSchema, record.response)
  };
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function documentData<T>(schema: z.ZodType<T>, doc: DocumentSnapshot): T {
  if (!doc.exists) throw new ConflictError();
  return parseCalendarPilotRecord(schema, doc.data());
}

function assertActive(configuration: ConfigurationRecord, now: string): void {
  if (Date.parse(now) >= Date.parse(configuration.expiresAt))
    throw new ServiceUnavailableError();
}

function assertPilotEnabled(configuration: ConfigurationRecord): void {
  if (!configuration.inboundEnabled || !configuration.outboundEnabled)
    throw new ServiceUnavailableError();
}

function addThirtyMinutes(startsAt: string): string {
  return new Date(Date.parse(startsAt) + 30 * 60_000).toISOString();
}

function validateSyntheticAppointment(
  command: Pick<
    CreateSyntheticAppointmentRequest,
    'patientCode' | 'bookingKind' | 'serviceId' | 'startsAt'
  >
): { readonly startsAt: string; readonly endsAt: string } {
  const endsAt = addThirtyMinutes(command.startsAt);
  const parsed = parseCalendarEntry(
    {
      summary: formatSyntheticAppointmentTitle(command),
      start: { dateTime: command.startsAt },
      end: { dateTime: endsAt }
    },
    new Set([command.patientCode])
  );
  if (!parsed.ok || parsed.kind !== 'appointment') throw new ConflictError();
  return { startsAt: parsed.startsAt, endsAt: parsed.endsAt };
}

function sourceSummary(
  document: DocumentSnapshot,
  configuration: ConfigurationRecord
): CalendarSourceSummary {
  const data = documentData(CalendarPilotSourceSummaryRecordSchema, document);
  return {
    sourceId: document.id,
    displayName: String(data['displayName']),
    state:
      document.id === configuration.activeSourceId
        ? 'active'
        : data['state'] === 'error'
          ? 'error'
          : 'standby',
    active: document.id === configuration.activeSourceId,
    previous: document.id === configuration.previousSourceId,
    version: configuration.version,
    lastSyncedAt:
      typeof data['lastSyncedAt'] === 'string' ? data['lastSyncedAt'] : null,
    lastErrorCode:
      typeof data['lastErrorCode'] === 'string' ? data['lastErrorCode'] : null
  };
}

/** Server-only Firestore adapter. Browser rules deny all direct access. */
export class FirestoreCalendarPilotRepository implements CalendarPilotRepositoryPort {
  public constructor(
    private readonly db: Firestore,
    private readonly schedules: ScheduleRepositoryPort = new FirestoreScheduleRepository(
      db
    ),
    /** The gate `POST /v1/schedule/publish` runs: throws while bookings are off. */
    private readonly assertScheduleWritable: (nowUtc: string) => void = () =>
      undefined
  ) {}

  /**
   * Adopting a busy event closes that time for customers by publishing the
   * clinic schedule with the event's closures, inside the review transaction
   * (SCHEDULE-CLOSURE-2026-12-17). Call it after every other read and before
   * the first write. Nothing to remove and nothing published is a no-op.
   */
  private async publishClosures(
    transaction: Transaction,
    candidate: CandidateRecord,
    calendarBlockId: string,
    closures: readonly ScheduleClosure[],
    review: AdoptionReview,
    occurredAt: string
  ): Promise<void> {
    const published = await this.schedules.readPublished(transaction);
    if (published.schedule === null) {
      if (closures.length > 0)
        throw new ConflictError(undefined, 'CALENDAR_SCHEDULE_NOT_PUBLISHED');
      return;
    }
    const draft = withCalendarClosures(
      published.schedule,
      calendarBlockId,
      closures,
      taipeiCalendarDate(occurredAt)
    );
    if (draft === published.schedule) return;
    this.assertScheduleWritable(occurredAt);
    if ((draft.closures?.length ?? 0) > MAX_SCHEDULE_CLOSURES)
      throw new ConflictError(undefined, 'SCHEDULE_CLOSURES_FULL');
    try {
      await this.schedules.publish(
        {
          draft,
          expectedVersion: published.publishedVersion,
          slotGeneration: internalTestSlotGeneration(occurredAt),
          audit: {
            actorId: review.actorId,
            actorRole: review.actorRole,
            correlationId: `calendar_${randomUUID()}`,
            source: 'api',
            reasonCode: 'calendar_adoption',
            policyVersion: null
          },
          requestedAt: occurredAt,
          idempotency: publishScheduleIdempotency({
            key: `calendar:${candidate.candidateId}:${review.idempotencyKey}`,
            actorId: review.actorId,
            expectedVersion: published.publishedVersion,
            schedule: draft
          })
        },
        transaction
      );
    } catch (error) {
      throw explainCalendarOrphans(explainCalendarOverlap(error));
    }
  }

  private configurationRef() {
    return this.db.collection(COLLECTIONS.configuration).doc('active');
  }

  private async configuration(): Promise<ConfigurationRecord> {
    return documentData(
      CalendarPilotConfigurationRecordSchema,
      await this.configurationRef().get()
    );
  }

  public async getStatus(now: string): Promise<CalendarSyncStatus> {
    const configuration = await this.configuration();
    const [sourceDocument, pending, conflicts] = await Promise.all([
      this.db
        .collection(COLLECTIONS.sources)
        .doc(configuration.activeSourceId)
        .get(),
      this.db
        .collection(COLLECTIONS.candidates)
        .where('status', '==', 'pending')
        .where('sourceVersion', '==', configuration.version)
        .count()
        .get(),
      this.db
        .collection(COLLECTIONS.candidates)
        .where('status', '==', 'conflict')
        .where('sourceVersion', '==', configuration.version)
        .count()
        .get()
    ]);
    const expired = Date.parse(now) >= Date.parse(configuration.expiresAt);
    return {
      health: expired ? 'expired' : configuration.health,
      activeSource: sourceDocument.exists
        ? sourceSummary(sourceDocument, configuration)
        : null,
      lastSuccessfulSyncAt: configuration.lastSuccessfulSyncAt ?? null,
      nextScheduledSyncAt: expired
        ? null
        : (configuration.nextScheduledSyncAt ?? null),
      pendingCandidateCount: pending.data().count,
      conflictCount: conflicts.data().count,
      expiresAt: configuration.expiresAt
    };
  }

  public async listSources(): Promise<readonly CalendarSourceSummary[]> {
    const [configuration, sources] = await Promise.all([
      this.configuration(),
      this.db.collection(COLLECTIONS.sources).where('enabled', '==', true).get()
    ]);
    return sources.docs.map((document) =>
      sourceSummary(document, configuration)
    );
  }

  public async listCandidates(): Promise<readonly CalendarChangeCandidate[]> {
    // Changes that act on an appointment come first, so a long run of
    // unmatched events cannot push them out of the page. Both reads use the
    // same (status, createdAt) index. A card of an earlier source version can
    // no longer be answered, so it is left out before the limit applies.
    const { version } = await this.configuration();
    const queue = async (statuses: string[]) => {
      const query = this.db
        .collection(COLLECTIONS.candidates)
        .where('status', 'in', statuses)
        .orderBy('createdAt', 'asc')
        .limit(CANDIDATE_READ_LIMIT);
      const current: QueryDocumentSnapshot[] = [];
      let page = await query.get();
      for (let read = 1; ; read += 1) {
        current.push(
          ...page.docs.filter((document) => {
            const stored: unknown = document.data()['sourceVersion'];
            // An unreadable version stays in, so it is still reported below.
            return typeof stored !== 'number' || stored === version;
          })
        );
        const last = page.docs.at(-1);
        const complete =
          last === undefined ||
          page.docs.length < CANDIDATE_READ_LIMIT ||
          current.length >= CANDIDATE_READ_LIMIT;
        if (!complete && read === CANDIDATE_READ_PAGES)
          console.warn(
            JSON.stringify({
              severity: 'WARNING',
              event: 'calendar_candidate_list_incomplete'
            })
          );
        if (complete || read === CANDIDATE_READ_PAGES)
          return { docs: current.slice(0, CANDIDATE_READ_LIMIT) };
        page = await query.startAfter(last).get();
      }
    };
    const [actionable, unmatched] = await Promise.all([
      queue(['pending', 'conflict']),
      queue(['unmatched'])
    ]);
    const seen = new Set<string>();
    const documents = [...actionable.docs, ...unmatched.docs].filter(
      (document) => !seen.has(document.id) && seen.add(document.id)
    );
    const detectedStarts = new Map<string, string>();
    const readableEntries = new Set<string>();
    const readable = documents.flatMap((document) => {
      // One unreadable candidate is left out; it must not fail the list.
      const stored = CalendarPilotCandidateRecordSchema.strip().safeParse(
        document.exists ? document.data() : undefined
      );
      if (!stored.success) {
        console.warn(
          JSON.stringify({
            severity: 'WARNING',
            event: 'calendar_candidate_unreadable'
          })
        );
        return [];
      }
      const {
        mirrorId: _mirrorId,
        expectedEtag: _expectedEtag,
        parsed,
        previousParsed: _previousParsed,
        localRecordId: _local,
        appointmentStatusAtDetection: _statusAtDetection,
        appointmentStartsAtAtDetection: startsAtAtDetection,
        appointmentPatientName: _storedPatientName,
        sourceId: _sourceId,
        ...publicRecord
      } = stored.data;
      if (startsAtAtDetection !== undefined)
        detectedStarts.set(publicRecord.candidateId, startsAtAtDetection);
      if (parsed.ok) readableEntries.add(publicRecord.candidateId);
      return [publicRecord];
    });
    const candidates = readable.slice(0, CANDIDATE_LIST_LIMIT);
    // Clinic-managed update/cancel/conflict candidates read the clinic time and
    // patient name from the linked appointment. Their title is not a CAL-PILOT
    // title, so their entry does not parse; a CAL-PILOT one of these kinds always
    // does, and links into calendar_pilot_appointments, not appointments.
    const linkedAppointmentId = (
      candidate: (typeof candidates)[number]
    ): string | undefined =>
      LINKED_APPOINTMENT_KINDS.has(candidate.kind) &&
      !readableEntries.has(candidate.candidateId) &&
      typeof candidate.appointmentId === 'string'
        ? candidate.appointmentId
        : undefined;
    const linkedAppointmentIds = [
      ...new Set(
        candidates.flatMap((candidate) => linkedAppointmentId(candidate) ?? [])
      )
    ];
    // Enrichment reads are best-effort: a rejected read leaves the candidate
    // without a clinic time or name instead of failing the whole list.
    const readAll = async (
      references: DocumentReference[],
      // Read only the fields the review card uses, not the whole document.
      fieldMask: string[]
    ): Promise<DocumentSnapshot[]> =>
      references.length === 0
        ? []
        : this.db.getAll(...references, { fieldMask }).catch(() => []);
    const appointmentDocuments = await readAll(
      linkedAppointmentIds.map((appointmentId) =>
        this.db.collection('appointments').doc(appointmentId)
      ),
      ['status', 'startsAt', 'patientId']
    );
    const linkedAppointments = new Map(
      appointmentDocuments.flatMap((document) => {
        const data = document.data() as Record<string, unknown> | undefined;
        const status = data?.['status'];
        const startsAt = data?.['startsAt'];
        const patientId = data?.['patientId'];
        return document.exists &&
          typeof status === 'string' &&
          typeof startsAt === 'string' &&
          isUtcIsoTimestamp(startsAt)
          ? [
              [
                document.id,
                {
                  open: (OPEN_STATUSES as readonly string[]).includes(status),
                  startsAt,
                  patientId:
                    typeof patientId === 'string' && patientId !== ''
                      ? patientId
                      : undefined
                }
              ] as const
            ]
          : [];
      })
    );
    const patientIds = [
      ...new Set([
        ...candidates.flatMap((candidate) =>
          candidate.kind === 'unmatched' &&
          typeof candidate.suggestedPatientId === 'string'
            ? [candidate.suggestedPatientId]
            : []
        ),
        ...[...linkedAppointments.values()].flatMap((appointment) =>
          appointment.patientId === undefined ? [] : [appointment.patientId]
        )
      ])
    ];
    const patientDocuments = await readAll(
      patientIds.map((patientId) =>
        this.db.collection('patients').doc(patientId)
      ),
      ['name', 'archivedAt']
    );
    const activePatientNames = new Map(
      patientDocuments.flatMap((document) => {
        const data = document.data() as Record<string, unknown> | undefined;
        const name = data?.['name'];
        return document.exists &&
          data?.['archivedAt'] == null &&
          typeof name === 'string' &&
          name.trim() !== '' &&
          name.length <= 30
          ? [[document.id, name] as const]
          : [];
      })
    );
    return candidates.map((candidate) => {
      if (candidate.kind !== 'unmatched') {
        const {
          suggestedPatientId: _suggestedPatientId,
          suggestedPatientName: _suggestedPatientName,
          suggestionMethod: _suggestionMethod,
          ...withoutSuggestion
        } = candidate;
        const linkedId = linkedAppointmentId(candidate);
        const appointment =
          linkedId === undefined ? undefined : linkedAppointments.get(linkedId);
        if (appointment === undefined) return withoutSuggestion;
        const appointmentPatientName =
          appointment.patientId === undefined
            ? undefined
            : activePatientNames.get(appointment.patientId);
        // An open appointment is still at its live time; otherwise show the
        // time the clinic had when the Google change was detected.
        const clinicStartsAt = appointment.open
          ? appointment.startsAt
          : detectedStarts.get(candidate.candidateId);
        return {
          ...withoutSuggestion,
          ...(appointmentPatientName === undefined
            ? {}
            : { appointmentPatientName }),
          before:
            candidate.before !== null || clinicStartsAt === undefined
              ? candidate.before
              : {
                  kind: 'appointment' as const,
                  displayLabel: candidate.displayLabel,
                  startsAt: clinicStartsAt,
                  endsAt: new Date(
                    Date.parse(clinicStartsAt) + SLOT_DURATION_MINUTES * 60_000
                  ).toISOString()
                }
        };
      }
      const suggestedPatientId = candidate.suggestedPatientId;
      const suggestedPatientName =
        suggestedPatientId === undefined
          ? undefined
          : activePatientNames.get(suggestedPatientId);
      if (suggestedPatientName === undefined) {
        const {
          suggestedPatientId: _suggestedPatientId,
          suggestedPatientName: _suggestedPatientName,
          suggestionMethod: _suggestionMethod,
          ...withoutSuggestion
        } = candidate;
        return withoutSuggestion;
      }
      return { ...candidate, suggestedPatientName };
    });
  }

  public async getAvailability(
    now: string
  ): Promise<CalendarAvailabilityResponse> {
    const configuration = await this.configuration();
    assertActive(configuration, now);
    const blocks = await this.db
      .collection(COLLECTIONS.blocks)
      .where('endsAt', '>', now)
      .orderBy('endsAt', 'asc')
      .limit(500)
      .get();
    return parseCalendarPilotRecord(CalendarAvailabilityResponseSchema, {
      generatedAt: now,
      sourceVersion: configuration.version,
      blocks: blocks.docs.map((document) => {
        const data = documentData(
          CalendarPilotAvailabilityRecordSchema,
          document
        );
        return {
          blockId: document.id,
          kind: data.kind,
          bookingKind:
            data.kind === 'appointment' ? (data.bookingKind ?? null) : null,
          startsAt: data.startsAt,
          endsAt: data.endsAt,
          displayLabel: data.displayLabel
        };
      })
    });
  }

  public async listSyntheticAppointments(): Promise<
    readonly SyntheticAppointment[]
  > {
    const documents = await this.db
      .collection(COLLECTIONS.appointments)
      .orderBy('startsAt', 'asc')
      .limit(200)
      .get();
    return documents.docs.map((document) =>
      documentData(CalendarPilotAppointmentRecordSchema.strip(), document)
    );
  }

  public async listSyntheticPatients(): Promise<
    readonly SyntheticPatientSummary[]
  > {
    const documents = await this.db
      .collection(COLLECTIONS.patients)
      .where('enabled', '==', true)
      .orderBy('__name__', 'asc')
      // Only the document ID is used, so read no stored fields (D-16).
      .select()
      .get();
    return documents.docs.map((document) =>
      parseCalendarPilotRecord(SyntheticPatientSummarySchema, {
        patientCode: document.id
      })
    );
  }

  public async getSourcePreflight(
    preflightId: string
  ): Promise<CalendarSourcePreflightResponse> {
    return documentData(
      CalendarSourcePreflightResponseSchema,
      await this.db.collection(COLLECTIONS.preflights).doc(preflightId).get()
    );
  }

  public requestSourcePreflight(
    command: CalendarSourceCommand
  ): Promise<CalendarSourcePreflightResponse> {
    return this.db.runTransaction(async (transaction) => {
      const configuration = documentData(
        CalendarPilotConfigurationRecordSchema,
        await transaction.get(this.configurationRef())
      );
      assertActive(configuration, command.occurredAt);
      assertPilotEnabled(configuration);
      const idempotencyRef = this.db
        .collection(COLLECTIONS.idempotency)
        .doc(hash(`${command.actorId}:${command.idempotencyKey}`).slice(0, 40));
      const replay = await transaction.get(idempotencyRef);
      const fingerprint = hash(
        JSON.stringify({
          action: 'source_preflight',
          sourceId: command.sourceId,
          expectedVersion: command.expectedVersion
        })
      );
      if (replay.exists) {
        const record = parsePilotIdempotencyRecord(
          replay.data(),
          CalendarSourcePreflightResponseSchema
        );
        if (record.fingerprint !== fingerprint) throw new ConflictError();
        return record.response;
      }
      if (configuration.version !== command.expectedVersion)
        throw new ConflictError();
      const sourceRef = this.db
        .collection(COLLECTIONS.sources)
        .doc(command.sourceId);
      const source = await transaction.get(sourceRef);
      if (
        !source.exists ||
        documentData(CalendarPilotEnabledRecordSchema, source).enabled !== true
      )
        throw new ConflictError();
      const preflightId = hash(
        `${command.actorId}:${command.idempotencyKey}:preflight`
      ).slice(0, 32);
      const completedAt = command.occurredAt;
      const response: CalendarSourcePreflightResponse = {
        preflightId,
        sourceId: command.sourceId,
        expectedVersion: command.expectedVersion,
        status: 'queued',
        readable: false,
        writable: false,
        scannedEvents: 0,
        validEvents: 0,
        invalidEvents: 0,
        completedAt,
        expiresAt: new Date(Date.parse(completedAt) + 15 * 60_000).toISOString()
      };
      transaction.set(
        this.db.collection(COLLECTIONS.preflights).doc(preflightId),
        response
      );
      transaction.set(this.db.collection(COLLECTIONS.outbox).doc(preflightId), {
        kind: 'calendar_source_preflight',
        sourceId: command.sourceId,
        status: 'pending',
        createdAt: command.occurredAt,
        attemptCount: 0
      });
      transaction.create(
        this.db.collection(COLLECTIONS.audits).doc(randomUUID()),
        {
          action: 'calendar_source_preflight_requested',
          actorId: command.actorId,
          sourceId: command.sourceId,
          occurredAt: command.occurredAt
        }
      );
      transaction.create(idempotencyRef, { fingerprint, response });
      return response;
    });
  }

  public activateSource(
    command: CalendarSourceCommand & { readonly preflightId: string }
  ): Promise<CalendarSourceCommandResponse> {
    return this.switchSource(command, command.sourceId);
  }

  public rollbackSource(
    command: Omit<CalendarSourceCommand, 'sourceId'> & {
      readonly preflightId: string;
    }
  ): Promise<CalendarSourceCommandResponse> {
    return this.switchSource(command, undefined);
  }

  private switchSource(
    command: Omit<CalendarSourceCommand, 'sourceId'> & {
      readonly sourceId?: string;
      readonly preflightId: string;
    },
    requestedSourceId: string | undefined
  ): Promise<CalendarSourceCommandResponse> {
    return this.db.runTransaction(async (transaction) => {
      const configuration = documentData(
        CalendarPilotConfigurationRecordSchema,
        await transaction.get(this.configurationRef())
      );
      assertActive(configuration, command.occurredAt);
      assertPilotEnabled(configuration);
      const idempotencyRef = this.db
        .collection(COLLECTIONS.idempotency)
        .doc(hash(`${command.actorId}:${command.idempotencyKey}`).slice(0, 40));
      const replay = await transaction.get(idempotencyRef);
      const fingerprint = hash(
        JSON.stringify({
          action:
            requestedSourceId === undefined
              ? 'source_rollback'
              : 'source_activate',
          requestedSourceId: requestedSourceId ?? null,
          expectedVersion: command.expectedVersion,
          preflightId: command.preflightId
        })
      );
      if (replay.exists) {
        const record = parsePilotIdempotencyRecord(
          replay.data(),
          CalendarSourceCommandResponseSchema
        );
        if (record.fingerprint !== fingerprint) throw new ConflictError();
        return record.response;
      }
      if (configuration.version !== command.expectedVersion)
        throw new ConflictError();
      if (hasCalendarPilotWorkerLease(configuration)) throw new ConflictError();
      const sourceId = requestedSourceId ?? configuration.previousSourceId;
      if (sourceId === undefined || sourceId === null)
        throw new ConflictError();
      const [source, preflight] = await Promise.all([
        transaction.get(this.db.collection(COLLECTIONS.sources).doc(sourceId)),
        transaction.get(
          this.db.collection(COLLECTIONS.preflights).doc(command.preflightId)
        )
      ]);
      const preflightData = documentData(
        CalendarSourcePreflightResponseSchema,
        preflight
      );
      if (
        !source.exists ||
        documentData(CalendarPilotEnabledRecordSchema, source).enabled !==
          true ||
        preflightData.sourceId !== sourceId ||
        preflightData.expectedVersion !== command.expectedVersion ||
        preflightData.status !== 'passed' ||
        !preflightData.readable ||
        !preflightData.writable ||
        Date.parse(command.occurredAt) >= Date.parse(preflightData.expiresAt)
      )
        throw new ConflictError();
      const next: ConfigurationRecord = {
        ...configuration,
        activeSourceId: sourceId,
        previousSourceId: configuration.activeSourceId,
        version: configuration.version + 1,
        health: 'syncing',
        lastSuccessfulSyncAt: null
      };
      const previousSource = await transaction.get(
        this.db
          .collection(COLLECTIONS.sources)
          .doc(configuration.activeSourceId)
      );
      transaction.set(this.configurationRef(), next);
      const outboxId = hash(
        `${command.actorId}:${command.idempotencyKey}:activate`
      ).slice(0, 32);
      transaction.set(this.db.collection(COLLECTIONS.outbox).doc(outboxId), {
        kind: 'calendar_source_activated',
        sourceId,
        previousSourceId: configuration.activeSourceId,
        generation: next.version,
        status: 'pending',
        createdAt: command.occurredAt,
        attemptCount: 0
      });
      transaction.create(
        this.db.collection(COLLECTIONS.audits).doc(randomUUID()),
        {
          action: 'calendar_source_activated',
          actorId: command.actorId,
          sourceId,
          previousSourceId: configuration.activeSourceId,
          generation: next.version,
          occurredAt: command.occurredAt
        }
      );
      const response = {
        activeSource: sourceSummary(source, next),
        previousSource: previousSource.exists
          ? sourceSummary(previousSource, next)
          : null,
        version: next.version
      };
      transaction.create(idempotencyRef, { fingerprint, response });
      return response;
    });
  }

  public reviewCandidate(command: CalendarCandidateReviewCommand): Promise<{
    readonly candidate: CalendarChangeCandidate;
    readonly projection: CalendarEventProjection | null;
  }> {
    return this.db.runTransaction(async (transaction) => {
      const configuration = documentData(
        CalendarPilotConfigurationRecordSchema,
        await transaction.get(this.configurationRef())
      );
      assertActive(configuration, command.occurredAt);
      assertPilotEnabled(configuration);
      const idempotencyRef = this.db
        .collection(COLLECTIONS.idempotency)
        .doc(hash(`${command.actorId}:${command.idempotencyKey}`).slice(0, 40));
      const fingerprint = hash(
        JSON.stringify({
          candidateId: command.candidateId,
          action: command.action,
          expectedVersion: command.expectedVersion
        })
      );
      const legacyFingerprint = hash(
        JSON.stringify({
          candidateId: command.candidateId,
          action: command.action
        })
      );
      const replay = await transaction.get(idempotencyRef);
      if (replay.exists) {
        const record = parsePilotIdempotencyRecord(
          replay.data(),
          ReviewCalendarCandidateResponseSchema
        );
        const isLegacyExactReplay =
          record.fingerprint === legacyFingerprint &&
          record.response.candidate?.candidateId === command.candidateId &&
          record.response.candidate?.expectedVersion ===
            command.expectedVersion + 1;
        if (record.fingerprint !== fingerprint && !isLegacyExactReplay)
          throw new ConflictError();
        return record.response;
      }

      const candidateRef = this.db
        .collection(COLLECTIONS.candidates)
        .doc(command.candidateId);
      const candidateDocument = await transaction.get(candidateRef);
      const candidate = documentData(
        CalendarPilotCandidateRecordSchema,
        candidateDocument
      );
      if (
        candidate.expectedVersion !== command.expectedVersion ||
        candidate.sourceVersion !== configuration.version
      )
        throw new ConflictError();
      if (!['pending', 'conflict', 'unmatched'].includes(candidate.status))
        throw new ConflictError();
      if (
        (candidate.status === 'unmatched' || candidate.kind === 'unmatched') &&
        command.action !== 'reject'
      )
        throw new ConflictError();
      // Only a Calendar conflict has two sides to choose from. Any other kind
      // would be marked accepted with no restore job (api-calendar-1).
      if (
        (command.action === 'resolve_system' ||
          command.action === 'resolve_google') &&
        candidate.kind !== 'conflict'
      )
        throw new ConflictError();

      let restoreAppointmentId: string | undefined;
      if (
        command.action === 'reject' &&
        candidate.kind === 'update_appointment'
      ) {
        const appointmentId = candidate.localRecordId;
        if (typeof appointmentId !== 'string' || appointmentId.trim() === '')
          throw new ConflictError();
        const appointment = documentData(
          CalendarPilotAppointmentRecordSchema,
          await transaction.get(
            this.db.collection(COLLECTIONS.appointments).doc(appointmentId)
          )
        );
        if (
          appointment.appointmentId !== appointmentId ||
          appointment.status !== 'confirmed'
        )
          throw new ConflictError();

        const mirror = documentData(
          CalendarPilotMirrorReviewRecordSchema,
          await transaction.get(
            this.db.collection(COLLECTIONS.mirrors).doc(candidate.mirrorId)
          )
        );
        if (
          candidate.sourceId !== configuration.activeSourceId ||
          typeof candidate.expectedEtag !== 'string' ||
          candidate.expectedEtag.trim() === '' ||
          mirror['sourceId'] !== candidate.sourceId ||
          mirror['linkId'] !== appointmentId ||
          typeof mirror['externalEventId'] !== 'string' ||
          mirror['externalEventId'].trim() === '' ||
          mirror['etag'] !== candidate.expectedEtag ||
          typeof mirror['parsed'] !== 'object' ||
          mirror['parsed'] === null ||
          (mirror['parsed'] as DocumentData)['kind'] !== 'appointment'
        )
          throw new ConflictError();
        restoreAppointmentId = appointmentId;
      }

      let projection: CalendarEventProjection | null = null;
      if (
        (command.action === 'accept' || command.action === 'resolve_google') &&
        candidate.kind !== 'unmatched' &&
        candidate.status !== 'unmatched'
      ) {
        if (!candidate.parsed.ok || candidate.kind === 'invalid_format')
          throw new ConflictError();
        projection = await this.applyCandidate(
          transaction,
          candidate,
          configuration,
          command.occurredAt,
          command
        );
      } else if (
        command.action === 'resolve_system' &&
        candidate.kind === 'conflict'
      ) {
        const outboxId = hash(`${candidate.candidateId}:restore`).slice(0, 32);
        transaction.set(this.db.collection(COLLECTIONS.outbox).doc(outboxId), {
          kind: 'calendar_projection_restore',
          mirrorId: candidate.mirrorId,
          generation: configuration.version,
          status: 'pending',
          createdAt: command.occurredAt,
          attemptCount: 0
        });
      } else if (
        command.action === 'reject' &&
        candidate.kind === 'cancel_appointment'
      ) {
        const outboxId = hash(`${candidate.candidateId}:recreate`).slice(0, 32);
        transaction.set(this.db.collection(COLLECTIONS.outbox).doc(outboxId), {
          kind: 'calendar_projection_restore',
          mirrorId: candidate.mirrorId,
          generation: configuration.version,
          status: 'pending',
          createdAt: command.occurredAt,
          attemptCount: 0
        });
      } else if (
        command.action === 'reject' &&
        candidate.kind === 'update_appointment'
      ) {
        if (restoreAppointmentId === undefined) throw new ConflictError();
        const outboxId = hash(
          `${candidate.candidateId}:reject-update-restore`
        ).slice(0, 32);
        transaction.set(this.db.collection(COLLECTIONS.outbox).doc(outboxId), {
          kind: 'calendar_projection_restore',
          writeMode: 'update_existing',
          restoreSource: 'confirmed_appointment',
          localRecordId: restoreAppointmentId,
          mirrorId: candidate.mirrorId,
          expectedEtag: candidate.expectedEtag,
          generation: configuration.version,
          status: 'pending',
          createdAt: command.occurredAt,
          attemptCount: 0
        });
      }

      const publicCandidate: CalendarChangeCandidate = {
        candidateId: candidate.candidateId,
        kind: candidate.kind,
        status: command.action === 'reject' ? 'rejected' : 'accepted',
        displayLabel: candidate.displayLabel,
        startsAt: candidate.startsAt,
        endsAt: candidate.endsAt,
        sourceVersion: candidate.sourceVersion,
        expectedVersion: candidate.expectedVersion + 1,
        validationErrors: candidate.validationErrors,
        createdAt: candidate.createdAt,
        before: candidate.before
      };
      transaction.update(candidateRef, {
        status: publicCandidate.status,
        expectedVersion: publicCandidate.expectedVersion,
        reviewedBy: command.actorId,
        reviewedAt: command.occurredAt,
        titlePrefill: FieldValue.delete()
      });
      transaction.create(
        this.db.collection(COLLECTIONS.audits).doc(randomUUID()),
        {
          action: `calendar_candidate_${command.action}`,
          actorId: command.actorId,
          actorRole: command.actorRole,
          candidateId: candidate.candidateId,
          occurredAt: command.occurredAt
        }
      );
      const response = { candidate: publicCandidate, projection };
      transaction.create(idempotencyRef, { fingerprint, response });
      return response;
    });
  }

  public correctCandidate(
    command: CalendarCandidateCorrectionCommand
  ): Promise<{
    readonly candidate: CalendarChangeCandidate;
    readonly projection: CalendarEventProjection | null;
  }> {
    return this.db.runTransaction(async (transaction) => {
      const configuration = documentData(
        CalendarPilotConfigurationRecordSchema,
        await transaction.get(this.configurationRef())
      );
      assertActive(configuration, command.occurredAt);
      assertPilotEnabled(configuration);
      const candidateRef = this.db
        .collection(COLLECTIONS.candidates)
        .doc(command.candidateId);
      const candidate = documentData(
        CalendarPilotCandidateRecordSchema,
        await transaction.get(candidateRef)
      );
      const idempotencyRef = this.db
        .collection(COLLECTIONS.idempotency)
        .doc(hash(`${command.actorId}:${command.idempotencyKey}`).slice(0, 40));
      const replay = await transaction.get(idempotencyRef);
      const fingerprint = hash(
        JSON.stringify({
          action: 'correct',
          candidateId: command.candidateId,
          expectedVersion: command.expectedVersion,
          correction:
            command.kind === 'appointment'
              ? {
                  kind: command.kind,
                  patientCode: command.patientCode,
                  bookingKind: command.bookingKind,
                  serviceId: command.serviceId,
                  startsAt: command.startsAt
                }
              : {
                  kind: command.kind,
                  busyReason: command.busyReason,
                  timeRange: command.timeRange
                }
        })
      );
      if (replay.exists) {
        const record = parsePilotIdempotencyRecord(
          replay.data(),
          ReviewCalendarCandidateResponseSchema
        );
        if (record.fingerprint !== fingerprint) throw new ConflictError();
        return record.response;
      }
      if (
        candidate.kind !== 'invalid_format' ||
        candidate.status !== 'pending' ||
        candidate.expectedVersion !== command.expectedVersion ||
        candidate.sourceVersion !== configuration.version
      )
        throw new ConflictError();

      const mirror = documentData(
        CalendarPilotMirrorReviewRecordSchema,
        await transaction.get(
          this.db.collection('calendar_pilot_mirrors').doc(candidate.mirrorId)
        )
      );
      if (
        typeof candidate.expectedEtag !== 'string' ||
        candidate.expectedEtag.trim() === '' ||
        typeof mirror.etag !== 'string' ||
        mirror.etag.trim() === '' ||
        mirror.etag !== candidate.expectedEtag
      )
        throw new ConflictError();

      let parsed: ParsedCalendarEntry;
      if (command.kind === 'appointment') {
        const patient = await transaction.get(
          this.db.collection(COLLECTIONS.patients).doc(command.patientCode)
        );
        if (
          !patient.exists ||
          documentData(CalendarPilotEnabledRecordSchema, patient).enabled !==
            true
        )
          throw new ConflictError();
        const endsAt = addThirtyMinutes(command.startsAt);
        parsed = parseCalendarEntry(
          {
            summary: formatSyntheticAppointmentTitle(command),
            start: { dateTime: command.startsAt },
            end: { dateTime: endsAt }
          },
          new Set([command.patientCode])
        );
      } else {
        parsed = parseCalendarEntry(
          {
            summary: formatBusyTitle(command.busyReason),
            start:
              command.timeRange.kind === 'all_day'
                ? { date: command.timeRange.startDate }
                : { dateTime: command.timeRange.startsAt },
            end:
              command.timeRange.kind === 'all_day'
                ? { date: command.timeRange.endDate }
                : { dateTime: command.timeRange.endsAt }
          },
          new Set()
        );
      }
      if (!parsed.ok || parsed.kind !== command.kind) throw new ConflictError();

      const correctedKind =
        parsed.kind === 'appointment'
          ? candidate.localRecordId === undefined
            ? 'create_appointment'
            : 'update_appointment'
          : candidate.localRecordId === undefined
            ? 'create_block'
            : 'update_block';
      const corrected: CandidateRecord = {
        ...candidate,
        kind: correctedKind,
        displayLabel: parsed.displayLabel,
        startsAt: parsed.startsAt,
        endsAt: parsed.endsAt,
        validationErrors: [],
        parsed
      };
      const projection = await this.applyCandidate(
        transaction,
        corrected,
        configuration,
        command.occurredAt,
        command
      );
      const publicCandidate: CalendarChangeCandidate = {
        candidateId: candidate.candidateId,
        kind: correctedKind,
        status: 'accepted',
        displayLabel: parsed.displayLabel,
        startsAt: parsed.startsAt,
        endsAt: parsed.endsAt,
        sourceVersion: candidate.sourceVersion,
        expectedVersion: candidate.expectedVersion + 1,
        validationErrors: [],
        createdAt: candidate.createdAt,
        before: candidate.before
      };
      transaction.update(candidateRef, {
        kind: correctedKind,
        status: 'accepted',
        displayLabel: parsed.displayLabel,
        startsAt: parsed.startsAt,
        endsAt: parsed.endsAt,
        validationErrors: [],
        parsed,
        expectedVersion: publicCandidate.expectedVersion,
        reviewedBy: command.actorId,
        reviewedAt: command.occurredAt
      });
      transaction.set(
        this.db
          .collection(COLLECTIONS.outbox)
          .doc(
            hash(
              `${candidate.candidateId}:correct:${candidate.expectedVersion}`
            ).slice(0, 32)
          ),
        {
          kind: 'calendar_projection_restore',
          writeMode: 'update_existing',
          mirrorId: candidate.mirrorId,
          expectedEtag: candidate.expectedEtag,
          generation: configuration.version,
          status: 'pending',
          createdAt: command.occurredAt,
          attemptCount: 0
        }
      );
      transaction.create(
        this.db.collection(COLLECTIONS.audits).doc(randomUUID()),
        {
          action: 'calendar_candidate_corrected',
          actorId: command.actorId,
          actorRole: command.actorRole,
          candidateId: candidate.candidateId,
          correctedKind,
          occurredAt: command.occurredAt
        }
      );
      const response = { candidate: publicCandidate, projection };
      transaction.create(idempotencyRef, { fingerprint, response });
      return response;
    });
  }

  private async applyCandidate(
    transaction: Transaction,
    candidate: CandidateRecord,
    configuration: ConfigurationRecord,
    occurredAt: string,
    review: AdoptionReview
  ): Promise<CalendarEventProjection | null> {
    if (
      candidate.kind === 'cancel_appointment' ||
      candidate.kind === 'release_block'
    ) {
      if (candidate.localRecordId === undefined) throw new ConflictError();
      const appointment =
        candidate.kind === 'cancel_appointment'
          ? await transaction.get(
              this.db
                .collection(COLLECTIONS.appointments)
                .doc(candidate.localRecordId)
            )
          : undefined;
      const appointmentData = appointment?.exists
        ? documentData(
            CalendarPilotAppointmentIdentityRecordSchema,
            appointment
          )
        : undefined;
      const patientCode = appointmentData?.patientCode;
      const guard =
        typeof patientCode === 'string'
          ? await transaction.get(
              this.db.collection(COLLECTIONS.patientGuards).doc(patientCode)
            )
          : undefined;
      if (candidate.kind === 'release_block')
        await this.publishClosures(
          transaction,
          candidate,
          candidate.localRecordId,
          [],
          review,
          occurredAt
        );
      transaction.delete(
        this.db.collection(COLLECTIONS.blocks).doc(candidate.localRecordId)
      );
      transaction.delete(
        this.db.collection(COLLECTIONS.projections).doc(candidate.localRecordId)
      );
      if (candidate.kind === 'cancel_appointment') {
        if (
          appointment === undefined ||
          !appointment.exists ||
          typeof appointmentData?.version !== 'number'
        )
          throw new ConflictError();
        transaction.update(
          this.db
            .collection(COLLECTIONS.appointments)
            .doc(candidate.localRecordId),
          {
            status: 'cancelled',
            version: appointmentData.version + 1,
            updatedAt: occurredAt
          }
        );
        if (
          guard?.exists &&
          documentData(CalendarPilotGuardRecordSchema, guard).recordId ===
            candidate.localRecordId
        )
          transaction.delete(guard.ref);
      }
      return null;
    }
    const parsed = candidate.parsed;
    if (!parsed.ok) throw new ConflictError();
    if (
      parsed.kind === 'appointment' &&
      Date.parse(parsed.startsAt) >= Date.parse(configuration.expiresAt)
    )
      throw new ConflictError();
    const incomingBookingKind =
      parsed.kind === 'appointment' ? parsed.bookingKind : null;
    const overlapping = await transaction.get(
      this.db
        .collection(COLLECTIONS.blocks)
        .where('startsAt', '<', parsed.endsAt)
    );
    if (
      overlapping.docs.some((document) => {
        const block = documentData(
          CalendarPilotAvailabilityOverlapRecordSchema,
          document
        );
        return (
          document.id !== candidate.localRecordId &&
          Date.parse(block.endsAt) > Date.parse(parsed.startsAt) &&
          (parsed.kind === 'busy' ||
            block.kind === 'busy' ||
            block.bookingKind === incomingBookingKind)
        );
      })
    )
      throw new ConflictError(undefined, 'SLOT_TAKEN');
    const projectionId = candidate.localRecordId ?? randomUUID();
    const appointmentRef = this.db
      .collection(COLLECTIONS.appointments)
      .doc(projectionId);
    const existingAppointment = await transaction.get(appointmentRef);
    const existingAppointmentData = existingAppointment.exists
      ? documentData(CalendarPilotAppointmentRecordSchema, existingAppointment)
      : undefined;
    const newGuard =
      parsed.kind === 'appointment'
        ? await transaction.get(
            this.db
              .collection(COLLECTIONS.patientGuards)
              .doc(parsed.patientCode)
          )
        : undefined;
    if (
      newGuard?.exists &&
      documentData(CalendarPilotGuardRecordSchema, newGuard).recordId !==
        projectionId
    )
      throw new ConflictError(undefined, 'SYNTHETIC_PATIENT_ALREADY_BOOKED');
    const oldPatientCode = existingAppointmentData?.patientCode;
    const oldGuard =
      oldPatientCode !== undefined &&
      (parsed.kind !== 'appointment' || oldPatientCode !== parsed.patientCode)
        ? await transaction.get(
            this.db.collection(COLLECTIONS.patientGuards).doc(oldPatientCode)
          )
        : undefined;
    const projection: CalendarEventProjection = {
      projectionId,
      kind: parsed.kind,
      displayLabel: parsed.displayLabel,
      startsAt: parsed.startsAt,
      endsAt: parsed.endsAt,
      sourceVersion: configuration.version,
      bookingKind: parsed.kind === 'appointment' ? parsed.bookingKind : null,
      serviceId: parsed.kind === 'appointment' ? parsed.serviceId : null,
      busyReason: parsed.kind === 'busy' ? parsed.busyReason : null
    };
    // An event that is now an appointment drops the closures it had as busy.
    await this.publishClosures(
      transaction,
      candidate,
      projectionId,
      parsed.kind === 'busy'
        ? closuresForCalendarBlock({
            calendarBlockId: projectionId,
            startsAt: parsed.startsAt,
            endsAt: parsed.endsAt,
            reason: parsed.busyReason
          })
        : [],
      review,
      occurredAt
    );
    transaction.set(
      this.db.collection(COLLECTIONS.projections).doc(projectionId),
      projection
    );
    transaction.update(
      this.db.collection('calendar_pilot_mirrors').doc(candidate.mirrorId),
      {
        linkId: projectionId,
        localDirty: false,
        parsed
      }
    );
    transaction.set(this.db.collection(COLLECTIONS.blocks).doc(projectionId), {
      kind: projection.kind,
      bookingKind: projection.bookingKind,
      startsAt: projection.startsAt,
      endsAt: projection.endsAt,
      displayLabel: projection.displayLabel,
      sourceVersion: projection.sourceVersion
    });
    if (parsed.kind === 'appointment') {
      transaction.set(appointmentRef, {
        appointmentId: projectionId,
        patientCode: parsed.patientCode,
        bookingKind: parsed.bookingKind,
        serviceId: parsed.serviceId,
        startsAt: parsed.startsAt,
        endsAt: parsed.endsAt,
        status: 'confirmed',
        version: (existingAppointmentData?.version ?? 0) + 1,
        updatedAt: occurredAt
      });
      transaction.set(
        this.db.collection(COLLECTIONS.patientGuards).doc(parsed.patientCode),
        {
          recordId: projectionId
        }
      );
    } else if (existingAppointment.exists) {
      transaction.set(
        appointmentRef,
        {
          ...existingAppointmentData,
          status: 'cancelled',
          version: (existingAppointmentData?.version ?? 0) + 1,
          updatedAt: occurredAt
        },
        { merge: true }
      );
    }
    if (
      oldGuard?.exists &&
      documentData(CalendarPilotGuardRecordSchema, oldGuard).recordId ===
        projectionId
    )
      transaction.delete(oldGuard.ref);
    return projection;
  }

  public createSyntheticAppointment(
    command: CreateSyntheticAppointmentRequest & {
      readonly actorId: string;
      readonly occurredAt: string;
    }
  ): Promise<SyntheticAppointmentCommandResponse> {
    const range = validateSyntheticAppointment(command);
    const appointmentId = hash(
      `${command.actorId}:${command.idempotencyKey}:appointment`
    ).slice(0, 32);
    const appointment: SyntheticAppointment = {
      appointmentId,
      patientCode: command.patientCode,
      bookingKind: command.bookingKind,
      serviceId: command.serviceId,
      ...range,
      status: 'confirmed',
      version: 1
    };
    return this.writeSyntheticAppointment(
      command,
      appointment,
      'create',
      hash(
        JSON.stringify({
          action: 'create',
          expectedVersion: command.expectedVersion,
          patientCode: command.patientCode,
          bookingKind: command.bookingKind,
          serviceId: command.serviceId,
          startsAt: command.startsAt
        })
      )
    );
  }

  public async rescheduleSyntheticAppointment(
    appointmentId: string,
    command: {
      readonly startsAt: string;
      readonly idempotencyKey: string;
      readonly expectedVersion: number;
      readonly actorId: string;
      readonly occurredAt: string;
    }
  ): Promise<SyntheticAppointmentCommandResponse> {
    const existing = documentData(
      CalendarPilotAppointmentRecordSchema,
      await this.db
        .collection(COLLECTIONS.appointments)
        .doc(appointmentId)
        .get()
    );
    const range = validateSyntheticAppointment({
      ...existing,
      startsAt: command.startsAt
    });
    return this.writeSyntheticAppointment(
      command,
      { ...existing, ...range, version: existing.version + 1 },
      'reschedule',
      hash(
        JSON.stringify({
          action: 'reschedule',
          appointmentId,
          expectedVersion: command.expectedVersion,
          startsAt: command.startsAt
        })
      )
    );
  }

  public async cancelSyntheticAppointment(
    appointmentId: string,
    command: {
      readonly idempotencyKey: string;
      readonly expectedVersion: number;
      readonly actorId: string;
      readonly occurredAt: string;
    }
  ): Promise<SyntheticAppointmentCommandResponse> {
    const existing = documentData(
      CalendarPilotAppointmentRecordSchema,
      await this.db
        .collection(COLLECTIONS.appointments)
        .doc(appointmentId)
        .get()
    );
    return this.writeSyntheticAppointment(
      command,
      { ...existing, status: 'cancelled', version: existing.version + 1 },
      'cancel',
      hash(
        JSON.stringify({
          action: 'cancel',
          appointmentId,
          expectedVersion: command.expectedVersion
        })
      )
    );
  }

  private writeSyntheticAppointment(
    command: {
      readonly idempotencyKey: string;
      readonly expectedVersion: number;
      readonly actorId: string;
      readonly occurredAt: string;
    },
    appointment: SyntheticAppointment,
    action: 'create' | 'reschedule' | 'cancel',
    fingerprint: string
  ): Promise<SyntheticAppointmentCommandResponse> {
    return this.db.runTransaction(async (transaction) => {
      const configuration = documentData(
        CalendarPilotConfigurationRecordSchema,
        await transaction.get(this.configurationRef())
      );
      assertActive(configuration, command.occurredAt);
      assertPilotEnabled(configuration);
      if (
        action !== 'cancel' &&
        Date.parse(appointment.startsAt) >= Date.parse(configuration.expiresAt)
      )
        throw new ConflictError();
      const appointmentRef = this.db
        .collection(COLLECTIONS.appointments)
        .doc(appointment.appointmentId);
      const current = await transaction.get(appointmentRef);
      const idempotencyRef = this.db
        .collection(COLLECTIONS.idempotency)
        .doc(hash(`${command.actorId}:${command.idempotencyKey}`).slice(0, 40));
      const replay = await transaction.get(idempotencyRef);
      if (replay.exists) {
        const record = parsePilotIdempotencyRecord(
          replay.data(),
          SyntheticAppointmentCommandResponseSchema
        );
        if (record.fingerprint !== fingerprint) throw new ConflictError();
        return { ...record.response, replayed: true };
      }
      if (action === 'create' ? current.exists : !current.exists)
        throw new ConflictError();
      if (
        action !== 'create' &&
        documentData(CalendarPilotAppointmentRecordSchema, current).version !==
          command.expectedVersion
      )
        throw new ConflictError();
      const guard = await transaction.get(
        this.db
          .collection(COLLECTIONS.patientGuards)
          .doc(appointment.patientCode)
      );
      const linkedMirrors = await transaction.get(
        this.db
          .collection('calendar_pilot_mirrors')
          .where('linkId', '==', appointment.appointmentId)
          .limit(1)
      );
      if (action !== 'cancel') {
        const overlapping = await transaction.get(
          this.db
            .collection(COLLECTIONS.blocks)
            .where('startsAt', '<', appointment.endsAt)
        );
        if (
          overlapping.docs.some((document) => {
            const block = documentData(
              CalendarPilotAvailabilityOverlapRecordSchema,
              document
            );
            return (
              document.id !== appointment.appointmentId &&
              Date.parse(block.endsAt) > Date.parse(appointment.startsAt) &&
              (block.kind === 'busy' ||
                block.bookingKind === appointment.bookingKind)
            );
          })
        )
          throw new ConflictError(undefined, 'SLOT_TAKEN');
        if (
          guard.exists &&
          documentData(CalendarPilotGuardRecordSchema, guard).recordId !==
            appointment.appointmentId
        )
          throw new ConflictError(
            undefined,
            'SYNTHETIC_PATIENT_ALREADY_BOOKED'
          );
      }
      transaction.set(appointmentRef, appointment);
      for (const mirror of linkedMirrors.docs)
        transaction.update(mirror.ref, { localDirty: true });
      const blockRef = this.db
        .collection(COLLECTIONS.blocks)
        .doc(appointment.appointmentId);
      if (action === 'cancel') {
        transaction.delete(blockRef);
        if (
          guard.exists &&
          documentData(CalendarPilotGuardRecordSchema, guard).recordId ===
            appointment.appointmentId
        )
          transaction.delete(guard.ref);
      } else {
        transaction.set(blockRef, {
          kind: 'appointment',
          bookingKind: appointment.bookingKind,
          startsAt: appointment.startsAt,
          endsAt: appointment.endsAt,
          displayLabel: `${appointment.patientCode}，合成預約`,
          sourceVersion: configuration.version
        });
        transaction.set(
          this.db
            .collection(COLLECTIONS.patientGuards)
            .doc(appointment.patientCode),
          {
            recordId: appointment.appointmentId
          }
        );
      }
      const outboxId = hash(
        `${command.actorId}:${command.idempotencyKey}:calendar`
      ).slice(0, 32);
      transaction.set(this.db.collection(COLLECTIONS.outbox).doc(outboxId), {
        // A cancelled booking keeps its event as a free event with the status
        // word (CALENDAR-KEEP-EVENTS-2026-12-15), so cancel is an upsert too.
        // `calendar_projection_delete` stays readable for jobs queued before.
        kind: 'calendar_projection_upsert',
        localRecordId: appointment.appointmentId,
        generation: configuration.version,
        status: 'pending',
        createdAt: command.occurredAt,
        attemptCount: 0
      });
      transaction.create(
        this.db.collection(COLLECTIONS.audits).doc(randomUUID()),
        {
          action: `synthetic_appointment_${action}`,
          actorId: command.actorId,
          appointmentId: appointment.appointmentId,
          occurredAt: command.occurredAt
        }
      );
      const response = { appointment, replayed: false };
      transaction.create(idempotencyRef, { fingerprint, response });
      return response;
    });
  }
}
