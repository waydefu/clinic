import {
  DomainError,
  newPastDates,
  OPEN_STATUSES,
  parseAppointmentSnapshot,
  parseSlotSnapshot,
  planSchedulePublication,
  resolveIdempotencyReplay,
  taipeiCalendarDateOf,
  UNPUBLISHED_SCHEDULE,
  type PublishedScheduleSnapshot,
  type SchedulePublicationRequest,
  type ScheduledAppointmentSnapshot,
  type SlotSnapshot
} from '@beauessence/domain';
import {
  AuditEventV2Schema,
  IdempotencyRecordV1Schema
} from '@beauessence/contracts';
import type {
  DocumentSnapshot,
  Firestore,
  Transaction
} from 'firebase-admin/firestore';

import type {
  PublishedScheduleResult,
  ScheduleRepositoryPort,
  SlotQueryWindow
} from '../schedule/schedule.repository-port.js';
import { explainScheduleOrphans } from '../schedule/schedule-orphan-error.js';
import { explainScheduleOverlap } from '../schedule/schedule-overlap-error.js';
import {
  emitUnreadableRow,
  NOOP_STRUCTURED_LOGGER,
  type StructuredLogger
} from '../platform/runtime/structured-logger.js';
import { PastScheduleDateError } from '../platform/errors/api-error.js';
import { COLLECTIONS } from './booking/collections.js';
import { publishedScheduleOf } from './published-schedule.js';

export const SCHEDULE_DOCUMENT_ID = 'current';

function slotGenerationWindow(
  startDate: string,
  dayCount: number
): SlotQueryWindow {
  const startMs = Date.parse(`${startDate}T00:00:00+08:00`);
  if (
    !Number.isFinite(startMs) ||
    !Number.isInteger(dayCount) ||
    dayCount < 0
  ) {
    throw new DomainError(
      'INVALID_VALUE',
      'Slot generation window is invalid.'
    );
  }
  return {
    startsAtFrom: new Date(startMs).toISOString(),
    startsAtBefore: new Date(startMs + dayCount * 86_400_000).toISOString()
  };
}

/**
 * An open booking the publication could take the time away from. One that cannot
 * be read may be exactly that one, so nothing is published over it; it is the
 * store's fault, not the manager's (as 400 nobody would be told).
 */
function openAppointmentOf(document: DocumentSnapshot) {
  try {
    return parseAppointmentSnapshot(document.id, document.data());
  } catch {
    throw new Error('An open appointment is unreadable.');
  }
}

/**
 * Persists the clinic published grid. Slot occupancy stays on sparse `slots`
 * documents; publication does not rewrite the whole horizon in one
 * transaction (Firestore's 500-write cap).
 */
export class FirestoreScheduleRepository implements ScheduleRepositoryPort {
  public constructor(
    private readonly db: Firestore,
    private readonly logger: StructuredLogger = NOOP_STRUCTURED_LOGGER
  ) {}

  public async readPublished(
    within?: Transaction
  ): Promise<PublishedScheduleSnapshot> {
    const snapshot = await (within === undefined
      ? this.scheduleRef().get()
      : within.get(this.scheduleRef()));
    return publishedScheduleOf(snapshot) ?? UNPUBLISHED_SCHEDULE;
  }

  /**
   * A row that cannot be read counts as taken. Read as free, two people could
   * be given the same time; refusing the whole list would stop every booking.
   */
  public async listOccupiedSlots(
    window?: SlotQueryWindow
  ): Promise<readonly SlotSnapshot[]> {
    const collection = this.db.collection(COLLECTIONS.slots);
    const query =
      window === undefined
        ? collection
        : collection
            .where('startsAt', '>=', window.startsAtFrom)
            .where('startsAt', '<', window.startsAtBefore);
    const documents = await query.get();
    const unreadable: string[] = [];
    const slots = documents.docs.map((document): SlotSnapshot => {
      try {
        return parseSlotSnapshot(document.id, document.data());
      } catch {
        unreadable.push(document.id);
        // Only the id and the reservation reach the grid; the grid itself
        // supplies the kind and the time.
        return {
          id: document.id,
          kind: 'initial',
          startsAt: window?.startsAtFrom ?? '',
          reservationId: 'unreadable'
        };
      }
    });
    if (unreadable[0] !== undefined)
      emitUnreadableRow(
        this.logger,
        'slot_list_read',
        unreadable[0],
        unreadable.length
      );
    return slots;
  }

  public async publish(
    request: SchedulePublicationRequest,
    within?: Transaction
  ): Promise<PublishedScheduleResult> {
    const idempotencyRef = this.db
      .collection(COLLECTIONS.idempotencyKeys)
      .doc(request.idempotency.recordId);
    const scheduleRef = this.scheduleRef();

    const work = async (
      transaction: Transaction
    ): Promise<PublishedScheduleResult> => {
      const idempotencyDocument = await transaction.get(idempotencyRef);
      if (idempotencyDocument.exists) {
        return this.replayOf(transaction, idempotencyDocument, request);
      }

      const current = await this.readPublished(transaction);

      // Both reads are queries made inside this transaction. Listing the open
      // appointments and the slot rows before it started left them out of what
      // the commit is checked against: a booking created in between wrote a new
      // appointment and slot row that this transaction never read, so the
      // publication committed over it and orphaned the booking (AUD-02).
      const openAppointmentDocuments = await transaction.get(
        this.db
          .collection(COLLECTIONS.appointments)
          .where('status', 'in', [...OPEN_STATUSES])
      );
      const appointments: ScheduledAppointmentSnapshot[] =
        openAppointmentDocuments.docs.map((document) => {
          const parsed = openAppointmentOf(document);
          return {
            id: parsed.id,
            slotId: parsed.slotId,
            status: parsed.status,
            ...(parsed.startsAt === undefined
              ? {}
              : { startsAt: parsed.startsAt })
          };
        });

      const slotWindow = slotGenerationWindow(
        request.slotGeneration.startDate,
        request.slotGeneration.dayCount
      );
      const slotDocuments = await transaction.get(
        this.db
          .collection(COLLECTIONS.slots)
          .where('startsAt', '>=', slotWindow.startsAtFrom)
          .where('startsAt', '<', slotWindow.startsAtBefore)
      );
      // Read for the check at commit. The hours come from the draft, so a row
      // nobody can read changes nothing here and must not keep the manager from
      // publishing; it leaves the same line as in the grid.
      const existingSlots: SlotSnapshot[] = [];
      const unreadable: string[] = [];
      for (const document of slotDocuments.docs)
        try {
          existingSlots.push(parseSlotSnapshot(document.id, document.data()));
        } catch {
          unreadable.push(document.id);
        }
      if (unreadable[0] !== undefined)
        emitUnreadableRow(
          this.logger,
          'slot_list_read',
          unreadable[0],
          unreadable.length
        );

      let plan: ReturnType<typeof planSchedulePublication>;
      try {
        plan = planSchedulePublication(
          request,
          {
            publishedVersion: current.publishedVersion,
            publishedAt: current.publishedAt,
            publishedHasClosures: (current.schedule?.closures?.length ?? 0) > 0,
            schedule: current.schedule
          },
          existingSlots,
          appointments
        );
      } catch (error) {
        throw explainScheduleOrphans(
          explainScheduleOverlap(error, request),
          request,
          existingSlots,
          appointments
        );
      }

      // The hours page only: a busy time adopted from Google Calendar may be
      // over by the time somebody reviews it, and its card must still close.
      if (
        within === undefined &&
        newPastDates(
          request.draft,
          current.schedule,
          taipeiCalendarDateOf(request.requestedAt)
        ).length > 0
      )
        throw new PastScheduleDateError();

      transaction.set(scheduleRef, {
        schemaVersion: 1,
        publishedVersion: plan.publishedVersion,
        publishedAt: plan.publishedAt,
        schedule: plan.schedule
      });
      transaction.create(
        this.db
          .collection(COLLECTIONS.auditEvents)
          .doc(plan.auditEvent.eventId),
        plan.auditEvent
      );
      transaction.create(idempotencyRef, plan.idempotencyRecord);

      return {
        publishedVersion: plan.publishedVersion,
        publishedAt: plan.publishedAt,
        slotCount: plan.slots.length,
        replayed: false
      };
    };
    return within === undefined ? this.db.runTransaction(work) : work(within);
  }

  private scheduleRef() {
    return this.db.collection(COLLECTIONS.schedules).doc(SCHEDULE_DOCUMENT_ID);
  }

  private async replayOf(
    transaction: Transaction,
    snapshot: DocumentSnapshot,
    request: SchedulePublicationRequest
  ): Promise<PublishedScheduleResult> {
    const record = IdempotencyRecordV1Schema.parse(snapshot.data());
    const resourceId = resolveIdempotencyReplay(record, request.idempotency);
    const match = /^schedule_v(\d+)$/.exec(resourceId);
    const publishedVersion = Number(match?.[1]);
    if (!Number.isInteger(publishedVersion) || publishedVersion < 1) {
      throw new DomainError(
        'INVALID_VALUE',
        'The schedule idempotency replay is unreadable.'
      );
    }
    const audit = await transaction.get(
      this.db
        .collection(COLLECTIONS.auditEvents)
        .doc(`audit_schedule_v${publishedVersion}`)
    );
    const event = AuditEventV2Schema.parse(audit.data());
    const slotCount =
      event.after !== null &&
      'slotCount' in event.after &&
      typeof event.after.slotCount === 'number'
        ? event.after.slotCount
        : 0;
    return {
      publishedVersion,
      publishedAt: record.recordedAt,
      slotCount,
      replayed: true
    };
  }
}
