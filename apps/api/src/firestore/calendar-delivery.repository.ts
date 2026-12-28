import { randomUUID } from 'node:crypto';

import {
  MAX_CALENDAR_DELIVERY_FAILURES,
  OpaqueIdentifierSchema,
  type CalendarDeliveryFailure,
  type CalendarDeliveryFailuresResponse
} from '@beauessence/contracts';
import { isUtcIsoTimestamp, sanitizeStructuredLog } from '@beauessence/domain';
import { unresolvedCalendarFailures } from '@beauessence/domain/calendar-invariants.node';
import type { Firestore } from 'firebase-admin/firestore';

import type { CalendarDeliveryRepositoryPort } from '../calendar/calendar-delivery.application-service.js';
import { PATIENT_COLLECTIONS } from '../patients/patient-directory.js';
import {
  NOOP_STRUCTURED_LOGGER,
  type StructuredLogger
} from '../platform/runtime/structured-logger.js';
import { COLLECTIONS } from './booking/collections.js';

/**
 * Jobs read per answer of each kind (dead-lettered, and still retrying but
 * needing a person); one more is asked for to tell "exactly" from "more".
 * Read budget of one answer, worst case: 2 * (SCAN + 1) jobs + the later
 * completed jobs of each of those events (a booking has a handful; one query
 * per event, at least one read each) + 2 * SCAN appointments + 50 patients;
 * with none of either, 0.
 * shortcut: dead letters are rare and are cleared by the operator; if more than
 * SCAN pile up the answer says `truncated`, and the way out is a query by
 * appointment instead of one scan.
 */
const DEAD_LETTER_SCAN = 200;

interface DeadJob {
  readonly appointmentId: string;
  readonly createdAt: string;
  readonly lastAttemptAt: string;
  readonly action: CalendarDeliveryFailure['action'];
}

function textOf(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** What the calendar was meant to do, from what the job recorded. */
function actionOf(
  data: Record<string, unknown>
): CalendarDeliveryFailure['action'] {
  const retention = data['retentionOperation'];
  if (retention === 'archive') return 'remove';
  if (retention === 'restore') return 'create';
  // A cancelled or no-show booking stays on the calendar as a free event, so
  // its job is an update; only a deleted record takes the event away.
  if (textOf(data['appointmentStatus']) === 'deleted') return 'remove';
  // The first job of a booking says `confirmed` in its id; a move or a later
  // status change updates the same event.
  const id = textOf(data['id']);
  return id !== undefined && id.includes('_confirmed_') ? 'create' : 'update';
}

/**
 * The calendar side of the outbox, for the manager. Reads only: a failed job
 * is never re-sent here. No error text, payload or job id leaves this class.
 */
export class FirestoreCalendarDeliveryRepository implements CalendarDeliveryRepositoryPort {
  public constructor(
    private readonly db: Firestore,
    private readonly logger: StructuredLogger = NOOP_STRUCTURED_LOGGER
  ) {}

  public async list(): Promise<CalendarDeliveryFailuresResponse> {
    const [dead, stuck] = await Promise.all([
      this.db
        .collection(COLLECTIONS.outboxJobs)
        .where('status', '==', 'dead_letter')
        .limit(DEAD_LETTER_SCAN + 1)
        .get(),
      this.db
        .collection(COLLECTIONS.outboxJobs)
        .where('status', '==', 'pending')
        .where('needsOperator', '==', true)
        .limit(DEAD_LETTER_SCAN + 1)
        .get()
    ]);
    let truncated =
      dead.size > DEAD_LETTER_SCAN || stuck.size > DEAD_LETTER_SCAN;

    // A reminder's job is not the appointment's own event, and this list has no
    // way to say so; the worker's count and the nightly check do include it.
    const jobs = [
      ...dead.docs.slice(0, DEAD_LETTER_SCAN),
      ...stuck.docs.slice(0, DEAD_LETTER_SCAN)
    ].flatMap((document) => {
      const data: Record<string, unknown> & { readonly id: string } = {
        ...document.data(),
        id: document.id
      };
      return data['followUpSourceId'] === undefined ? [data] : [];
    });
    const unresolved = await unresolvedCalendarFailures(
      jobs,
      (job) => job,
      async (idempotencyKey, createdAt) => {
        const later = await this.db
          .collection(COLLECTIONS.outboxJobs)
          .where('idempotencyKey', '==', idempotencyKey)
          .where('status', '==', 'completed')
          .where('createdAt', '>', createdAt)
          .get();
        return later.docs.map((document) => document.data());
      }
    );

    // One row per appointment: its newest job that is still unresolved.
    const newest = new Map<string, DeadJob>();
    for (const data of unresolved) {
      const appointmentId = textOf(data['appointmentId']);
      const createdAt = textOf(data['createdAt']);
      const settledAt = textOf(data['settledAt']);
      if (
        appointmentId === undefined ||
        !OpaqueIdentifierSchema.safeParse(appointmentId).success ||
        textOf(data['idempotencyKey']) === undefined ||
        createdAt === undefined ||
        !isUtcIsoTimestamp(createdAt)
      ) {
        this.warn('CALENDAR_DELIVERY_JOB_UNREADABLE');
        continue;
      }
      const earlier = newest.get(appointmentId);
      if (earlier === undefined || earlier.createdAt < createdAt)
        newest.set(appointmentId, {
          appointmentId,
          createdAt,
          // Better an older time than no row.
          lastAttemptAt:
            settledAt !== undefined && isUtcIsoTimestamp(settledAt)
              ? settledAt
              : createdAt,
          action: actionOf(data)
        });
    }
    const unsettled = [...newest.values()];

    const appointments = new Map<
      string,
      { startsAt?: string; patientId?: string }
    >();
    if (unsettled.length > 0) {
      const documents = await this.db.getAll(
        ...unsettled.map((job) =>
          this.db.collection(COLLECTIONS.appointments).doc(job.appointmentId)
        ),
        { fieldMask: ['startsAt', 'patientId'] }
      );
      for (const document of documents) {
        if (!document.exists) continue;
        const startsAt = textOf(document.get('startsAt'));
        const patientId = textOf(document.get('patientId'));
        appointments.set(document.id, {
          ...(startsAt !== undefined && isUtcIsoTimestamp(startsAt)
            ? { startsAt }
            : {}),
          ...(patientId !== undefined &&
          OpaqueIdentifierSchema.safeParse(patientId).success
            ? { patientId }
            : {})
        });
      }
    }

    // Earliest appointment first; one whose time is gone (deleted) goes last.
    const ordered = [...unsettled].sort((left, right) => {
      const a = appointments.get(left.appointmentId)?.startsAt;
      const b = appointments.get(right.appointmentId)?.startsAt;
      if (a !== b)
        return a === undefined ? 1 : b === undefined ? -1 : a < b ? -1 : 1;
      return left.appointmentId < right.appointmentId ? -1 : 1;
    });
    if (ordered.length > MAX_CALENDAR_DELIVERY_FAILURES) truncated = true;
    const shown = ordered.slice(0, MAX_CALENDAR_DELIVERY_FAILURES);

    const names = await this.readNames(
      shown.flatMap(
        (job) => appointments.get(job.appointmentId)?.patientId ?? []
      )
    );
    return {
      items: shown.map((job) => {
        const appointment = appointments.get(job.appointmentId);
        const name =
          appointment?.patientId === undefined
            ? undefined
            : names.get(appointment.patientId);
        return {
          appointmentId: job.appointmentId,
          ...(name === undefined ? {} : { patientName: name }),
          ...(appointment?.startsAt === undefined
            ? {}
            : { startsAt: appointment.startsAt }),
          action: job.action,
          lastAttemptAt: job.lastAttemptAt
        };
      }),
      truncated
    };
  }

  /** Name by patient id; absent when the record is archived, gone or unreadable. */
  private async readNames(
    ids: readonly string[]
  ): Promise<ReadonlyMap<string, string>> {
    const unique = [...new Set(ids)];
    const names = new Map<string, string>();
    if (unique.length === 0) return names;
    const documents = await this.db.getAll(
      ...unique.map((id) =>
        this.db.collection(PATIENT_COLLECTIONS.patients).doc(id)
      ),
      { fieldMask: ['name', 'archivedAt'] }
    );
    for (const document of documents) {
      if (!document.exists) continue;
      const name: unknown = document.get('name');
      const archivedAt: unknown = document.get('archivedAt');
      if (
        archivedAt === undefined || archivedAt === null
          ? typeof name === 'string' && name.length >= 1 && name.length <= 30
          : false
      )
        names.set(document.id, name as string);
    }
    return names;
  }

  private warn(errorCode: string): void {
    this.logger.emit(
      sanitizeStructuredLog({
        timestamp: new Date().toISOString(),
        environment: 'internal_test',
        service: 'api',
        correlationId: randomUUID(),
        operation: 'calendar_delivery_failures_read',
        result: 'error',
        errorCode,
        durationMs: 0,
        retryState: 'none'
      })
    );
  }
}
