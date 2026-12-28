import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MemoryFirestore } from '../../../../tests/helpers/memory-firestore.js';
import { RepeatedBlockClinic } from '../../../../tests/helpers/repeated-block-clinic.js';
import {
  BAD_TITLE,
  BLOCK,
  answer,
  at,
  expireToken,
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
} from '../../../../tests/helpers/repeated-block-google.js';
import {
  tellStory,
  type StoryKind
} from '../../../../tests/helpers/repeated-block-story.js';

/**
 * The same stories as in `tests/firestore/calendar-repeated-block.test.ts`, by
 * the code that syncs, reviews and stores, over a database in memory: a story
 * takes milliseconds, so there can be many. A change to this part should pass
 * 100,000 of them, for instance 25,000 from each of 0, 25000, 50000 and 75000:
 * CALENDAR_STORIES=25000 CALENDAR_STORIES_FROM=0 pnpm exec vitest run <this file>
 */
const COUNT = Number(process.env['CALENDAR_STORIES'] ?? 100);
const FROM = Number(process.env['CALENDAR_STORIES_FROM'] ?? 0);

vi.mock('../google-calendar.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createCloudAdcTokenProvider: () => () => Promise.resolve('test')
}));

let clinic: RepeatedBlockClinic;
async function open(): Promise<void> {
  clinic = new RepeatedBlockClinic(new MemoryFirestore().asFirestore());
  await clinic.open();
}
beforeEach(async () => {
  vi.stubGlobal('fetch', answer);
  vi.spyOn(console, 'warn').mockReturnValue(undefined);
  await open();
});

const NOON = line(at(12));
const OTHERS = [7, 14].map((day) => `create_block ${line(at(12, day))}`);

describe('a busy time that the clinic keeps', () => {
  beforeEach(async () => {
    typeIn(at(12));
    await clinic.sync();
    await clinic.press('create_block');
  });

  it('is asked about when its first day is the last one of a full read', async () => {
    save(BLOCK, weekly());
    saveDay(BLOCK, 0, timed(at(13)));
    expireToken();
    told.order = (items) => items.reverse();
    await clinic.sync();
    expect(await clinic.asked()).toEqual([
      `update_block ${NOON} ${line(at(13))}`,
      ...OTHERS
    ]);
    await clinic.settle();
  });

  it('is asked about when it repeats once more, now without its first day', async () => {
    save(BLOCK, weekly());
    save(BLOCK, once);
    await clinic.sync();
    expect(await clinic.asked()).toEqual([]);
    save(BLOCK, weekly());
    saveDay(BLOCK, 0, { status: 'cancelled' });
    await clinic.sync();
    expect(await clinic.asked()).toEqual([`release_block ${NOON}`, ...OTHERS]);
    await clinic.settle();
  });

  it.each([
    ['from the start', () => undefined],
    ['after it repeated on the day it is on', () => save(BLOCK, weekly())]
  ])(
    'is asked about when it repeats on other days, all too far ahead to be listed, %s',
    async (_when, before) => {
      before();
      save(BLOCK, onMondays);
      for (const week of [0, 1])
        saveDay(BLOCK, week, timed(at(12, 80 + 7 * week)));
      await clinic.sync();
      await clinic.syncNextDay();
      expect(await clinic.asked()).toContain(`release_block ${NOON}`);
      await clinic.settle();
    }
  );

  it('stays closed when it repeats and no day says which series it is of', async () => {
    told.order = (items) =>
      items.map(
        ({ recurringEventId: _series, originalStartTime: _time, ...rest }) =>
          rest
      );
    save(BLOCK, weekly());
    await clinic.sync();
    await clinic.syncNextDay();
    expect(await clinic.asked()).toEqual([`create_block ${NOON}`, ...OTHERS]);
    expect(await clinic.shut()).toEqual([NOON]);
  });

  it('is asked about when it repeats at another time, on days that Google does not tell well', async () => {
    told.originally = { dateTime: 'not a time' };
    save(BLOCK, { ...weekly(), ...timed(at(14)) });
    await clinic.sync();
    await clinic.syncNextDay();
    expect(await clinic.asked()).toContain(`release_block ${NOON}`);
    told.originally = undefined;
    await clinic.settle();
  });

  describe('and Google says which series a former day was in', () => {
    beforeEach(() => {
      told.formerDays = 'series';
    });

    it.each([
      ['read as a series before', () => clinic.sync()],
      ['never read as a series', () => undefined]
    ])('stays closed once it is one event again, %s', async (_what, read) => {
      save(BLOCK, weekly());
      await read();
      save(BLOCK, once);
      await clinic.sync();
      expect(await clinic.asked()).toEqual([]);
      expect(await clinic.shut()).toEqual([NOON]);
      await clinic.syncNextDay();
      expect(await clinic.asked()).toEqual([]);
      await clinic.settle();
    });

    it('is asked about where it is once it is one event again elsewhere', async () => {
      save(BLOCK, weekly());
      await clinic.sync();
      save(BLOCK, { ...once, ...timed(at(16)) });
      await clinic.sync();
      expect(await clinic.asked()).toEqual([
        `update_block ${NOON} ${line(at(16))}`
      ]);
      await clinic.settle();
    });

    it.each([
      ['with all it was', undefined],
      ['by id alone', { id: BLOCK, status: 'cancelled' }]
    ])(
      'is asked about at once when the whole series is deleted, read %s',
      async (_what, event) => {
        save(BLOCK, weekly());
        save(BLOCK, { status: 'cancelled' });
        told.meanwhile = (read) =>
          read === 'an event' && event !== undefined
            ? Promise.resolve(Response.json(event))
            : undefined;
        await clinic.sync();
        expect(await clinic.asked()).toEqual([`release_block ${NOON}`]);
        told.meanwhile = () => undefined;
        await clinic.settle();
      }
    );
  });

  describe('whose first day is deleted while Google', () => {
    beforeEach(() => {
      save(BLOCK, weekly());
      saveDay(BLOCK, 0, { status: 'cancelled' });
    });
    const answersEvents = (status: number) => {
      told.meanwhile = (read) =>
        read === 'an event'
          ? Promise.resolve(new Response(null, { status }))
          : undefined;
    };

    it.each([
      ['does not show the series', 403],
      ['does not find the series', 404]
    ])(
      '%s stays closed, and is asked about the next day',
      async (_what, status) => {
        answersEvents(status);
        await clinic.sync();
        expect(await clinic.asked()).toEqual(OTHERS);
        expect(await clinic.shut()).toEqual([NOON]);
        expect(vi.mocked(console.warn).mock.calls.flat().join()).toContain(
          'calendar_sync_series_unreadable'
        );
        told.meanwhile = () => undefined;
        await clinic.syncNextDay();
        expect(await clinic.asked()).toEqual([
          `release_block ${NOON}`,
          ...OTHERS
        ]);
        await clinic.settle();
      }
    );

    it('does not answer is asked about by the next sync', async () => {
      answersEvents(503);
      await expect(clinic.sync()).rejects.toThrow('503');
      expect(await clinic.asked()).toEqual([]);
      told.meanwhile = () => undefined;
      await clinic.sync();
      expect(await clinic.asked()).toEqual([
        `release_block ${NOON}`,
        ...OTHERS
      ]);
    });
  });
});

it.each([
  ['deleted', () => saveDay(BLOCK, 0, { status: 'cancelled' }), []],
  ['on the next day', () => saveDay(BLOCK, 0, wholeDay(at(0, 1))), ['03']]
])(
  'leaves no card behind when it was all day, untitled, and is %s',
  async (_what, change, days) => {
    save(BLOCK, { summary: BAD_TITLE, ...wholeDay(at(0)) });
    await clinic.sync();
    save(BLOCK, weekly());
    change();
    await clinic.sync();
    expect(
      (await clinic.cards()).map(({ kind, allDay }) => [kind, allDay])
    ).toEqual(
      [...days, '09', '16'].map((day) => [
        'invalid_format',
        { startDate: `2026-09-${day}` }
      ])
    );
    await clinic.settle();
  }
);

describe('closes what Google shows after random stories', () => {
  // Each of them closed another time than Google once.
  it.each<[number, StoryKind]>([
    [5283, {}],
    [6927, {}],
    [40729, {}],
    [42582, {}],
    [21636, { isWild: true }],
    [31748, { isWild: true }]
  ])('of seed %i, %o', (seed, kind) => tellStory(clinic, seed, kind));

  it.each<[string, StoryKind]>([
    ['with former days listed by id', { formerDays: 'id' }],
    ['with former days listed with their series', { formerDays: 'series' }],
    ['in which anything goes', { formerDays: 'id', isWild: true }],
    [
      'in which anything goes, former days with their series',
      { formerDays: 'series', isWild: true }
    ]
  ])(
    '%s',
    async (_what, kind) => {
      for (let seed = FROM; seed < FROM + COUNT; seed += 1) {
        // Lets the timeouts of the requests go, which nothing else waits for.
        if (seed % 100 === 0) await new Promise(setImmediate);
        await open();
        await tellStory(clinic, seed, kind);
      }
    },
    10_000 + COUNT * 100
  );
});
