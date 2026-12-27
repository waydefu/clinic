import {
  AuditEventV2Schema,
  CalendarTakeoverLinkRecordSchema,
  MAX_CALENDAR_TAKEOVER_NOTICES,
  OpaqueIdentifierSchema,
  type AcknowledgeCalendarTakeoverResponse,
  type CalendarTakeoverNoticesResponse
} from '@beauessence/contracts';
import { isUtcIsoTimestamp } from '@beauessence/domain';
import type { Firestore } from 'firebase-admin/firestore';

import type { CalendarTakeoverNoticeRepositoryPort } from '../calendar/calendar-takeover-notice.application-service.js';
import { ConflictError } from '../platform/errors/api-error.js';
import { PATIENT_COLLECTIONS } from '../patients/patient-directory.js';
import { CALENDAR_TAKEOVER_COLLECTIONS } from './booking/calendar-takeover.js';
import { COLLECTIONS } from './booking/collections.js';

/**
 * Links read per answer, acknowledged ones included (one more is asked for to
 * tell "exactly" from "more"). Read budget of one answer, worst case:
 * (SCAN + 1) links + 50 appointments + 50 patients.
 * shortcut: acknowledged links stay; if more than SCAN pile up the answer says
 * `truncated`, and the way out is moving an acknowledged link to `released`.
 */
const LINK_SCAN = 200;

function textOf(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** Reads and acknowledges takeover links; no Calendar call, no outbox change. */
export class FirestoreCalendarTakeoverNoticeRepository implements CalendarTakeoverNoticeRepositoryPort {
  public constructor(private readonly db: Firestore) {}

  public async list(): Promise<CalendarTakeoverNoticesResponse> {
    const found = await this.db
      .collection(CALENDAR_TAKEOVER_COLLECTIONS.links)
      .where('state', '==', 'manual_required')
      .limit(LINK_SCAN + 1)
      .get();
    let truncated = found.size > LINK_SCAN;
    const open = found.docs
      .slice(0, LINK_SCAN)
      .flatMap((document) => {
        const link = CalendarTakeoverLinkRecordSchema.safeParse(
          document.data()
        );
        return link.success &&
          link.data.appointmentId === document.id &&
          link.data.manualReason !== undefined &&
          link.data.acknowledgedAt === undefined
          ? [{ ...link.data, manualReason: link.data.manualReason }]
          : [];
      })
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
    if (open.length > MAX_CALENDAR_TAKEOVER_NOTICES) truncated = true;
    const shown = open.slice(0, MAX_CALENDAR_TAKEOVER_NOTICES);
    if (shown.length === 0) return { items: [], truncated };

    const appointments = new Map<
      string,
      { startsAt?: string; patientId?: string }
    >();
    for (const document of await this.db.getAll(
      ...shown.map((link) =>
        this.db.collection(COLLECTIONS.appointments).doc(link.appointmentId)
      ),
      { fieldMask: ['startsAt', 'patientId'] }
    )) {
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
    const names = await this.readNames(
      shown.flatMap(
        (link) => appointments.get(link.appointmentId)?.patientId ?? []
      )
    );
    return {
      items: shown.map((link) => {
        const appointment = appointments.get(link.appointmentId);
        const name =
          appointment?.patientId === undefined
            ? undefined
            : names.get(appointment.patientId);
        return {
          appointmentId: link.appointmentId,
          ...(name === undefined ? {} : { patientName: name }),
          ...(appointment?.startsAt === undefined
            ? {}
            : { startsAt: appointment.startsAt }),
          reason: link.manualReason,
          recordedAt: link.updatedAt
        };
      }),
      truncated
    };
  }

  public acknowledge(input: {
    readonly appointmentId: string;
    readonly actorId: string;
    readonly actorRole: string;
    readonly correlationId: string;
    readonly occurredAt: string;
  }): Promise<AcknowledgeCalendarTakeoverResponse> {
    const reference = this.db
      .collection(CALENDAR_TAKEOVER_COLLECTIONS.links)
      .doc(input.appointmentId);
    return this.db.runTransaction(async (transaction) => {
      const document = await transaction.get(reference);
      const link = CalendarTakeoverLinkRecordSchema.safeParse(document.data());
      if (!link.success || link.data.state !== 'manual_required')
        throw new ConflictError(undefined, 'CALENDAR_TAKEOVER_NOT_AVAILABLE');
      // Pressed twice, or by two people: the first one stands.
      if (link.data.acknowledgedAt === undefined) {
        // Its own id each time: the worker clears an acknowledgement when the
        // link needs a person again, and that one is acknowledged anew.
        const event = AuditEventV2Schema.parse({
          eventId: `audit_${input.appointmentId}_takeover_acknowledged_${input.correlationId}`,
          occurredAt: input.occurredAt,
          actorId: input.actorId,
          actorRole: input.actorRole,
          action: 'calendar_takeover_notice_acknowledged',
          resourceType: 'appointment',
          resourceId: input.appointmentId,
          before: null,
          after: null,
          reasonCode: link.data.manualReason,
          result: 'succeeded',
          correlationId: input.correlationId,
          source: 'api',
          policyVersion: null,
          schemaVersion: 2
        });
        transaction.update(reference, {
          acknowledgedBy: input.actorId,
          acknowledgedAt: input.occurredAt
        });
        transaction.create(
          this.db.collection(COLLECTIONS.auditEvents).doc(event.eventId),
          event
        );
      }
      return {
        appointmentId: input.appointmentId,
        acknowledged: true as const
      };
    });
  }

  /** Name by patient id; absent when the record is archived, gone or unreadable. */
  private async readNames(
    ids: readonly string[]
  ): Promise<ReadonlyMap<string, string>> {
    const unique = [...new Set(ids)];
    const names = new Map<string, string>();
    if (unique.length === 0) return names;
    for (const document of await this.db.getAll(
      ...unique.map((id) =>
        this.db.collection(PATIENT_COLLECTIONS.patients).doc(id)
      ),
      { fieldMask: ['name', 'archivedAt'] }
    )) {
      if (!document.exists) continue;
      const name: unknown = document.get('name');
      const archivedAt: unknown = document.get('archivedAt');
      if (
        (archivedAt === undefined || archivedAt === null) &&
        typeof name === 'string' &&
        name.length >= 1 &&
        name.length <= 30
      )
        names.set(document.id, name);
    }
    return names;
  }
}
