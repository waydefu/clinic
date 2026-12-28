import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import {
  FieldValue,
  getFirestore,
  type Firestore
} from 'firebase-admin/firestore';

import { calendarEventIdForAppointment } from '@beauessence/domain';
import { takeoverClaimId } from '@beauessence/domain/calendar-takeover.node';
import { CalendarPilotApplicationService } from '../../apps/api/src/calendar/calendar-pilot.application-service.js';
import { ClinicCalendarReviewApplicationService } from '../../apps/api/src/calendar/clinic-calendar-review.application-service.js';
import {
  COLLECTIONS,
  FirestoreBookingRepository
} from '../../apps/api/src/firestore/booking.repository.js';
import { FirestoreCalendarDeliveryRepository } from '../../apps/api/src/firestore/calendar-delivery.repository.js';
import { FirestoreCalendarPilotRepository } from '../../apps/api/src/firestore/calendar-pilot.repository.js';
import { FirestoreClinicCalendarCandidateStore } from '../../apps/api/src/firestore/clinic-calendar-review.repository.js';
import {
  deleteAppointmentIdempotency,
  rescheduleAppointmentIdempotency,
  transitionAppointmentIdempotency
} from '../../apps/api/src/idempotency/appointment-idempotency.js';
import { FirestoreCalendarSyncRepository } from '../../apps/worker/src/calendar-sync/firestore-calendar-sync.repository.js';
import { GoogleCalendarEventReader } from '../../apps/worker/src/calendar-sync/google-sync-client.js';
import { CalendarSyncEngine } from '../../apps/worker/src/calendar-sync/sync-engine.js';
import { FirestoreCalendarTitleSource } from '../../apps/worker/src/calendar-title-source.js';
import { GoogleCalendarClient } from '../../apps/worker/src/google-calendar.js';
import { readOutboxQueueSnapshot } from '../../apps/worker/src/internal-test-outbox-runtime.js';
import {
  OUTBOX_COLLECTION,
  OutboxProcessor
} from '../../apps/worker/src/outbox-processor.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';
import { PASSED_CHECK } from './passed-check.js';

/**
 * One booking, one Google calendar and the three that change it: staff in
 * Google, staff in the workbench, and our own two workers. Everything but
 * Google is the real program on the Firestore emulator.
 *
 * Google here keeps a version of every event. A change with `If-Match` that
 * names another version gets 412 and does nothing; one without is made whatever
 * happened since, and an insert of a known id gets 409
 * (https://developers.google.com/workspace/calendar/api/guides/version-resources).
 */
const CALENDAR = 'synthetic-calendar';
const SOURCE = 'calendar_source_primary';
export const BOOKING = 'appointment_001';
const PATIENT = 'patient_001';
export const EVENT_ID = calendarEventIdForAppointment(BOOKING);
/** An event that staff typed. */
export const TYPED_ID = 'typedevent001';
/** 2030-01-02 is a Wednesday. */
export const clock = (hhmm: string) =>
  new Date(`2030-01-02T${hhmm}:00+08:00`).toISOString();
const slotId = (hhmm: string) => `slot_20300102_${hhmm.replace(':', '')}`;
const T0 = Date.parse('2029-12-15T09:00:00.000Z');
/** Minutes after the start. */
export const at = (minutes: number) =>
  new Date(T0 + minutes * 60_000).toISOString();

export interface GoogleEvent {
  readonly id: string;
  readonly etag: string;
  readonly seq: number;
  readonly status?: string;
  readonly summary?: string;
  readonly transparency?: string;
  readonly start?: { readonly dateTime?: string };
  readonly [field: string]: unknown;
}
/** Called before Google handles a request of `who`. */
type Before = (who: string, method: string, id: string) => Promise<void>;

export class CalendarWorld {
  public readonly google = new Map<string, GoogleEvent>();
  public before: Before = () => Promise.resolve();
  /** The calendar is not shared with us: Google says 404 to everything. */
  public isUnshared = false;
  /** Google does not find a deleted event, instead of saying it is deleted. */
  public isForgetful = false;
  /** Changes of an event that was there, made whatever version it had. */
  public readonly unguarded: string[] = [];
  private seq = 0;
  private constructor(
    private readonly app: App,
    public readonly db: Firestore,
    private readonly bookings: FirestoreBookingRepository
  ) {}

  public static open(name: string): CalendarWorld {
    requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);
    const app = initializeApp(
      { projectId: LOCAL_FIREBASE_PROJECT_ID },
      `${name}-${Date.now()}`
    );
    const db = getFirestore(app);
    return new CalendarWorld(app, db, new FirestoreBookingRepository(db));
  }
  public async close(): Promise<void> {
    await this.wipe();
    await deleteApp(this.app);
  }
  private async wipe(): Promise<void> {
    for (const collection of await this.db.listCollections())
      await this.db.recursiveDelete(collection);
  }

  /** A booking at 12:00 that is on the calendar and was read once. */
  public async reset(): Promise<void> {
    await this.wipe();
    this.google.clear();
    this.seq = 0;
    this.before = () => Promise.resolve();
    this.isUnshared = false;
    this.isForgetful = false;
    const { db } = this;
    await db
      .collection(COLLECTIONS.schedules)
      .doc('current')
      .set({
        schemaVersion: 1,
        publishedVersion: 1,
        publishedAt: at(0),
        schedule: {
          timeZone: 'Asia/Taipei',
          weeklyAvailability: [
            {
              weekday: 3,
              intervals: [{ startLocalTime: '12:00', endLocalTime: '20:30' }]
            }
          ],
          dateExceptions: [],
          blockedTimes: { initial: [], follow_up: [] }
        }
      });
    await db.collection('patients').doc(PATIENT).set({
      patientId: PATIENT,
      name: '合成患者丙',
      phoneDigits: '0900000801',
      birthMonthDay: '--04-04'
    });
    await db
      .collection(COLLECTIONS.slots)
      .doc(slotId('12:00'))
      .set({
        kind: 'initial',
        startsAt: clock('12:00'),
        reservationId: BOOKING
      });
    await db
      .collection(COLLECTIONS.appointments)
      .doc(BOOKING)
      .set({
        slotId: slotId('12:00'),
        startsAt: clock('12:00'),
        patientId: PATIENT,
        bookingKind: 'initial',
        itemId: 'service_snoring',
        status: 'confirmed'
      });
    await db
      .collection(COLLECTIONS.patientBookingGuards)
      .doc(PATIENT)
      .set({
        activeAppointmentId: BOOKING,
        status: 'confirmed',
        updatedAt: at(0)
      });
    await db.collection('calendar_pilot_configuration').doc('active').set({
      activeSourceId: SOURCE,
      version: 1,
      expiresAt: '2030-01-01T04:51:37Z',
      health: 'healthy',
      inboundEnabled: true,
      outboundEnabled: true
    });
    await db
      .collection('calendar_pilot_sources')
      .doc(SOURCE)
      .set({ displayName: 'synthetic source' });
    await this.queue('outbox_first', 0);
    await this.send(0);
    await this.sync(1);
    this.unguarded.length = 0;
  }

  /** Any change of an event: by us, or by staff in Google. */
  public put(id: string, change: Record<string, unknown>): GoogleEvent {
    this.seq += 1;
    const event = {
      ...this.google.get(id),
      ...change,
      id,
      etag: `"r${this.seq}"`,
      seq: this.seq
    };
    this.google.set(id, event);
    return event;
  }
  /** Staff drag the event to another time. */
  public drag(hhmm: string, id = EVENT_ID): void {
    const start = clock(hhmm);
    this.put(id, {
      start: { dateTime: start },
      end: { dateTime: new Date(Date.parse(start) + 1_800_000).toISOString() }
    });
  }
  /** Staff delete the event. */
  public trash(id = EVENT_ID): void {
    this.put(id, { status: 'cancelled' });
  }
  /** The Taipei time of an event that is there. */
  public shows(id = EVENT_ID): string | undefined {
    const event = this.google.get(id);
    const start = event?.start?.dateTime;
    return event === undefined ||
      event.status === 'cancelled' ||
      start === undefined
      ? undefined
      : new Date(Date.parse(start) + 8 * 3_600_000).toISOString().slice(11, 16);
  }

  private fetchAs(who: string) {
    return async (url: unknown, init: RequestInit = {}): Promise<Response> => {
      const { pathname, searchParams } = new URL(url as string);
      const named = pathname.split('/events/')[1] ?? '';
      const method = init.method ?? 'GET';
      const ifMatch = new Headers(init.headers).get('If-Match');
      const body = (
        init.body == null ? {} : JSON.parse(init.body as string)
      ) as Record<string, unknown>;
      const id = method === 'POST' ? String(body['id']) : named;
      await this.before(who, method, id);
      const refuse = (status: number) => new Response('{}', { status });
      if (this.isUnshared) return refuse(404);
      const stored = this.google.get(id);
      if (method === 'GET' && named === '') {
        const token = searchParams.get('syncToken');
        const [from, to] = [
          searchParams.get('timeMin') ?? '',
          searchParams.get('timeMax') ?? '~'
        ];
        return Response.json({
          items: [...this.google.values()].filter(
            ({ seq, status, start: { dateTime = '' } = {} }) =>
              token === null
                ? status !== 'cancelled' && dateTime >= from && dateTime < to
                : seq > Number(token)
          ),
          nextSyncToken: String(this.seq)
        });
      }
      if (method === 'GET')
        return stored === undefined ||
          (this.isForgetful && stored.status === 'cancelled')
          ? refuse(404)
          : Response.json(stored);
      if (method === 'POST')
        return stored === undefined
          ? Response.json(this.put(id, { status: 'confirmed', ...body }))
          : refuse(409);
      if (stored === undefined) return refuse(404);
      if (ifMatch !== null && ifMatch !== stored.etag) return refuse(412);
      if (ifMatch === null && stored.status !== 'cancelled')
        this.unguarded.push(`${who} ${method}`);
      if (method !== 'DELETE') return Response.json(this.put(id, body));
      if (stored.status === 'cancelled') return refuse(410);
      this.put(id, { status: 'cancelled' });
      return new Response(null, { status: 204 });
    };
  }

  /** The outbox sends what is due. */
  public send(minutes: number, who = 'worker') {
    const port = new GoogleCalendarClient({
      calendarId: CALENDAR,
      getAccessToken: () => Promise.resolve('synthetic-token'),
      fetchImpl: this.fetchAs(who)
    });
    return new OutboxProcessor(
      this.db,
      port,
      undefined,
      () => 0.5,
      undefined,
      who,
      new FirestoreCalendarTitleSource(this.db),
      { calendarId: CALENDAR, port }
    ).processDue(at(minutes));
  }
  /** The sync reads what changed in Google. */
  public sync(minutes: number) {
    return new CalendarSyncEngine(
      new GoogleCalendarEventReader(
        CALENDAR,
        () => Promise.resolve('synthetic-token'),
        this.fetchAs('sync')
      ),
      new FirestoreCalendarSyncRepository(
        this.db,
        'synthetic-pseudonym-key-32-characters-min'
      )
    ).run(at(minutes));
  }
  /** A full read lists no deletion, and only the next sixty days. */
  public async fullSync(minutes: number): Promise<void> {
    await this.db
      .collection('calendar_pilot_sources')
      .doc(SOURCE)
      .update({ syncToken: FieldValue.delete() });
    await this.sync(minutes);
  }
  /** Both workers go on for an hour. */
  public async hourFrom(minutes: number): Promise<void> {
    for (let later = 0; later <= 60; later += 5) {
      await this.sync(minutes + later);
      await this.send(minutes + later + 1);
    }
  }

  public async openCards() {
    return (
      await this.db
        .collection('calendar_pilot_candidates')
        .where('status', 'in', ['pending', 'conflict', 'unmatched'])
        .get()
    ).docs.map((card) => card.data());
  }
  /** What staff are asked: the kind of each card, and the time in Google. */
  public async asked(): Promise<string[]> {
    return (await this.openCards()).map(({ kind, startsAt }) => {
      const time =
        typeof startsAt === 'string'
          ? new Date(Date.parse(startsAt) + 8 * 3_600_000)
              .toISOString()
              .slice(11, 16)
          : '';
      return `${String(kind)} ${time}`.trim();
    });
  }
  public async jobs() {
    return (await this.db.collection(OUTBOX_COLLECTION).get()).docs.map(
      (job) => ({ id: job.id, ...job.data() })
    );
  }
  /** What the alert about jobs that need a person counts. */
  public async alerted(minutes: number): Promise<number> {
    return (await readOutboxQueueSnapshot(this.db, at(minutes))).deadLettered;
  }
  /** An operator sends again what was given up. */
  public async sendAgain(minutes: number): Promise<void> {
    for (const { id, status } of (await this.jobs()) as {
      readonly id: string;
      readonly status?: unknown;
    }[])
      if (status === 'dead_letter')
        await new OutboxProcessor(
          this.db,
          undefined as unknown as GoogleCalendarClient
        ).requeue(id, 'operator_001', at(minutes));
  }
  /** The bookings the review page lists as not sent to the calendar. */
  public async notSent(): Promise<string[]> {
    const { items } = await new FirestoreCalendarDeliveryRepository(
      this.db
    ).list();
    return items.map(({ appointmentId }) => appointmentId);
  }
  public async booking() {
    return (
      await this.db.collection(COLLECTIONS.appointments).doc(BOOKING).get()
    ).data();
  }
  public queue(
    id: string,
    minutes: number,
    more: Record<string, unknown> = {}
  ) {
    return this.db
      .collection(OUTBOX_COLLECTION)
      .doc(id)
      .set({
        appointmentId: BOOKING,
        appointmentStatus: 'confirmed',
        correlationId: `corr_${id}`,
        causationId: `audit_${id}`,
        idempotencyKey: EVENT_ID,
        type: 'calendar_projection_requested',
        status: 'pending',
        attempts: 0,
        createdAt: at(minutes),
        nextAttemptAt: at(minutes),
        ...more
      });
  }

  /** The booking has a typed event that it took over, and no other. */
  public async takeOver(): Promise<void> {
    const { [EVENT_ID]: own } = Object.fromEntries(this.google);
    this.google.delete(EVENT_ID);
    const claim = {
      appointmentId: BOOKING,
      candidateId: 'candidate_typed',
      sourceId: SOURCE,
      externalEventId: TYPED_ID
    };
    const { etag } = this.put(TYPED_ID, { ...own });
    await this.db
      .collection('calendar_event_takeovers')
      .doc(BOOKING)
      .set({
        ...claim,
        etagAtLink: etag,
        lastEtag: etag,
        state: 'taken_over',
        linkedBy: 'manager_001',
        linkedAt: at(0),
        updatedAt: at(0)
      });
    await this.db
      .collection('calendar_event_takeover_events')
      .doc(takeoverClaimId(SOURCE, TYPED_ID))
      .set({ ...claim, claimedAt: at(0) });
    await this.sync(2);
  }
  /** Staff answer the one card there is. */
  public async answer(action: 'accept' | 'reject', minutes: number) {
    const [card] = await this.openCards();
    return new ClinicCalendarReviewApplicationService(
      new FirestoreClinicCalendarCandidateStore(this.db, this.bookings),
      () => at(minutes),
      () => undefined
    ).tryReview({
      candidateId: String(card!['candidateId']),
      action,
      command: {
        idempotencyKey: `review_${action}_${minutes}_key`,
        expectedVersion: Number(card!['expectedVersion'])
      },
      authentication: { actorId: 'manager_001', actorRole: 'manager' }
    });
  }
  /** Staff press "標記已處理" on the one card there is, as the page sends it. */
  public async settle(minutes: number): Promise<void> {
    const [card] = await this.openCards();
    await new CalendarPilotApplicationService(
      new FirestoreCalendarPilotRepository(this.db),
      { nowUtc: () => at(minutes) },
      new ClinicCalendarReviewApplicationService(
        new FirestoreClinicCalendarCandidateStore(this.db, this.bookings),
        () => at(minutes),
        () => undefined
      )
    ).reviewCandidate(
      String(card!['candidateId']),
      'reject',
      {
        idempotencyKey: `settle_${minutes}_key`,
        expectedVersion: Number(card!['expectedVersion'])
      },
      { actorId: 'manager_001', actorRole: 'manager' }
    );
  }
  /** The patient is archived, or in use again. */
  public async archive(isArchived: boolean, minutes: number): Promise<void> {
    const archivedAt = at(minutes);
    await this.db
      .collection('patients')
      .doc(PATIENT)
      .update({ archivedAt: isArchived ? archivedAt : null });
    await this.queue(
      `outbox_${isArchived ? 'archive' : 'restore'}_${minutes}`,
      minutes,
      isArchived
        ? { retentionOperation: 'archive', retentionArchivedAt: archivedAt }
        : { retentionOperation: 'restore' }
    );
  }
  /** Staff move the booking in the workbench. */
  public async move(hhmm: string, minutes: number): Promise<void> {
    const key = `move_${hhmm.replace(':', '')}_${minutes}`;
    await this.bookings.reschedule({
      appointmentId: BOOKING,
      targetSlotId: slotId(hhmm),
      audit: this.audit(key),
      requestedAt: at(minutes),
      idempotency: rescheduleAppointmentIdempotency({
        key,
        actorId: 'actor_front_desk_001',
        appointmentId: BOOKING,
        targetSlotId: slotId(hhmm)
      })
    });
  }
  /** Staff cancel the booking in the workbench. */
  public cancel(minutes: number): Promise<void> {
    return this.end('cancel', minutes);
  }
  /** The patient did not come. That is known once the visit was to begin. */
  public noShow(minutes: number): Promise<void> {
    return this.end('no_show', minutes);
  }
  private async end(
    transition: 'cancel' | 'no_show',
    minutes: number
  ): Promise<void> {
    const key = `${transition}_${minutes}`;
    await this.bookings.transition({
      appointmentId: BOOKING,
      transition,
      audit: this.audit(key),
      requestedAt: at(minutes),
      idempotency: transitionAppointmentIdempotency({
        key,
        actorId: 'actor_front_desk_001',
        appointmentId: BOOKING,
        transition
      })
    });
  }
  /** A manager deletes the booking for good. */
  public async erase(minutes: number): Promise<void> {
    await this.bookings.deleteAppointment(
      {
        appointmentId: BOOKING,
        audit: { ...this.audit('delete'), reasonCode: 'created_in_error' },
        requestedAt: at(minutes),
        idempotency: deleteAppointmentIdempotency({
          key: 'delete_request_0001',
          actorId: 'actor_front_desk_001',
          appointmentId: BOOKING,
          reasonCode: 'created_in_error'
        })
      },
      PASSED_CHECK
    );
  }
  private audit(key: string) {
    return {
      actorId: 'actor_front_desk_001',
      actorRole: 'test_front_desk',
      correlationId: `corr_${key}`,
      source: 'api' as const,
      reasonCode: 'test_operator_action',
      policyVersion: null
    };
  }
}
