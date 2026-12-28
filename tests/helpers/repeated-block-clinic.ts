import type { Firestore } from 'firebase-admin/firestore';
import { expect } from 'vitest';

import { FirestoreCalendarPilotRepository } from '../../apps/api/src/firestore/calendar-pilot.repository.js';
import {
  C1_SYNTHETIC_CALENDAR_SOURCE_ID,
  CalendarPilotRuntime
} from '../../apps/worker/src/calendar-sync/calendar-pilot-runtime.js';
import {
  DAY,
  MINUTE,
  TAIPEI,
  at,
  find,
  inGoogle,
  iso,
  line,
  resetGoogle
} from './repeated-block-google.js';
import { syntheticOpenMaintenanceControl } from './synthetic-maintenance.js';

/** Well before the first event: a day that is over is not kept closed. */
const START = '2026-08-15T00:00:00.000Z';

export type Card = Record<string, unknown>;

/**
 * The clinic side of a story: the worker that syncs, the review that staff
 * decide in and what customers cannot book, by the code that does it. `fetch`
 * has to be the one of `repeated-block-google`.
 */
export class RepeatedBlockClinic {
  private readonly calendar: FirestoreCalendarPilotRepository;
  private now = Date.parse(START);
  public pseudonymKey = 'p'.repeat(32);

  public constructor(private readonly db: Firestore) {
    this.calendar = new FirestoreCalendarPilotRepository(db);
  }

  /** Opens with an empty Google Calendar; the database has to be empty too. */
  public async open(): Promise<void> {
    resetGoogle();
    await this.db.collection('calendar_pilot_configuration').doc('active').set({
      activeSourceId: C1_SYNTHETIC_CALENDAR_SOURCE_ID,
      version: 1,
      expiresAt: '2026-12-31T00:00:00.000Z',
      inboundEnabled: true,
      outboundEnabled: true,
      health: 'healthy'
    });
    await this.db
      .collection('calendar_pilot_sources')
      .doc(C1_SYNTHETIC_CALENDAR_SOURCE_ID)
      .set({ displayName: 'synthetic', enabled: true });
    await this.db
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

  /** One run of the worker, and no two at the same moment. */
  private run() {
    this.now += MINUTE;
    const now = iso(this.now);
    return new CalendarPilotRuntime(
      this.db,
      {
        CALENDAR_PILOT_PSEUDONYM_KEY: this.pseudonymKey,
        CALENDAR_PILOT_RUNTIME_MODE: 'C1_SYNTHETIC_ADC',
        GOOGLE_CLOUD_PROJECT: 'beauessence-clinic-stg-c1a01',
        CALENDAR_PILOT_WORKER_SERVICE_ACCOUNT_EMAIL: 'worker@synthetic.invalid',
        GOOGLE_CALENDAR_AUTH: 'CLOUD_ADC',
        GOOGLE_CALENDAR_ID: 'synthetic'
      },
      () => now,
      syntheticOpenMaintenanceControl()
    ).run(now);
  }

  /**
   * A title that staff put right is not written over a newer change in Google.
   * That ends the run, and the next one goes on from there.
   */
  public readonly sync = async (): Promise<unknown> => {
    for (let ended = 0; ; ended += 1)
      try {
        return await this.run();
      } catch (error) {
        const { name } = error as Error;
        if (name !== 'CalendarPilotLeaseLostError' || ended === 5) throw error;
      }
  };
  /** The next run is at this moment. */
  public readonly waitUntil = (moment: number): void => {
    this.now = moment - MINUTE;
  };
  /** The next day everything is read, not only what changed. */
  public readonly syncNextDay = () => {
    this.now += DAY;
    return this.sync();
  };

  public async cards(): Promise<Card[]> {
    const open = await this.db
      .collection('calendar_pilot_candidates')
      .where('status', 'in', ['pending', 'conflict', 'unmatched'])
      .get();
    const firstTime = ({ startsAt, allDay }: Card) =>
      (startsAt ??
        (allDay as { readonly startDate: string } | undefined)?.startDate ??
        '') as string;
    return open.docs
      .map((card): Card => card.data())
      .sort((one, other) => firstTime(one).localeCompare(firstTime(other)));
  }

  /** The cards in one line each: what is asked, and about which times. */
  public async asked() {
    return (await this.cards()).map(({ kind, before, startsAt }) => {
      const old = (before as { readonly startsAt?: string } | null)?.startsAt;
      const time = startsAt as string | null;
      return [kind, old, time === old ? null : time]
        .map((part, nth) =>
          nth > 0 && typeof part === 'string' ? line(Date.parse(part)) : part
        )
        .filter(Boolean)
        .join(' ');
    });
  }

  /** What customers cannot book, one line for each time. */
  public async shut(): Promise<string[]> {
    const { schedule } = (
      await this.db.collection('schedules').doc('current').get()
    ).data() as {
      readonly schedule: {
        readonly closures?: readonly Record<string, string>[];
      };
    };
    return (schedule.closures ?? [])
      .map(({ date, startLocalTime, endLocalTime }) =>
        startLocalTime === undefined || startLocalTime === '00:00'
          ? `${date!.slice(5)} all day`
          : `${date!.slice(5)} ${startLocalTime}-${endLocalTime}`
      )
      .sort();
  }

  private decision(card: Card) {
    return {
      candidateId: String(card['candidateId']),
      expectedVersion: Number(card['expectedVersion']),
      idempotencyKey: `decide_${String(card['candidateId'])}`,
      actorId: 'manager_001',
      actorRole: 'manager' as const,
      occurredAt: iso(this.now)
    };
  }

  /** Staff agree with Google; a title it cannot read they put right first. */
  public readonly agree = async (card: Card): Promise<void> => {
    if (card['kind'] !== 'invalid_format') {
      await this.calendar.reviewCandidate({
        ...this.decision(card),
        action: 'accept'
      });
      return;
    }
    // The day after the last one, which is not said of a single day.
    const days = card['allDay'] as
      { readonly startDate: string; readonly endDate?: string } | undefined;
    await this.calendar.correctCandidate({
      ...this.decision(card),
      kind: 'busy',
      busyReason: 'meeting',
      timeRange:
        days === undefined
          ? {
              kind: 'timed',
              startsAt: String(card['startsAt']),
              endsAt: String(card['endsAt'])
            }
          : {
              kind: 'all_day',
              startDate: days.startDate,
              endDate:
                days.endDate ??
                iso(Date.parse(days.startDate) + DAY).slice(0, 10)
            }
    });
  };
  public readonly refuse = async (card: Card): Promise<void> => {
    await this.calendar.reviewCandidate({
      ...this.decision(card),
      action: 'reject'
    });
  };

  /** The only card of this kind, or the first of them. */
  public async press(kind: string, answers = this.agree): Promise<void> {
    const card = (await this.cards()).find((one) => one['kind'] === kind);
    expect(
      card,
      `${kind} in ${JSON.stringify(await this.asked())}`
    ).toBeDefined();
    await answers(card!);
  }

  /**
   * As an earlier version stored a copy that staff never added: with the link
   * of the event it was made from.
   */
  public async linkAsBefore(copy: string, original: string): Promise<void> {
    const mirrors = this.db.collection('calendar_pilot_mirrors');
    const [one, other] = await Promise.all(
      [copy, original].map(
        async (id) =>
          (await mirrors.where('externalEventId', '==', id).get()).docs[0]!
      )
    );
    await one!.ref.set({ ...one!.data(), linkId: other!.get('linkId') });
  }

  /** The event that a card is about. */
  public async eventOf(card: Card): Promise<string> {
    const mirror = await this.db
      .collection('calendar_pilot_mirrors')
      .doc(String(card['mirrorId']))
      .get();
    return String(mirror.get('externalEventId'));
  }

  /**
   * Staff agree with every card until none is left, on this day and the next. A
   * time that another card still keeps closed has to wait for that one. A
   * question that nobody can answer stays, and so does a time nobody asks about.
   */
  public async settle(): Promise<void> {
    await this.decideAll();
    expect({ asked: await this.asked(), closed: await this.shut() }).toEqual({
      asked: [],
      closed: inGoogle()
    });
  }

  private async decideAll(): Promise<void> {
    let isQuiet = false;
    for (let day = 0; day < 6 && !isQuiet; day += 1) {
      isQuiet = day > 0;
      await this.sync();
      await this.syncNextDay();
      for (let decided = true; decided;) {
        decided = false;
        for (const card of await this.cards()) {
          // Its title says nothing, so staff do that one in another way.
          if (card['kind'] === 'unmatched') continue;
          // Nor can anybody agree with this one yet: it asks about a deletion
          // that came with the clinic's marker, and names nothing to release.
          if (
            card['kind'] === 'release_block' &&
            card['localRecordId'] === undefined
          )
            continue;
          try {
            await this.agree(card);
            decided = true;
            isQuiet = false;
          } catch (error) {
            expect(error).toMatchObject({ reason: 'SLOT_TAKEN' });
            // Staff see in Google that this day of a former series is no more.
            if (find(await this.eventOf(card)) === undefined)
              await this.refuse(card);
          }
        }
      }
    }
  }

  /**
   * As `settle`, where some events share a time, which the clinic does not let
   * them. A card may stay then, but there is no difference without a card about
   * it, unless staff chose it. A full read sees 60 days ahead, so what is later
   * is looked at once more when it is near.
   */
  public async settleApartFromCards(chosen: ReadonlySet<string>) {
    for (const today of [this.now, at(0, 50)]) {
      this.now = Math.max(this.now, today);
      await this.decideAll();
      const said = new Set([
        ...chosen,
        ...(await this.cards()).flatMap(timesOf)
      ]);
      const isUnsaid = (time: string) => {
        const day = Date.parse(`2026-${time.slice(0, 5)}`) - TAIPEI;
        return !said.has(time) && day > this.now && day < this.now + 59 * DAY;
      };
      const [closed, wanted] = [await this.shut(), inGoogle()];
      expect({
        today: iso(this.now),
        closedForNobody: closed.filter(
          (time) => isUnsaid(time) && !wanted.includes(time)
        ),
        openForAll: wanted.filter(
          (time) => isUnsaid(time) && !closed.includes(time)
        )
      }).toEqual({
        today: iso(this.now),
        closedForNobody: [],
        openForAll: []
      });
    }
  }
}

/** The times that a card names: what the clinic has, and what Google has. */
export function timesOf(card: Card): string[] {
  const days = card['allDay'] as { readonly startDate: string } | undefined;
  return [
    card,
    card['before'] as Card | null | undefined,
    days && { startsAt: `${days.startDate}T00:00:00+08:00` }
  ].flatMap((time) =>
    typeof time?.['startsAt'] === 'string'
      ? [
          line(
            Date.parse(time['startsAt']),
            typeof time['endsAt'] === 'string'
              ? Date.parse(time['endsAt'])
              : undefined
          )
        ]
      : []
  );
}
