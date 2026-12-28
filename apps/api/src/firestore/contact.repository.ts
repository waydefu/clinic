import { randomUUID } from 'node:crypto';

import {
  IdempotencyRecordV1Schema,
  MAX_CONTACT_ROWS,
  OpaqueIdentifierSchema,
  type ContactChangeResponse,
  type ContactRow,
  type ContactTarget,
  type ListContactsResponse
} from '@beauessence/contracts';
import {
  assertIdempotencyContext,
  carryCallToFollowUp,
  contactOwnerOf,
  contactReasonFitsStatus,
  DomainError,
  followUpActivePointerId,
  followUpContactOf,
  isAppointmentContactOpen,
  isOverdueAppointment,
  isUtcIsoTimestamp,
  OPEN_STATUSES,
  parseContactRecord,
  planAuditEvent,
  planContactOutcome,
  planContactOwner,
  planIdempotencyRecord,
  resolveEffectiveFollowUpState,
  resolveIdempotencyReplay,
  sanitizeStructuredLog,
  type AppointmentStatusValue,
  type AuditContactState,
  type ContactPlan,
  type ContactPlanTarget,
  type ContactRecord,
  type IdempotencyContext
} from '@beauessence/domain';
import type {
  DocumentReference,
  DocumentSnapshot,
  Firestore,
  Transaction
} from 'firebase-admin/firestore';

import type {
  AssignContactOwnerCommand,
  ContactRepositoryPort,
  RecordContactOutcomeCommand
} from '../contacts/contact.repository-port.js';
import type { ConsultantRepositoryPort } from '../consultants/consultant.repository-port.js';
import {
  followUpSourceOwnerCompatible,
  PATIENT_COLLECTIONS,
  toListRecord
} from '../patients/patient-directory.js';
import { ConflictError } from '../platform/errors/api-error.js';
import {
  NOOP_STRUCTURED_LOGGER,
  type StructuredLogger
} from '../platform/runtime/structured-logger.js';
import { COLLECTIONS } from './booking/collections.js';
import { assertConsultantAssignable } from './booking/booking-writes.js';

/**
 * Documents read per appointment source; one more is asked for to tell
 * "exactly" from "more". Both queries leave out what is finished, oldest first.
 */
const SOURCE_LIMIT = 1000;

/**
 * Follow-up entitlements stay `required` after the call, until the patient has
 * come back, so the query cannot leave out the finished ones and a cap on it
 * would hide new patients behind old ones. They are read to the end in pages
 * and the finished ones dropped on the way. `limit` only bounds one answer; it
 * is far above what the clinic reaches, and passing it is said and logged.
 */
const FOLLOW_UP_READS = { page: 500, limit: 10_000 };

const STATUSES: readonly AppointmentStatusValue[] = [
  'confirmed',
  'arrived',
  'cancellation_requested',
  'cancelled',
  'completed',
  'no_show'
];

interface AppointmentFacts {
  readonly id: string;
  readonly patientId: string;
  readonly status: AppointmentStatusValue;
  readonly startsAt?: string;
  readonly bookingKind: 'initial' | 'follow_up';
  readonly serviceIds?: readonly string[];
  readonly consultantId?: string;
  readonly dueAt?: string;
}

interface PatientFacts {
  readonly name?: string;
  readonly phone?: string;
  readonly flagged: boolean;
  readonly archived: boolean;
}

/** What a write needs to know about its target, read inside the transaction. */
interface LoadedTarget {
  readonly planTarget: ContactPlanTarget;
  readonly ref: DocumentReference;
  readonly existing: ContactRecord | undefined;
  /** The appointment the audit event is about. */
  readonly auditResourceId: string;
  /** For a visit the clinic cancelled: the patient's follow-up, still unbooked. */
  readonly followUp?: AwaitedFollowUp;
}

interface AwaitedFollowUp {
  readonly planTarget: Extract<ContactPlanTarget, { kind: 'follow_up' }>;
  readonly ref: DocumentReference;
  readonly existing: ContactRecord | undefined;
}

/**
 * The customers-to-call list (CONTACT-TASKS-2026-12-17). Contact state is the
 * optional `contact` map on `appointments/{id}` and on
 * `patient_follow_up_states/{patientId}`; nothing else is stored, and deleting
 * either document deletes it.
 */
export class FirestoreContactRepository implements ContactRepositoryPort {
  public constructor(
    private readonly db: Firestore,
    private readonly consultants: Pick<ConsultantRepositoryPort, 'readNames'>,
    private readonly logger: StructuredLogger = NOOP_STRUCTURED_LOGGER,
    private readonly followUpReads: typeof FOLLOW_UP_READS = FOLLOW_UP_READS
  ) {}

  public async list(now: string): Promise<ListContactsResponse> {
    const [withContact, followUpStates, open] = await Promise.all([
      this.db
        .collection(COLLECTIONS.appointments)
        .where('contact.openUntil', '>', now)
        .limit(SOURCE_LIMIT + 1)
        .get(),
      this.unsettledFollowUps(),
      // Only started ones, oldest first: bookings can lie any time ahead, so
      // future ones must never take up the cap.
      this.db
        .collection(COLLECTIONS.appointments)
        .where('status', 'in', [...OPEN_STATUSES])
        .where('startsAt', '<', now)
        .orderBy('startsAt', 'asc')
        .limit(SOURCE_LIMIT + 1)
        .get()
    ]);
    const truncated =
      !followUpStates.complete ||
      [withContact, open].some((snapshot) => snapshot.size > SOURCE_LIMIT);

    // --- appointment contacts ---------------------------------------------
    const contactRows: Array<{
      facts: AppointmentFacts;
      contact: ContactRecord;
    }> = [];
    for (const document of withContact.docs.slice(0, SOURCE_LIMIT)) {
      if (document.data()['patientArchived'] === true) continue;
      const facts = this.factsOf(document, true);
      const contact = parseContactRecord(document.data()['contact']);
      if (facts === undefined || contact === undefined) {
        this.warn('CONTACT_RECORD_UNREADABLE');
        continue;
      }
      if (
        isAppointmentContactOpen(contact, now) &&
        contactReasonFitsStatus(contact.reason, facts.status)
      )
        contactRows.push({ facts, contact });
    }
    const listedAppointments = new Set(contactRows.map((row) => row.facts.id));
    const cancelledPatients = new Set(
      contactRows
        .filter((row) => row.contact.reason === 'cancelled')
        .map((row) => row.facts.patientId)
    );

    // --- overdue appointments ---------------------------------------------
    const overdue: Array<{
      facts: AppointmentFacts;
      owner: string | undefined;
    }> = [];
    for (const document of open.docs.slice(0, SOURCE_LIMIT)) {
      if (document.data()['patientArchived'] === true) continue;
      const facts = this.factsOf(document, true);
      if (facts === undefined) {
        this.warn('CONTACT_RECORD_UNREADABLE');
        continue;
      }
      if (
        facts.startsAt !== undefined &&
        !listedAppointments.has(facts.id) &&
        isOverdueAppointment(
          { status: facts.status, startsAt: facts.startsAt },
          now
        )
      )
        overdue.push({
          facts,
          // Someone may have taken this customer over while a contact was open.
          owner: contactOwnerOf(
            parseContactRecord(document.data()['contact']),
            facts.consultantId
          )
        });
    }

    // --- follow-up not booked ---------------------------------------------
    // Waiting longest first: past the row cap below, the newest wait their turn.
    const followUps = (
      await this.followUpRows(followUpStates.states, cancelledPatients)
    ).sort((left, right) =>
      (left.openedAt ?? '').localeCompare(right.openedAt ?? '')
    );

    // --- people and names, read once for every row -------------------------
    const patientIds = [
      ...contactRows.map((row) => row.facts.patientId),
      ...overdue.map((row) => row.facts.patientId),
      ...followUps.map((row) => row.patientId)
    ];
    const patients = await this.readPatients(patientIds);
    const names = await this.consultants.readNames([
      ...contactRows.flatMap(
        (row) => contactOwnerOf(row.contact, row.facts.consultantId) ?? []
      ),
      ...overdue.flatMap((row) => row.owner ?? []),
      ...followUps.flatMap(
        (row) => contactOwnerOf(row.contact, row.source?.consultantId) ?? []
      )
    ]);

    const person = (patientId: string) => {
      const patient = patients.get(patientId);
      return {
        ...(patient?.name === undefined && patient?.phone === undefined
          ? {}
          : {
              patient: {
                ...(patient.name === undefined ? {} : { name: patient.name }),
                ...(patient.phone === undefined ? {} : { phone: patient.phone })
              }
            }),
        ...(patient?.flagged === true ? { patientFlagged: true as const } : {})
      };
    };
    const consultant = (id: string | undefined) => {
      if (id === undefined) return {};
      const displayName = names.get(id);
      return {
        consultant:
          displayName === undefined
            ? { consultantId: id }
            : { consultantId: id, displayName }
      };
    };
    const archived = (patientId: string) =>
      patients.get(patientId)?.archived === true;

    const rows: ContactRow[] = [];
    for (const { facts, contact } of contactRows) {
      if (archived(facts.patientId) || contact.reason === undefined) continue;
      rows.push({
        target: { kind: 'appointment', id: facts.id },
        reason: contact.reason,
        revision: contact.revision,
        appointmentId: facts.id,
        status: facts.status,
        bookingKind: facts.bookingKind,
        ...(facts.startsAt === undefined ? {} : { startsAt: facts.startsAt }),
        ...(contact.previousStartsAt === undefined
          ? {}
          : { previousStartsAt: contact.previousStartsAt }),
        ...(facts.serviceIds === undefined
          ? {}
          : { serviceIds: [...facts.serviceIds] }),
        ...person(facts.patientId),
        ...consultant(contactOwnerOf(contact, facts.consultantId)),
        ...(contact.openedAt === undefined
          ? {}
          : { openedAt: contact.openedAt }),
        ...(contact.lastOutcome === undefined
          ? {}
          : { lastOutcome: contact.lastOutcome }),
        ...(contact.lastOutcomeAt === undefined
          ? {}
          : { lastOutcomeAt: contact.lastOutcomeAt }),
        ...(contact.nextCallOn === undefined
          ? {}
          : { nextCallOn: contact.nextCallOn })
      });
    }
    for (const row of followUps) {
      const patient = patients.get(row.patientId);
      if (patient === undefined || patient.archived) continue;
      const { contact, lastCall, source } = row;
      rows.push({
        target: { kind: 'follow_up', id: row.patientId },
        reason: 'follow_up_unbooked',
        revision: contact?.revision ?? 0,
        appointmentId: row.sourceAppointmentId,
        ...(row.openedAt === undefined ? {} : { openedAt: row.openedAt }),
        ...(source?.dueAt === undefined ? {} : { dueAt: source.dueAt }),
        ...(source?.serviceIds === undefined
          ? {}
          : { serviceIds: [...source.serviceIds] }),
        ...person(row.patientId),
        ...consultant(contactOwnerOf(contact, source?.consultantId)),
        ...(lastCall?.lastOutcome === undefined
          ? {}
          : { lastOutcome: lastCall.lastOutcome }),
        ...(lastCall?.lastOutcomeAt === undefined
          ? {}
          : { lastOutcomeAt: lastCall.lastOutcomeAt }),
        ...(contact?.nextCallOn === undefined
          ? {}
          : { nextCallOn: contact.nextCallOn })
      });
    }
    for (const { facts, owner } of overdue) {
      if (archived(facts.patientId)) continue;
      rows.push({
        target: { kind: 'appointment', id: facts.id },
        reason: 'overdue',
        revision: 0,
        appointmentId: facts.id,
        status: facts.status,
        bookingKind: facts.bookingKind,
        ...(facts.startsAt === undefined ? {} : { startsAt: facts.startsAt }),
        ...(facts.serviceIds === undefined
          ? {}
          : { serviceIds: [...facts.serviceIds] }),
        ...person(facts.patientId),
        ...consultant(owner)
      });
    }
    const sortKey = (row: ContactRow): string =>
      row.openedAt ?? row.startsAt ?? row.dueAt ?? '';
    // Over the cap, the people to call stay and the newest overdue visits go.
    const kept = rows
      .slice(0, MAX_CONTACT_ROWS)
      .sort(
        (left, right) =>
          sortKey(left).localeCompare(sortKey(right)) ||
          left.target.id.localeCompare(right.target.id)
      );
    return {
      contacts: kept,
      truncated: truncated || rows.length > MAX_CONTACT_ROWS
    };
  }

  public recordOutcome(
    command: RecordContactOutcomeCommand
  ): Promise<ContactChangeResponse> {
    return this.write(command, 'contact_outcome_recorded', (loaded) =>
      planContactOutcome({
        target: loaded.planTarget,
        existing: loaded.existing,
        expectedRevision: command.expectedRevision,
        outcome: command.outcome,
        nextCallOn: command.nextCallOn,
        now: command.requestedAt
      })
    );
  }

  public assignOwner(
    command: AssignContactOwnerCommand
  ): Promise<ContactChangeResponse> {
    return this.write(
      command,
      'contact_owner_changed',
      (loaded) =>
        planContactOwner({
          target: loaded.planTarget,
          existing: loaded.existing,
          expectedRevision: command.expectedRevision,
          ownerConsultantId: command.consultantId,
          now: command.requestedAt
        }),
      command.consultantId
    );
  }

  // ------------------------------------------------------------------------

  private async write(
    command: {
      readonly target: ContactTarget;
      readonly openedAt?: string;
      readonly audit: AssignContactOwnerCommand['audit'];
      readonly requestedAt: string;
      readonly idempotency: IdempotencyContext;
    },
    action: 'contact_outcome_recorded' | 'contact_owner_changed',
    decide: (loaded: LoadedTarget) => ContactPlan,
    assignable?: string | null
  ): Promise<ContactChangeResponse> {
    assertIdempotencyContext(command.idempotency, command.audit.actorId);
    const idempotencyRef = this.db
      .collection(COLLECTIONS.idempotencyKeys)
      .doc(command.idempotency.recordId);
    const { target, requestedAt: now } = command;

    return this.db.runTransaction(async (transaction) => {
      // --- reads -----------------------------------------------------------
      const saved = await transaction.get(idempotencyRef);
      if (saved.exists) {
        resolveIdempotencyReplay(
          IdempotencyRecordV1Schema.parse(saved.data()),
          command.idempotency
        );
        // An exact replay answers with where the contact stands now, also when
        // the target has left the list since: the first request did succeed.
        const contact = parseContactRecord(
          (await transaction.get(this.targetRef(target))).data()?.['contact']
        );
        return {
          target,
          revision: contact?.revision ?? 0,
          open: contact !== undefined && openOf(target.kind, contact, now)
        };
      }
      const loaded = await this.load(transaction, target);
      if (
        loaded.planTarget.kind === 'follow_up' &&
        loaded.planTarget.openedAt !== command.openedAt
      )
        throw new ConflictError();
      const before = openOf(target.kind, loaded.existing, now);
      if (assignable !== undefined && assignable !== null)
        await assertConsultantAssignable(
          { db: this.db, options: {}, logger: this.logger },
          transaction,
          assignable
        );

      // --- decision (pure) -------------------------------------------------
      const plan = decide(loaded);
      if (!plan.ok) {
        if (plan.reason === 'invalid_next_call_on')
          throw new DomainError(
            'INVALID_VALUE',
            'The next call date is not valid.'
          );
        throw new ConflictError();
      }

      // --- writes ----------------------------------------------------------
      transaction.update(loaded.ref, { contact: plan.record });
      // The follow-up row shows up once this one ends; it must not say that
      // nobody called.
      const carried =
        action === 'contact_outcome_recorded' && loaded.followUp !== undefined
          ? carryCallToFollowUp({
              target: loaded.followUp.planTarget,
              existing: loaded.followUp.existing,
              call: plan.record
            })
          : undefined;
      if (loaded.followUp !== undefined && carried !== undefined)
        transaction.update(loaded.followUp.ref, { contact: carried });
      const event = planAuditEvent({
        eventId: `audit_${loaded.auditResourceId}_contact_${command.idempotency.recordId}`,
        occurredAt: now,
        action,
        resourceType: 'appointment',
        resourceId: loaded.auditResourceId,
        before: auditState(loaded.existing, before),
        after: auditState(plan.record, plan.open),
        context: command.audit
      });
      transaction.create(
        this.db.collection(COLLECTIONS.auditEvents).doc(event.eventId),
        event
      );
      transaction.create(
        idempotencyRef,
        planIdempotencyRecord(command.idempotency, loaded.auditResourceId, now)
      );
      return { target, revision: plan.record.revision, open: plan.open };
    });
  }

  private targetRef(target: ContactTarget): DocumentReference {
    return this.db
      .collection(
        target.kind === 'appointment'
          ? COLLECTIONS.appointments
          : COLLECTIONS.followUpState
      )
      .doc(target.id);
  }

  /** Reads the target and what must hold for it to be on the list at all. */
  private async load(
    transaction: Transaction,
    target: ContactTarget
  ): Promise<LoadedTarget> {
    if (target.kind === 'appointment') {
      const ref = this.targetRef(target);
      const document = await transaction.get(ref);
      const facts = this.factsOf(document, false);
      if (facts === undefined) throw notFound();
      const patient = await transaction.get(
        this.db.collection(PATIENT_COLLECTIONS.patients).doc(facts.patientId)
      );
      if (
        document.data()?.['patientArchived'] === true ||
        isArchived(patient.data())
      )
        throw new ConflictError(undefined, 'PATIENT_ARCHIVED');
      const existing = parseContactRecord(document.data()?.['contact']);
      const followUp =
        existing?.reason === 'cancelled'
          ? await this.awaitedFollowUp(transaction, facts.patientId)
          : undefined;
      return {
        planTarget: { kind: 'appointment' },
        ref,
        existing,
        auditResourceId: facts.id,
        ...(followUp === undefined ? {} : { followUp })
      };
    }

    const patient = await transaction.get(
      this.db.collection(PATIENT_COLLECTIONS.patients).doc(target.id)
    );
    const state = await transaction.get(this.targetRef(target));
    if (!state.exists) throw notFound();
    if (isArchived(patient.data()))
      throw new ConflictError(undefined, 'PATIENT_ARCHIVED');
    const followUp = await this.awaitedFollowUp(transaction, target.id, state);
    // Not on the list any more (booked, not required, unreadable): refresh.
    if (followUp === undefined || !patient.exists) throw new ConflictError();
    return {
      ...followUp,
      auditResourceId: followUp.planTarget.sourceAppointmentId
    };
  }

  /** The follow-up a patient has not booked yet; `undefined` when there is none. */
  private async awaitedFollowUp(
    transaction: Transaction,
    patientId: string,
    read?: DocumentSnapshot
  ): Promise<AwaitedFollowUp | undefined> {
    const ref = this.targetRef({ kind: 'follow_up', id: patientId });
    const document = read ?? (await transaction.get(ref));
    if (!document.exists) return undefined;
    const stored = document.data();
    const activeId = followUpActivePointerId(stored);
    const active =
      activeId === undefined
        ? undefined
        : await transaction.get(
            this.db.collection(COLLECTIONS.appointments).doc(activeId)
          );
    const effective = resolveEffectiveFollowUpState(
      stored,
      patientId,
      active?.data()
    );
    const sourceId =
      effective.kind === 'resolved'
        ? (effective.state.sourceAppointmentId ?? preLaunchBookingOf(stored))
        : undefined;
    if (
      effective.kind !== 'resolved' ||
      !effective.state.required ||
      effective.state.activeFollowUpAppointmentId !== undefined ||
      sourceId === undefined
    )
      return undefined;
    const round = {
      sourceAppointmentId: sourceId,
      sourceFollowUpId: effective.state.sourceFollowUpId,
      openedAt: stateChangedAt(stored)
    };
    const source =
      sourceId === activeId
        ? active
        : await transaction.get(
            this.db.collection(COLLECTIONS.appointments).doc(sourceId)
          );
    if (!followUpSourceOwnerCompatible(source?.data(), patientId))
      return undefined;
    return {
      planTarget: { kind: 'follow_up', ...round },
      ref,
      existing: followUpContactOf(
        parseContactRecord(stored?.['contact']),
        round
      )
    };
  }

  /** Every entitlement whose call is not finished, however many are. */
  private async unsettledFollowUps(): Promise<{
    states: DocumentSnapshot[];
    complete: boolean;
  }> {
    const { page, limit } = this.followUpReads;
    // No order given: Firestore then goes by document id, which is what the
    // cursor needs, and no index is added.
    const query = this.db
      .collection(COLLECTIONS.followUpState)
      .where('required', '==', true)
      .limit(page);
    const states: DocumentSnapshot[] = [];
    let next = query;
    for (let read = 0; read < limit; read += page) {
      const { docs } = await next.get();
      states.push(...docs.filter((state) => !isFollowUpSettled(state)));
      const last = docs.at(-1);
      if (last === undefined || docs.length < page)
        return { states, complete: true };
      next = query.startAfter(last);
    }
    this.warn('CONTACT_LIST_INCOMPLETE');
    return { states, complete: false };
  }

  /** One row per patient whose current round has no valid follow-up booking. */
  private async followUpRows(
    states: readonly DocumentSnapshot[],
    cancelledPatients: ReadonlySet<string>
  ): Promise<
    Array<{
      patientId: string;
      sourceAppointmentId: string;
      openedAt: string | undefined;
      contact: ContactRecord | undefined;
      lastCall: ContactRecord | undefined;
      source: AppointmentFacts | undefined;
    }>
  > {
    const refs = new Map<string, DocumentReference>();
    const pointer = (id: string | undefined) => {
      if (id !== undefined)
        refs.set(id, this.db.collection(COLLECTIONS.appointments).doc(id));
    };
    for (const state of states) {
      const stored = state.data();
      pointer(followUpActivePointerId(stored));
      const source = OpaqueIdentifierSchema.safeParse(
        stored?.['sourceAppointmentId']
      );
      // Anything else never becomes a path; the resolver reports it below.
      pointer(source.success ? source.data : preLaunchBookingOf(stored));
    }
    const documents = new Map(
      (refs.size === 0 ? [] : await this.db.getAll(...refs.values())).map(
        (document) => [document.id, document] as const
      )
    );
    const rows = [];
    for (const state of states) {
      const stored = state.data();
      const patientId = state.id;
      const activeId = followUpActivePointerId(stored);
      const effective = resolveEffectiveFollowUpState(
        stored,
        patientId,
        activeId === undefined ? undefined : documents.get(activeId)?.data()
      );
      if (effective.kind !== 'resolved') {
        this.warn('CONTACT_RECORD_UNREADABLE');
        continue;
      }
      const { state: followUp } = effective;
      const sourceId =
        followUp.sourceAppointmentId ?? preLaunchBookingOf(stored);
      if (
        !followUp.required ||
        followUp.activeFollowUpAppointmentId !== undefined ||
        sourceId === undefined ||
        cancelledPatients.has(patientId)
      )
        continue;
      const sourceDocument = documents.get(sourceId);
      if (!followUpSourceOwnerCompatible(sourceDocument?.data(), patientId))
        continue;
      const round = {
        sourceAppointmentId: sourceId,
        sourceFollowUpId: followUp.sourceFollowUpId,
        openedAt: stateChangedAt(stored)
      };
      const record = parseContactRecord(stored?.['contact']);
      const contact = followUpContactOf(record, round);
      // Reached or asked not to be contacted: this round's task is finished.
      if (contact?.settledAt !== undefined) continue;
      rows.push({
        patientId,
        sourceAppointmentId: sourceId,
        openedAt: round.openedAt,
        contact,
        // An earlier round of the same visit: the patient was called, then
        // booked and cancelled. Only what came of that call still counts.
        lastCall: record?.sourceAppointmentId === sourceId ? record : undefined,
        source:
          sourceDocument?.exists === true
            ? this.factsOf(sourceDocument, false)
            : undefined
      });
    }
    return rows;
  }

  /** Name, phone and mark by patient; ids with no readable record are absent. */
  private async readPatients(
    ids: readonly string[]
  ): Promise<ReadonlyMap<string, PatientFacts>> {
    const unique = [...new Set(ids.filter((id) => id !== ''))];
    const facts = new Map<string, PatientFacts>();
    if (unique.length === 0) return facts;
    const documents = await this.db.getAll(
      ...unique.map((id) =>
        this.db.collection(PATIENT_COLLECTIONS.patients).doc(id)
      )
    );
    for (const document of documents) {
      if (!document.exists) continue;
      const data = document.data();
      const name: unknown = data?.['name'];
      const phone: unknown = data?.['phoneDigits'];
      facts.set(document.id, {
        ...(typeof name === 'string' && name.length >= 1 && name.length <= 30
          ? { name }
          : {}),
        ...(typeof phone === 'string' && phone.length <= 20 ? { phone } : {}),
        flagged: typeof data?.['patientFlaggedAt'] === 'string',
        archived: isArchived(data)
      });
    }
    return facts;
  }

  /** `undefined` for a document that is not a readable appointment. */
  private factsOf(
    document: DocumentSnapshot,
    needsStart: boolean
  ): AppointmentFacts | undefined {
    const data = document.data();
    if (!document.exists || data === undefined) return undefined;
    const record = toListRecord(document.id, data);
    if (
      !OpaqueIdentifierSchema.safeParse(document.id).success ||
      !OpaqueIdentifierSchema.safeParse(record.patientId).success ||
      !STATUSES.includes(record.status) ||
      (record.startsAt !== undefined && !isUtcIsoTimestamp(record.startsAt)) ||
      (needsStart && record.startsAt === undefined)
    )
      return undefined;
    const dueAt: unknown = data['followUpDueAt'];
    const serviceIds =
      record.itemIds ??
      (record.itemId === undefined ? undefined : [record.itemId]);
    return {
      id: document.id,
      patientId: record.patientId,
      status: record.status,
      bookingKind: record.bookingKind,
      ...(record.startsAt === undefined ? {} : { startsAt: record.startsAt }),
      ...(serviceIds === undefined ? {} : { serviceIds }),
      ...(record.consultantId === undefined
        ? {}
        : { consultantId: record.consultantId }),
      ...(typeof dueAt === 'string' && isUtcIsoTimestamp(dueAt)
        ? { dueAt }
        : {})
    };
  }

  /** Never carries an id, a name or a number from the document. */
  private warn(errorCode: string): void {
    this.logger.emit(
      sanitizeStructuredLog({
        timestamp: new Date().toISOString(),
        environment: 'internal_test',
        service: 'api',
        correlationId: randomUUID(),
        operation: 'contact_list_read',
        result: 'error',
        errorCode,
        durationMs: 0,
        retryState: 'none'
      })
    );
  }
}

/** Reached, or asked not to be called, in the round the state is in now. */
function isFollowUpSettled(state: DocumentSnapshot): boolean {
  const stored = state.data();
  const text = (field: string) => {
    const value: unknown = stored?.[field];
    return typeof value === 'string' ? value : undefined;
  };
  return (
    followUpContactOf(parseContactRecord(stored?.['contact']), {
      sourceAppointmentId:
        text('sourceAppointmentId') ?? preLaunchBookingOf(stored),
      sourceFollowUpId: text('sourceFollowUpId'),
      openedAt: stateChangedAt(stored)
    })?.settledAt !== undefined
  );
}

/**
 * When the follow-up state last changed. Every decision, booking, release and
 * completion sets it; registering a call does not.
 */
/**
 * A patient from before the system has no source visit
 * (OWNER-ANSWERS-2026-12-17); the round hangs on the follow-up staff booked.
 */
function preLaunchBookingOf(
  state: Record<string, unknown> | undefined
): string | undefined {
  if (state?.['origin'] !== 'pre_launch') return undefined;
  const id = OpaqueIdentifierSchema.safeParse(state['originAppointmentId']);
  return id.success ? id.data : undefined;
}

function stateChangedAt(
  state: Record<string, unknown> | undefined
): string | undefined {
  const value = state?.['updatedAt'];
  return typeof value === 'string' && isUtcIsoTimestamp(value)
    ? value
    : undefined;
}

function notFound(): DomainError {
  return new DomainError(
    'APPOINTMENT_NOT_FOUND',
    'The appointment does not exist.'
  );
}

function isArchived(patient: Record<string, unknown> | undefined): boolean {
  return (
    patient?.['archivedAt'] !== undefined && patient['archivedAt'] !== null
  );
}

function openOf(
  kind: ContactTarget['kind'],
  record: ContactRecord | undefined,
  now: string
): boolean {
  return kind === 'appointment'
    ? isAppointmentContactOpen(record, now)
    : record?.settledAt === undefined;
}

function auditState(
  record: ContactRecord | undefined,
  open: boolean
): AuditContactState {
  return {
    revision: record?.revision ?? 0,
    lastOutcome: record?.lastOutcome ?? null,
    open,
    ownerConsultantId: record?.ownerConsultantId ?? null
  };
}
