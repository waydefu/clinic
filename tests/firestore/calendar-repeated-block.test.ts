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
 * A busy time that staff make repeat in Google. From then on Google lists its
 * days, and never the event itself, which can still be read on its own:
 * https://developers.google.com/workspace/calendar/api/guides/recurringevents
 * The first of the days is what the clinic had closed already. Whatever staff
 * do to it in Google, in whatever order, what customers cannot book must be
 * what Google shows once every card is decided. Only Google is synthetic here.
 */
vi.mock('../../apps/worker/src/google-calendar.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createCloudAdcTokenProvider: () => () => Promise.resolve('test'),
  createServiceAccountTokenProvider: () => () => Promise.resolve('test')
}));
requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

/**
 * Every story from every start, and many more random ones: ten minutes, for a
 * change to this part. Otherwise each story once, from one start after another.
 */
const EVERYTHING = process.env['CALENDAR_REPEATED_BLOCK_EVERYTHING'] === '1';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const TAIPEI = 8 * HOUR;
/** Well before the first event: a day that is over is not kept closed. */
const START = '2026-08-15T00:00:00.000Z';
const BLOCK = 'handmade0001';
const GOOD_TITLE = '[忙碌] 會議';
const BAD_TITLE = '[忙碌]';

type Fields = Readonly<Record<string, unknown>>;
type Time = { readonly dateTime: string } | { readonly date: string };
interface Span {
  readonly start: Time;
  readonly end: Time;
}

let app: App;
let db: Firestore;
let calendar: FirestoreCalendarPilotRepository;
let now: number;
let pseudonymKey: string;

// --- Google -----------------------------------------------------------------

/** One event of the calendar, with what staff changed on single days of it. */
interface Entry {
  fields: Fields;
  revision: number;
  /** By the time a day has in the series, whatever it was moved to. */
  readonly days: Map<number, { fields: Fields; revision: number }>;
}

let google: Map<string, Entry>;
/** Days that are in no series any more, and when that happened. */
let formerDays: Map<string, number>;
let revision: number;
let oldestToken: number;
/**
 * Whether a list says that the days of a series are gone once it is one event
 * again, or starts at another time. Google does not say, so both.
 */
let tellsFormerDays: boolean;
/** Google promises no order. */
let listsBackwards: boolean;
/** What Google says about when a day was in its series, unless that is right. */
let toldOriginally: Fields | undefined;

const iso = (at: number) => new Date(at).toISOString();
const instant = (time: Time) =>
  'date' in time ? Date.parse(time.date) - TAIPEI : Date.parse(time.dateTime);
const spanOf = ({ start, end }: Fields) => ({
  from: instant(start as Time),
  to: instant(end as Time)
});
const timed = (from: number, to = from + 30 * MINUTE): Span => ({
  start: { dateTime: iso(from) },
  end: { dateTime: iso(to) }
});
const wholeDay = (from: number): Span => ({
  start: { date: iso(from + TAIPEI).slice(0, 10) },
  end: { date: iso(from + TAIPEI + DAY).slice(0, 10) }
});
/** This hour in Taipei, a number of days after 2 September. */
const at = (hour: number, days = 0) =>
  Date.parse('2026-09-02T00:00:00.000Z') - TAIPEI + days * DAY + hour * HOUR;

const repeats = ({ fields }: Entry) =>
  Number(
    /COUNT=(\d+)/u.exec(
      String((fields['recurrence'] as string[] | undefined)?.[0])
    )?.[1] ?? 0
  );
const dayId = (id: string, time: Time) =>
  `${id}_${('date' in time ? time.date : iso(instant(time)).replace('.000', '')).replace(/[-:]/gu, '')}`;

/** The days of a series as Google shows them, those staff deleted included. */
function daysOf(id: string, entry: Entry) {
  const { recurrence: _rule, ...fields } = entry.fields;
  const { from, to } = spanOf(fields);
  const isWholeDay = 'date' in (fields['start'] as Time);
  // Nothing promises that the event starts on a day of its own series.
  const first = String(entry.fields['recurrence']).endsWith('BYDAY=MO')
    ? from + ((8 - new Date(from + TAIPEI).getUTCDay()) % 7) * DAY
    : from;
  return Array.from({ length: repeats(entry) }, (_, week) => {
    const time = first + week * 7 * DAY;
    const span = isWholeDay ? wholeDay(time) : timed(time, time + to - from);
    const own = entry.days.get(time);
    const seen = Math.max(entry.revision, own?.revision ?? 0);
    return {
      time,
      revision: seen,
      event: {
        ...fields,
        ...span,
        ...own?.fields,
        id: dayId(id, span.start),
        etag: `"r${seen}"`,
        recurringEventId: id,
        originalStartTime: toldOriginally ?? span.start
      }
    };
  });
}

/** Staff or the worker change an event, or every day of it at once. */
function save(id: string, change: Fields): void {
  const entry = google.get(id);
  const before =
    entry === undefined
      ? []
      : daysOf(id, entry).map(({ event }) => String(event['id']));
  const next: Entry = {
    fields: { status: 'confirmed', ...entry?.fields, ...change },
    revision: (revision += 1),
    days: entry?.days ?? new Map<number, never>()
  };
  if (next.fields['recurrence'] === undefined) next.days.clear();
  google.set(id, next);
  const after = new Set(
    daysOf(id, next).map(({ event }) => String(event['id']))
  );
  for (const day of before) if (!after.has(day)) formerDays.set(day, revision);
  for (const day of after) formerDays.delete(day);
}
/** Staff or the worker change one day of a series only. */
function saveDay(id: string, week: number, change: Fields): void {
  const entry = google.get(id)!;
  const { time } = daysOf(id, entry)[week]!;
  entry.days.set(time, {
    fields: { ...entry.days.get(time)?.fields, ...change },
    revision: (revision += 1)
  });
}
function find(id: string) {
  const entry = google.get(id);
  if (entry !== undefined)
    return {
      event: { ...entry.fields, id, etag: `"r${entry.revision}"` } as Fields,
      change: (fields: Fields) => save(id, fields)
    };
  for (const [series, of] of google) {
    const week = daysOf(series, of).findIndex(
      ({ event }) => event['id'] === id
    );
    if (week >= 0)
      return {
        event: {
          ...daysOf(series, of)[week]!.event,
          ...(of.fields['status'] === 'cancelled'
            ? { status: 'cancelled' }
            : {})
        } as Fields,
        change: (fields: Fields) => saveDay(series, week, fields)
      };
  }
  return undefined;
}

/** What a list promises about an event, and no more than that. */
const listed = (event: Fields, isSeriesGone = false): Fields =>
  isSeriesGone || event['status'] === 'cancelled'
    ? {
        id: event['id'],
        status: 'cancelled',
        ...(isSeriesGone || event['recurringEventId'] === undefined
          ? {}
          : {
              recurringEventId: event['recurringEventId'],
              originalStartTime: event['originalStartTime']
            })
      }
    : event;

function list(query: URLSearchParams): Response {
  const token = query.get('syncToken');
  if (token !== null && Number(token) < oldestToken)
    return new Response(null, { status: 410 });
  const seen = Number(token ?? 0);
  const isInWindow = (event: Fields) => {
    const { from, to } = spanOf(event);
    return (
      token !== null ||
      (to > Date.parse(query.get('timeMin')!) &&
        from < Date.parse(query.get('timeMax')!))
    );
  };
  const items = [...google].flatMap(([id, entry]) =>
    repeats(entry) > 0
      ? daysOf(id, entry)
          .filter((day) => day.revision > seen && isInWindow(day.event))
          .map(({ event }) =>
            listed(event, entry.fields['status'] === 'cancelled')
          )
      : entry.revision > seen && isInWindow(entry.fields)
        ? [listed(find(id)!.event)]
        : []
  );
  const gone = tellsFormerDays
    ? [...formerDays]
        .filter(([, changed]) => changed > seen)
        .map(([id]) => ({ id, status: 'cancelled' }))
    : [];
  const all = [...items, ...gone];
  return Response.json({
    items: listsBackwards ? all.reverse() : all,
    nextSyncToken: String(revision)
  });
}

async function answer(
  url: Parameters<typeof fetch>[0],
  init?: RequestInit
): Promise<Response> {
  await Promise.resolve();
  const { pathname, searchParams } = new URL(url as string);
  const id = pathname.split('/events/')[1];
  if (id === undefined) return list(searchParams);
  const found = find(decodeURIComponent(id));
  if (found === undefined) return new Response(null, { status: 404 });
  if ((init?.method ?? 'GET') === 'GET') return Response.json(found.event);
  if (new Headers(init?.headers).get('If-Match') !== found.event['etag'])
    return new Response(null, { status: 412 });
  // A field that is written as null is taken away.
  found.change(
    JSON.parse(init?.body as string, (_key, value: unknown) =>
      value === null ? undefined : value
    ) as Fields
  );
  return Response.json(find(decodeURIComponent(id))!.event);
}

const typeIn = (from: number, summary = GOOD_TITLE, id = BLOCK) =>
  save(id, { summary, ...timed(from) });
const weekly = (count = 3): Fields => ({
  recurrence: [`RRULE:FREQ=WEEKLY;COUNT=${count}`]
});
const onMondays: Fields = {
  recurrence: ['RRULE:FREQ=WEEKLY;COUNT=2;BYDAY=MO']
};
const once: Fields = { recurrence: undefined };
/** "This and following events": the series ends, and another one starts. */
function changeFollowing(id: string, week: number, from: number): void {
  const entry = google.get(id)!;
  const count = repeats(entry);
  const { event } = daysOf(id, entry)[week]!;
  const next = `${id}_R${iso(from).replace(/[-:]|\.000/gu, '')}`;
  save(next, {
    ...entry.fields,
    status: 'confirmed',
    extendedProperties: event['extendedProperties'],
    ...timed(from),
    ...weekly(count - week)
  });
  save(id, weekly(week));
}

/** What staff see closed in Google, one line for each time. */
const inGoogle = () =>
  [...google]
    .flatMap(([id, entry]) =>
      entry.fields['status'] === 'cancelled'
        ? []
        : repeats(entry) > 0
          ? daysOf(id, entry).map(({ event }) => event)
          : [entry.fields]
    )
    .filter((event) => event['status'] !== 'cancelled')
    .map((event) => {
      const { from, to } = spanOf(event);
      return 'date' in (event['start'] as Time)
        ? `${iso(from + TAIPEI).slice(5, 10)} all day`
        : line(from, to);
    })
    .sort();
const line = (from: number, to = from + 30 * MINUTE) =>
  `${iso(from + TAIPEI).slice(5, 10)} ${iso(from + TAIPEI).slice(11, 16)}-${iso(to + TAIPEI).slice(11, 16)}`;

// --- The clinic -------------------------------------------------------------

/** One run of the worker, and no two at the same moment. */
const run = () => {
  now += MINUTE;
  return new CalendarPilotRuntime(
    db,
    {
      CALENDAR_PILOT_PSEUDONYM_KEY: pseudonymKey,
      CALENDAR_PILOT_RUNTIME_MODE: 'C1_SYNTHETIC_ADC',
      GOOGLE_CLOUD_PROJECT: 'beauessence-clinic-stg-c1a01',
      CALENDAR_PILOT_WORKER_SERVICE_ACCOUNT_EMAIL: 'worker@synthetic.invalid',
      GOOGLE_CALENDAR_AUTH: 'CLOUD_ADC',
      GOOGLE_CALENDAR_ID: 'synthetic'
    },
    () => iso(now),
    syntheticOpenMaintenanceControl()
  ).run(iso(now));
};
/**
 * A title that staff put right is not written over a newer change in Google.
 * That ends the run, and the next one reads the change.
 */
const sync = () =>
  run().catch((error: Error) => {
    if (error.name !== 'CalendarPilotLeaseLostError') throw error;
    return run();
  });
/** The next day everything is read, not only what changed. */
const syncNextDay = () => {
  now += DAY;
  return sync();
};

type Card = Record<string, unknown>;
const cards = async (): Promise<Card[]> =>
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
/** The cards in one line each: what is asked, and about which times. */
const asked = async () =>
  (await cards()).map(({ kind, before, startsAt }) => {
    const old = (before as { readonly startsAt?: string } | null)?.startsAt;
    const time = startsAt as string | null;
    return [kind, old, time === old ? null : time]
      .map((part, nth) =>
        nth > 0 && typeof part === 'string' ? line(Date.parse(part)) : part
      )
      .filter(Boolean)
      .join(' ');
  });

const shut = async () =>
  (
    (await db.collection('schedules').doc('current').get()).data() as {
      readonly schedule: {
        readonly closures?: readonly Record<string, string>[];
      };
    }
  ).schedule.closures
    ?.map(({ date, startLocalTime, endLocalTime }) =>
      startLocalTime === undefined || startLocalTime === '00:00'
        ? `${date!.slice(5)} all day`
        : `${date!.slice(5)} ${startLocalTime}-${endLocalTime}`
    )
    .sort() ?? [];

const decision = (card: Card) => ({
  candidateId: String(card['candidateId']),
  expectedVersion: Number(card['expectedVersion']),
  idempotencyKey: `decide_${String(card['candidateId'])}`,
  actorId: 'manager_001',
  actorRole: 'manager' as const,
  occurredAt: iso(now)
});
/** Staff agree with Google; a title it cannot read they put right first. */
async function agree(card: Card): Promise<void> {
  if (card['kind'] !== 'invalid_format') {
    await calendar.reviewCandidate({ ...decision(card), action: 'accept' });
    return;
  }
  await calendar.correctCandidate({
    ...decision(card),
    kind: 'busy',
    busyReason: 'meeting',
    timeRange: {
      kind: 'timed',
      startsAt: String(card['startsAt']),
      endsAt: String(card['endsAt'])
    }
  });
}
const refuse = (card: Card) =>
  calendar.reviewCandidate({ ...decision(card), action: 'reject' });

/** The only card of this kind, or the first of them. */
async function press(kind: string, answers = agree): Promise<void> {
  const card = (await cards()).find((one) => one['kind'] === kind);
  expect(card, `${kind} in ${JSON.stringify(await asked())}`).toBeDefined();
  await answers(card!);
}

const isInGoogle = async (card: Card) =>
  find(
    (
      await db
        .collection('calendar_pilot_mirrors')
        .doc(String(card['mirrorId']))
        .get()
    ).get('externalEventId') as string
  ) !== undefined;

/**
 * Staff agree with every card until none is left, on this day and the next. A
 * time that another card still keeps closed has to wait for that one. A
 * question that nobody can answer stays, and so does a time nobody asks about.
 */
async function settle(): Promise<void> {
  let isQuiet = false;
  for (let day = 0; day < 6 && !isQuiet; day += 1) {
    isQuiet = day > 0;
    await sync();
    await syncNextDay();
    for (let decided = true; decided;) {
      decided = false;
      for (const card of await cards())
        try {
          await agree(card);
          decided = true;
          isQuiet = false;
        } catch (error) {
          expect(error).toMatchObject({ reason: 'SLOT_TAKEN' });
          // Staff see in Google that this day of a former series is no more.
          if (!(await isInGoogle(card))) await refuse(card);
        }
    }
  }
  expect({ asked: await asked(), closed: await shut() }).toEqual({
    asked: [],
    closed: inGoogle()
  });
}

async function wipe(): Promise<void> {
  for (const collection of await db.listCollections()) {
    const documents = await collection.listDocuments();
    await Promise.all(documents.map((document) => document.delete()));
  }
}

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    'repeated-block'
  );
  db = getFirestore(app);
  calendar = new FirestoreCalendarPilotRepository(db);
});
async function open(): Promise<void> {
  await wipe();
  google = new Map();
  formerDays = new Map();
  revision = 0;
  oldestToken = 0;
  tellsFormerDays = true;
  listsBackwards = false;
  toldOriginally = undefined;
  pseudonymKey = 'p'.repeat(32);
  now = Date.parse(START);
  await db.collection('calendar_pilot_configuration').doc('active').set({
    activeSourceId: C1_SYNTHETIC_CALENDAR_SOURCE_ID,
    version: 1,
    expiresAt: '2026-12-31T00:00:00.000Z',
    inboundEnabled: true,
    outboundEnabled: true,
    health: 'healthy'
  });
  await db
    .collection('calendar_pilot_sources')
    .doc(C1_SYNTHETIC_CALENDAR_SOURCE_ID)
    .set({ displayName: 'synthetic', enabled: true });
  await db
    .collection('schedules')
    .doc('current')
    .set({
      schemaVersion: 1,
      publishedVersion: 1,
      publishedAt: START,
      schedule: {
        timeZone: 'Asia/Taipei',
        weeklyAvailability: [],
        dateExceptions: []
      }
    });
}
beforeEach(async () => {
  vi.stubGlobal('fetch', vi.fn(answer));
  await open();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
afterAll(async () => {
  await wipe();
  await deleteApp(app);
});

const NOON = line(at(12));
const LATER_DAYS = [line(at(12, 7)), line(at(12, 14))];

/** How the clinic came to keep the first day of a series closed. */
const ADOPTED = [
  {
    name: 'adopted, then repeated',
    prepare: async () => {
      typeIn(at(12));
      await sync();
      await press('create_block');
      save(BLOCK, weekly());
      await sync();
    }
  },
  {
    name: 'put right in the review, then repeated',
    prepare: async () => {
      typeIn(at(12), BAD_TITLE);
      await sync();
      await press('invalid_format');
      await sync();
      await sync();
      save(BLOCK, weekly());
      await sync();
    }
  },
  {
    name: 'repeated while its card was open, then adopted',
    prepare: async () => {
      typeIn(at(12));
      await sync();
      save(BLOCK, weekly());
      await sync();
      await press('create_block');
    }
  },
  {
    name: 'adopted when Google had repeated it already',
    prepare: async () => {
      typeIn(at(12));
      await sync();
      save(BLOCK, weekly());
      await press('create_block');
      await sync();
    }
  },
  {
    name: 'repeated before it was ever read, then adopted',
    prepare: async () => {
      typeIn(at(12));
      save(BLOCK, weekly());
      await sync();
      await press('create_block');
    }
  }
] as const;

describe.each(ADOPTED.map((adopted, start) => ({ ...adopted, start })))(
  'a busy time $name',
  ({ prepare, start }) => {
    beforeEach(prepare);
    /** The stories of this start: all, or its share of them. */
    const share = <Story>(stories: readonly Story[]) =>
      stories.filter(
        (_story, at) => EVERYTHING || at % ADOPTED.length === start
      );

    it('is closed already, so only the other days are asked about', async () => {
      const others = LATER_DAYS.map((time) => `create_block ${time}`);
      expect(await shut()).toEqual([NOON]);
      expect(await asked()).toEqual(others);
      // The event itself is read alone on the next day, and says nothing new.
      await syncNextDay();
      await syncNextDay();
      expect(await asked()).toEqual(others);
      expect(await shut()).toEqual([NOON]);
      await settle();
    });

    const others = LATER_DAYS.map((time) => `create_block ${time}`);
    const ONE = at(13);
    // Adopted before it repeated, and after.
    const inDetail = it.runIf(EVERYTHING || start === 0 || start === 2);
    inDetail.each([
      {
        change: 'deleted',
        apply: () => saveDay(BLOCK, 0, { status: 'cancelled' }),
        asks: [`release_block ${NOON}`, ...others]
      },
      {
        change: 'moved',
        apply: () => saveDay(BLOCK, 0, timed(ONE)),
        asks: [`update_block ${NOON} ${line(ONE)}`, ...others]
      },
      {
        change: 'moved behind the next one',
        apply: () => saveDay(BLOCK, 0, timed(at(13, 8))),
        asks: [
          others[0],
          `update_block ${NOON} ${line(at(13, 8))}`,
          others[1]
        ] as string[]
      },
      {
        change: 'given a title that says nothing',
        apply: () => saveDay(BLOCK, 0, { summary: BAD_TITLE }),
        asks: [`invalid_format ${NOON}`, ...others]
      }
    ])(
      'asks about the time it had when the first day is $change',
      async ({ apply, asks }) => {
        apply();
        await sync();
        expect(await asked()).toEqual(asks);
        expect(await shut()).toEqual([NOON]);
        // Read once more, together with the event itself.
        await syncNextDay();
        expect(await asked()).toEqual(asks);
        await settle();
        expect(await shut()).toEqual(inGoogle());
        // What is settled is not asked about again.
        await syncNextDay();
        expect(await asked()).toEqual([]);
        expect(await shut()).toEqual(inGoogle());
      }
    );

    inDetail(
      'asks about the time it had when the first day is made all day',
      async () => {
        saveDay(BLOCK, 0, wholeDay(at(12)));
        await sync();
        expect(await cards()).toMatchObject([
          { kind: 'update_block', before: { startsAt: iso(at(12)) } },
          { kind: 'create_block' },
          { kind: 'create_block' }
        ]);
        await settle();
      }
    );

    inDetail(
      'stays closed when staff refuse to open the day that was deleted',
      async () => {
        saveDay(BLOCK, 0, { status: 'cancelled' });
        await sync();
        await press('release_block', refuse);
        await syncNextDay();
        expect(await asked()).toEqual(others);
        expect(await shut()).toEqual([NOON]);
        // Back in Google, it is what the clinic still has.
        saveDay(BLOCK, 0, { status: 'confirmed' });
        await sync();
        expect(await asked()).toEqual(others);
        await settle();
      }
    );

    /** Two changes; staff decide the card of the first before the next is read. */
    const CHANGES: readonly (readonly [string, () => void])[] = [
      [
        'the first day deleted',
        () => saveDay(BLOCK, 0, { status: 'cancelled' })
      ],
      ['the first day moved', () => saveDay(BLOCK, 0, timed(ONE))],
      [
        'the first day with a title that says nothing',
        () => saveDay(BLOCK, 0, { summary: BAD_TITLE })
      ],
      ['the first day all day', () => saveDay(BLOCK, 0, wholeDay(at(12)))],
      ['the whole series moved', () => save(BLOCK, timed(at(14)))],
      ['the whole series deleted', () => save(BLOCK, { status: 'cancelled' })],
      [
        'the second day and those after it moved',
        () => changeFollowing(BLOCK, 1, at(15, 7))
      ],
      ['one event again', () => save(BLOCK, once)],
      [
        'one event again, at another time',
        () => save(BLOCK, { ...once, ...timed(at(16)) })
      ]
    ];
    const BACK: readonly (readonly [string, () => void])[] = [
      [
        'as it was before',
        () => {
          google.get(BLOCK)!.days.clear();
          save(BLOCK, { status: 'confirmed', ...timed(at(12)), ...weekly() });
        }
      ],
      [
        'one event',
        () => {
          google.get(BLOCK)!.days.clear();
          save(BLOCK, { status: 'confirmed', ...timed(at(12)), ...once });
        }
      ],
      ['gone', () => save(BLOCK, { status: 'cancelled' })]
    ];
    const STORIES = CHANGES.flatMap(([change, apply]) =>
      ['listed first', 'listed last', 'not listed'].map((former) => ({
        change,
        apply,
        former
      }))
    );

    it.each(share(STORIES))(
      'ends as Google shows it: $change, former days $former',
      async ({ apply, former }) => {
        tellsFormerDays = former !== 'not listed';
        listsBackwards = former === 'listed first';
        apply();
        await settle();
      }
    );

    /** Who is first takes turns, so that every change has both. */
    const PAIRS = CHANGES.flatMap(([change, apply], nth) =>
      BACK.flatMap(([then, restore], other) =>
        (['staff', 'the sync'] as const)
          .filter((_first, at) => EVERYTHING || at === (nth + other) % 2)
          .map((first) => ({ change, apply, then, restore, first }))
      )
    );
    it.each(share(PAIRS))(
      'ends as Google shows it: $change, then $then, $first first',
      async ({ apply, restore, first }) => {
        tellsFormerDays = first === 'staff';
        apply();
        await sync();
        const open = (await cards()).filter(
          (card) => (card['before'] ?? null) !== null
        );
        restore();
        if (first === 'the sync') await sync();
        // The card may be about a time that is somebody else's by now.
        for (const card of open) await agree(card).catch(() => undefined);
        await settle();
      }
    );
  }
);

describe('a busy time whose event', () => {
  beforeEach(async () => {
    typeIn(at(12));
    await sync();
    await press('create_block');
  });

  it('repeats on other days only is asked about once those are read', async () => {
    save(BLOCK, onMondays);
    await sync();
    const mondays = [5, 12].map((day) => `create_block ${line(at(12, day))}`);
    expect(await asked()).toEqual(mondays);
    await syncNextDay();
    expect(await asked()).toEqual([`release_block ${NOON}`, ...mondays]);
    await settle();
  });

  it('repeats on days that Google does not tell well stays closed', async () => {
    toldOriginally = { dateTime: 'not a time' };
    save(BLOCK, weekly());
    await sync();
    await syncNextDay();
    expect(await asked()).toEqual(
      [0, 7, 14].map((day) => `create_block ${line(at(12, day))}`)
    );
    expect(await shut()).toEqual([NOON]);
  });

  it.each([
    ['at another time', timed(at(14))],
    ['with a title that says nothing', { summary: BAD_TITLE }]
  ])(
    'was last read %s, and is back when it repeats, is closed already',
    async (_what, change) => {
      save(BLOCK, change);
      await sync();
      expect(await cards()).toHaveLength(1);
      save(BLOCK, { summary: GOOD_TITLE, ...timed(at(12)), ...weekly() });
      await sync();
      expect(await asked()).toEqual(
        LATER_DAYS.map((time) => `create_block ${time}`)
      );
      expect(await shut()).toEqual([NOON]);
    }
  );

  it('was moved, which staff refused, is asked about again when it repeats', async () => {
    save(BLOCK, timed(at(14)));
    await sync();
    await press('update_block', refuse);
    save(BLOCK, weekly());
    await sync();
    await syncNextDay();
    expect(await asked()).toEqual([
      `update_block ${NOON} ${line(at(14))}`,
      ...[7, 14].map((day) => `create_block ${line(at(14, day))}`)
    ]);
    await settle();
  });

  it('repeats from a day too far ahead to be listed is asked about', async () => {
    save(BLOCK, { ...weekly(), ...timed(at(12, 800)) });
    await syncNextDay();
    await syncNextDay();
    expect(await asked()).toContain(`release_block ${NOON}`);
  });

  it('has a time of its own besides that of a day, and staff keep both', async () => {
    // Staff keep noon when the event moves, and add the day it repeats from.
    save(BLOCK, timed(at(14)));
    await sync();
    await press('update_block', refuse);
    toldOriginally = { dateTime: 'not a time' };
    save(BLOCK, weekly());
    await sync();
    await press('create_block');
    const both = [NOON, line(at(14))];
    expect(await shut()).toEqual(both);
    // The day says where it is from now, but it has its own time already.
    toldOriginally = undefined;
    saveDay(BLOCK, 0, timed(at(15)));
    await sync();
    expect((await asked())[0]).toBe(
      `update_block ${line(at(14))} ${line(at(15))}`
    );
    expect(await shut()).toEqual(both);
  });
});

it('goes on as the event that staff add while its first day is read', async () => {
  typeIn(at(12));
  await sync();
  save(BLOCK, weekly());
  // Before the sync writes what it read, staff press the card they still see.
  const written = vi.spyOn(
    FirestoreCalendarSyncRepository.prototype,
    'commitSync'
  );
  written.mockImplementationOnce(async function (
    this: FirestoreCalendarSyncRepository,
    commit
  ) {
    written.mockRestore();
    await press('create_block');
    await this.commitSync(commit);
  });
  await expect(sync()).rejects.toThrow('Calendar mirror changed');
  await sync();
  const others = LATER_DAYS.map((time) => `create_block ${time}`);
  expect(await asked()).toEqual(others);
  expect(await shut()).toEqual([NOON]);
  saveDay(BLOCK, 0, { status: 'cancelled' });
  await sync();
  expect(await asked()).toEqual([`release_block ${NOON}`, ...others]);
});

it('asks once about each day when a title that says nothing repeats', async () => {
  typeIn(at(12), BAD_TITLE);
  await sync();
  save(BLOCK, weekly());
  await sync();
  await syncNextDay();
  expect(await asked()).toEqual(
    [NOON, ...LATER_DAYS].map((time) => `invalid_format ${time}`)
  );
});

describe('a booking that staff typed', () => {
  it('stays with its event when that starts to repeat', async () => {
    await db
      .collection('calendar_pilot_patients')
      .doc('A17')
      .set({ enabled: true });
    typeIn(at(12), '[預約] A17｜初診｜止鼾');
    await sync();
    await press('create_appointment');
    const linked = async () =>
      (await db.collection('calendar_pilot_mirrors').get()).docs
        .filter((mirror) => mirror.get('linkId') !== undefined)
        .map((mirror): unknown => mirror.get('externalEventId'));
    const before = await linked();
    expect(before).toContain(BLOCK);
    save(BLOCK, weekly());
    await sync();
    await syncNextDay();
    expect(await linked()).toEqual(before);
  });
});

describe('busy times in any order', () => {
  /** The same numbers between 0 and 1 for the same seed, by mulberry32. */
  const numbers = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };

  it.each(Array.from({ length: EVERYTHING ? 400 : 12 }, (_, seed) => seed))(
    'close what Google shows after a random story: seed %i',
    async (seed) => {
      const next = numbers(seed);
      const pick = <Choice>(some: readonly Choice[]) =>
        some[Math.floor(next() * some.length)]!;
      // Google lets two events share a time and the clinic does not, so every
      // event and every move gets a time that nothing else ever has.
      let slots = 0;
      const free = () => {
        slots += 1;
        return at(8 + (slots % 24) / 2, Math.floor(slots / 24));
      };
      const steps: string[] = [];
      const does = async (step: string, work: () => unknown) => {
        steps.push(step);
        await work();
      };
      tellsFormerDays = next() < 0.5;
      listsBackwards = next() < 0.5;
      typeIn(free(), pick([GOOD_TITLE, BAD_TITLE]));
      steps.push(`typed ${String(google.get(BLOCK)!.fields['summary'])}`);

      const events = () => [...google.keys()];
      const alive = (id: string) =>
        google.get(id)!.fields['status'] !== 'cancelled';
      const series = () =>
        events().filter((id) => alive(id) && repeats(google.get(id)!) > 0);
      /** Mostly the first day, and never one that the series does not have. */
      const day = (id: string) =>
        Math.min(pick([0, 0, 1]), repeats(google.get(id)!) - 1);
      const changes: Record<string, () => (() => void) | undefined> = {
        copied: () => {
          const id = pick(events().filter(alive));
          if (id === undefined) return undefined;
          return () =>
            save(`copy${String(events().length).padStart(6, '0')}`, {
              ...google.get(id)!.fields,
              ...once,
              ...timed(free())
            });
        },
        moved: () => {
          const id = pick(events().filter(alive));
          return id === undefined ? undefined : () => save(id, timed(free()));
        },
        deleted: () => {
          const id = pick(events().filter(alive));
          return id === undefined
            ? undefined
            : () => save(id, { status: 'cancelled' });
        },
        restored: () => {
          const id = pick(events().filter((one) => !alive(one)));
          return id === undefined
            ? undefined
            : () => save(id, { status: 'confirmed' });
        },
        retitled: () => {
          const id = pick(events().filter(alive));
          return id === undefined
            ? undefined
            : () => save(id, { summary: pick([GOOD_TITLE, BAD_TITLE]) });
        },
        repeated: () => {
          const id = pick(events().filter(alive));
          return id === undefined
            ? undefined
            : () => save(id, pick([weekly(2), weekly(3), onMondays]));
        },
        'one event again': () => {
          const id = pick(series());
          return id === undefined ? undefined : () => save(id, once);
        },
        'one day moved': () => {
          const id = pick(series());
          return id === undefined
            ? undefined
            : () => saveDay(id, day(id), timed(free()));
        },
        'one day deleted': () => {
          const id = pick(series());
          return id === undefined
            ? undefined
            : () => saveDay(id, day(id), { status: 'cancelled' });
        },
        'one day restored': () => {
          const id = pick(series());
          return id === undefined
            ? undefined
            : () => saveDay(id, day(id), { status: 'confirmed' });
        },
        'one day retitled': () => {
          const id = pick(series());
          return id === undefined
            ? undefined
            : () =>
                saveDay(id, day(id), {
                  summary: pick([GOOD_TITLE, BAD_TITLE])
                });
        },
        'following days moved': () => {
          const id = pick(
            series().filter((one) => repeats(google.get(one)!) > 1)
          );
          return id === undefined
            ? undefined
            : () => changeFollowing(id, 1, free() + 7 * DAY);
        }
      };
      const clinic: Record<string, () => unknown> = {
        'the sync runs': sync,
        'the sync runs the next day': syncNextDay,
        'the token expires': () => (oldestToken = revision += 1),
        // No card may be open then: docs/runbooks/calendar-go-live.md.
        'the pseudonym key changes': async () => {
          if ((await cards()).length === 0)
            pseudonymKey = pick(['p', 'q']).repeat(32);
        }
      };

      for (let step = 0; step < 14; step += 1) {
        const chance = next();
        if (chance < 0.45) {
          const name = pick(Object.keys(changes));
          const change = changes[name]!();
          if (change !== undefined) await does(name, change);
        } else if (chance < 0.75) {
          const name = pick([
            'the sync runs',
            'the sync runs',
            'the sync runs',
            ...Object.keys(clinic)
          ]);
          await does(name, clinic[name]!);
        } else {
          const card = pick(await cards());
          // One that is outdated by now is refused, and staff read why.
          if (card !== undefined)
            await does(`staff agree with ${String(card['kind'])}`, () =>
              agree(card).catch((error: unknown) =>
                expect(error).toMatchObject({ name: 'ConflictError' })
              )
            );
        }
      }
      try {
        await settle();
      } catch (error) {
        throw new Error(
          `Seed ${seed}, former days listed ${tellsFormerDays}, backwards ${listsBackwards}:\n${steps.map((step, nth) => `${nth + 1}. ${step}`).join('\n')}\n${(error as Error).message}`,
          { cause: error }
        );
      }
    }
  );
});
