import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { calendarEventIdForRescheduled } from '@beauessence/domain';
import {
  at,
  BOOKING,
  CalendarWorld,
  clock,
  EVENT_ID,
  TYPED_ID
} from '../helpers/calendar-world.js';

/**
 * Staff change an event in Google while the clinic changes the booking, and
 * nobody has read the change in Google yet. Our own write may not undo it
 * before staff were asked, whichever of our programs comes first.
 */
let world: CalendarWorld;
beforeAll(() => {
  world = CalendarWorld.open('calendar-write-version');
});
afterAll(() => world.close());
beforeEach(() => world.reset());

/** Stops `who` before a request until `resume` is called. */
function pause(who: string, isIt: (method: string) => boolean) {
  let resume!: () => void;
  let arrived!: () => void;
  const until = new Promise<void>((resolve) => (resume = resolve));
  const stopped = new Promise<void>((resolve) => (arrived = resolve));
  let done = false;
  world.before = async (by, method) => {
    if (done || by !== who || !isIt(method)) return;
    done = true;
    arrived();
    await until;
  };
  return { stopped, resume };
}
/** Staff do something just before our next change of the event arrives. */
function justBeforeTheWrite(change: () => void): void {
  let done = false;
  world.before = (by, method) => {
    if (!done && by === 'worker' && method === 'PATCH') {
      done = true;
      change();
    }
    return Promise.resolve();
  };
}

const historyShows = () =>
  world.shows(calendarEventIdForRescheduled(BOOKING, clock('12:00')));

describe('staff adopt a time from Google and the event is dragged once more', () => {
  it.each([
    ['before they adopt it, and our write comes first', true, false],
    ['before they adopt it, and the sync comes first', true, true],
    ['after they adopted it', false, false]
  ])('%s', async (_, isBefore, isSyncFirst) => {
    world.drag('16:00');
    await world.sync(5);
    if (isBefore) world.drag('18:00');
    await expect(world.answer('accept', 6)).resolves.toMatchObject({
      candidate: { status: 'accepted' }
    });
    if (!isBefore) world.drag('18:00');
    if (isSyncFirst) await world.sync(7);
    await world.send(8);
    await world.hourFrom(10);

    expect((await world.booking())?.['startsAt']).toBe(clock('16:00'));
    expect(world.shows()).toBe('18:00');
    expect(await world.asked()).toEqual(['update_appointment 18:00']);
    expect(await world.notSent()).toEqual([]);
    // The time the booking left is on the calendar all the same.
    expect(
      world.shows(calendarEventIdForRescheduled(BOOKING, clock('12:00')))
    ).toBe('12:00');
  });

  it.each([
    ['accept', '18:00'],
    ['reject', '16:00']
  ] as const)(
    'and their %s of the second time is what counts',
    async (action, time) => {
      world.drag('16:00');
      await world.sync(5);
      await world.answer('accept', 6);
      world.drag('18:00');
      await world.hourFrom(10);
      await world.answer(action, 75);
      await world.hourFrom(80);

      expect((await world.booking())?.['startsAt']).toBe(clock(time));
      expect(world.shows()).toBe(time);
      expect(await world.asked()).toEqual([]);
      expect(await world.notSent()).toEqual([]);
    }
  );
});

describe('staff move the booking in the workbench', () => {
  it('asks about a drag that nobody had read', async () => {
    world.drag('18:00');
    await world.move('13:00', 5);
    await world.send(5);
    await world.hourFrom(6);
    expect((await world.booking())?.['startsAt']).toBe(clock('13:00'));
    expect(world.shows()).toBe('18:00');
    expect(await world.asked()).toEqual(['update_appointment 18:00']);
  });

  it('asks at the next sync, not when the change of the clinic gives up', async () => {
    world.drag('18:00');
    await world.move('13:00', 5);
    await world.send(5);
    await world.sync(10);
    expect(await world.asked()).toEqual(['update_appointment 18:00']);
  });

  it.each([
    ['', false],
    [' and Google does not find any more', true]
  ])('asks about a deletion that nobody had read%s', async (_, forgets) => {
    world.isForgetful = forgets;
    world.trash();
    await world.move('13:00', 5);
    await world.send(5);
    await world.hourFrom(6);
    expect(world.shows()).toBeUndefined();
    expect(await world.asked()).toEqual([
      expect.stringContaining('cancel_appointment')
    ]);
  });

  it('asks about a drag made between our last look and our write', async () => {
    await world.move('13:00', 5);
    justBeforeTheWrite(() => world.drag('18:00'));
    await world.send(5);
    await world.hourFrom(6);
    expect(world.shows()).toBe('18:00');
    expect(await world.asked()).toEqual(['update_appointment 18:00']);
  });

  it('lists the booking when no sync ever reads the drag', async () => {
    world.drag('18:00');
    await world.move('13:00', 5);
    for (let attempt = 0; attempt < 12; attempt += 1)
      await world.send(10 + attempt * 60);
    expect(world.shows()).toBe('18:00');
    expect(await world.notSent()).toEqual([BOOKING]);
  });
});

describe('a change of the clinic that waits for staff', () => {
  /** Dragged to 18:00, moved to 13:00 by the clinic, and staff are asked. */
  async function asked(): Promise<void> {
    world.drag('18:00');
    await world.move('13:00', 5);
    await world.sync(6);
    await world.send(7);
    expect(world.shows()).toBe('18:00');
    expect(await world.asked()).toEqual(['update_appointment 18:00']);
  }
  const unfinished = async () =>
    (await world.jobs()).filter(
      (job) => (job as { status?: unknown }).status !== 'completed'
    );

  it('is no failure, however long staff take', async () => {
    await asked();
    for (let hour = 1; hour <= 72; hour += 1) await world.send(hour * 60);
    expect(await unfinished()).toMatchObject([
      { status: 'pending', attempts: 0, needsOperator: false }
    ]);
    expect(await world.alerted(72 * 60)).toBe(0);
    expect(await world.notSent()).toEqual([]);
    expect(world.shows()).toBe('18:00');
    // Dragged once more after all that: it does not count as three days old.
    world.drag('19:00');
    world.put(EVENT_ID, { updated: at(72 * 60 + 1) });
    await world.send(73 * 60);
    expect(await unfinished()).toMatchObject([{ status: 'pending' }]);
  });

  it('is on one list and in the alert once while no sync reads the drag', async () => {
    world.drag('18:00');
    await world.move('13:00', 5);
    await world.send(5);
    expect(await world.alerted(5)).toBe(0);
    for (const minutes of [16, 60, 600, 1_200]) {
      await world.send(minutes);
      expect(await world.alerted(minutes)).toBe(1);
      expect(await world.notSent()).toEqual([BOOKING]);
      expect(await unfinished()).toMatchObject([
        { status: 'pending', attempts: 0, needsOperator: true }
      ]);
    }
    await world.sync(1_201);
    await world.send(1_240);
    expect(await world.alerted(1_240)).toBe(0);
    expect(await world.notSent()).toEqual([]);
  });

  it.each([
    ['accept the time in Google', () => world.answer('accept', 8), '18:00'],
    ['keep the time of the clinic', () => world.answer('reject', 8), '13:00'],
    [
      'put the event back',
      () => {
        world.drag('12:00');
        return Promise.resolve();
      },
      '13:00'
    ]
  ])('ends when staff %s', async (_, decide, time) => {
    await asked();
    await decide();
    await world.hourFrom(10);
    expect((await world.booking())?.['startsAt']).toBe(clock(time));
    expect(world.shows()).toBe(time);
    expect(await world.asked()).toEqual([]);
    expect(await unfinished()).toEqual([]);
  });

  it('is made as the booking is by then when the clinic moves it again', async () => {
    await asked();
    await world.move('14:00', 8);
    await world.hourFrom(10);
    expect(world.shows()).toBe('14:00');
    expect(await world.asked()).toEqual([]);
    expect(await unfinished()).toEqual([]);
  });

  it('is made as the booking is by then when it is cancelled', async () => {
    await asked();
    await world.cancel(8);
    await world.hourFrom(10);
    expect(world.shows()).toBe('13:00');
    expect(world.google.get(EVENT_ID)?.summary).toMatch(/^取消｜/u);
    expect(await world.asked()).toEqual([]);
    expect(await unfinished()).toEqual([]);
  });

  it('puts nothing back when the patient is archived', async () => {
    await asked();
    await world.archive(true, 8);
    await world.hourFrom(10);
    expect(world.shows()).toBeUndefined();
    expect(historyShows()).toBeUndefined();
    expect(await unfinished()).toEqual([]);
  });

  it('waits as well for a typed event that the booking took over', async () => {
    await world.takeOver();
    world.drag('18:00', TYPED_ID);
    await world.move('13:00', 5);
    await world.send(5);
    expect(world.shows(TYPED_ID)).toBe('18:00');
    await world.hourFrom(6);
    expect(await world.asked()).toEqual(['update_appointment 18:00']);
    await world.answer('reject', 70);
    await world.hourFrom(75);
    expect(world.shows(TYPED_ID)).toBe('13:00');
    expect(world.shows()).toBeUndefined();
    expect(await unfinished()).toEqual([]);
  });

  it('waits when the typed event is dragged between our two looks at it', async () => {
    await world.takeOver();
    await world.move('13:00', 5);
    let looks = 0;
    world.before = (who, method, id) => {
      if (who === 'worker' && method === 'GET' && id === TYPED_ID)
        if ((looks += 1) === 2) world.drag('18:00', TYPED_ID);
      return Promise.resolve();
    };
    await world.send(5);
    await world.hourFrom(6);
    expect(world.shows(TYPED_ID)).toBe('18:00');
    expect(await world.asked()).toEqual(['update_appointment 18:00']);
  });

  it('is asked about when a full read leaves its day out', async () => {
    const booking = world.db.collection('appointments').doc(BOOKING);
    await booking.update({ startsAt: '2030-06-05T04:00:00.000Z' });
    await world.queue('outbox_far', 2);
    await world.send(2);
    await world.sync(3);
    world.put(EVENT_ID, {
      start: { dateTime: '2030-06-05T10:00:00.000Z' },
      end: { dateTime: '2030-06-05T10:30:00.000Z' }
    });
    await booking.update({ startsAt: '2030-06-05T05:00:00.000Z' });
    await world.queue('outbox_far_again', 5);
    await world.send(5);
    await world.fullSync(10);
    expect(await world.asked()).toEqual(['update_appointment 18:00']);
  });

  it('is made when staff drag the event back meanwhile', async () => {
    world.drag('18:00');
    await world.move('13:00', 5);
    await world.sync(6);
    await world.send(7);
    expect(world.shows()).toBe('18:00');
    world.drag('12:00');
    await world.hourFrom(10);
    expect(world.shows()).toBe('13:00');
    expect(await world.asked()).toEqual([]);
    expect(await world.notSent()).toEqual([]);
  });

  it('is off the list once staff answered, however long it waited', async () => {
    world.drag('18:00');
    await world.move('13:00', 5);
    for (let attempt = 0; attempt < 14; attempt += 1)
      await world.send(10 + attempt * 60);
    expect(await world.notSent()).toEqual([BOOKING]);
    await world.sync(1_000);
    await world.answer('reject', 1_001);
    await world.hourFrom(1_005);
    await world.hourFrom(1_100);
    expect(world.shows()).toBe('13:00');
    expect(historyShows()).toBe('12:00');
    expect(await world.asked()).toEqual([]);
    expect(await world.notSent()).toEqual([]);
  });

  it('is made when the calendar is not read any more', async () => {
    world.drag('18:00');
    await world.move('13:00', 5);
    await world.sync(6);
    await world.send(7);
    expect(world.shows()).toBe('18:00');
    await world.db
      .collection('calendar_pilot_configuration')
      .doc('active')
      .update({ inboundEnabled: false });
    await world.send(120);
    expect(world.shows()).toBe('13:00');
    expect(await world.notSent()).toEqual([]);
  });
});

describe('every change of an event that is there', () => {
  it('names the version it is about', async () => {
    await world.move('13:00', 5);
    await world.send(5);
    await world.move('12:00', 6);
    await world.send(6);
    await world.move('14:00', 7);
    await world.send(7);
    await world.cancel(8);
    await world.send(8);
    await world.erase(9);
    await world.send(9);
    expect(world.shows()).toBeUndefined();
    expect(world.unguarded).toEqual([]);
  });

  it('gets through when the event was made to repeat', async () => {
    world.put(EVENT_ID, { recurrence: ['RRULE:FREQ=WEEKLY;COUNT=2'] });
    await world.move('13:00', 5);
    await world.hourFrom(6);
    expect(world.shows()).toBe('13:00');
    expect(world.google.get(EVENT_ID)?.['recurrence']).toBeNull();
    expect(await world.notSent()).toEqual([]);
    expect(world.unguarded).toEqual([]);
  });
});

describe('a drag that is never read', () => {
  it.each([
    ['an operator sends it again', () => world.sendAgain(3_102), '13:00'],
    ['staff change the booking', () => world.move('13:30', 3_102), '13:30']
  ])('does not keep the change waiting for good: %s', async (_, go, shown) => {
    world.drag('18:00');
    await world.move('13:00', 5);
    for (let hour = 0; hour < 50; hour += 1) await world.send(10 + hour * 60);
    expect(world.shows()).toBe('18:00');
    expect((await world.jobs()).map(({ status }) => status).sort()).toEqual([
      'completed',
      'dead_letter'
    ]);
    expect(await world.notSent()).toEqual([BOOKING]);
    // Staff put the event back, and still no sync reads anything.
    world.drag('12:00');
    await world.send(3_101);
    expect(await world.notSent()).toEqual([BOOKING]);
    await go();
    await world.send(3_103);
    await world.hourFrom(3_105);
    expect(world.shows()).toBe(shown);
    expect(await world.asked()).toEqual([]);
    expect(await world.notSent()).toEqual([]);
  });
});

describe('a change of the clinic that was given up', () => {
  it.each([
    ['accept', '18:00'],
    ['reject', '13:00']
  ] as const)(
    'goes on once staff answer the card with %s, without being sent again',
    async (action, shown) => {
      world.drag('18:00');
      await world.move('13:00', 5);
      for (let hour = 0; hour < 50; hour += 1) await world.send(10 + hour * 60);
      expect((await world.jobs()).map(({ status }) => status)).toContain(
        'dead_letter'
      );
      expect(await world.notSent()).toEqual([BOOKING]);
      await world.sync(3_100);
      expect(await world.asked()).toEqual(['update_appointment 18:00']);
      await world.answer(action, 3_101);
      await world.hourFrom(3_105);
      expect(world.shows()).toBe(shown);
      expect((await world.booking())?.['startsAt']).toBe(clock(shown));
      expect(historyShows()).toBe('12:00');
      expect(await world.asked()).toEqual([]);
      expect(await world.notSent()).toEqual([]);
      expect(await world.alerted(3_200)).toBe(0);
    }
  );
});

describe('staff keep the time of the clinic', () => {
  it('asks about a drag made between our last look and our write', async () => {
    world.drag('13:00');
    await world.sync(5);
    await world.answer('reject', 6);
    justBeforeTheWrite(() => world.drag('14:00'));
    await world.send(7);
    await world.hourFrom(10);
    expect(world.shows()).toBe('14:00');
    expect(await world.asked()).toEqual(['update_appointment 14:00']);
  });
});

describe('two of our workers at once', () => {
  describe.each([
    ['is about to write', (method: string) => method === 'PATCH'],
    ['has read the booking', () => true]
  ])('and the slower one %s', (_, isIt) => {
    it.each([
      ['moved', () => world.move('13:30', 6), '13:30'],
      ['deleted for good', () => world.erase(6), undefined]
    ])('shows what a booking became that was %s', async (_, change, shown) => {
      await world.move('12:30', 5);
      const slower = pause('worker_a', isIt);
      const sending = world.send(5, 'worker_a');
      await slower.stopped;
      await change();
      await world.send(6, 'worker_b');
      expect(world.shows()).toBe(shown);
      slower.resume();
      await sending;
      expect(world.shows()).toBe(shown);
      expect(world.unguarded).toEqual([]);
      await world.hourFrom(10);
      expect(world.shows()).toBe(shown);
      expect(await world.asked()).toEqual([]);
      expect(await world.notSent()).toEqual([]);
    });
  });

  it.each([
    ['is about to write', (method: string) => method === 'PATCH'],
    ['has read the booking', () => true]
  ])('the later state stays when the slower one %s', async (_, isIt) => {
    await world.move('12:30', 5);
    const slower = pause('worker_a', isIt);
    const sending = world.send(5, 'worker_a');
    await slower.stopped;
    await world.cancel(6);
    await world.send(6, 'worker_b');
    expect(world.google.get(EVENT_ID)?.transparency).toBe('transparent');
    slower.resume();
    await sending;
    expect(world.unguarded).toEqual([]);
    await world.hourFrom(10);
    expect(world.google.get(EVENT_ID)?.transparency).toBe('transparent');
    expect(world.google.get(EVENT_ID)?.summary).toMatch(/^取消｜/u);
    expect(await world.asked()).toEqual([]);
    expect(await world.notSent()).toEqual([]);
  });
});

describe('a booking that is deleted while its event is made', () => {
  it('leaves no event', async () => {
    // Never made, and so never read.
    world.google.clear();
    await world.db.recursiveDelete(
      world.db.collection('calendar_pilot_mirrors')
    );
    await world.queue('outbox_slow', 5);
    const slower = pause('worker_a', (method) => method === 'POST');
    const sending = world.send(5, 'worker_a');
    await slower.stopped;
    await world.erase(6);
    await world.send(6, 'worker_b');
    slower.resume();
    await sending;
    expect(world.shows()).toBeUndefined();
    await world.hourFrom(10);
    expect(world.shows()).toBeUndefined();
    expect(await world.notSent()).toEqual([]);
  });
});

describe('nothing waits that has nothing to wait for', () => {
  const sentAtOnce = async () =>
    (await world.jobs()).every(({ status }) => status === 'completed');

  // Only the start of the event and whether it is there say that staff moved it.
  it.each([
    ['colour', { colorId: '3' }],
    ['notes', { description: '合成備註' }],
    ['title', { summary: '合成標題' }],
    ['place', { location: '合成地點' }],
    ['busy or free', { transparency: 'transparent' }],
    ['length', { end: { dateTime: clock('13:30') } }]
  ])('sends at once when staff only changed the %s', async (_, change) => {
    world.put(EVENT_ID, change);
    await world.move('13:00', 5);
    await world.send(5);
    expect(world.shows()).toBe('13:00');
    expect(await sentAtOnce()).toBe(true);
    await world.hourFrom(10);
    expect(await world.asked()).toEqual([]);
  });

  it('sends two changes in a row before any sync read the first', async () => {
    await world.move('13:00', 5);
    await world.send(5);
    await world.move('14:00', 6);
    await world.send(6);
    expect(world.shows()).toBe('14:00');
    await world.cancel(7);
    await world.send(7);
    expect(world.google.get(EVENT_ID)?.summary).toMatch(/^取消｜/u);
    expect(await sentAtOnce()).toBe(true);
    await world.hourFrom(10);
    expect(await world.asked()).toEqual([]);
  });

  it('writes the cancellation over a drag nobody had read', async () => {
    world.drag('18:00');
    await world.cancel(5);
    await world.send(5);
    expect(world.shows()).toBe('12:00');
    expect(world.google.get(EVENT_ID)?.summary).toMatch(/^取消｜/u);
    expect(await sentAtOnce()).toBe(true);
  });

  it('writes over a drag while the calendar is not read at all', async () => {
    await world.db
      .collection('calendar_pilot_configuration')
      .doc('active')
      .update({ inboundEnabled: false });
    world.drag('18:00');
    await world.move('13:00', 5);
    await world.send(5);
    expect(world.shows()).toBe('13:00');
    expect(await sentAtOnce()).toBe(true);
  });

  it('writes a change the clinic made after staff were asked', async () => {
    world.drag('18:00');
    await world.sync(5);
    expect(await world.asked()).toEqual(['update_appointment 18:00']);
    await world.move('13:00', 6);
    await world.send(6);
    expect(world.shows()).toBe('13:00');
    await world.hourFrom(10);
    expect(await world.asked()).toEqual([]);
  });

  it('puts the event back when the patient is in use again at once', async () => {
    await world.archive(true, 5);
    await world.send(5);
    expect(world.shows()).toBeUndefined();
    await world.archive(false, 6);
    await world.sync(7);
    await world.send(8);
    expect(world.shows()).toBe('12:00');
    await world.hourFrom(10);
    expect(await world.asked()).toEqual([]);
    expect(await sentAtOnce()).toBe(true);
  });

  it('stops at the first job while the whole calendar is out of reach', async () => {
    await world.move('13:00', 5);
    await world.move('14:00', 6);
    world.isUnshared = true;
    expect(await world.send(7)).toMatchObject({ claimed: 1, retried: 1 });
    world.isUnshared = false;
    await world.hourFrom(10);
    expect(world.shows()).toBe('14:00');
    expect(await world.asked()).toEqual([]);
    expect(await world.notSent()).toEqual([]);
  });

  it('removes the event of a booking that is deleted, dragged or not', async () => {
    world.drag('18:00');
    await world.erase(5);
    await world.send(5);
    expect(world.shows()).toBeUndefined();
    expect(await sentAtOnce()).toBe(true);
  });
});
