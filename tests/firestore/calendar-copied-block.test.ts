import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from 'vitest';

import { takeoverClaimId } from '@beauessence/domain/calendar-takeover.node';
import { FirestoreCalendarPilotRepository } from '../../apps/api/src/firestore/calendar-pilot.repository.js';
import {
  C1_SYNTHETIC_CALENDAR_SOURCE_ID,
  CalendarPilotRuntime
} from '../../apps/worker/src/calendar-sync/calendar-pilot-runtime.js';
import { FirestoreCalendarSyncRepository } from '../../apps/worker/src/calendar-sync/firestore-calendar-sync.repository.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';
import { syntheticOpenMaintenanceControl } from '../helpers/synthetic-maintenance.js';

/**
 * Google copies an event with the marker the clinic wrote on it, and so does
 * each day of an event that starts to repeat. What staff do with one of them
 * must never open or move the time of another. Only Google is synthetic here.
 */
vi.mock('../../apps/worker/src/google-calendar.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createCloudAdcTokenProvider: () => () => Promise.resolve('test'),
  createServiceAccountTokenProvider: () => () => Promise.resolve('test')
}));
requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

const NOW = '2026-09-01T00:00:00.000Z';
const WORKER = 'worker@synthetic.invalid';
const OTHER_SOURCE = 'other_source';
const FIRST = 'handmade0001';
const COPY = 'handmade0002';
const LATER_COPY = 'handmade0003';
/** Google names the days of a series after the event they repeat. */
const SECOND_DAY = `${FIRST}_20260902t040000z`;
const NINTH_DAY = `${FIRST}_20260909t040000z`;

type GoogleEvent = Record<string, unknown> & { readonly revision: number };

let app: App;
let db: Firestore;
let calendar: FirestoreCalendarPilotRepository;
let google: Map<string, GoogleEvent>;
let revision: number;
let requests: number;
let tokenExpired: boolean;
/** Google lists the changes of a round in any order. */
let newestFirst: boolean;
let manySources: boolean;
/** The calendar that the other source stands for. */
let otherCalendar: string;

/** Half an hour from this hour in Taipei. */
const at = (day: string, hour: number) => {
  const start =
    Date.parse(`2026-${day}T00:00:00.000Z`) + (hour - 8) * 3_600_000;
  return {
    start: { dateTime: new Date(start).toISOString() },
    end: { dateTime: new Date(start + 1_800_000).toISOString() }
  };
};
const startOf = (id: string) =>
  (google.get(id)!['start'] as { readonly dateTime: string }).dateTime;

function put(id: string, change: Record<string, unknown>): GoogleEvent {
  revision += 1;
  const event = {
    ...google.get(id),
    ...change,
    id,
    revision,
    etag: `"r${revision}"`
  };
  google.set(id, event);
  return event;
}
const copyTo = (id: string, change: object, from = FIRST) =>
  put(id, { ...google.get(from), ...change });
const remove = (id: string) => put(id, { status: 'cancelled' });
const markerOf = (id: string) =>
  (
    google.get(id)?.['extendedProperties'] as
      { readonly private?: Record<string, unknown> } | undefined
  )?.private?.['beauessenceLinkId'];

async function answer(
  url: Parameters<typeof fetch>[0],
  init?: RequestInit
): Promise<Response> {
  await Promise.resolve();
  const { pathname, searchParams } = new URL(url as string);
  const method = init?.method ?? 'GET';
  const id = pathname.split('/events/')[1];
  if (method !== 'GET') {
    requests += 1;
    const body = JSON.parse(init?.body as string) as Record<string, unknown>;
    const stored = google.get(id ?? String(body['id']));
    if (method === 'POST')
      return stored === undefined
        ? Response.json(
            put(String(body['id']), {
              status: 'confirmed',
              creator: { email: WORKER },
              ...body
            })
          )
        : new Response(null, { status: 409 });
    return new Headers(init?.headers).get('If-Match') === stored?.['etag']
      ? Response.json(put(id!, body))
      : new Response(null, { status: 412 });
  }
  if (id !== undefined)
    return google.has(id)
      ? Response.json(google.get(id))
      : new Response(null, { status: 404 });
  const token = searchParams.get('syncToken');
  if (token !== null && tokenExpired) {
    tokenExpired = false;
    return new Response(null, { status: 410 });
  }
  const link = searchParams
    .get('privateExtendedProperty')
    ?.replace('beauessenceLinkId=', '');
  const items = pathname.includes('other-calendar')
    ? []
    : [...google.values()].filter(
        (event) =>
          event['recurrence'] === undefined &&
          event.revision > Number(token ?? 0) &&
          (link === undefined || markerOf(String(event['id'])) === link)
      );
  return Response.json({
    // Google promises only the id of a deleted event.
    items: (newestFirst ? items.reverse() : items).map((event) =>
      event['status'] === 'cancelled'
        ? { id: event['id'], status: 'cancelled' }
        : event
    ),
    nextSyncToken: String(revision)
  });
}

const runtime = () =>
  new CalendarPilotRuntime(
    db,
    {
      CALENDAR_PILOT_PSEUDONYM_KEY: 'p'.repeat(32),
      ...(manySources
        ? {
            CALENDAR_PILOT_SOURCE_MAP_JSON: JSON.stringify({
              [C1_SYNTHETIC_CALENDAR_SOURCE_ID]: { calendarId: 'synthetic' },
              [OTHER_SOURCE]: { calendarId: otherCalendar }
            }),
            CALENDAR_PILOT_READER_SERVICE_ACCOUNT_JSON: '{}',
            CALENDAR_PILOT_WRITER_SERVICE_ACCOUNT_JSON: '{}'
          }
        : {
            CALENDAR_PILOT_RUNTIME_MODE: 'C1_SYNTHETIC_ADC',
            GOOGLE_CLOUD_PROJECT: 'beauessence-clinic-stg-c1a01',
            CALENDAR_PILOT_WORKER_SERVICE_ACCOUNT_EMAIL: WORKER,
            GOOGLE_CALENDAR_AUTH: 'CLOUD_ADC',
            GOOGLE_CALENDAR_ID: 'synthetic'
          })
    },
    () => NOW,
    syntheticOpenMaintenanceControl()
  );
/** The worker writes what waits for Google and then reads what changed. */
const sync = () => runtime().run(NOW);

/** An administrator has the clinic read another source from now on. */
async function switchSource(to: string, from: string, version: number) {
  await db
    .collection('calendar_pilot_configuration')
    .doc('active')
    .update({ activeSourceId: to, previousSourceId: from, version });
  await db.collection('calendar_pilot_outbox').doc(`activate_${version}`).set({
    kind: 'calendar_source_activated',
    sourceId: to,
    previousSourceId: from,
    generation: version,
    status: 'pending',
    createdAt: NOW,
    attemptCount: 0
  });
  await sync();
  await sync();
}

async function reconcile(): Promise<void> {
  for (let round = 0; round < 20; round += 1) {
    const result = await runtime().runReconciliationRound();
    if ('state' in result && result.state?.phase === 'complete') return;
  }
  throw new Error('Synthetic reconciliation did not complete.');
}

/** The cards staff can decide, by the time they are about. */
const cards = async () =>
  (
    await db
      .collection('calendar_pilot_candidates')
      .where('status', 'in', ['pending', 'conflict', 'unmatched'])
      .get()
  ).docs
    .map((card) => card.data())
    .sort((one, other) =>
      String(one['startsAt']).localeCompare(String(other['startsAt']))
    );

/** What customers cannot book, as the published schedule says it. */
const shut = async () =>
  (
    (await db.collection('schedules').doc('current').get()).data() as {
      readonly schedule: {
        readonly closures?: readonly Record<string, string>[];
      };
    }
  ).schedule.closures
    ?.map(
      ({ date, startLocalTime, endLocalTime, reason }) =>
        `${date!.slice(5)} ${startLocalTime}-${endLocalTime} ${reason}`
    )
    .sort() ?? [];

const decision = (card: Record<string, unknown> | undefined) => ({
  candidateId: String(card?.['candidateId']),
  expectedVersion: Number(card?.['expectedVersion']),
  idempotencyKey: `decide_${String(card?.['candidateId'])}`,
  actorId: 'manager_001',
  actorRole: 'manager' as const,
  occurredAt: NOW
});

/** Staff press a button of the only card of its kind, or of that time. */
async function press(
  kind: string,
  action: 'accept' | 'reject' = 'accept',
  startsAt?: string
): Promise<string> {
  const matching = (await cards()).filter(
    (card) =>
      card['kind'] === kind &&
      (startsAt === undefined || card['startsAt'] === startsAt)
  );
  expect(matching).toHaveLength(1);
  const { projection } = await calendar.reviewCandidate({
    ...decision(matching[0]),
    action
  });
  return projection?.projectionId ?? '';
}

/** Staff say in the review page what a title in Google does not. */
async function putRight(id: string): Promise<void> {
  const event = google.get(id) as unknown as ReturnType<typeof at>;
  const card = (await cards()).find(({ kind }) => kind === 'invalid_format');
  await calendar.correctCandidate({
    ...decision(card),
    kind: 'busy',
    busyReason: 'meeting',
    timeRange: {
      kind: 'timed',
      startsAt: event.start.dateTime,
      endsAt: event.end.dateTime
    }
  });
}

const mirror = async (id: string) =>
  (
    await db
      .collection('calendar_pilot_mirrors')
      .where('externalEventId', '==', id)
      .get()
  ).docs[0];
const linkOf = async (id: string) =>
  (await mirror(id))?.data()['linkId'] as string | undefined;

/** Staff type a busy time in Google; its event then carries our marker. */
async function closeNoon(): Promise<void> {
  put(FIRST, {
    status: 'confirmed',
    summary: '[忙碌]',
    ...at('09-02', 12)
  });
  await sync();
  await putRight(FIRST);
  await sync();
  await sync();
  expect(markerOf(FIRST)).toBe(await linkOf(FIRST));
  expect(await shut()).toEqual([NOON]);
}

/**
 * The event starts to repeat: from now on Google lists its days instead, here
 * without what tells the first of them (calendar-repeated-block.test.ts).
 */
function repeatWeekly(): void {
  put(FIRST, { recurrence: ['RRULE:FREQ=WEEKLY'] });
  const day = { recurrence: undefined, recurringEventId: FIRST };
  copyTo(SECOND_DAY, day);
  copyTo(NINTH_DAY, { ...day, ...at('09-09', 12) });
}

const NOON = '09-02 12:00-12:30 meeting';
const ONE = '09-02 13:00-13:30 meeting';
const THREE = '09-02 15:00-15:30 meeting';
const FOUR = '09-02 16:00-16:30 meeting';
const FIVE = '09-02 17:00-17:30 meeting';
const NINTH = '09-09 12:00-12:30 meeting';

async function wipe(): Promise<void> {
  for (const collection of await db.listCollections()) {
    const documents = await collection.listDocuments();
    await Promise.all(documents.map((document) => document.delete()));
  }
}

beforeAll(() => {
  app = initializeApp({ projectId: LOCAL_FIREBASE_PROJECT_ID }, 'copied-block');
  db = getFirestore(app);
  calendar = new FirestoreCalendarPilotRepository(db);
});
beforeEach(async () => {
  await wipe();
  google = new Map();
  revision = 0;
  requests = 0;
  tokenExpired = false;
  newestFirst = false;
  manySources = false;
  otherCalendar = 'other-calendar';
  vi.stubGlobal('fetch', vi.fn(answer));
  await db.collection('calendar_pilot_configuration').doc('active').set({
    activeSourceId: C1_SYNTHETIC_CALENDAR_SOURCE_ID,
    version: 1,
    expiresAt: '2026-12-31T00:00:00.000Z',
    inboundEnabled: true,
    outboundEnabled: true,
    health: 'healthy'
  });
  for (const source of [C1_SYNTHETIC_CALENDAR_SOURCE_ID, OTHER_SOURCE])
    await db
      .collection('calendar_pilot_sources')
      .doc(source)
      .set({ displayName: source, enabled: true });
  for (const patient of ['A17', 'A18'])
    await db
      .collection('calendar_pilot_patients')
      .doc(patient)
      .set({ enabled: true });
  await db
    .collection('schedules')
    .doc('current')
    .set({
      schemaVersion: 1,
      publishedVersion: 1,
      publishedAt: NOW,
      schedule: {
        timeZone: 'Asia/Taipei',
        weeklyAvailability: [],
        dateExceptions: []
      }
    });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
afterAll(async () => {
  await wipe();
  await deleteApp(app);
});

const copied = async () => {
  await closeNoon();
  copyTo(COPY, at('09-02', 15));
  await sync();
  await press('create_block');
  await sync();
};
const repeated = async () => {
  await closeNoon();
  repeatWeekly();
  await sync();
  await press('create_block', 'accept', startOf(NINTH_DAY));
  // Closed already, as the time of the event before it repeated.
  await press('create_block', 'reject', startOf(SECOND_DAY));
  await sync();
};

/** Each event once both are closed: what it closes, and what the other does. */
const EVENTS = [
  {
    name: 'the copy',
    prepare: copied,
    id: COPY,
    day: '09-02',
    hour: 15,
    own: THREE,
    other: NOON,
    later: FOUR,
    // Another day, because a whole day over the other time is refused.
    wholeDay: '09-03'
  },
  {
    name: 'one day of the series',
    prepare: repeated,
    id: NINTH_DAY,
    day: '09-09',
    hour: 12,
    own: NINTH,
    other: NOON,
    later: '09-09 13:00-13:30 meeting',
    wholeDay: '09-09'
  },
  {
    name: 'the first event',
    prepare: copied,
    id: FIRST,
    day: '09-02',
    hour: 12,
    own: NOON,
    other: THREE,
    later: ONE,
    wholeDay: '09-03'
  }
] as const;

describe.each(EVENTS)(
  '$name, once staff closed the time of both',
  ({ prepare, id, day, hour, own, other, later, wholeDay }) => {
    const both = [own, other].sort();
    let startsAt: string;

    beforeEach(async () => {
      await prepare();
      startsAt = startOf(id);
    });

    /** One card, about this event only, and nothing opens until it is decided. */
    const asks = async (kind: string, from = startsAt) => {
      await sync();
      expect(await cards()).toMatchObject([
        { kind, before: { startsAt: from } }
      ]);
      expect(await shut()).toEqual(both);
    };
    const leaves = async (...times: string[]) => {
      expect(await shut()).toEqual([other, ...times].sort());
      await sync();
      expect(await shut()).toEqual([other, ...times].sort());
    };

    it('deleted, and back in Google later', async () => {
      remove(id);
      await asks('release_block');
      await press('release_block');
      await leaves();
      expect(await cards()).toEqual([]);

      put(id, { status: 'confirmed' });
      await sync();
      await press('create_block');
      await leaves(own);
    });

    it('moved', async () => {
      put(id, at(day, hour + 1));
      await asks('update_block');
      await press('update_block');
      await leaves(later);
      expect(await cards()).toEqual([]);
    });

    it('given another reason', async () => {
      put(id, { summary: '[忙碌] 休假' });
      await asks('update_block');
      await press('update_block');
      await leaves(own.replace('meeting', 'leave'));
      expect(await cards()).toEqual([]);
    });

    it('title spoiled and put right', async () => {
      put(id, { summary: '[忙碌]' });
      await asks('invalid_format');
      await putRight(id);
      await leaves(own);
      await sync();
      expect(await cards()).toEqual([]);
      // What it carries is its own from here on.
      expect(markerOf(id)).toBe(await linkOf(id));
    });

    it('made all day', async () => {
      const day = `2026-${wholeDay}`;
      const next = new Date(Date.parse(day) + 86_400_000);
      put(id, {
        start: { date: day },
        end: { date: next.toISOString().slice(0, 10) }
      });
      await asks('update_block');
      await press('update_block');
      await leaves(`${wholeDay} 00:00-23:59 meeting`);
    });

    it('copied once more', async () => {
      copyTo(LATER_COPY, { recurrence: undefined, ...at(day, 17) }, id);
      await sync();
      expect(await cards()).toMatchObject([
        { kind: 'create_block', before: null }
      ]);
      await press('create_block');
      await leaves(own, `${day} 17:00-17:30 meeting`);
    });

    it('read again after the sync token expired', async () => {
      tokenExpired = true;
      await sync();
      expect(tokenExpired).toBe(false);
      expect(await cards()).toEqual([]);
      await leaves(own);
    });

    it('read again after another calendar was used', async () => {
      const use = async (to: string, from: string, version: number) => {
        await switchSource(to, from, version);
        expect(await cards()).toEqual([]);
        expect(await shut()).toEqual(both);
      };
      manySources = true;
      await use(OTHER_SOURCE, C1_SYNTHETIC_CALENDAR_SOURCE_ID, 2);
      await use(C1_SYNTHETIC_CALENDAR_SOURCE_ID, OTHER_SOURCE, 3);
      await leaves(own);
    });

    it('reconciled', async () => {
      const before = requests;
      await reconcile();
      expect(await cards()).toEqual([]);
      expect(requests).toBe(before);
      await leaves(own);
    });
  }
);

describe('a copied busy time', () => {
  it('refuses a whole day over the time of the copy, and leaves both closed', async () => {
    await copied();
    put(FIRST, { start: { date: '2026-09-02' }, end: { date: '2026-09-03' } });
    await sync();
    await expect(press('update_block')).rejects.toMatchObject({
      reason: 'SLOT_TAKEN',
      detail: '這段時間已經有預約，或已經設成不開放。'
    });
    expect(await shut()).toEqual([NOON, THREE]);
    expect(await cards()).toMatchObject([{ kind: 'update_block' }]);
  });

  it('closes each day of a series on its own when Google does not say which day it is', async () => {
    await closeNoon();
    repeatWeekly();
    await sync();
    expect(await cards()).toMatchObject([
      { kind: 'create_block', startsAt: startOf(SECOND_DAY), before: null },
      { kind: 'create_block', startsAt: startOf(NINTH_DAY), before: null }
    ]);
    await press('create_block', 'accept', startOf(NINTH_DAY));
    expect(await shut()).toEqual([NOON, NINTH]);
    await expect(
      press('create_block', 'accept', startOf(SECOND_DAY))
    ).rejects.toMatchObject({ reason: 'SLOT_TAKEN' });
    await press('create_block', 'reject', startOf(SECOND_DAY));
    await sync();
    expect(await shut()).toEqual([NOON, NINTH]);
    expect(await cards()).toEqual([]);
  });

  it.each([
    ['as Google lists them', false],
    ['the newest first', true]
  ])(
    'asks about each of two copies on its own, %s',
    async (_name, reversed) => {
      await closeNoon();
      newestFirst = reversed;
      copyTo(COPY, at('09-02', 15));
      copyTo(LATER_COPY, at('09-02', 17));
      await sync();
      expect(await cards()).toMatchObject([
        { kind: 'create_block', startsAt: startOf(COPY), before: null },
        { kind: 'create_block', startsAt: startOf(LATER_COPY), before: null }
      ]);
      const [one, other] = reversed ? [LATER_COPY, COPY] : [COPY, LATER_COPY];
      await press('create_block', 'accept', startOf(one));
      expect(await shut()).toEqual([NOON, reversed ? FIVE : THREE]);
      await sync();
      expect(await cards()).toMatchObject([
        { kind: 'create_block', startsAt: startOf(other), before: null }
      ]);
      await press('create_block', 'accept', startOf(other));
      expect(await shut()).toEqual([NOON, THREE, FIVE]);
    }
  );

  it('closes only its own time when it is moved before anybody decided', async () => {
    await closeNoon();
    copyTo(COPY, at('09-02', 15));
    await sync();
    put(COPY, at('09-02', 16));
    await sync();
    expect(await cards()).toMatchObject([
      { kind: 'create_block', startsAt: startOf(COPY), before: null }
    ]);
    await press('create_block');
    expect(await shut()).toEqual([NOON, FOUR]);
  });

  it('closes only its own time when its title is put right in the review', async () => {
    await closeNoon();
    copyTo(COPY, { summary: '[忙碌]', ...at('09-02', 15) });
    await sync();
    await putRight(COPY);
    expect(await shut()).toEqual([NOON, THREE]);
    await sync();
    await sync();
    expect(markerOf(COPY)).toBe(await linkOf(COPY));
    expect(await linkOf(COPY)).not.toBe(await linkOf(FIRST));
    expect(await cards()).toEqual([]);
    expect(await shut()).toEqual([NOON, THREE]);
  });

  it('is free to become a booking the clinic takes over', async () => {
    await closeNoon();
    copyTo(COPY, {
      summary: '止鼾初診/合成患者甲0900000000 0520',
      ...at('09-02', 15)
    });
    await sync();
    expect(await cards()).toMatchObject([{ kind: 'unmatched' }]);
    // A takeover refuses an event that stands for something already.
    expect(await linkOf(COPY)).toBeUndefined();
    expect(await shut()).toEqual([NOON]);
  });

  it('asks nothing when it is deleted after staff refused it', async () => {
    await closeNoon();
    copyTo(COPY, at('09-02', 15));
    await sync();
    await press('create_block', 'reject');
    remove(COPY);
    await sync();
    expect(await cards()).toEqual([]);
    expect(await shut()).toEqual([NOON]);
  });

  it('closes only its own time when staff add it once it was refused and moved', async () => {
    await closeNoon();
    copyTo(COPY, at('09-02', 15));
    await sync();
    await press('create_block', 'reject');
    put(COPY, at('09-02', 13));
    await sync();
    await press('create_block');
    await sync();
    expect(await shut()).toEqual([NOON, ONE]);

    remove(COPY);
    await sync();
    await press('release_block');
    await sync();
    expect(await shut()).toEqual([NOON]);
    expect(await cards()).toEqual([]);
  });

  it('closes only its own time although an earlier version stored the link of the first', async () => {
    await closeNoon();
    copyTo(COPY, at('09-02', 15));
    await sync();
    await press('create_block', 'reject');
    await (await mirror(COPY))!.ref.update({ linkId: await linkOf(FIRST) });
    put(COPY, at('09-02', 13));
    await sync();
    await press('create_block');
    expect(await shut()).toEqual([NOON, ONE]);
  });

  it('leaves the first event its own time when the calendar is read under another name', async () => {
    await closeNoon();
    copyTo(COPY, at('09-02', 15));
    await sync();
    await press('create_block');
    const link = await linkOf(FIRST);
    manySources = true;
    otherCalendar = 'synthetic';
    await switchSource(OTHER_SOURCE, C1_SYNTHETIC_CALENDAR_SOURCE_ID, 2);
    expect(await press('create_block', 'accept', startOf(FIRST))).toBe(link);
    expect(await shut()).toEqual([NOON, THREE]);
  });

  it('that carries no marker closes its own time as well', async () => {
    await closeNoon();
    copyTo(COPY, { extendedProperties: undefined, ...at('09-02', 15) });
    await sync();
    await press('create_block');
    expect(await shut()).toEqual([NOON, THREE]);
  });
});

/** What the clinic keeps decides, not what the event said last. */
describe('an event that staff never added', () => {
  const BUSY = '[忙碌] 會議';
  const BOOKING = '[預約] A17｜初診｜止鼾';
  const typed = async (summary: string) => {
    put(FIRST, { status: 'confirmed', summary, ...at('09-02', 12) });
    await sync();
  };
  const cardsOf = async (kind: string) =>
    (
      await db
        .collection('calendar_pilot_candidates')
        .where('kind', '==', kind)
        .get()
    ).docs.map((card) => card.data());
  /** Before the sync writes what it read, something else is done. */
  const meanwhile = (change: () => Promise<unknown>) => {
    const written = vi.spyOn(
      FirestoreCalendarSyncRepository.prototype,
      'commitSync'
    );
    written.mockImplementationOnce(async function (
      this: FirestoreCalendarSyncRepository,
      commit
    ) {
      await change();
      written.mockRestore();
      await this.commitSync(commit);
    });
  };
  /** A booking has the event, as the worker reads it. */
  const takeOver = async (
    state: string,
    change: { readonly claim?: object; readonly link?: object } = {}
  ) => {
    const link = {
      appointmentId: 'appointment_001',
      candidateId: 'candidate_001',
      sourceId: C1_SYNTHETIC_CALENDAR_SOURCE_ID,
      externalEventId: FIRST
    };
    await db
      .collection('calendar_event_takeover_events')
      .doc(takeoverClaimId(C1_SYNTHETIC_CALENDAR_SOURCE_ID, FIRST))
      .set(change.claim ?? { ...link, claimedAt: NOW });
    await db
      .collection('calendar_event_takeovers')
      .doc('appointment_001')
      .set(
        change.link ?? {
          ...link,
          etagAtLink: '"r1"',
          state,
          ...(state === 'taken_over' ? { lastEtag: '"r1"' } : {}),
          ...(state === 'manual_required'
            ? { manualReason: 'event_gone' }
            : {}),
          linkedBy: 'manager_001',
          linkedAt: NOW,
          updatedAt: NOW
        }
      );
    await db
      .collection('appointments')
      .doc('appointment_001')
      .set({
        startsAt: startOf(FIRST),
        patientId: 'patient_001',
        bookingKind: 'initial',
        status: 'confirmed'
      });
  };

  it.each([
    [BUSY, 'create_block', undefined],
    [BUSY, 'create_block', 'reject' as const],
    [BOOKING, 'create_appointment', undefined],
    [BOOKING, 'create_appointment', 'reject' as const]
  ])(
    'is not asked about when it is deleted: %s, its %s card %s',
    async (summary, kind, refused) => {
      await typed(summary);
      if (refused !== undefined) await press(kind, refused);
      const [decided] = await cardsOf(kind);
      remove(FIRST);
      await sync();
      expect(await cards()).toEqual([]);
      expect(await shut()).toEqual([]);
      // What staff decided stays as they decided it.
      expect(await cardsOf(kind)).toEqual([
        refused === undefined
          ? expect.objectContaining({ status: 'superseded' })
          : decided
      ]);

      // Back in Google it is one to add again.
      put(FIRST, { status: 'confirmed' });
      await sync();
      expect(await cards()).toMatchObject([{ kind }]);
      await press(kind);
      expect(await linkOf(FIRST)).toBeDefined();
    }
  );

  it('is asked about when staff add it while its deletion is read', async () => {
    await typed(BUSY);
    remove(FIRST);
    meanwhile(() => press('create_block'));
    await expect(sync()).rejects.toThrow('Calendar mirror changed');
    expect(await shut()).toEqual([NOON]);

    await sync();
    await press('release_block');
    expect(await shut()).toEqual([]);
  });

  it.each(['pending', 'taken_over'])(
    'is asked about when a booking takes it over while its deletion is read: %s',
    async (state) => {
      await typed(BUSY);
      remove(FIRST);
      meanwhile(() => takeOver(state));
      await expect(sync()).rejects.toThrow('Calendar takeover changed');

      await sync();
      expect(await cards()).toMatchObject([
        { kind: 'cancel_appointment', localRecordId: 'appointment_001' }
      ]);
    }
  );

  it('cannot be added any more once its deletion was read, and staff read why', async () => {
    const gone = {
      reason: 'CALENDAR_TAKEOVER_NOT_AVAILABLE',
      detail: '這一格在 Google 日曆上已經刪掉了。'
    };
    await typed(BUSY);
    const [shown] = await cards();
    remove(FIRST);
    await sync();
    await expect(
      calendar.reviewCandidate({ ...decision(shown), action: 'accept' })
    ).rejects.toMatchObject(gone);

    // The same for one whose title staff put right in the review page.
    put(FIRST, { status: 'confirmed', summary: '[忙碌]' });
    await sync();
    const [unclear] = await cards();
    remove(FIRST);
    await sync();
    await expect(
      calendar.correctCandidate({
        ...decision(unclear),
        kind: 'busy',
        busyReason: 'meeting',
        timeRange: {
          kind: 'all_day',
          startDate: '2026-09-02',
          endDate: '2026-09-03'
        }
      })
    ).rejects.toMatchObject(gone);
    expect(await shut()).toEqual([]);
    expect(await linkOf(FIRST)).toBeUndefined();
  });

  it('that changed instead is refused without saying that it is gone', async () => {
    await typed(BUSY);
    const [shown] = await cards();
    put(FIRST, at('09-02', 15));
    await sync();
    await expect(
      calendar.reviewCandidate({ ...decision(shown), action: 'accept' })
    ).rejects.toMatchObject({ reason: undefined });
  });

  it.each([
    ['its claim', { claim: { appointmentId: 'appointment_001' } }],
    ['its link', { link: { state: 'taken_over' } }]
  ])(
    'is still asked about when nobody can read whether a booking has it: %s',
    async (_name, unreadable) => {
      await typed(BUSY);
      await takeOver('taken_over', unreadable);
      remove(FIRST);
      await sync();
      expect(await cards()).toMatchObject([{ kind: 'release_block' }]);
    }
  );

  it.each(['manual_required', 'released'])(
    'is not asked about when the booking that had it gave it up: %s',
    async (state) => {
      await typed(BUSY);
      await takeOver(state);
      remove(FIRST);
      await sync();
      expect(await cards()).toEqual([]);
    }
  );
});

/** Staff move a busy time by copying it and deleting the one they copied. */
describe('a busy time moved as a copy', () => {
  describe.each([
    ['the deletion is read first', false, false],
    ['the copy is read first', true, false],
    ['the copy is made once the deletion was read', false, true]
  ])('%s', (_name, reversed, later) => {
    beforeEach(async () => {
      await closeNoon();
      newestFirst = reversed;
      remove(FIRST);
      if (later) await sync();
      copyTo(COPY, { status: 'confirmed', ...at('09-02', 15) });
      await sync();
    });

    it.each([
      ['adds the copy first', ['create_block', 'release_block']],
      ['opens the old time first', ['release_block', 'create_block']]
    ] as const)('ends at the new time when staff %s', async (_step, order) => {
      expect(await cards()).toMatchObject([
        { kind: 'release_block', before: { startsAt: startOf(FIRST) } },
        { kind: 'create_block', startsAt: startOf(COPY), before: null }
      ]);
      expect(await shut()).toEqual([NOON]);
      await press(order[0]);
      expect(await shut()).toEqual(
        order[0] === 'create_block' ? [NOON, THREE] : []
      );
      await sync();
      await press(order[1]);
      await sync();
      expect(await shut()).toEqual([THREE]);
      expect(await cards()).toEqual([]);
    });
  });
});

describe('what the clinic stored about the event a copy was made from', () => {
  const copyAtThree = async () => {
    await closeNoon();
    copyTo(COPY, at('09-02', 15));
  };

  it('ends the round when it does not say which event it is about, and is read again', async () => {
    await copyAtThree();
    const stored = (await mirror(FIRST))!;
    await stored.ref.update({ externalEventId: 7 });
    await expect(sync()).rejects.toThrow('whose event');
    expect(await cards()).toEqual([]);
    expect(await mirror(COPY)).toBeUndefined();

    await stored.ref.update({ externalEventId: FIRST });
    await sync();
    expect(await linkOf(COPY)).toBeUndefined();
    await press('create_block');
    expect(await shut()).toEqual([NOON, THREE]);
  });

  it('leaves the event to its marker when it is gone, so its time can be opened', async () => {
    await closeNoon();
    const link = await linkOf(FIRST);
    await (await mirror(FIRST))!.ref.delete();
    put(FIRST, { location: 'synthetic' });
    await sync();
    expect(await linkOf(FIRST)).toBe(link);
    remove(FIRST);
    await sync();
    await press('release_block');
    expect(await shut()).toEqual([]);
  });
});

/** The same marker, on the event the clinic wrote for a synthetic booking. */
describe('a copied synthetic booking', () => {
  let bookingId: string;
  let ours: string;

  const bookings = async () =>
    Object.fromEntries(
      (await db.collection('calendar_pilot_appointments').get()).docs.map(
        (booking) => [
          booking.id,
          `${String(booking.data()['status'])} ${String(booking.data()['startsAt'])}`
        ]
      )
    );
  const kept = () => ({ [bookingId]: `confirmed ${startOf(ours)}` });

  beforeEach(async () => {
    await calendar.createSyntheticAppointment({
      patientCode: 'A17',
      bookingKind: 'initial',
      serviceId: 'service_snoring',
      startsAt: at('09-02', 12).start.dateTime,
      idempotencyKey: 'booking-idempotency-0109',
      expectedVersion: 0,
      actorId: 'manager_001',
      occurredAt: NOW
    });
    await sync();
    [ours] = [...google.keys()] as [string];
    bookingId = String(markerOf(ours));
    expect(await bookings()).toEqual(kept());
    expect(await linkOf(ours)).toBe(bookingId);
  });

  it('never moves the booking, and says the patient has one already', async () => {
    copyTo(COPY, at('09-02', 15), ours);
    await sync();
    expect(await cards()).toMatchObject([
      { kind: 'create_appointment', before: null }
    ]);
    await expect(press('create_appointment')).rejects.toMatchObject({
      reason: 'SYNTHETIC_PATIENT_ALREADY_BOOKED'
    });
    expect(await bookings()).toEqual(kept());

    remove(COPY);
    await sync();
    expect(await cards()).toEqual([]);
    expect(await bookings()).toEqual(kept());
  });

  it('is asked about even when it says the same, and its deletion is not', async () => {
    copyTo(COPY, {}, ours);
    await sync();
    expect(await cards()).toMatchObject([
      { kind: 'create_appointment', before: null }
    ]);
    remove(COPY);
    await sync();
    expect(await cards()).toEqual([]);
    expect(await bookings()).toEqual(kept());
  });

  it('is a booking of its own once staff cancelled the one that was deleted', async () => {
    copyTo(COPY, at('09-02', 15), ours);
    remove(ours);
    await sync();
    await press('cancel_appointment');
    await sync();
    const second = await press('create_appointment');
    expect(second).not.toBe(bookingId);
    await sync();
    expect(await bookings()).toEqual({
      [bookingId]: `cancelled ${startOf(ours)}`,
      [second]: `confirmed ${startOf(COPY)}`
    });
    expect(await cards()).toEqual([]);
  });
});
