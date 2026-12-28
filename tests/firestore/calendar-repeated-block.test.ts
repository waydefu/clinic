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

import { FirestoreCalendarSyncRepository } from '../../apps/worker/src/calendar-sync/firestore-calendar-sync.repository.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';
import { RepeatedBlockClinic } from '../helpers/repeated-block-clinic.js';
import {
  BAD_TITLE,
  BLOCK,
  GOOD_TITLE,
  answer,
  at,
  changeFollowing,
  google,
  inGoogle,
  iso,
  line,
  once,
  onMondays,
  save,
  saveDay,
  timed,
  told,
  typeIn,
  weekly,
  wholeDay
} from '../helpers/repeated-block-google.js';
import { tellStory } from '../helpers/repeated-block-story.js';

/**
 * A busy time that staff make repeat in Google. From then on Google lists its
 * days, and never the event itself, which can still be read on its own:
 * https://developers.google.com/workspace/calendar/api/guides/recurringevents
 * The first of the days is what the clinic had closed already. Whatever staff
 * do to it in Google, in whatever order, what customers cannot book must be
 * what Google shows once every card is decided. Only Google is synthetic here.
 * `calendar-repeated-block.test.ts` of the worker tells many more such stories,
 * without the emulator.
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

let app: App;
let db: Firestore;
let clinic: RepeatedBlockClinic;
const sync = () => clinic.sync();
const syncNextDay = () => clinic.syncNextDay();
const cards = () => clinic.cards();
const asked = () => clinic.asked();
const shut = () => clinic.shut();
const agree: RepeatedBlockClinic['agree'] = (card) => clinic.agree(card);
const refuse: RepeatedBlockClinic['refuse'] = (card) => clinic.refuse(card);
const press = (kind: string, answers = agree) => clinic.press(kind, answers);
const settle = () => clinic.settle();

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
});
beforeEach(async () => {
  vi.stubGlobal('fetch', vi.fn(answer));
  await wipe();
  clinic = new RepeatedBlockClinic(db);
  await clinic.open();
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
        told.formerDays = former === 'not listed' ? 'nothing' : 'id';
        if (former === 'listed first') told.order = (items) => items.reverse();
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
        told.formerDays = first === 'staff' ? 'id' : 'nothing';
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
    told.originally = { dateTime: 'not a time' };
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
    told.originally = { dateTime: 'not a time' };
    save(BLOCK, weekly());
    await sync();
    await press('create_block');
    const both = [NOON, line(at(14))];
    expect(await shut()).toEqual(both);
    // The day says where it is from now, but it has its own time already.
    told.originally = undefined;
    saveDay(BLOCK, 0, timed(at(15)));
    await sync();
    expect((await asked())[0]).toBe(
      `update_block ${line(at(14))} ${line(at(15))}`
    );
    expect(await shut()).toEqual(both);
  });
});

// An earlier version stored the link of the event that a copy was made from.
it('closes its own time when staff add a copy while its first day is read', async () => {
  const COPY = 'copy000001';
  const THREE = [0, 7, 14].map((day) => line(at(15, day)));
  typeIn(at(12));
  await sync();
  await press('create_block');
  await sync();
  save(COPY, { ...google.get(BLOCK)!.fields, ...timed(at(15)) });
  await sync();
  await clinic.linkAsBefore(COPY, BLOCK);
  save(COPY, weekly());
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
  expect(await shut()).toEqual([NOON, THREE[0]]);
  await sync();
  expect(await asked()).toEqual(
    THREE.slice(1).map((time) => `create_block ${time}`)
  );
  saveDay(COPY, 0, { status: 'cancelled' });
  await sync();
  await press('release_block');
  expect(await shut()).toEqual([NOON]);
  await settle();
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
  it.each([
    ['', false],
    [
      ' after staff refused its title, with no card that says who added it',
      true
    ]
  ])(
    'stays with its event when that starts to repeat%s',
    async (_when, isRefused) => {
      await db
        .collection('calendar_pilot_patients')
        .doc('A17')
        .set({ enabled: true });
      const summary = '[預約] A17｜初診｜止鼾';
      typeIn(at(12), summary);
      await sync();
      await press('create_appointment');
      const linked = async () =>
        (await db.collection('calendar_pilot_mirrors').get()).docs
          .filter((mirror) => mirror.get('linkId') !== undefined)
          .map((mirror): unknown => mirror.get('externalEventId'));
      const before = await linked();
      expect(before).toContain(BLOCK);
      if (isRefused) {
        const added = await db.collection('calendar_pilot_candidates').get();
        await Promise.all(added.docs.map(({ ref }) => ref.delete()));
        save(BLOCK, { summary: '[預約]' });
        await sync();
        await press('invalid_format', refuse);
        save(BLOCK, { summary });
      }
      save(BLOCK, weekly());
      await sync();
      await syncNextDay();
      expect(await linked()).toEqual(before);
    }
  );
});

it('is all day under a title that says nothing, and its first day is gone', async () => {
  save(BLOCK, { summary: BAD_TITLE, ...wholeDay(at(0)) });
  await sync();
  save(BLOCK, weekly());
  saveDay(BLOCK, 0, { status: 'cancelled' });
  await sync();
  expect(await cards()).toMatchObject([
    { kind: 'invalid_format', allDay: { startDate: '2026-09-09' } },
    { kind: 'invalid_format', allDay: { startDate: '2026-09-16' } }
  ]);
  await settle();
});

it.each([
  ...Array.from({ length: EVERYTHING ? 400 : 12 }, (_, seed) => seed),
  // Those that closed another time than Google once.
  5283,
  6927,
  40729,
  42582
])('closes what Google shows after a random story: seed %i', (seed) =>
  tellStory(clinic, seed)
);
