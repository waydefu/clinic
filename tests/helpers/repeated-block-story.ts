import { expect } from 'vitest';

import { FirestoreCalendarSyncRepository } from '../../apps/worker/src/calendar-sync/firestore-calendar-sync.repository.js';
import type { CalendarSyncCommit } from '../../apps/worker/src/calendar-sync/sync-engine.js';
import {
  timesOf,
  type Card,
  type RepeatedBlockClinic
} from './repeated-block-clinic.js';
import {
  BAD_TITLE,
  BLOCK,
  DAY,
  GOOD_TITLE,
  HOUR,
  TAIPEI,
  at,
  changeFollowing,
  cutTo,
  daysOf,
  expireToken,
  find,
  google,
  inGoogle,
  line,
  mondays,
  once,
  onMondays,
  repeats,
  save,
  saveDay,
  spanOf,
  timed,
  told,
  typeIn,
  weekly,
  wholeDay,
  type Fields
} from './repeated-block-google.js';

/** The same numbers between 0 and 1 for the same seed, by mulberry32. */
const numbers = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
  return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
};

/** A busy time by a title that staff made up themselves. */
const OWN_TITLE = '公休';
const isSeries = (id: string) => {
  const entry = google.get(id);
  return entry !== undefined && repeats(entry) > 0;
};

export interface StoryKind {
  /** What a list says of the days of a former series, if it says anything. */
  readonly formerDays?: 'id' | 'series';
  /**
   * Anything goes: whole days, times that two events share or that are too far
   * ahead to be listed, staff who refuse, or decide while a sync runs, changes
   * in Google meanwhile, reads and writes that fail, pages of any size in any
   * order, and whatever else Google does not promise.
   */
  readonly isWild?: boolean;
  /**
   * Mostly events that start or stop to repeat, on this day or on others, or
   * from some day on, while Google does more of what it does not promise.
   */
  readonly isRepeating?: boolean;
  /**
   * An earlier version may have stored a copy under the link of the event that
   * it was made from, a series may start a week earlier than it did, and a list
   * may say things of its days that cannot be read. Unless it is wild too, no sync may ask
   * to open a time that Google still shows.
   */
  readonly isUncommon?: boolean;
  /**
   * Staff refuse nothing, and touch no event in the end, which would have the
   * clinic look at it again. So a time that nobody asks about is seen.
   */
  readonly isLeftAlone?: boolean;
}

/**
 * What staff do in Google and in the review, and when the sync runs, by chance.
 * In the end the clinic has to have closed what Google shows; the steps are in
 * the error otherwise.
 */
export async function tellStory(
  clinic: RepeatedBlockClinic,
  seed: number,
  {
    formerDays = 'id',
    isWild = false,
    isRepeating = false,
    isUncommon = false,
    isLeftAlone = false
  }: StoryKind = {}
): Promise<void> {
  const next = numbers(seed);
  // Numbers of its own, so that no seed gets another story when this changes.
  const odd = numbers(seed ^ 0x5bd1e995);
  const rare = numbers(seed ^ 0x2545f491);
  const pick = <Choice>(some: readonly Choice[], by = next) =>
    some[Math.floor(by() * some.length)]!;
  // Google lets two events share a time and the clinic does not, so every
  // event and every move gets a time that nothing else ever has.
  let slots = 0;
  const free = () => {
    slots += 1;
    return at(8 + (slots % 24) / 2, Math.floor(slots / 24));
  };
  const steps: string[] = [];
  told.formerDays = next() < 0.5 ? formerDays : 'nothing';
  const isBackwards = next() < 0.5;
  told.order = (items) => (isBackwards ? items.reverse() : items);
  if (isWild) {
    told.hasVersions = odd() < 0.5;
    told.keepsFormerDays = odd() < 0.5;
    told.deletesSeries = odd() < 0.5;
    told.isLocal = odd() < 0.5;
    told.pageSize = pick([1, 2, 3, 250], odd);
    if (odd() < 0.5)
      told.order = (items) =>
        items
          .map((item) => ({ item, at: odd() }))
          .sort((one, other) => one.at - other.at)
          .map(({ item }) => item);
  }
  if (isRepeating) {
    told.hasPlainIds = rare() < 0.5;
    told.deletions = pick(['bare', 'detailed', 'marked'], rare);
    told.remembersDeletions = rare() < 0.5;
    told.timeZone = TAIPEI + pick([0, -8, -16, 5], rare) * HOUR;
    told.showsStart = rare() < 0.5;
  }
  let isGarbled = false;
  if (isUncommon) {
    const unread = numbers(seed ^ 0x3c6ef372);
    const { order } = told;
    told.order = (items) =>
      order(items).map((item) =>
        isGarbled && item['recurringEventId'] !== undefined && unread() < 0.3
          ? { ...item, etag: '' }
          : item
      );
  }
  const { order: _order, meanwhile: _meanwhile, ...settings } = told;
  steps.push(`Google: ${JSON.stringify({ ...settings, isBackwards })}`);
  typeIn(free(), pick([GOOD_TITLE, BAD_TITLE]));
  steps.push(`typed ${String(google.get(BLOCK)!.fields['summary'])}`);

  const refused: Card[] = [];
  const old = numbers(seed ^ 0x6a09e667);
  if (isUncommon && old() < 0.5) {
    const COPY = 'copy000001';
    await clinic.sync();
    for (const card of await clinic.cards()) await clinic.agree(card);
    await clinic.sync();
    save(COPY, { ...google.get(BLOCK)!.fields, ...timed(free()) });
    await clinic.sync();
    if (isWild && !isLeftAlone && old() < 0.5)
      for (const card of await clinic.cards()) {
        refused.push(card);
        await clinic.refuse(card);
      }
    await clinic.linkAsBefore(COPY, BLOCK);
    steps.push(
      `copied, which an earlier version stored under its link${refused.length > 0 ? ', and staff refused' : ''}`
    );
  }

  const events = () => [...google.keys()];
  const alive = (id: string) =>
    google.get(id)!.fields['status'] !== 'cancelled';
  const series = () => events().filter((id) => alive(id) && isSeries(id));
  /** Mostly the first day, and never one that the series does not have. */
  const day = (id: string) =>
    Math.min(pick([0, 0, 1]), repeats(google.get(id)!) - 1);
  /** A change to one of these events, if there is any. */
  const to =
    (some: () => string[], change: (id: string) => void) =>
    (): (() => void) | undefined => {
      const id = pick(some());
      return id === undefined ? undefined : () => change(id);
    };
  const living = () => events().filter(alive);
  const startOf = (id: string) => spanOf(google.get(id)!.fields).from;
  const longer = () => series().filter((id) => repeats(google.get(id)!) > 1);
  const titles = isWild
    ? [GOOD_TITLE, BAD_TITLE, OWN_TITLE]
    : [GOOD_TITLE, BAD_TITLE];
  /** The whole day that this time is on. */
  const itsDay = ({ start, end }: Fields) =>
    wholeDay(
      Math.floor((spanOf({ start, end }).from + TAIPEI) / DAY) * DAY - TAIPEI
    );
  const changes: Record<string, () => (() => void) | undefined> = {
    copied: to(living, (id) =>
      save(`copy${String(events().length).padStart(6, '0')}`, {
        ...google.get(id)!.fields,
        ...once,
        ...timed(free())
      })
    ),
    moved: to(living, (id) => save(id, timed(free()))),
    deleted: to(living, (id) => save(id, { status: 'cancelled' })),
    restored: to(
      () => events().filter((id) => !alive(id)),
      (id) => save(id, { status: 'confirmed' })
    ),
    retitled: to(living, (id) => save(id, { summary: pick(titles) })),
    repeated: to(living, (id) =>
      save(id, pick([weekly(2), weekly(3), onMondays]))
    ),
    'one event again': to(series, (id) => save(id, once)),
    'one day moved': to(series, (id) => saveDay(id, day(id), timed(free()))),
    'one day deleted': to(series, (id) =>
      saveDay(id, day(id), { status: 'cancelled' })
    ),
    'one day restored': to(series, (id) =>
      saveDay(id, day(id), { status: 'confirmed' })
    ),
    'one day retitled': to(series, (id) =>
      saveDay(id, day(id), { summary: pick(titles) })
    ),
    'following days moved': to(longer, (id) =>
      changeFollowing(id, 1, free() + 7 * DAY)
    ),
    ...(isWild
      ? {
          'one event again, moved': to(series, (id) =>
            save(id, { ...once, ...timed(free()) })
          ),
          'moved far ahead': to(living, (id) =>
            save(id, timed(free() + 80 * DAY))
          ),
          'one day moved far ahead': to(series, (id) =>
            saveDay(id, day(id), timed(free() + 80 * DAY))
          ),
          'made all day': to(living, (id) =>
            save(id, itsDay(google.get(id)!.fields))
          ),
          'one day made all day': to(series, (id) => {
            const week = day(id);
            saveDay(id, week, itsDay(daysOf(id, google.get(id)!)[week]!.event));
          }),
          'one day moved to its place': to(series, (id) => {
            const week = day(id);
            saveDay(id, week, timed(daysOf(id, google.get(id)!)[week]!.time));
          }),
          'the first two days changed places': to(longer, (id) => {
            const [first, second] = daysOf(id, google.get(id)!);
            saveDay(id, 1, timed(first!.time));
            saveDay(id, 0, timed(second!.time));
          })
        }
      : {}),
    ...(isRepeating
      ? {
          'repeated on Mondays': to(living, (id) =>
            save(id, mondays(pick([1, 2, 3], rare)))
          ),
          'following days made one event': to(longer, (id) =>
            changeFollowing(
              id,
              pick([1, repeats(google.get(id)!) - 1], rare),
              free() + 7 * DAY,
              once
            )
          ),
          'following days deleted': to(longer, (id) =>
            save(id, cutTo(google.get(id)!, 1))
          )
        }
      : {}),
    ...(isUncommon
      ? {
          'the series starts a week earlier': to(
            () => series().filter((id) => startOf(id) >= at(0)),
            (id) => {
              const entry = google.get(id)!;
              const week = startOf(id) - 7 * DAY;
              save(id, {
                ...cutTo(entry, repeats(entry) + 1),
                ...('date' in (entry.fields['start'] as object)
                  ? wholeDay(week)
                  : timed(week))
              });
            }
          )
        }
      : {})
  };
  const names = Object.keys(changes);
  const often = names.filter((name) =>
    /repeated|again|following|earlier/u.test(name)
  );
  const change = (by = next) => {
    const name = pick(isRepeating && rare() < 0.6 ? often : names, by);
    const apply = changes[name]!();
    if (apply === undefined) return;
    steps.push(name);
    apply();
  };

  /** Staff decide a card. One that is outdated is refused, and they read why. */
  const decide = async (card: Card, by?: () => number) => {
    const agrees =
      by === undefined ||
      isLeftAlone ||
      by() < 0.7 ||
      find(await clinic.eventOf(card)) === undefined;
    steps.push(
      `staff ${agrees ? 'agree with' : 'refuse'} ${String(card['kind'])}`
    );
    if (!agrees) refused.push(card);
    await (agrees ? clinic.agree : clinic.refuse)(card).catch(
      (error: unknown) => expect(error).toMatchObject({ name: 'ConflictError' })
    );
  };

  /** Whether something came between, so that this sync may fail. */
  let isDisturbed = false;
  let isLost = false;
  /** Something that happens while the sync waits, or how that ends. */
  const disturb = async (
    during: 'a list' | 'an event' | 'a write'
  ): Promise<number | undefined> => {
    const chance = odd();
    if (chance > 0.16) return undefined;
    isDisturbed = true;
    steps.push(`  during ${during}:`);
    if (chance < 0.05) change(odd);
    else if (chance < 0.1) {
      const card = pick(await clinic.cards(), odd);
      if (card !== undefined) await decide(card, odd);
    } else {
      // Google may refuse to show one event, and once not find one that is
      // there. A write fails before or after it is done.
      const isEvent = during === 'an event';
      const status = pick(
        isEvent && !isLost ? [503, 403, 404] : isEvent ? [503, 403] : [503],
        odd
      );
      isLost ||= status === 404;
      steps.push(`  ${status}`);
      return status;
    }
    return undefined;
  };
  const repository = FirestoreCalendarSyncRepository.prototype;
  const commitSync = Object.getOwnPropertyDescriptor(repository, 'commitSync')!
    .value as (
    this: FirestoreCalendarSyncRepository,
    commit: CalendarSyncCommit
  ) => Promise<void>;
  const runs = (sync: () => Promise<unknown>) => async () => {
    if (!isWild) {
      const before = new Set(
        (await clinic.cards()).map((card) => card['candidateId'])
      );
      await sync();
      if (!isUncommon) return;
      const cards = await clinic.cards();
      const lineOf = (startsAt: unknown) =>
        typeof startsAt === 'string' ? line(Date.parse(startsAt)) : undefined;
      // A day that is one event now has a card that closes it again.
      const kept = inGoogle().filter(
        (time) =>
          !cards.some(
            ({ kind, startsAt }) =>
              kind !== 'release_block' && lineOf(startsAt) === time
          )
      );
      const wrong = cards
        .filter((card) => !before.has(card['candidateId']))
        .filter(({ kind }) => /^(release|update)_block$/u.test(String(kind)))
        .map((card) => lineOf((card['before'] as Card | null)?.['startsAt']))
        .filter((time) => time !== undefined && kept.includes(time));
      expect(wrong, 'asked to open, and there in Google').toEqual([]);
      return;
    }
    isDisturbed = isLost = false;
    told.meanwhile = async (read) => {
      const status = await disturb(read);
      return status === undefined ? undefined : new Response(null, { status });
    };
    repository.commitSync = async function (commit) {
      const isBroken = (await disturb('a write')) !== undefined;
      const isDone = odd() < 0.5;
      if (!isBroken || isDone) await commitSync.call(this, commit);
      if (isBroken)
        throw new Error(`Lost, ${isDone ? 'but' : 'and not'} written.`);
    };
    try {
      await sync();
    } catch (error) {
      if (!isDisturbed) throw error;
      steps.push(`  the sync ends: ${(error as Error).message}`);
    } finally {
      told.meanwhile = () => undefined;
      repository.commitSync = commitSync;
    }
  };
  const work: Record<string, () => unknown> = {
    'the sync runs': runs(clinic.sync),
    'the sync runs the next day': runs(clinic.syncNextDay),
    'the token expires': expireToken,
    // No card may be open then: docs/runbooks/calendar-go-live.md.
    'the pseudonym key changes': async () => {
      if ((await clinic.cards()).length === 0)
        clinic.pseudonymKey = pick(['p', 'q']).repeat(32);
    }
  };

  isGarbled = isUncommon;
  try {
    for (let step = 0; step < 14; step += 1) {
      const chance = next();
      if (chance < 0.45) change();
      else if (chance < 0.75) {
        const name = pick([
          'the sync runs',
          'the sync runs',
          'the sync runs',
          ...Object.keys(work)
        ]);
        steps.push(name);
        await work[name]!();
      } else {
        const card = pick(await clinic.cards());
        if (card !== undefined) await decide(card, isWild ? odd : undefined);
      }
    }
    isGarbled = false;
    if (!isWild) {
      await clinic.settle();
      return;
    }
    // What staff refused is asked again once somebody touches it in Google. A
    // list never shows a series, nor what is not there any more.
    await clinic.sync();
    if (!isLeftAlone) for (const id of events()) save(id, {});
    const chosen = [];
    for (const card of refused) {
      const id = await clinic.eventOf(card);
      if (find(id) === undefined || isSeries(id)) chosen.push(...timesOf(card));
    }
    await clinic.settleApartFromCards(new Set(chosen));
  } catch (error) {
    throw new Error(
      `Seed ${seed}:\n${steps.map((step, nth) => `${nth + 1}. ${step}`).join('\n')}\n${(error as Error).message}`,
      { cause: error }
    );
  }
}
