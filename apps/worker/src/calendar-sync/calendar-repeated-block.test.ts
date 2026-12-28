import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MemoryFirestore } from '../../../../tests/helpers/memory-firestore.js';
import { RepeatedBlockClinic } from '../../../../tests/helpers/repeated-block-clinic.js';
import {
  BAD_TITLE,
  BLOCK,
  DAY,
  GOOD_TITLE,
  HOUR,
  TAIPEI,
  answer,
  at,
  changeFollowing,
  daysOf,
  expireToken,
  google,
  line,
  mondays,
  once,
  onMondays,
  save,
  saveDay,
  spanOf,
  timed,
  told,
  typeIn,
  weekly,
  wholeDay,
  type Fields
} from '../../../../tests/helpers/repeated-block-google.js';
import {
  tellStory,
  type StoryKind
} from '../../../../tests/helpers/repeated-block-story.js';

import { FirestoreCalendarSyncRepository } from './firestore-calendar-sync.repository.js';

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

  it('stays closed when it repeats on other days only and Google shows it all the same', async () => {
    told.showsStart = true;
    save(BLOCK, mondays(2));
    await clinic.sync();
    await clinic.syncNextDay();
    expect(await clinic.asked()).toEqual([`create_block ${line(at(12, 5))}`]);
    expect(await clinic.shut()).toEqual([NOON]);
    saveDay(BLOCK, 0, { status: 'cancelled' });
    await clinic.sync();
    expect(await clinic.asked()).toContain(`release_block ${NOON}`);
    await clinic.settle();
  });

  it('stays closed when it repeats and no day says when it was in the series', async () => {
    told.originally = {};
    save(BLOCK, weekly());
    await clinic.sync();
    await clinic.syncNextDay();
    expect(await clinic.asked()).toEqual([`create_block ${NOON}`, ...OTHERS]);
    expect(await clinic.shut()).toEqual([NOON]);
  });

  it.each<[string, () => void]>([
    [
      'an event that was the later days of its series',
      () => {
        save(BLOCK, mondays(3));
        changeFollowing(BLOCK, 1, at(12), once);
      }
    ],
    [
      'a series that was the later days of its series',
      () => {
        save(BLOCK, mondays(3));
        changeFollowing(BLOCK, 1, at(12), weekly(2));
      }
    ],
    [
      'another day of its series',
      () => {
        save(BLOCK, mondays(2));
        saveDay(BLOCK, 1, timed(at(12)));
      }
    ]
  ])('is asked about when %s takes its time', async (_what, change) => {
    change();
    await clinic.sync();
    await clinic.syncNextDay();
    expect(await clinic.asked()).toEqual(
      expect.arrayContaining([`release_block ${NOON}`, `create_block ${NOON}`])
    );
    await clinic.settle();
  });

  it('is written once when it repeats without its first day, and not on every day after that', async () => {
    save(BLOCK, weekly());
    saveDay(BLOCK, 0, { status: 'cancelled' });
    await clinic.sync();
    const writes = vi.spyOn(
      FirestoreCalendarSyncRepository.prototype,
      'commitSync'
    );
    await clinic.syncNextDay();
    expect(writes.mock.calls.flatMap(([{ mutations }]) => mutations)).toEqual(
      []
    );
  });

  it('is asked about no longer when its day is back after the list was read', async () => {
    save(BLOCK, mondays(2));
    expireToken();
    told.meanwhile = (read) => {
      if (read === 'an event') save(BLOCK, weekly());
      return undefined;
    };
    await clinic.sync();
    told.meanwhile = () => undefined;
    await clinic.sync();
    expect(await clinic.asked()).toEqual(OTHERS);
    expect(await clinic.shut()).toEqual([NOON]);
    await clinic.settle();
  });

  it('is asked about when another event cannot be read alone', async () => {
    const OTHER = 'other00001';
    save(OTHER, { ...google.get(BLOCK)!.fields, ...timed(at(15)) });
    await clinic.sync();
    await clinic.press('create_block');
    save(OTHER, timed(at(15, 80)));
    save(BLOCK, mondays(2));
    told.meanwhile = (_read, eventId) =>
      eventId === OTHER
        ? Promise.resolve(new Response(null, { status: 403 }))
        : undefined;
    await clinic.syncNextDay();
    expect(await clinic.asked()).toContain(`release_block ${NOON}`);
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

  it.each([
    ['one event', { hasPlainIds: true }, once],
    ['one event, whatever its id is', { hasPlainIds: false }, once],
    ['a series', { hasPlainIds: true }, undefined]
  ])(
    'is asked about until staff agree, also when the later days are made %s',
    async (_what, ids, rest) => {
      Object.assign(told, ids);
      save(BLOCK, mondays(3));
      await clinic.sync();
      await clinic.syncNextDay();
      expect(await clinic.asked()).toContain(`release_block ${NOON}`);
      changeFollowing(BLOCK, 1, at(16, 12), rest);
      await clinic.sync();
      await clinic.syncNextDay();
      expect(await clinic.asked()).toContain(`release_block ${NOON}`);
      await clinic.settle();
    }
  );

  // Neither says that the day is not there, so nobody is asked until it is read.
  const UNREAD: [string, Fields][] = [
    ['has no version', { etag: '' }],
    ['says no time', { start: undefined, originalStartTime: undefined }],
    ['says only its time in the series', { start: undefined }]
  ];
  /** Nobody is asked about the time that the clinic keeps, and it stays closed. */
  const stays = async () => {
    expect((await clinic.asked()).join()).not.toMatch(/update|release/u);
    expect(await clinic.shut()).toEqual([NOON]);
  };
  it.each(UNREAD)(
    'is not asked about while the series starts a week before, on a day that %s',
    async (_what, unread) => {
      save(BLOCK, { ...weekly(), ...timed(at(12, -7)) });
      expireToken();
      const day = String(daysOf(BLOCK, google.get(BLOCK)!)[1]!.event['id']);
      told.order = (items) =>
        items.map((item) =>
          item['id'] === day ? { ...item, ...unread } : item
        );
      await clinic.sync();
      await stays();
      told.order = (items) => items;
      save(BLOCK, {});
      await clinic.syncNextDay();
      expect(await clinic.asked()).toEqual(
        [-7, 7].map(
          (week) => expect.stringContaining(line(at(12, week))) as string
        )
      );
      await clinic.settle();
    }
  );

  it('is asked about no longer once its day is back, although that cannot be read', async () => {
    save(BLOCK, weekly());
    told.originally = { dateTime: 'not a time' };
    saveDay(BLOCK, 0, timed(at(12, 100)));
    await clinic.syncNextDay();
    expect(await clinic.asked()).toContain(`release_block ${NOON}`);
    told.originally = undefined;
    saveDay(BLOCK, 0, timed(at(12)));
    const day = String(daysOf(BLOCK, google.get(BLOCK)!)[0]!.event['id']);
    told.order = (items) =>
      items.map((item) => (item['id'] === day ? { ...item, etag: '' } : item));
    await clinic.syncNextDay();
    await stays();
  });

  it('is not asked about when the series starts a week before and no day says when it was in that', async () => {
    told.originally = { dateTime: 'not a time' };
    save(BLOCK, { ...weekly(), ...timed(at(12, -7)) });
    await clinic.sync();
    await clinic.syncNextDay();
    await stays();
  });

  it.each(UNREAD)(
    'stays closed while a full read lists a day that %s',
    async (_what, unread) => {
      save(BLOCK, weekly());
      expireToken();
      told.order = (items) =>
        items.map((item) =>
          String(item['id']).startsWith(BLOCK) ? { ...item, ...unread } : item
        );
      await clinic.sync();
      expect(await clinic.asked()).not.toContain(`release_block ${NOON}`);
      expect(await clinic.shut()).toEqual([NOON]);
      told.order = (items) => items;
      save(BLOCK, {});
      await clinic.syncNextDay();
      expect(await clinic.asked()).toEqual([
        expect.stringContaining(line(at(12, 7))),
        expect.stringContaining(line(at(12, 14)))
      ]);
      await clinic.settle();
    }
  );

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

    it('shows the series only the second time is asked about at once', async () => {
      expireToken();
      told.meanwhile = (read) => {
        if (read !== 'an event') return undefined;
        told.meanwhile = () => undefined;
        return Promise.resolve(new Response(null, { status: 403 }));
      };
      await clinic.sync();
      expect(await clinic.asked()).toContain(`release_block ${NOON}`);
      await clinic.settle();
    });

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

// An earlier version stored the link of the event that a copy was made from.
describe.each([
  ['stored under the link of the first, its card refused', true, true],
  ['stored under the link of the first, its card still open', false, true],
  ['stored as now, its card refused', true, false],
  ['stored as now, its card still open', false, false]
])('a copy %s', (_how, isRefused, isOld) => {
  const COPY = 'copy000001';
  const THREE = [0, 7, 14].map((day) => line(at(15, day)));
  beforeEach(async () => {
    typeIn(at(12));
    await clinic.sync();
    await clinic.press('create_block');
    await clinic.sync();
    save(COPY, { ...google.get(BLOCK)!.fields, ...timed(at(15)) });
    await clinic.sync();
    if (isRefused) await clinic.press('create_block', clinic.refuse);
    if (isOld) await clinic.linkAsBefore(COPY, BLOCK);
  });

  type Change = [string, () => void, string[]];
  const LISTED: Change[] = [
    ['is moved', () => save(COPY, timed(at(17))), [line(at(17))]],
    [
      'gets another title',
      () => save(COPY, { summary: '[忙碌] 教育訓練' }),
      THREE.slice(0, 1)
    ],
    ['repeats', () => save(COPY, weekly()), THREE],
    [
      'repeats, its first day moved',
      () => {
        save(COPY, weekly());
        saveDay(COPY, 0, timed(at(17)));
      },
      [line(at(17)), ...THREE.slice(1)]
    ],
    [
      'repeats, its first day deleted',
      () => {
        save(COPY, weekly());
        saveDay(COPY, 0, { status: 'cancelled' });
      },
      THREE.slice(1)
    ]
  ];
  // Without a link the event is not read once more when no list has it.
  const UNLISTED: Change[] = [
    [
      'repeats, its first day deleted, which only a full read tells',
      () => {
        told.remembersDeletions = false;
        save(COPY, weekly());
        saveDay(COPY, 0, { status: 'cancelled' });
        expireToken();
      },
      THREE.slice(1)
    ],
    [
      'repeats from the next week on',
      () => save(COPY, { ...weekly(), ...timed(at(15, 7)) }),
      [7, 14, 21].map((day) => line(at(15, day)))
    ]
  ];
  it.each(isOld ? [...LISTED, ...UNLISTED] : LISTED)(
    'closes its own time only, and not that of the first, when it %s',
    async (_what, change, times) => {
      change();
      await clinic.sync();
      await clinic.syncNextDay();
      const asked = await clinic.asked();
      expect(asked).toEqual(
        times.map((time) => expect.stringContaining(time) as string)
      );
      expect(asked.join()).not.toContain(NOON);
      expect(await clinic.shut()).toEqual([NOON]);
      await clinic.settle();
    }
  );
});

it.each(['series', 'id'] as const)(
  'is asked about until staff agree once its first day, told by %s, and then the event are deleted',
  async (formerDays) => {
    Object.assign(told, {
      formerDays,
      hasVersions: true,
      keepsFormerDays: true
    });
    save(BLOCK, { summary: GOOD_TITLE, ...timed(at(12)), ...weekly(1) });
    await clinic.sync();
    await clinic.press('create_block');
    save(BLOCK, once);
    await clinic.sync();
    save(BLOCK, { status: 'cancelled' });
    await clinic.sync();
    expect(await clinic.asked()).toEqual([`release_block ${NOON}`]);
    await clinic.syncNextDay();
    expect(await clinic.asked()).toEqual([`release_block ${NOON}`]);
    await clinic.settle();
  }
);

// A full read is from 30 days ago to 60 days ahead. What that is, Google says:
// it drops the milliseconds, and a whole day is one in the calendar's time zone.
describe.each([
  ['in its last second', at(12, 45) - 60 * DAY + 350, timed(at(12, 45))],
  ['on its last day, whole', at(4, 45) - 60 * DAY, wholeDay(at(0, 45))],
  ['on its first day, whole', at(22) + 30 * DAY, wholeDay(at(0))]
])('a busy time that a full read may leave out, %s', (_where, now, time) => {
  const { from, to } = spanOf(time);
  beforeEach(async () => {
    told.timeZone = now > from ? TAIPEI + 5 * HOUR : 0;
    await clinic.sync();
    save(BLOCK, { summary: GOOD_TITLE, ...time });
    await clinic.sync();
    await clinic.press('create_block');
    expireToken();
    clinic.waitUntil(now);
  });

  it('is not asked about while it is there', async () => {
    save(BLOCK, weekly(1));
    await clinic.sync();
    expect(await clinic.asked()).toEqual([]);
  });

  it.each([
    ['the calendar', undefined],
    ['Taipei', TAIPEI]
  ])(
    'is not asked about while a series of the week before has it, in the time zone of %s',
    async (_zone, zone) => {
      told.timeZone = zone ?? told.timeZone;
      const week = 7 * DAY;
      save(BLOCK, {
        ...weekly(2),
        ...('date' in time.start ? wholeDay(from - week) : timed(from - week))
      });
      await clinic.sync();
      expect((await clinic.asked()).join()).not.toMatch(/update|release/u);
      expect(await clinic.shut()).toEqual([line(from, to)]);
    }
  );

  it('is asked about before it comes, once it is not there', async () => {
    save(BLOCK, mondays(1));
    saveDay(BLOCK, 0, timed(at(12, 145)));
    await clinic.sync();
    await clinic.syncNextDay();
    expect(await clinic.asked()).toEqual(
      now > from ? [] : [`release_block ${line(from, to)}`]
    );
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
    [3245, {}],
    [6207, {}],
    [11229, {}],
    [21636, { isWild: true }],
    [31748, { isWild: true }],
    [51, { isRepeating: true }],
    [355, { isWild: true, isRepeating: true, isLeftAlone: true }],
    [141, { isRepeating: true, isUncommon: true }],
    [1069, { isRepeating: true, isUncommon: true }]
  ])('of seed %i, %o', (seed, kind) => tellStory(clinic, seed, kind));

  it.each<[string, StoryKind]>([
    ['with former days listed by id', { formerDays: 'id' }],
    ['with former days listed with their series', { formerDays: 'series' }],
    ['in which anything goes', { formerDays: 'id', isWild: true }],
    [
      'in which anything goes, former days with their series',
      { formerDays: 'series', isWild: true }
    ],
    ['that mostly repeat', { isRepeating: true }],
    [
      'that mostly repeat, former days with their series, left alone in the end',
      { formerDays: 'series', isRepeating: true, isLeftAlone: true }
    ],
    [
      'that mostly repeat, in which anything goes',
      { formerDays: 'series', isWild: true, isRepeating: true }
    ],
    [
      'that mostly repeat, in which anything goes, left alone in the end',
      { isWild: true, isRepeating: true, isLeftAlone: true }
    ],
    ['that are less common', { isRepeating: true, isUncommon: true }],
    [
      'that are less common, in which anything goes, former days with their series',
      {
        formerDays: 'series',
        isWild: true,
        isRepeating: true,
        isUncommon: true
      }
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
