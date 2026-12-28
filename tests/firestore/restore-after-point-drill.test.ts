import {
  calendarEventIdForAppointment,
  fromCalendarEventId,
  resolveApprovedBusinessDeliveryPolicy,
  type Schedule
} from '@beauessence/domain';
import {
  firestoreMaintenanceControlReader,
  SharedMaintenanceControl
} from '@beauessence/domain/maintenance-control.node';
import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import {
  getFirestore,
  type DocumentData,
  type Firestore
} from 'firebase-admin/firestore';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { AppointmentApplicationService } from '../../apps/api/src/appointments/appointment.application-service.js';
import { BusinessRetentionApplicationService } from '../../apps/api/src/business-delivery/business-retention.application-service.js';
import { CalendarPilotApplicationService } from '../../apps/api/src/calendar/calendar-pilot.application-service.js';
import { ClinicCalendarReviewApplicationService } from '../../apps/api/src/calendar/clinic-calendar-review.application-service.js';
import { ContactApplicationService } from '../../apps/api/src/contacts/contact.application-service.js';
import { FirestoreBookingRepository } from '../../apps/api/src/firestore/booking.repository.js';
import { FirestoreBusinessRetentionRepository } from '../../apps/api/src/firestore/business-delivery-retention.repository.js';
import { FirestoreCalendarPilotRepository } from '../../apps/api/src/firestore/calendar-pilot.repository.js';
import { FirestoreClinicCalendarCandidateStore } from '../../apps/api/src/firestore/clinic-calendar-review.repository.js';
import { FirestoreConsultantRepository } from '../../apps/api/src/firestore/consultant.repository.js';
import { FirestoreContactRepository } from '../../apps/api/src/firestore/contact.repository.js';
import { FirestoreScheduleRepository } from '../../apps/api/src/firestore/schedule.repository.js';
import { publishScheduleIdempotency } from '../../apps/api/src/idempotency/schedule-idempotency.js';
import { FirestorePatientDirectory } from '../../apps/api/src/patients/patient-directory.js';
import { createRbacAppointmentPolicy } from '../../apps/api/src/platform/authorization/rbac-appointment-policy.js';
import type { CandidateRole } from '../../apps/api/src/platform/authorization/rbac.js';
import {
  C1_SYNTHETIC_CALENDAR_SOURCE_ID,
  CalendarPilotRuntime
} from '../../apps/worker/src/calendar-sync/calendar-pilot-runtime.js';
import { FirestoreCalendarTitleSource } from '../../apps/worker/src/calendar-title-source.js';
import { GoogleCalendarClient } from '../../apps/worker/src/google-calendar.js';
import { createInternalTestOutboxRuntime } from '../../apps/worker/src/internal-test-outbox-runtime.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';
import {
  CreateAppointmentRequestSchema,
  DeleteAppointmentRequestSchema,
  type ContactRow
} from '../../packages/contracts/src/index.js';
import { runMaintenanceControl } from '../../scripts/maintenance-control.mjs';
import { verifyRecoveryClone } from '../../scripts/recovery-clone-verify.mjs';
import { buildRecoveryManifest } from '../../scripts/recovery-manifest.mjs';
import { firebaseModeGate } from '../helpers/firebase-mode-gate.js';

// Walks docs/runbooks/backup-and-restore.md §4.2 to §6 once, in its order, on
// two emulator databases: `(default)` is the one the incident happened in, and
// the named one is what was restored. The steps marked with a section number
// read their lists from the old database the way the runbook says, never from
// what this file knows it put there.
//
// Not possible here, so not claimed: the clone itself, Terraform, Hosting,
// gcloud, the console, rules, indexes, TTL, and ending the staff sessions.
vi.mock('../../apps/worker/src/google-calendar.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createCloudAdcTokenProvider: () => () => Promise.resolve('synthetic-token')
}));
requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

const RESTORED = 'restore-after-point';
const MINUTE = 60_000;
const DAY = 1_440 * MINUTE;
/** The restore point: Wednesday 2030-01-02, 10:00 in Taipei. */
const T = Date.parse('2030-01-02T02:00:00.000Z');
const WORKER = 'worker@synthetic.invalid';
const RELOGIN = 'synthetic-fresh-login';
const MANAGER = { actorId: 'actor_manager_001', actorRole: 'manager' };
const FRONT_DESK = { actorId: 'actor_front_desk_001', actorRole: 'front_desk' };
const SCHEDULE: Schedule = {
  timeZone: 'Asia/Taipei',
  weeklyAvailability: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
    weekday,
    intervals: [{ startLocalTime: '12:00', endLocalTime: '20:30' }]
  })),
  dateExceptions: [],
  blockedTimes: { initial: [], follow_up: [] }
};

let app: App;
let old: Firestore;
let restored: Firestore;
let clock = T;
let serial = 0;
const now = () => new Date(clock).toISOString();
const wait = (minutes: number) => (clock += minutes * MINUTE);
/** The day `days` after the restore point at this Taipei time, as a slot id. */
const slot = (days: number, time: string) =>
  `slot_${new Date(T + days * DAY).toISOString().slice(0, 10).replaceAll('-', '')}_${time}`;
const slotAt = (startsAt: string) => {
  const taipei = new Date(Date.parse(startsAt) + 480 * MINUTE).toISOString();
  return `slot_${taipei.slice(0, 10).replaceAll('-', '')}_${taipei.slice(11, 16).replace(':', '')}`;
};
const key = () =>
  `booking-idempotency-${String((serial += 1)).padStart(4, '0')}`;
const dueOf = (at: string) => {
  const taipei = new Date(Date.parse(at) + 480 * MINUTE).toISOString();
  return { dueDate: taipei.slice(0, 10), dueTime: taipei.slice(11, 16) };
};
const text = (data: DocumentData | undefined, field: string) =>
  data?.[field] as string;

// ---- Google Calendar, which is never restored ---------------------------

type GoogleEvent = Record<string, unknown> & {
  readonly id: string;
  readonly etag: string;
  readonly status: string;
  readonly seq: number;
  readonly start?: { readonly dateTime: string };
  readonly end?: { readonly dateTime: string };
  readonly extendedProperties?: { readonly private?: Record<string, string> };
};
const google = new Map<string, GoogleEvent>();
let sequence = 0;

/** Insert, change, delete, get and list in pages with sync tokens, as Google does. */
async function answer(
  url: Parameters<typeof fetch>[0],
  init?: RequestInit
): Promise<Response> {
  await Promise.resolve();
  const { pathname, searchParams } = new URL(url as string);
  const id = pathname.split('/events/')[1];
  const method = init?.method ?? 'GET';
  const stored = id === undefined ? undefined : google.get(id);
  if (method === 'GET') {
    if (id !== undefined)
      return stored === undefined
        ? new Response(null, { status: 404 })
        : Response.json(stored);
    const token = searchParams.get('syncToken');
    const [from, to] = ['timeMin', 'timeMax'].map((name) =>
      Date.parse(searchParams.get(name) ?? '')
    );
    const markers = searchParams
      .getAll('privateExtendedProperty')
      .map((pair) => pair.split('='));
    const items = [...google.values()].filter(
      (event) =>
        (token === null || event.seq > Number(token)) &&
        (event.status !== 'cancelled' ||
          token !== null ||
          searchParams.get('showDeleted') === 'true') &&
        !(Date.parse(event.end?.dateTime ?? '') <= from!) &&
        !(Date.parse(event.start?.dateTime ?? '') >= to!) &&
        markers.every(
          ([name, value]) =>
            event.extendedProperties?.private?.[name!] === value
        )
    );
    const first = Number(searchParams.get('pageToken') ?? 0);
    const next = first + Number(searchParams.get('maxResults') ?? 250);
    return Response.json({
      items: items.slice(first, next),
      ...(next < items.length
        ? { nextPageToken: String(next) }
        : { nextSyncToken: String(sequence) })
    });
  }
  const expected = new Headers(init?.headers).get('If-Match');
  if (expected !== null && expected !== stored?.etag)
    return new Response(null, { status: 412 });
  if (id !== undefined && stored === undefined)
    return new Response(null, { status: 404 });
  sequence += 1;
  const mark = { seq: sequence, etag: `"r${sequence}"` };
  if (method === 'DELETE') {
    if (stored!.status === 'cancelled')
      return new Response(null, { status: 410 });
    google.set(id!, { ...stored!, ...mark, status: 'cancelled' });
    return new Response(null, { status: 204 });
  }
  const body = JSON.parse(init?.body as string) as Record<string, unknown>;
  const target = id ?? String(body['id']);
  if (id === undefined && google.has(target))
    return new Response(null, { status: 409 });
  const event: GoogleEvent = {
    status: 'confirmed',
    creator: { email: WORKER },
    organizer: { email: WORKER },
    ...stored,
    ...body,
    ...mark,
    id: target
  };
  google.set(target, event);
  return Response.json(event);
}

/** What a person sees when they look for this booking on the calendar. */
const onCalendar = (appointmentId: string) => {
  const event = google.get(calendarEventIdForAppointment(appointmentId));
  return event === undefined || event.status === 'cancelled'
    ? undefined
    : new Date(event.start!.dateTime).toISOString();
};
/** What is on the calendar now: the booking of each event, and which kind. */
const onTheCalendar = () =>
  [...google.values()]
    .filter((event) => event.status !== 'cancelled')
    .map((event) => {
      const [, kind, owner] =
        /^calendar_(history_|followup_)?(appointment_\w+?)(?:_\d{4}-.*)?$/u.exec(
          fromCalendarEventId(event.id)
        )!;
      return {
        id: event.id,
        kind: kind === undefined ? 'main' : kind.slice(0, -1),
        owner: owner!,
        startsAt: new Date(event.start!.dateTime).toISOString(),
        title: event['summary'] as string
      };
    });
/** Our events whose booking this database does not have. */
const orphans = async (db: Firestore) => {
  const found = [];
  for (const event of onTheCalendar())
    if (!(await db.doc(`appointments/${event.owner}`).get()).exists)
      found.push(event);
  return found;
};
const eventUrl = (id: string) => `https://calendar.invalid/events/${id}`;
/** Deleted by hand in Google Calendar. */
const deleteByHand = (id: string) => answer(eventUrl(id), { method: 'DELETE' });

// ---- The services behind the buttons, on one database --------------------

/** One more publication of the opening hours, on top of what is there. */
async function publish(db: Firestore, draft: Schedule) {
  const version = (await read(db, 'schedules/current'))?.[
    'publishedVersion'
  ] as number | undefined;
  const expectedVersion = version ?? 0;
  await new FirestoreScheduleRepository(db).publish({
    draft,
    expectedVersion,
    slotGeneration: {
      startDate: slotAt(now())
        .slice(5, 13)
        .replace(/(\d{4})(\d\d)/u, '$1-$2-'),
      dayCount: 32
    },
    audit: {
      ...MANAGER,
      correlationId: `corr_schedule_drill_${expectedVersion}`,
      source: 'api',
      reasonCode: null,
      policyVersion: null
    },
    requestedAt: now(),
    idempotency: publishScheduleIdempotency({
      key: `schedule_publish_drill_${expectedVersion}`,
      actorId: MANAGER.actorId,
      expectedVersion,
      schedule: draft
    })
  });
}

type Requester = 'patient' | 'clinic';
interface PageRow {
  readonly name: string;
  readonly reason: string;
  readonly startsAt: string;
  readonly row?: ContactRow;
}

function clinic(db: Firestore, name: string) {
  const ids = {
    next: () => `appointment_${name}_${String((serial += 1)).padStart(3, '0')}`
  };
  const gate = firebaseModeGate(RELOGIN);
  const maintenanceControl = new SharedMaintenanceControl(
    firestoreMaintenanceControlReader(db),
    now
  );
  const bookings = new FirestoreBookingRepository(db);
  const calendar = new GoogleCalendarClient({
    calendarId: 'synthetic-calendar-id',
    getAccessToken: () => Promise.resolve('synthetic-token'),
    fetchImpl: answer
  });
  const appointments = new AppointmentApplicationService(
    bookings,
    createRbacAppointmentPolicy(
      (context) => context.actorRole as CandidateRole
    ),
    ids,
    { nowUtc: now },
    ids,
    new FirestorePatientDirectory(db),
    undefined,
    gate
  );
  const contacts = new ContactApplicationService(
    new FirestoreContactRepository(db, new FirestoreConsultantRepository(db)),
    { assertCanManage: () => Promise.resolve() },
    { nowUtc: now },
    ids
  );
  const outbox = createInternalTestOutboxRuntime({
    db,
    calendar,
    readCalendar: calendar,
    takeover: { calendarId: calendar.calendarId, port: calendar },
    titleSource: new FirestoreCalendarTitleSource(db),
    maintenanceControl,
    clock: now
  });
  const sync = () =>
    new CalendarPilotRuntime(
      db,
      {
        CALENDAR_PILOT_RUNTIME_MODE: 'C1_SYNTHETIC_ADC',
        GOOGLE_CLOUD_PROJECT: 'beauessence-clinic-stg-c1a01',
        CALENDAR_PILOT_PSEUDONYM_KEY: 'p'.repeat(32),
        CALENDAR_PILOT_WORKER_SERVICE_ACCOUNT_EMAIL: WORKER,
        GOOGLE_CALENDAR_AUTH: 'CLOUD_ADC',
        GOOGLE_CALENDAR_ID: 'synthetic-calendar-id'
      },
      now,
      maintenanceControl
    );
  return {
    db,
    appointments,
    outbox,
    retention: new BusinessRetentionApplicationService(
      {
        enabled: true,
        policy: resolveApprovedBusinessDeliveryPolicy(
          'BD-POLICY-2026-09-29',
          'internal_synthetic'
        ),
        scope: 'internal_synthetic',
        observedSince: '2029-09-01T00:00:00.000Z'
      },
      new FirestoreBusinessRetentionRepository(db),
      gate,
      now
    ),
    review: new CalendarPilotApplicationService(
      new FirestoreCalendarPilotRepository(db),
      { nowUtc: now },
      new ClinicCalendarReviewApplicationService(
        new FirestoreClinicCalendarCandidateStore(db, bookings),
        now,
        () => undefined
      )
    ),
    maintenance: (command: 'status' | 'close' | 'open', until?: string) =>
      runMaintenanceControl(
        db,
        {
          command,
          apply: command !== 'status',
          ...(until === undefined ? {} : { until })
        },
        now
      ),
    /** Sends until nothing waits; two rounds without progress stop it. */
    async drain() {
      for (let round = 0; round < 5; round += 1) {
        const { snapshot } = await outbox.run(now());
        wait(1);
        if (snapshot.pending + snapshot.inProgress === 0) return;
      }
      throw new Error('The calendar jobs did not go out.');
    },
    /** Reads the calendar back and compares all of it, as every five minutes. */
    async syncCalendar() {
      await sync().run(now());
      for (let round = 0; round < 40; round += 1) {
        const result = await sync().runReconciliationRound();
        if ('state' in result && result.state?.phase === 'complete') return;
      }
      throw new Error('Synthetic reconciliation did not complete.');
    },
    async book(slotId: string, name: string, phone: string) {
      const { appointmentId } = await appointments.create(
        {
          idempotencyKey: key(),
          slotId,
          serviceId: 'service_snoring',
          bookingKind: 'initial',
          noticeChannel: 'phone',
          intake: { name, phone, birthDate: '--05-20', nationality: 'domestic' }
        },
        FRONT_DESK
      );
      return appointmentId;
    },
    /** From the list of patients, or as one from before the system. */
    async followUp(
      startsAt: string,
      who:
        | { readonly onBehalfPatientId: string }
        | {
            readonly preLaunchPatient: true;
            readonly intake: {
              readonly name: string;
              readonly phone: string;
              readonly birthDate: string;
              readonly nationality: 'domestic' | 'foreign';
            };
          }
    ) {
      const { appointmentId } = await appointments.create(
        {
          idempotencyKey: key(),
          slotId: slotAt(startsAt),
          serviceId: 'service_snoring',
          bookingKind: 'follow_up',
          noticeChannel: 'phone',
          ...who
        },
        FRONT_DESK
      );
      return appointmentId;
    },
    /** What the doctor said: to come back on this day, or not at all. */
    async decide(appointmentId: string, dueAt?: string) {
      await appointments.recordFollowUp(
        appointmentId,
        dueAt === undefined
          ? { idempotencyKey: key(), decision: 'not_required' }
          : { idempotencyKey: key(), decision: 'required', ...dueOf(dueAt) },
        FRONT_DESK
      );
    },
    async cancel(appointmentId: string, changeRequestedBy: Requester) {
      await appointments.cancel(
        appointmentId,
        { idempotencyKey: key(), changeRequestedBy },
        FRONT_DESK
      );
    },
    async move(
      appointmentId: string,
      targetSlotId: string,
      changeRequestedBy: Requester
    ) {
      await appointments.reschedule(
        appointmentId,
        { idempotencyKey: key(), targetSlotId, changeRequestedBy },
        FRONT_DESK
      );
    },
    /** The follow-up page: whom to call, and who has no instruction yet. */
    async page(): Promise<readonly PageRow[]> {
      const { contacts: listed, truncated } = await contacts.list(FRONT_DESK);
      expect(truncated).toBe(false);
      const undecided = (
        await rows(
          db.collection('appointments').where('status', '==', 'completed')
        )
      ).filter(
        ({ data }) =>
          data['followUpDecision'] === undefined &&
          data['patientArchived'] !== true
      );
      return Promise.all([
        ...listed.map(async (row) => ({
          name: row.patient!.name!,
          reason: row.reason,
          startsAt: text(
            await read(db, `appointments/${row.appointmentId}`),
            'startsAt'
          ),
          row
        })),
        ...undecided.map(async ({ data }) => ({
          name: text(
            await read(db, `patients/${text(data, 'patientId')}`),
            'name'
          ),
          reason: 'undecided',
          startsAt: text(data, 'startsAt')
        }))
      ]);
    },
    /** The result of a call, on the row of this person. */
    async called(
      { row }: PageRow,
      outcome: ContactRow['lastOutcome'] & string,
      nextCallOn?: string
    ) {
      await contacts.recordOutcome(
        {
          idempotencyKey: key(),
          target: row!.target,
          expectedRevision: row!.revision,
          // Only a follow-up is told apart by the time its round opened.
          ...(row!.target.kind === 'follow_up'
            ? { openedAt: row!.openedAt }
            : {}),
          outcome,
          ...(nextCallOn === undefined ? {} : { nextCallOn })
        },
        FRONT_DESK
      );
    },
    async visit(appointmentId: string) {
      const command = () => ({ idempotencyKey: key() });
      await appointments.arrive(appointmentId, command(), FRONT_DESK);
      await appointments.complete(appointmentId, command(), FRONT_DESK);
    }
  };
}
type Clinic = ReturnType<typeof clinic>;

const read = async (db: Firestore, path: string) =>
  (await db.doc(path).get()).data();
const patientOf = async (db: Firestore, appointmentId: string) =>
  text(await read(db, `appointments/${appointmentId}`), 'patientId');
const rows = async (query: FirebaseFirestore.Query) =>
  (await query.get()).docs.map((document) => ({
    id: document.id,
    data: document.data()
  }));

async function wipe(db: Firestore) {
  for (const collection of await db.listCollections())
    await Promise.all(
      (await collection.listDocuments()).map((document) => document.delete())
    );
}

/** The whole database at one moment, which is what a clone is. */
async function cloneInto(from: Firestore, to: Firestore) {
  for (const collection of await from.listCollections())
    for (const { id, data } of await rows(collection))
      await to.collection(collection.id).doc(id).set(data);
}

/** A wall-clock moment no write shares: only that can be read back later. */
async function wallMoment() {
  const pause = () => new Promise((resolve) => setTimeout(resolve, 50));
  await pause();
  const at = new Date().toISOString();
  await pause();
  return at;
}

// ---- §4.5.1, first step: the lists, read from the old database ----------

interface Listed {
  readonly id: string;
  readonly booking: DocumentData;
  readonly patient: DocumentData;
  readonly nationality: 'domestic' | 'foreign';
  readonly hasOldEvent: boolean;
}
interface ToCall extends Listed {
  readonly why: string;
  readonly dueAt?: string;
  readonly nextCallOn?: string;
}
interface Lists {
  readonly deleted: readonly string[];
  readonly actions: readonly {
    readonly at: string;
    readonly action: string;
    readonly target: string;
    readonly data: DocumentData;
  }[];
  /** Bookings that moved, as the old database has them now. */
  readonly moved: readonly {
    readonly id: string;
    readonly startsAt: string;
    readonly requestedBy: Requester;
  }[];
  /** 「取消舊時間」: bookings the point had, moved to a time that is over. */
  readonly overtaken: readonly Listed[];
  /** 「改醫師指示」: what the doctor said at a follow-up this one never saw. */
  readonly instructed: readonly (Listed & {
    readonly decision: DocumentData | undefined;
  })[];
  /** The results of calls, by the appointment of the row they were put on. */
  readonly outcomes: readonly {
    readonly appointmentId: string;
    readonly contact: DocumentData;
  }[];
  /** Visits that took place, and what the doctor then said, if anything. */
  readonly visited: readonly {
    readonly id: string;
    readonly decision: DocumentData | undefined;
  }[];
  readonly added: readonly Listed[];
  /** New bookings that are over: the system can not take them again. */
  readonly past: readonly Listed[];
  /** New bookings that were cancelled: nothing to redo, one event to delete. */
  readonly cancelled: readonly Listed[];
  /** The people the front desk has to telephone, why, and when to come. */
  readonly toCall: readonly ToCall[];
  /** Whether the opening hours were published again. */
  readonly schedule: Schedule | undefined;
}

/** The people to telephone, by the four rules of the tenth point. */
async function listCalls(
  from: Firestore,
  start: string,
  over: readonly Listed[],
  list: (id: string, data: DocumentData) => Promise<Listed>
): Promise<ToCall[]> {
  const calls: ToCall[] = [];
  // The clinic moved or cancelled it, and nobody has told the patient yet.
  for (const { id, data } of await rows(
    from.collection('appointments').where('updatedAt', '>=', start)
  )) {
    const contact = data['contact'] as DocumentData | undefined;
    if (
      ['rescheduled', 'cancelled'].includes(text(contact, 'reason')) &&
      text(contact, 'openedAt') >= start &&
      contact!['settledAt'] === undefined
    )
      calls.push({ ...(await list(id, data)), why: text(contact, 'reason') });
  }
  // The doctor wants him back, and he has not booked it.
  for (const { id: patientId, data } of await rows(
    from.collection('patient_follow_up_states').where('updatedAt', '>=', start)
  )) {
    const contact = data['contact'] as DocumentData | undefined;
    if (
      data['required'] !== true ||
      data['activeFollowUpAppointmentId'] !== undefined ||
      (contact?.['settledAt'] !== undefined &&
        contact['openedAt'] === data['updatedAt'])
    )
      continue;
    const source = data['sourceAppointmentId'] as string | undefined;
    const [any] = await rows(
      from.collection('appointments').where('patientId', '==', patientId)
    );
    const decision =
      source === undefined
        ? undefined
        : await read(from, `follow_ups/${source}`);
    calls.push({
      ...(await list(any!.id, any!.data)),
      why: 'follow_up_unbooked',
      ...(decision?.['dueAt'] ? { dueAt: text(decision, 'dueAt') } : {}),
      ...(contact?.['nextCallOn'] === undefined
        ? {}
        : { nextCallOn: text(contact, 'nextCallOn') })
    });
  }
  // Seen without an instruction, or a time nobody finished.
  for (const listed of over)
    if (listed.booking['status'] !== 'completed')
      calls.push({ ...listed, why: text(listed.booking, 'status') });
    else if ((await read(from, `follow_ups/${listed.id}`)) === undefined)
      calls.push({ ...listed, why: 'undecided' });
  // Nobody is called once archived: the old page has not listed him either.
  return calls.filter(({ patient }) => patient['archivedAt'] === undefined);
}

async function listChanges(from: Firestore, to: Firestore): Promise<Lists> {
  const start = new Date(T - 5 * MINUTE).toISOString();
  const missing = async (collection: string, field: string) => {
    const found = await rows(
      from.collection(collection).where(field, '>=', start)
    );
    const there = await Promise.all(
      found.map(({ id }) => to.collection(collection).doc(id).get())
    );
    return found.filter((_, index) => !there[index]!.exists);
  };
  const retention = (await missing('bd_retention_log', 'at')).filter(
    ({ data }) => data['action'] !== 'patient_search'
  );
  const audits = await missing('audit_events', 'occurredAt');

  const deleted = retention
    .filter(({ data }) => data['action'] === 'permanent_delete')
    .map(({ data }) => text(data, 'patientId'));
  // Records merged in, however long ago: read until nothing new turns up.
  for (const patientId of deleted)
    for (const { data } of await rows(
      from.collection('bd_retention_log').where('patientId', '==', patientId)
    ))
      if (data['action'] === 'confirm_identity') {
        const { provisionalPatientId } = data['result'] as {
          provisionalPatientId: string;
        };
        if (!deleted.includes(provisionalPatientId))
          deleted.push(provisionalPatientId);
      }

  const booked = await missing('appointments', 'createdAt');
  const list = async (id: string, data: DocumentData): Promise<Listed> => {
    const jobs = await rows(
      from.collection('outbox_jobs').where('appointmentId', '==', id)
    );
    const patientId = text(data, 'patientId');
    // A follow-up does not carry the nationality; his first booking does.
    const nationality = [
      data,
      ...(
        await rows(
          from.collection('appointments').where('patientId', '==', patientId)
        )
      ).map((row) => row.data)
    ].find((row) => row['intakeNationality'] !== undefined);
    return {
      id,
      booking: data,
      patient: (await read(from, `patients/${patientId}`))!,
      nationality: text(nationality, 'intakeNationality') as 'domestic',
      hasOldEvent: jobs.some((job) => job.data['status'] === 'completed')
    };
  };
  const isOver = (startsAt: string) => Date.parse(startsAt) <= clock;
  const added: Listed[] = [];
  const past: Listed[] = [];
  const cancelled: Listed[] = [];
  for (const { id, data } of booked) {
    const listed = await list(id, data);
    if (data['status'] === 'cancelled') cancelled.push(listed);
    else if (
      isOver(text(data, 'startsAt')) ||
      ['completed', 'no_show'].includes(text(data, 'status'))
    )
      past.push(listed);
    else added.push(listed);
  }
  const removed = audits
    .filter(({ data }) =>
      ['appointment_deleted', 'appointment_cancelled'].includes(
        text(data, 'action')
      )
    )
    .map(({ data }) => text(data, 'resourceId'));
  /** The bookings the point already had, and this happened to since. */
  const changed = (action: string) =>
    [
      ...new Set(
        audits
          .filter(({ data }) => data['action'] === action)
          .map(({ data }) => text(data, 'resourceId'))
      )
    ].filter((id) => !booked.some((booking) => booking.id === id));
  /** By its record, whoever asked for the change made at this moment. */
  const requestedBy = (booking: DocumentData, reason: string, at: string) => {
    const contact = booking['contact'] as DocumentData | undefined;
    return contact?.['reason'] === reason && contact['openedAt'] === at
      ? 'clinic'
      : 'patient';
  };
  const lastOf = (action: string, id: string) =>
    text(
      audits
        .filter(
          ({ data }) => data['action'] === action && data['resourceId'] === id
        )
        .sort((left, right) =>
          text(left.data, 'occurredAt').localeCompare(
            text(right.data, 'occurredAt')
          )
        )
        .at(-1)!.data,
      'occurredAt'
    );
  const moved = [];
  const overtaken: Listed[] = [];
  for (const id of changed('appointment_rescheduled')) {
    if (removed.includes(id)) continue;
    const booking = (await read(from, `appointments/${id}`))!;
    const startsAt = text(booking, 'startsAt');
    if (startsAt === text(await read(to, `appointments/${id}`), 'startsAt'))
      continue;
    if (isOver(startsAt)) overtaken.push(await list(id, booking));
    else
      moved.push({
        id,
        startsAt,
        requestedBy: requestedBy(
          booking,
          'rescheduled',
          lastOf('appointment_rescheduled', id)
        )
      } as const);
  }
  const visited = [];
  for (const id of changed('appointment_completed'))
    if (!overtaken.some((listed) => listed.id === id))
      visited.push({ id, decision: await read(from, `follow_ups/${id}`) });
  const instructed = [];
  for (const listed of [...past, ...overtaken])
    if (
      listed.booking['status'] === 'completed' &&
      listed.booking['bookingKind'] === 'follow_up' &&
      (await read(to, `patients/${text(listed.booking, 'patientId')}`)) !==
        undefined
    )
      instructed.push({
        ...listed,
        decision: await read(from, `follow_ups/${listed.id}`)
      });
  const cancelledBy = new Map<string, Requester>();
  for (const { data } of audits)
    if (data['action'] === 'appointment_cancelled') {
      const id = text(data, 'resourceId');
      const booking = (await read(from, `appointments/${id}`))!;
      cancelledBy.set(
        id,
        requestedBy(booking, 'cancelled', text(data, 'occurredAt'))
      );
    }
  const toCall = await listCalls(from, start, [...past, ...overtaken], list);
  const outcomes = [];
  for (const appointmentId of new Set(
    audits
      .filter(({ data }) => data['action'] === 'contact_outcome_recorded')
      .map(({ data }) => text(data, 'resourceId'))
  )) {
    const [state] = await rows(
      from
        .collection('patient_follow_up_states')
        .where('contact.sourceAppointmentId', '==', appointmentId)
    );
    const booking = await read(from, `appointments/${appointmentId}`);
    outcomes.push({
      appointmentId,
      contact: (state?.data['contact'] ?? booking!['contact']) as DocumentData
    });
  }
  return {
    deleted,
    moved,
    visited,
    overtaken,
    instructed,
    outcomes,
    added,
    past,
    cancelled,
    toCall,
    schedule: audits.some(({ data }) => data['action'] === 'schedule_published')
      ? ((await read(from, 'schedules/current'))!['schedule'] as Schedule)
      : undefined,
    actions: [
      ...retention.map(({ data }) => ({
        at: text(data, 'at'),
        action: text(data, 'action'),
        target: text(data, 'patientId'),
        data
      })),
      ...audits
        .filter(({ data }) =>
          ['appointment_deleted', 'appointment_cancelled'].includes(
            text(data, 'action')
          )
        )
        .map(({ data }) => ({
          at: text(data, 'occurredAt'),
          action: text(data, 'action'),
          target: text(data, 'resourceId'),
          data: {
            ...data,
            requestedBy: cancelledBy.get(text(data, 'resourceId'))
          }
        }))
    ].sort((left, right) => left.at.localeCompare(right.at))
  };
}

// ---- §4.5.1, second step: the same things again, on the restored one -----

/** First of all: what was still to come and is over by now. */
function lookAtTheTimeAgain(lists: Lists): Lists {
  const over = ({ startsAt }: { readonly startsAt: string }) =>
    Date.parse(startsAt) <= clock;
  const late = lists.added.filter(({ booking }) =>
    over(booking as { startsAt: string })
  );
  // None of the moved ones is over by then in this drill.
  expect(lists.moved.filter(over)).toEqual([]);
  return {
    ...lists,
    added: lists.added.filter((listed) => !late.includes(listed)),
    past: [...lists.past, ...late],
    toCall: [
      ...lists.toCall,
      ...late.map((listed) => ({ ...listed, why: 'late' }))
    ]
  };
}

/** The time he left, which the restored database still keeps for him. */
async function cancelOldTimes(to: Clinic, lists: Lists) {
  for (const { id } of lists.overtaken) await to.cancel(id, 'patient');
}

/** What the doctor said since, put on the visit the page still shows. */
async function redoInstructions(to: Clinic, lists: Lists) {
  for (const { patient, decision } of lists.instructed) {
    // Not said yet: he is on the paper, and the doctor is asked first.
    if (decision === undefined) continue;
    const shown = (await to.page()).find(
      ({ name, reason }) =>
        name === patient['name'] && reason === 'follow_up_unbooked'
    )!;
    await to.decide(
      shown.row!.appointmentId!,
      decision['decision'] === 'required' ? text(decision, 'dueAt') : undefined
    );
  }
}

/** The result of a call again, on the row that came back without it. */
async function redoOutcomes(to: Clinic, lists: Lists) {
  for (const { appointmentId, contact } of lists.outcomes) {
    const shown = (await to.page()).find(
      ({ row }) => row?.appointmentId === appointmentId
    );
    if (shown !== undefined)
      await to.called(
        shown,
        text(contact, 'lastOutcome') as 'reached',
        contact['nextCallOn'] as string | undefined
      );
  }
}

async function redoRemovals(to: Clinic, lists: Lists) {
  for (const { action, target, data } of lists.actions) {
    if (lists.deleted.includes(target)) continue;
    // Not in the new database: a new booking that was cancelled, or a new
    // patient, whose hold is set again once he has been put back.
    const where = action.startsWith('appointment_')
      ? 'appointments'
      : 'patients';
    if ((await read(to.db, `${where}/${target}`)) === undefined) continue;
    const command = { idempotencyKey: key(), patientId: target };
    if (action === 'appointment_deleted')
      await to.appointments.delete(
        target,
        DeleteAppointmentRequestSchema.parse({
          idempotencyKey: key(),
          reasonCode: data['reasonCode'] as unknown
        }),
        RELOGIN,
        MANAGER
      );
    else if (action === 'appointment_cancelled')
      await to.cancel(target, data['requestedBy'] as Requester);
    else if (action === 'archive')
      await to.retention.archive(command, RELOGIN, MANAGER);
    else if (action === 'legal_hold')
      await to.retention.setLegalHold(
        {
          ...command,
          hold: (data['result'] as { legalHold: boolean }).legalHold,
          reasonCode: text(data, 'reasonCode')
        },
        RELOGIN,
        MANAGER
      );
    else throw new Error(`This drill has no button for ${action}.`);
  }
}

async function redoPermanentDeletions(
  to: Clinic,
  from: Firestore,
  lists: Lists
) {
  for (const patientId of lists.deleted) {
    const patient = await read(to.db, `patients/${patientId}`);
    if (patient === undefined) continue;
    expect(patient['legalHold']).not.toBe(true);
    expect(Date.parse(text(patient, 'restorableUntil'))).toBeLessThan(clock);
    // The workbench shows no ids: the manager finds the person by name.
    const found = await to.retention.searchPatients(
      { q: text(patient, 'name') },
      MANAGER
    );
    expect(found.patients.map((row) => row.patientId)).toEqual([patientId]);
    const [log] = await rows(
      from
        .collection('bd_retention_log')
        .where('patientId', '==', patientId)
        .where('action', '==', 'permanent_delete')
    );
    await to.retention.permanentlyDelete(
      {
        idempotencyKey: key(),
        patientId,
        reasonCode: text(log?.data, 'reasonCode')
      },
      RELOGIN,
      MANAGER
    );
    expect(await read(to.db, `patients/${patientId}`)).toBeUndefined();
  }
}

/** What the clinic opened since goes first: bookings were moved there. */
async function publishOpenings(to: Clinic, lists: Lists) {
  if (lists.schedule === undefined) return;
  const current = (await read(to.db, 'schedules/current'))![
    'schedule'
  ] as Schedule;
  await publish(to.db, {
    ...current,
    dateExceptions: lists.schedule.dateExceptions.filter(
      ({ kind }) => kind === 'extra_open'
    )
  });
}

/** The hold of a patient who was new after the point. */
async function redoNewHolds(to: Clinic, from: Firestore, lists: Lists) {
  for (const { action, target, data } of lists.actions) {
    if (action !== 'legal_hold' || lists.deleted.includes(target)) continue;
    if ((await read(to.db, `patients/${target}`)) !== undefined) continue;
    const patient = (await read(from, `patients/${target}`))!;
    // Only a visit that is over: he is here once the telephone call booked him.
    const patientId = await samePerson(to.db, patient);
    if (patientId === undefined) continue;
    if ((await read(to.db, `patients/${patientId}`))!['legalHold'] === true)
      continue;
    await to.retention.setLegalHold(
      {
        idempotencyKey: key(),
        patientId,
        hold: (data['result'] as { legalHold: boolean }).legalHold,
        reasonCode: text(data, 'reasonCode')
      },
      RELOGIN,
      MANAGER
    );
  }
}

async function redoMoves(to: Clinic, lists: Lists) {
  for (const { id, startsAt, requestedBy } of lists.moved)
    await to.move(id, slotAt(startsAt), requestedBy);
}

/** Finds the person by what is on the paper, as staff do from the list. */
async function samePerson(db: Firestore, listed: DocumentData) {
  const found = await rows(
    db.collection('patients').where('name', '==', listed['name'])
  );
  return found.find(
    ({ data }) =>
      data['phoneDigits'] === listed['phoneDigits'] &&
      data['birthMonthDay'] === listed['birthMonthDay']
  )?.id;
}

async function redoVisits(to: Clinic, lists: Lists) {
  for (const { id, decision } of lists.visited) {
    await to.visit(id);
    if (decision !== undefined)
      await to.decide(
        id,
        decision['decision'] === 'required'
          ? text(decision, 'dueAt')
          : undefined
      );
  }
}

/** The booking of the same person at the same time, by what is on the paper. */
async function sameBooking(db: Firestore, listed: Lists['added'][number]) {
  for (const { id, data } of await rows(
    db
      .collection('appointments')
      .where('startsAt', '==', listed.booking['startsAt'])
  )) {
    const patient = await read(db, `patients/${text(data, 'patientId')}`);
    if (
      patient?.['name'] === listed.patient['name'] &&
      patient?.['phoneDigits'] === listed.patient['phoneDigits'] &&
      patient?.['birthMonthDay'] === listed.patient['birthMonthDay']
    )
      return id;
  }
  return undefined;
}

const intakeOf = ({ patient, nationality }: Listed) => ({
  name: text(patient, 'name'),
  phone: text(patient, 'phoneDigits'),
  birthDate: text(patient, 'birthMonthDay'),
  nationality
});

async function redoBookings(to: Clinic, lists: Lists) {
  for (const listed of lists.added) {
    if ((await sameBooking(to.db, listed)) !== undefined) continue;
    const { booking } = listed;
    const known = await samePerson(to.db, listed.patient);
    await to.appointments.create(
      CreateAppointmentRequestSchema.parse({
        idempotencyKey: key(),
        slotId: slotAt(text(booking, 'startsAt')),
        serviceId: text(booking, 'itemId'),
        bookingKind: booking['bookingKind'] as unknown,
        noticeChannel: 'phone',
        ...(booking['bookingKind'] !== 'follow_up'
          ? { intake: intakeOf(listed) }
          : known === undefined
            ? // Seen after the point, so the new database never saw him.
              { preLaunchPatient: true, intake: intakeOf(listed) }
            : { onBehalfPatientId: known })
      }),
      FRONT_DESK
    );
  }
}

/** §4.3.1 step 7.7: jobs whose booking the calendar shows differently. */
async function unexplainedJobs(
  to: Firestore,
  lists: Lists,
  ours: readonly string[]
) {
  const unexplained: string[] = [];
  const redone = new Set(
    lists.moved
      .map(({ id }) => id)
      .concat(lists.actions.map(({ target }) => target))
      .concat(lists.overtaken.map(({ id }) => id))
  );
  for (const status of ['pending', 'in_progress'])
    for (const { data } of await rows(
      to.collection('outbox_jobs').where('status', '==', status)
    )) {
      const id = text(data, 'appointmentId');
      if (ours.includes(id)) continue;
      const booking = await read(to, `appointments/${id}`);
      if (booking === undefined || booking['patientArchived'] === true)
        continue;
      const shown = onCalendar(id);
      if (shown === booking['startsAt']) continue;
      // Rebuilt a moment ago: only the time on the paper can be compared.
      if (
        shown === undefined &&
        [
          ...lists.added.map((listed) => text(listed.booking, 'startsAt')),
          ...lists.toCall.map((listed) => listed.dueAt)
        ].includes(text(booking, 'startsAt'))
      )
        continue;
      const listed = lists.moved.find((move) => move.id === id);
      if (
        redone.has(id) &&
        (listed?.startsAt === booking['startsAt'] ||
          booking['status'] === 'cancelled')
      )
        continue;
      unexplained.push(`${id}: ${text(booking, 'startsAt')}, not ${shown}`);
    }
  return unexplained;
}

const violations = async (to: Clinic) => {
  const run = await to.outbox.checkInvariants!('manual');
  expect(run.incomplete).toBe(false);
  return Object.fromEntries(
    run.results
      .filter((result) => result.violations + result.inProgress > 0)
      .map((result) => [result.code, result.violations + result.inProgress])
  );
};
const openCards = async (to: Clinic) =>
  (await to.review.candidates(MANAGER)).filter((card) =>
    ['pending', 'unmatched', 'conflict', 'failed'].includes(card.status)
  );

// ---- The incident, then the whole runbook, once --------------------------

const ids = {
  deleted: '',
  archived: '',
  held: '',
  removed: '',
  moved: '',
  visited: '',
  movedTwice: '',
  movedThenCancelled: '',
  movedAndBack: '',
  closedDay: '',
  closedDaySeen: '',
  broughtForward: '',
  followUpForward: '',
  movedLate: '',
  cancelledToday: '',
  cancelledTodayByClinic: '',
  toldOfCancel: '',
  backByClinic: '',
  returnedDone: '',
  returnedAgain: '',
  noMoreCalls: ''
};
const people = { deleted: '', archived: '', held: '' };
const drill = {} as {
  lists: Lists;
  report: Awaited<ReturnType<typeof verifyRecoveryClone>>;
  unexplained: string[];
  deadLetters: number[];
  v6: Record<string, number>;
  v6Orphans: Awaited<ReturnType<typeof orphans>>;
  extraMoves: string[];
  oldPage: readonly PageRow[];
  newPage: readonly PageRow[];
  calls: readonly ToCall[];
  publishAtOnce: string;
  cards: Awaited<ReturnType<typeof openCards>>;
  final: Record<string, number>;
  finalCards: Awaited<ReturnType<typeof openCards>>;
  whenThePastIsCleared: Record<string, number>;
};
const DUE_AT = '2030-01-16T07:15:00.000Z';
const MOVED_TO = '2030-01-10T06:00:00.000Z';
const SEEN_DUE_AT = '2030-01-17T07:15:00.000Z';
const AGAIN_DUE_AT = '2030-01-21T07:15:00.000Z';
const FORWARD_DUE_AT = '2030-01-22T07:15:00.000Z';
const BOOKED_DUE_AT = '2030-01-18T07:15:00.000Z';
/** Saturday 2030-01-12 closes; Sunday morning opens for the people of it. */
const CLOSED_DAY = 10;
const OPENED: Schedule = {
  ...SCHEDULE,
  dateExceptions: [
    {
      date: '2030-01-13',
      kind: 'extra_open',
      intervals: [{ startLocalTime: '10:00', endLocalTime: '11:30' }]
    }
  ]
};
const CLOSED: Schedule = {
  ...OPENED,
  dateExceptions: [
    { date: '2030-01-12', kind: 'closed' },
    ...OPENED.dateExceptions
  ]
};
const OPENED_AT = '2030-01-13T02:00:00.000Z';

/** A clinic with history, up to the restore point. */
async function beforeThePoint(from: Clinic) {
  clock = T - 60 * DAY;
  await from.maintenance('open', new Date(T + 30 * DAY).toISOString());
  await from.db.doc('calendar_pilot_configuration/active').set({
    activeSourceId: C1_SYNTHETIC_CALENDAR_SOURCE_ID,
    version: 1,
    expiresAt: new Date(T + 60 * DAY).toISOString(),
    inboundEnabled: true,
    outboundEnabled: true,
    health: 'healthy'
  });
  await from.db
    .doc(`calendar_pilot_sources/${C1_SYNTHETIC_CALENDAR_SOURCE_ID}`)
    .set({ displayName: 'synthetic source' });
  await publish(from.db, SCHEDULE);

  ids.deleted = await from.book(slot(-50, '1200'), '合成林刪除', '0912000001');
  people.deleted = await patientOf(from.db, ids.deleted);
  clock = T - 50 * DAY + 180 * MINUTE;
  await from.visit(ids.deleted);
  clock = T - 40 * DAY;
  await from.retention.archive(
    { idempotencyKey: key(), patientId: people.deleted },
    RELOGIN,
    MANAGER
  );

  clock = T - 20 * DAY;
  ids.archived = await from.book(slot(-10, '1200'), '合成陳封存', '0912000002');
  people.archived = await patientOf(from.db, ids.archived);
  await from.drain();
  clock = T - 10 * DAY + 180 * MINUTE;
  await from.visit(ids.archived);

  clock = T - 3 * DAY;
  ids.held = await from.book(slot(5, '1200'), '合成黃保全', '0912000003');
  people.held = await patientOf(from.db, ids.held);
  ids.removed = await from.book(slot(6, '1200'), '合成張誤建', '0912000004');
  for (let index = 1; index <= 7; index += 1)
    await from.book(
      slot(index, '1300'),
      `合成客人${'一二三四五六七'[index - 1]}`,
      `09120001${String(index).padStart(2, '0')}`
    );
  ids.visited = await from.book(slot(0, '1200'), '合成周看診', '0912000007');
  ids.movedTwice = await from.book(
    slot(2, '1400'),
    '合成鄭改兩次',
    '0912000008'
  );
  ids.movedThenCancelled = await from.book(
    slot(3, '1400'),
    '合成王改完取消',
    '0912000009'
  );
  ids.movedAndBack = await from.book(
    slot(4, '1400'),
    '合成馮改走改回',
    '0912000010'
  );
  ids.closedDay = await from.book(
    slot(CLOSED_DAY, '1200'),
    '合成褚休診',
    '0912000011'
  );
  ids.closedDaySeen = await from.book(
    slot(CLOSED_DAY, '1230'),
    '合成衛休診提前',
    '0912000012'
  );
  ids.broughtForward = await from.book(
    slot(7, '1400'),
    '合成蔡提前看完',
    '0912000013'
  );
  ids.movedLate = await from.book(
    slot(0, '1330'),
    '合成蔣今天改期',
    '0912000014'
  );
  ids.cancelledToday = await from.book(
    slot(0, '1500'),
    '合成沈今天取消',
    '0912000015'
  );
  ids.cancelledTodayByClinic = await from.book(
    slot(0, '1530'),
    '合成韓診所取消',
    '0912000016'
  );
  ids.toldOfCancel = await from.book(
    slot(5, '1400'),
    '合成楊已告知',
    '0912000017'
  );
  ids.backByClinic = await from.book(
    slot(6, '1400'),
    '合成何診所改回',
    '0912000018'
  );
  // Nobody finished this one: on the page before the point, and after it.
  await from.book(slot(-1, '1200'), '合成朱沒處理', '0912000019');
  const seenBefore = (time: string, name: string, phone: string) =>
    from.book(slot(-2, time), name, phone);
  ids.returnedDone = await seenBefore('1200', '合成秦不用再回', '0912000020');
  ids.returnedAgain = await seenBefore('1230', '合成尤還要再回', '0912000021');
  ids.noMoreCalls = await seenBefore('1300', '合成施不要聯絡', '0912000022');
  const early = await seenBefore('1330', '合成孔回診提前', '0912000023');
  const undecided = await seenBefore('1400', '合成呂沒登錄', '0912000024');
  clock = T - 2 * DAY + 240 * MINUTE;
  await from.visit(undecided);
  for (const id of [
    ids.returnedDone,
    ids.returnedAgain,
    ids.noMoreCalls,
    early
  ]) {
    await from.visit(id);
    await from.decide(id, '2030-01-08T04:15:00.000Z');
  }
  ids.followUpForward = await from.followUp('2030-01-08T04:15:00.000Z', {
    onBehalfPatientId: await patientOf(from.db, early)
  });
  await from.drain();
  await from.syncCalendar();

  // Booked just before the point, so their jobs are still waiting in it.
  clock = T - 2 * MINUTE;
  ids.moved = await from.book(slot(7, '1200'), '合成吳改期', '0912000005');
  await from.book(slot(8, '1200'), '合成許不變', '0912000006');
  clock = T;
}

/** What happened in the old database after the point, until writes stopped. */
async function afterThePoint(from: Clinic) {
  wait(5);
  await from.drain();
  await from.retention.permanentlyDelete(
    {
      idempotencyKey: key(),
      patientId: people.deleted,
      reasonCode: 'patient_request'
    },
    RELOGIN,
    MANAGER
  );
  wait(1);
  await from.retention.archive(
    { idempotencyKey: key(), patientId: people.archived },
    RELOGIN,
    MANAGER
  );
  wait(1);
  await from.retention.setLegalHold(
    {
      idempotencyKey: key(),
      patientId: people.held,
      hold: true,
      reasonCode: 'other'
    },
    RELOGIN,
    MANAGER
  );
  wait(1);
  await from.appointments.delete(
    ids.removed,
    { idempotencyKey: key(), reasonCode: 'created_in_error' },
    RELOGIN,
    MANAGER
  );
  wait(1);
  await from.appointments.reschedule(
    ids.moved,
    { idempotencyKey: key(), targetSlotId: slotAt(MOVED_TO) },
    FRONT_DESK
  );
  const move = async (
    id: string,
    targetSlotId: string,
    requestedBy: Requester = 'clinic'
  ) => {
    await from.move(id, targetSlotId, requestedBy);
    await from.drain();
  };
  const callResult = async (
    name: string,
    outcome: 'reached' | 'do_not_contact' | 'call_later',
    nextCallOn?: string
  ) =>
    from.called(
      (await from.page()).find((row) => row.name === name)!,
      outcome,
      nextCallOn
    );
  await move(ids.movedTwice, slot(2, '1500'));
  await move(ids.movedTwice, slot(2, '1600'));
  await move(ids.movedThenCancelled, slot(3, '1500'));
  await from.appointments.cancel(
    ids.movedThenCancelled,
    { idempotencyKey: key() },
    FRONT_DESK
  );
  await move(ids.movedAndBack, slot(4, '1500'));
  await move(ids.movedAndBack, slot(4, '1400'));
  // A day closes, and its booking goes to a morning opened for it.
  await publish(from.db, OPENED);
  await move(ids.closedDaySeen, slot(0, '1430'), 'patient');
  await move(ids.closedDay, slotAt(OPENED_AT));
  await publish(from.db, CLOSED);

  // Today's: one to next week, one to a time that comes, two cancelled.
  await move(ids.movedLate, slot(7, '1500'), 'patient');
  await move(ids.broughtForward, slot(0, '1400'), 'patient');
  await move(ids.followUpForward, slot(0, '1315'), 'patient');
  await from.cancel(ids.cancelledToday, 'patient');
  await from.cancel(ids.cancelledTodayByClinic, 'clinic');
  await from.cancel(ids.toldOfCancel, 'clinic');
  await callResult('合成楊已告知', 'reached');
  // The patient knows the other time; the clinic moved it back.
  await move(ids.backByClinic, slot(6, '1500'), 'patient');
  await move(ids.backByClinic, slot(6, '1400'), 'clinic');
  await callResult('合成施不要聯絡', 'do_not_contact');
  // Waiting for a follow-up at the point; booked, and seen today.
  const comesToday = async (source: string, minutes: number) => {
    const at = new Date(T + (120 + minutes) * MINUTE).toISOString();
    const id = await from.followUp(at, {
      onBehalfPatientId: await patientOf(old, source)
    });
    await from.visit(id);
    return id;
  };
  await from.decide(await comesToday(ids.returnedDone, 15));
  await from.decide(await comesToday(ids.returnedAgain, 45), AGAIN_DUE_AT);
  await from.visit(ids.followUpForward);
  await from.decide(ids.followUpForward, AGAIN_DUE_AT);
  await from.visit(ids.broughtForward);
  await from.decide(ids.broughtForward, FORWARD_DUE_AT);
  await from.visit(ids.closedDaySeen);
  await from.decide(ids.closedDaySeen);

  // Seen today, told to come back, and booked again on the spot.
  await from.visit(ids.visited);
  await from.decide(ids.visited, DUE_AT);
  await from.followUp(DUE_AT, {
    onBehalfPatientId: await patientOf(old, ids.visited)
  });
  // The same for somebody new today, and for one who has not booked it yet.
  const seen = await from.book(slot(0, '1230'), '合成新客要回診', '0912000204');
  await from.visit(seen);
  await from.decide(seen, SEEN_DUE_AT);
  await from.retention.setLegalHold(
    {
      idempotencyKey: key(),
      patientId: await patientOf(old, seen),
      hold: true,
      reasonCode: 'other'
    },
    RELOGIN,
    MANAGER
  );
  const again = await from.book(
    slot(0, '1300'),
    '合成新客已約回診',
    '0912000205'
  );
  await from.visit(again);
  await from.decide(again, BOOKED_DUE_AT);
  await from.followUp(BOOKED_DUE_AT, {
    onBehalfPatientId: await patientOf(old, again)
  });
  // New, and put on hold; new, and cancelled by the clinic; new, and moved.
  const held = await from.book(slot(9, '1330'), '合成新客保全', '0912000206');
  await from.retention.setLegalHold(
    {
      idempotencyKey: key(),
      patientId: await patientOf(old, held),
      hold: true,
      reasonCode: 'other'
    },
    RELOGIN,
    MANAGER
  );
  const cancelled = await from.book(
    slot(9, '1400'),
    '合成新客被取消',
    '0912000207'
  );
  await from.appointments.cancel(
    cancelled,
    { idempotencyKey: key(), changeRequestedBy: 'clinic' },
    FRONT_DESK
  );
  await move(
    await from.book(slot(9, '1430'), '合成新客改期', '0912000208'),
    slot(9, '1500')
  );
  // New: seen, and to be called no more or another day; not finished; coming
  // this afternoon; from before the system, and cancelled by himself.
  for (const [time, name, phone, dueAt] of [
    ['1600', '合成新客不要聯絡', '0912000209', '2030-01-23T07:15:00.000Z'],
    ['1630', '合成新客再打', '0912000210', '2030-01-24T07:15:00.000Z']
  ] as const) {
    const id = await from.book(slot(0, time), name, phone);
    await from.visit(id);
    await from.decide(id, dueAt);
  }
  // Told to come back, and archived since.
  const gone = await from.book(slot(0, '1800'), '合成新客封存', '0912000215');
  await from.visit(gone);
  await from.decide(gone, '2030-01-25T07:15:00.000Z');
  await from.drain();
  await from.retention.archive(
    { idempotencyKey: key(), patientId: await patientOf(old, gone) },
    RELOGIN,
    MANAGER
  );
  await callResult('合成新客不要聯絡', 'do_not_contact');
  await callResult('合成新客再打', 'call_later', '2030-01-04');
  await from.appointments.arrive(
    await from.book(slot(0, '1330'), '合成新客沒按完成', '0912000211'),
    { idempotencyKey: key() },
    FRONT_DESK
  );
  await from.visit(
    await from.book(slot(0, '1730'), '合成新客沒登錄', '0912000214')
  );
  await from.book(slot(0, '1500'), '合成新客下午', '0912000212');
  await from.cancel(
    await from.followUp('2030-01-11T04:15:00.000Z', {
      preLaunchPatient: true,
      intake: {
        name: '合成新客上線前',
        phone: '0912000213',
        birthDate: '--05-20',
        nationality: 'domestic'
      }
    }),
    'patient'
  );
  wait(1);
  await from.book(slot(9, '1200'), '合成新客甲', '0912000201');
  await from.book(slot(9, '1230'), '合成新客乙', '0912000202');
  // Ten to three in the afternoon, when the writes stop.
  clock = T + 290 * MINUTE;
  await from.drain();
  await from.syncCalendar();
  // The last one: written, but its job never went out.
  await from.book(slot(9, '1300'), '合成新客丙', '0912000203');
}

async function runDrill() {
  const from = clinic(old, 'old');
  const to = clinic(restored, 'new');
  await beforeThePoint(from);
  const readTime = await wallMoment();
  await cloneInto(old, restored);
  await afterThePoint(from);

  // §4.2: stop writing, wait five minutes, nothing on its way.
  expect(await from.maintenance('close')).toMatchObject({
    state: 'paused',
    verified: true
  });
  wait(5);
  expect(await from.maintenance('status')).toMatchObject({
    state: 'paused',
    activity: { outboxSending: 0, calendarSyncHeld: false }
  });

  // §4.3.1 A: the restored database came back open, so close it first.
  expect((await to.maintenance('status')).state).toBe('open');
  await to.maintenance('close');
  // §4.4: V1 to V3, V4 from V1, and the opening hours by eye.
  drill.report = await verifyRecoveryClone({
    project: 'beauessence-clinic-stg-a',
    database: RESTORED,
    manifest: JSON.parse(
      JSON.stringify(await buildRecoveryManifest(old, readTime))
    ) as unknown,
    db: restored
  });
  const published = (
    await rows(
      restored
        .collection('audit_events')
        .where('action', '==', 'schedule_published')
    )
  ).at(-1);
  expect((published?.data['after'] as { version: number }).version).toBe(
    (await read(restored, 'schedules/current'))?.['publishedVersion']
  );

  // §4.3.1 step 7.3: the lists, before anything opens.
  drill.lists = await listChanges(old, restored);
  // §4.3.1 step 2: the page of the old system, copied before the switch.
  drill.oldPage = await from.page();

  // Steps 7.4 and 7.5: open for a short while and redo it all.
  clock = T + 390 * MINUTE;
  await to.maintenance('open', new Date(clock + 120 * MINUTE).toISOString());
  drill.lists = lookAtTheTimeAgain(drill.lists);
  // The final hours at once are refused: a booking is still on the closed day.
  drill.publishAtOnce = await publish(restored, drill.lists.schedule!).then(
    () => 'published',
    (error: unknown) => (error as { code: string }).code
  );
  await cancelOldTimes(to, drill.lists);
  await publishOpenings(to, drill.lists);
  await redoMoves(to, drill.lists);
  await redoRemovals(to, drill.lists);
  await publish(restored, drill.lists.schedule!);
  await redoPermanentDeletions(to, old, drill.lists);
  await redoVisits(to, drill.lists);
  await redoInstructions(to, drill.lists);
  await redoOutcomes(to, drill.lists);
  // Marked first: a rebuilt booking gets an event that looks the same.
  for (const { id } of drill.lists.added.filter((row) => row.hasOldEvent)) {
    const eventId = calendarEventIdForAppointment(id);
    const event = google.get(eventId);
    if (event !== undefined && event.status !== 'cancelled')
      await answer(eventUrl(eventId), {
        method: 'PATCH',
        body: JSON.stringify({ summary: `舊 ${event['summary'] as string}` })
      });
  }
  await redoBookings(to, drill.lists);
  await redoNewHolds(to, old, drill.lists);
  // The front desk telephones. Whoever the page has by now is crossed out.
  drill.newPage = await to.page();
  drill.calls = drill.lists.toCall.filter(
    ({ patient }) => !drill.newPage.some(({ name }) => name === patient['name'])
  );
  for (const listed of drill.calls)
    if (listed.dueAt !== undefined && listed.nextCallOn === undefined)
      await to.followUp(listed.dueAt, {
        preLaunchPatient: true,
        intake: intakeOf(listed)
      });
  await redoNewHolds(to, old, drill.lists);

  // Step 7.6, V5: one synthetic visit today, one booked and cancelled.
  const today = await to.book(slot(0, '1700'), '合成驗證甲', '0912000301');
  await to.visit(today);
  const cancelled = await to.book(slot(2, '1700'), '合成驗證乙', '0912000302');
  await to.appointments.cancel(
    cancelled,
    { idempotencyKey: key() },
    FRONT_DESK
  );

  // Steps 7.7 and 7.8: compare what still waits, then send it.
  drill.unexplained = await unexplainedJobs(restored, drill.lists, [
    today,
    cancelled
  ]);
  const deadLetters = async () =>
    (
      await rows(
        restored.collection('outbox_jobs').where('status', '==', 'dead_letter')
      )
    ).length;
  drill.deadLetters = [await deadLetters()];
  await to.drain();
  drill.deadLetters.push(await deadLetters());
  wait(15);

  // V6, and which ones: the calendar has them, the database does not.
  drill.extraMoves = [];
  drill.v6 = await violations(to);
  drill.v6Orphans = await orphans(restored);

  // §4.5 item 3, then §6: open for good, read the calendar back, and settle
  // the cards of the events that a rebuilt booking replaced.
  await to.maintenance('open', new Date(clock + 60 * DAY).toISOString());
  await to.syncCalendar();
  drill.cards = await openCards(to);
  for (const listed of drill.lists.added.filter((row) => row.hasOldEvent)) {
    const rebuilt = await sameBooking(restored, listed);
    if (rebuilt === undefined || onCalendar(rebuilt) === undefined) continue;
    const eventId = calendarEventIdForAppointment(listed.id);
    expect(google.get(eventId)!['summary']).toMatch(/^舊 /u);
    const card = drill.cards.find(
      ({ appointmentId }) => appointmentId === listed.id
    );
    if (card === undefined) continue;
    await to.review.reviewCandidate(
      card.candidateId,
      'reject',
      { idempotencyKey: key(), expectedVersion: card.expectedVersion },
      MANAGER
    );
    await deleteByHand(eventId);
  }
  // Not to be redone: settle the card. The event of a cancelled booking goes,
  // the one of a visit that is over stays.
  for (const listed of [...drill.lists.past, ...drill.lists.cancelled]) {
    // Archiving him took his event off the calendar: nothing to settle.
    if (onCalendar(listed.id) === undefined) continue;
    const card = drill.cards.find(
      ({ appointmentId }) => appointmentId === listed.id
    )!;
    await to.review.reviewCandidate(
      card.candidateId,
      'reject',
      { idempotencyKey: key(), expectedVersion: card.expectedVersion },
      MANAGER
    );
    if (drill.lists.cancelled.includes(listed))
      await deleteByHand(calendarEventIdForAppointment(listed.id));
  }
  // §6 step 6: a "moved" event the history of the booking does not know, and
  // the reminder of a visit this database does not have.
  for (const event of onTheCalendar()) {
    const owner = await read(restored, `appointments/${event.owner}`);
    const known = (owner?.['calendarRescheduledFrom'] ?? []) as string[];
    if (event.kind === 'history' && !known.includes(event.startsAt)) {
      drill.extraMoves.push(event.title.slice(0, 2));
      await deleteByHand(event.id);
    }
    if (
      event.kind === 'followup' &&
      (owner === undefined || owner['status'] === 'cancelled')
    )
      await deleteByHand(event.id);
  }
  wait(15);
  await to.syncCalendar();
  drill.final = await violations(to);
  drill.finalCards = await openCards(to);
  // The day the decision maker wrote down has come.
  for (const { id } of drill.lists.past)
    await deleteByHand(calendarEventIdForAppointment(id));
  wait(15);
  drill.whenThePastIsCleared = await violations(to);
}

beforeAll(async () => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    `restore-after-point-${Date.now()}`
  );
  old = getFirestore(app);
  restored = getFirestore(app, RESTORED);
  vi.stubGlobal('fetch', vi.fn(answer));
  await wipe(old);
  await wipe(restored);
  await runDrill();
}, 120_000);
afterAll(async () => {
  vi.unstubAllGlobals();
  await wipe(old);
  await wipe(restored);
  await deleteApp(app);
});

describe('the restore runbook, followed once from stop to calendar', () => {
  it('passes V1 to V3 on the copy and lists everything after the point', () => {
    expect(drill.report.overall).toBe('PASS');
    expect(drill.report.checks.V1.collections['appointments']).toEqual({
      expected: 32,
      actual: 32
    });
    expect(drill.lists.deleted).toEqual([people.deleted]);
    expect(drill.lists.actions.map(({ action }) => action)).toEqual([
      'permanent_delete',
      'archive',
      'legal_hold',
      'appointment_deleted',
      // Moved then cancelled; two of today; and the one told of it.
      ...Array<string>(4).fill('appointment_cancelled'),
      'legal_hold',
      'legal_hold',
      // New: cancelled by the clinic, archived, and cancelled by himself.
      'appointment_cancelled',
      'archive',
      'appointment_cancelled'
    ]);
    expect(
      drill.lists.moved.map(({ id }) => id).sort(),
      'moved and back is where it was'
    ).toEqual([ids.moved, ids.movedTwice, ids.closedDay, ids.movedLate].sort());
    expect(
      drill.lists.overtaken.map(({ id }) => id).sort(),
      'moved to a time that is over'
    ).toEqual(
      [ids.closedDaySeen, ids.broughtForward, ids.followUpForward].sort()
    );
    expect(
      drill.lists.added.map(({ patient, hasOldEvent }) => [
        patient['name'],
        hasOldEvent
      ])
    ).toEqual([
      ['合成周看診', true],
      ['合成新客已約回診', true],
      ['合成新客保全', true],
      ['合成新客改期', true],
      ['合成新客甲', true],
      ['合成新客乙', true],
      ['合成新客丙', false]
    ]);
  });

  it('has every client who booked after the point, the unsent one too', async () => {
    for (const listed of drill.lists.added) {
      const id = await sameBooking(restored, listed);
      expect(id, text(listed.patient, 'name')).toBeDefined();
      expect(onCalendar(id!)).toBe(listed.booking['startsAt']);
    }
  });

  it('keeps the new time of the moved booking, here and on the calendar', async () => {
    expect(await read(restored, `appointments/${ids.moved}`)).toMatchObject({
      status: 'confirmed',
      startsAt: MOVED_TO
    });
    expect(onCalendar(ids.moved)).toBe(MOVED_TO);
    expect(drill.unexplained.join()).toBe('');
    expect(drill.deadLetters).toEqual([0, 0]);
  });

  it('keeps what was removed removed, the archive archived and the hold held', async () => {
    const { deleted, archived, held } = people;
    expect(await read(restored, `patients/${deleted}`)).toBeUndefined();
    // Nothing anywhere but the record that it was deleted.
    const traces = [];
    for (const collection of await restored.listCollections())
      for (const { id, data } of await rows(collection))
        if (`${id} ${JSON.stringify(data)}`.includes(deleted))
          traces.push(collection.id);
    expect([...new Set(traces)].sort()).toEqual(['bd_retention_log']);
    expect(await read(restored, `appointments/${ids.removed}`)).toBeUndefined();
    expect(await read(restored, `patients/${archived}`)).toHaveProperty(
      'archivedAt'
    );
    expect(await read(restored, `patients/${held}`)).toMatchObject({
      legalHold: true
    });
    for (const id of [ids.deleted, ids.archived, ids.removed])
      expect(onCalendar(id)).toBeUndefined();
  });

  it('loses nobody the old follow-up page asked to call', () => {
    const named = ({ name, reason }: PageRow) => `${name} ${reason}`;
    const shown = drill.newPage.map(named);
    const onPaper = drill.calls.map(
      ({ patient, why }) => `${text(patient, 'name')} ${why}`
    );
    expect(drill.oldPage).toHaveLength(17);
    expect(
      drill.oldPage
        .map(named)
        .filter((row) => !shown.includes(row) && !onPaper.includes(row))
    ).toEqual([]);
    // And nobody is called who should not be.
    const before = drill.oldPage.map(named);
    expect(shown.filter((row) => !before.includes(row))).toEqual([]);
    expect(
      onPaper.filter((row) => !before.includes(row)),
      'came and was not finished; his time passed during the restore'
    ).toEqual(['合成新客沒按完成 arrived', '合成新客下午 late']);
  });

  it('cancels the time a booking left when the new one is over', async () => {
    for (const { id } of drill.lists.overtaken) {
      expect(await read(restored, `appointments/${id}`)).toMatchObject({
        status: 'cancelled'
      });
      expect(
        drill.cards.map(({ appointmentId }) => appointmentId)
      ).not.toContain(id);
    }
    const [booking] = await rows(
      restored
        .collection('appointments')
        .where('startsAt', '==', FORWARD_DUE_AT)
    );
    expect(booking?.data).toMatchObject({
      bookingKind: 'follow_up',
      status: 'confirmed'
    });
  });

  it('puts what the doctor said since on the visit that came back', async () => {
    const state = async (name: string) => {
      const [patient] = await rows(
        restored.collection('patients').where('name', '==', name)
      );
      const data = await read(
        restored,
        `patient_follow_up_states/${patient!.id}`
      );
      return [
        data?.['required'],
        (
          await read(
            restored,
            `follow_ups/${text(data, 'sourceAppointmentId')}`
          )
        )?.['dueAt']
      ];
    };
    expect(await state('合成秦不用再回')).toEqual([false, null]);
    expect(await state('合成尤還要再回')).toEqual([true, AGAIN_DUE_AT]);
    expect(await state('合成孔回診提前')).toEqual([true, AGAIN_DUE_AT]);
  });

  it('moves and cancels the bookings of today after their time', async () => {
    expect(await read(restored, `appointments/${ids.movedLate}`)).toMatchObject(
      {
        status: 'confirmed',
        startsAt: (await read(old, `appointments/${ids.movedLate}`))![
          'startsAt'
        ] as string
      }
    );
    for (const id of [ids.cancelledToday, ids.cancelledTodayByClinic])
      expect(await read(restored, `appointments/${id}`)).toMatchObject({
        status: 'cancelled'
      });
  });

  it('telephones the new client who was told to come back', async () => {
    expect(
      drill.calls.map(({ patient, why }) => [patient['name'], why])
    ).toEqual([
      ['合成韓診所取消', 'cancelled'],
      ['合成何診所改回', 'rescheduled'],
      ['合成新客被取消', 'cancelled'],
      ['合成新客改期', 'rescheduled'],
      ['合成蔡提前看完', 'follow_up_unbooked'],
      ['合成新客要回診', 'follow_up_unbooked'],
      ['合成新客再打', 'follow_up_unbooked'],
      ['合成新客上線前', 'follow_up_unbooked'],
      ['合成新客沒按完成', 'arrived'],
      ['合成新客沒登錄', 'undecided'],
      ['合成新客下午', 'late']
    ]);
    const booking = (
      await rows(
        restored.collection('appointments').where('startsAt', '==', SEEN_DUE_AT)
      )
    )[0]!;
    expect(booking.data).toMatchObject({
      bookingKind: 'follow_up',
      status: 'confirmed'
    });
    expect(onCalendar(booking.id)).toBe(SEEN_DUE_AT);
  });

  it('books the follow-up of a new client who was seen the same day', async () => {
    const listed = drill.lists.added.find(
      ({ patient }) => patient['name'] === '合成新客已約回診'
    )!;
    const id = (await sameBooking(restored, listed))!;
    expect(await read(restored, `appointments/${id}`)).toMatchObject({
      bookingKind: 'follow_up',
      startsAt: BOOKED_DUE_AT
    });
  });

  it('holds the new client again', async () => {
    // The second one is back only once the telephone call booked him.
    for (const name of ['合成新客保全', '合成新客要回診']) {
      const [patient] = await rows(
        restored.collection('patients').where('name', '==', name)
      );
      expect(patient?.data, name).toMatchObject({ legalHold: true });
    }
  });

  it('closes the day after its booking moved to the morning opened for it', async () => {
    expect(drill.publishAtOnce).toBe('SCHEDULE_ORPHANS_APPOINTMENTS');
    expect((await read(restored, 'schedules/current'))!['schedule']).toEqual(
      (await read(old, 'schedules/current'))!['schedule']
    );
    expect(onCalendar(ids.closedDay)).toBe(OPENED_AT);
  });

  it('ends with the booking that moved twice, and the one cancelled after', async () => {
    expect(onCalendar(ids.movedTwice)).toBe(
      (await read(old, `appointments/${ids.movedTwice}`))!['startsAt']
    );
    expect(
      await read(restored, `appointments/${ids.movedThenCancelled}`)
    ).toMatchObject({ status: 'cancelled' });
    // Twice, cancelled, there and back twice, the new booking that moved, and
    // the three whose old time was cancelled.
    expect(drill.extraMoves).toEqual(Array(8).fill('改期'));
  });

  it('explains every difference of V6, and has none left but the past', async () => {
    const replaced = drill.lists.added.filter((row) => row.hasOldEvent);
    const { cancelled } = drill.lists;
    // Archiving took the event of one of them off the calendar.
    const past = drill.lists.past.filter(
      ({ patient }) => patient['archivedAt'] === undefined
    );
    expect(past).toHaveLength(drill.lists.past.length - 1);
    expect(
      drill.v6Orphans
        .filter(({ kind }) => kind === 'main')
        .map(({ owner }) => owner)
        .sort()
    ).toEqual([...replaced, ...past, ...cancelled].map(({ id }) => id).sort());
    // Plus the "moved" event of the new booking. The bookings of before have
    // one of those too many each; the reminders are of the six visits of today
    // whose patient has to come back.
    expect(drill.v6).toEqual({
      no_orphan_events: replaced.length + past.length + cancelled.length + 1,
      reschedule_events: 7,
      follow_up_events: 6
    });
    expect(
      drill.cards
        .map(({ kind, appointmentId }) => `${kind} ${appointmentId}`)
        .sort()
    ).toEqual(
      [...replaced, ...past, ...cancelled]
        .map(({ id }) => `unmatched ${id}`)
        .sort()
    );
    // What stays is what the decision maker signed for, until that day.
    expect(drill.final).toEqual({ no_orphan_events: past.length });
    expect((await orphans(restored)).length).toBe(0);
    expect(drill.finalCards).toEqual([]);
    expect(drill.whenThePastIsCleared).toEqual({});
  });
});
