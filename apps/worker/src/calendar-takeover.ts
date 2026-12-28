import {
  CalendarTakeoverLinkRecordSchema,
  type CalendarTakeoverLinkRecord
} from '@beauessence/contracts';
import {
  buildClinicCalendarEventBody,
  CALENDAR_LINK_PROPERTY,
  CALENDAR_PROJECTION_SOURCE,
  CALENDAR_SOURCE_PROPERTY
} from '@beauessence/domain';
import {
  planTakeoverProbe,
  planTakeoverWork,
  type TakeoverManualReason,
  type TakeoverProbe,
  type TakeoverState
} from '@beauessence/domain/calendar-takeover.node';
import { FieldValue, type Firestore } from 'firebase-admin/firestore';

import {
  CalendarChangedError,
  CalendarError,
  DEFAULT_CLINIC_ADDRESS,
  DEFAULT_CLINIC_NAME,
  type CalendarProjectionOptions,
  type CalendarProjectionRequest,
  type CalendarTakeoverBinding
} from './calendar-port.js';
import { CLINIC_COLLECTIONS } from './collections.js';

export const CALENDAR_TAKEOVERS_COLLECTION =
  CLINIC_COLLECTIONS.calendarTakeovers;

/** `handled`: the booking's own event was written or removed through the takeover. */
export type TakeoverOutcome = 'handled' | 'fallthrough';

/**
 * The booking's main event when staff turned a hand-made event into it.
 *
 * Before every main-event write or removal the worker reads the takeover link
 * (`calendar_event_takeovers/{appointmentId}`). With no link, or a link that
 * gave the event up, nothing here runs and the ordinary projection follows. The
 * link stays after the booking is deleted, so the original event can still be
 * found and removed then.
 *
 * Every write and delete to the hand-made event carries `If-Match`; a 412 never
 * becomes a blind overwrite or a delete. An event the system can not take over,
 * or can not safely delete, is recorded as `manual_required` and the ordinary
 * projection still runs: the booking is never held up by it (O12).
 *
 * A removal looks at a `manual_required` event again and deletes it only when it
 * still carries our marker. A delete that does not go through throws, so the
 * job is retried; the worker removes the system's own event all the same.
 */
export class CalendarTakeoverProjector {
  public constructor(
    private readonly db: Firestore,
    private readonly calendar: CalendarTakeoverBinding,
    private readonly clinic: { name: string; address: string } = {
      name: DEFAULT_CLINIC_NAME,
      address: DEFAULT_CLINIC_ADDRESS
    }
  ) {}

  /** The hand-made event that is the booking's own now, if it has one. */
  public async eventOf(appointmentId: string): Promise<string | undefined> {
    const link = await this.db
      .collection(CALENDAR_TAKEOVERS_COLLECTION)
      .doc(appointmentId)
      .get();
    const parsed = CalendarTakeoverLinkRecordSchema.safeParse(link.data());
    return parsed.success && parsed.data.state === 'taken_over'
      ? parsed.data.externalEventId
      : undefined;
  }

  public async project(
    request: CalendarProjectionRequest,
    now: string,
    options: CalendarProjectionOptions = {}
  ): Promise<TakeoverOutcome> {
    const reference = this.db
      .collection(CALENDAR_TAKEOVERS_COLLECTION)
      .doc(request.appointmentId);
    const snapshot = await reference.get();
    if (!snapshot.exists) return 'fallthrough';
    const parsed = CalendarTakeoverLinkRecordSchema.safeParse(snapshot.data());
    // An unreadable link must not become a second event next to the real one.
    if (!parsed.success || parsed.data.appointmentId !== reference.id)
      throw new CalendarError('The takeover link is unreadable.', false);
    const link = parsed.data;
    const step = planTakeoverWork(
      link.state,
      request.action === 'cancel' ? 'remove' : 'upsert'
    );
    if (step === 'none') return 'fallthrough';
    const write = (
      state: TakeoverState,
      extra: { lastEtag?: string; reason?: TakeoverManualReason } = {}
    ): Promise<unknown> =>
      reference.update({
        state,
        updatedAt: now,
        ...(extra.lastEtag === undefined ? {} : { lastEtag: extra.lastEtag }),
        manualReason:
          extra.reason === undefined ? FieldValue.delete() : extra.reason,
        // A new problem is a new notice, even after an earlier "知道了"; no
        // other state may carry one.
        acknowledgedBy: FieldValue.delete(),
        acknowledgedAt: FieldValue.delete()
      });
    const read = async (): Promise<TakeoverProbe> => {
      const found = await this.calendar.port.getEvent(
        this.calendar.calendarId,
        link.externalEventId,
        options
      );
      return found.kind === 'found'
        ? {
            kind: 'found',
            etag: found.etag,
            recurring: found.recurring,
            allDay: found.allDay,
            ours:
              found.privateMarkers[CALENDAR_LINK_PROPERTY] ===
                link.appointmentId &&
              found.privateMarkers[CALENDAR_SOURCE_PROPERTY] ===
                CALENDAR_PROJECTION_SOURCE
          }
        : { kind: 'not_found' };
    };
    const probe = await read();
    // What the write was decided on. The event is read again here, and staff
    // may have changed it in between.
    if (
      step === 'update' &&
      typeof request.expected === 'object' &&
      (probe.kind !== 'found' || probe.etag !== request.expected.etag)
    )
      throw new CalendarChangedError();
    const decision = planTakeoverProbe({
      step,
      probe,
      etagAtLink: link.etagAtLink,
      lastEtag: link.lastEtag,
      linkState: link.state === 'released' ? 'taken_over' : link.state,
      manualReason: link.manualReason
    });
    if (decision.action === 'none') return 'fallthrough';
    if (decision.action === 'release') {
      await write('released');
      return 'fallthrough';
    }
    if (decision.action === 'manual') {
      await write('manual_required', { reason: decision.reason });
      return 'fallthrough';
    }
    if (decision.action === 'delete') {
      const result = await this.calendar.port.deleteTakenOverEvent(
        this.calendar.calendarId,
        link.externalEventId,
        decision.ifMatch,
        options
      );
      if (result.kind === 'deleted' || result.kind === 'gone') {
        await write('released');
        // The ordinary removal runs too (a missing event counts as done), so a
        // system event an older worker made for this booking goes as well.
        return 'fallthrough';
      }
      // Somebody edited it between our read and our delete: read again.
      if (result.kind === 'precondition_failed')
        throw new CalendarError(
          'Calendar event changed during the delete.',
          true
        );
      // Forbidden: tell staff once, and keep the job until it goes through.
      if (link.manualReason !== 'forbidden')
        await write('manual_required', { reason: 'forbidden' });
      throw new CalendarError('Calendar delete failed (403).', true);
    }

    const result = await this.calendar.port.patchTakenOverEvent(
      this.calendar.calendarId,
      link.externalEventId,
      this.body(request, link),
      decision.ifMatch,
      options
    );
    if (result.kind === 'patched') {
      await write('taken_over', { lastEtag: result.etag });
      return 'handled';
    }
    if (result.kind === 'forbidden') {
      await write('manual_required', { reason: 'forbidden' });
      return 'fallthrough';
    }
    if (result.kind === 'not_found') {
      if (step === 'take_over')
        await write('manual_required', { reason: 'event_gone' });
      else await write('released');
      return 'fallthrough';
    }
    // 412
    if (step === 'take_over') {
      // Another run may have written it between our read and our write: then
      // the event is ours and the next run carries on from it.
      const again = await read();
      if (again.kind === 'found' && again.ours)
        throw new CalendarError(
          'Calendar event taken over by another run.',
          true
        );
      await write('manual_required', { reason: 'changed_since_approval' });
      return 'fallthrough';
    }
    // Somebody edited it between our read and our write; read again next time.
    throw new CalendarError('Calendar event changed during the update.', true);
  }

  /** The standard event over the hand-made one, without what staff attached. */
  private body(
    request: CalendarProjectionRequest,
    link: CalendarTakeoverLinkRecord
  ): Record<string, unknown> {
    return {
      ...buildClinicCalendarEventBody({
        eventId: link.externalEventId,
        appointmentId: request.appointmentId,
        appointmentStatus: request.appointmentStatus,
        bookingKind: request.bookingKind,
        startsAt: request.startsAt,
        endsAt: request.endsAt,
        colorId: request.colorId,
        transparency: request.transparency,
        clinicName: this.clinic.name,
        clinicAddress: this.clinic.address,
        correlationId: request.correlationId,
        ...(request.title === undefined ? {} : { title: request.title })
      }),
      attachments: [],
      conferenceData: null
    };
  }
}
