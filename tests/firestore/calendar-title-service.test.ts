import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { FirestoreBookingRepository } from '../../apps/api/src/firestore/booking.repository.js';
import {
  correctArrivalIdempotency,
  correctNoShowIdempotency,
  transitionAppointmentIdempotency
} from '../../apps/api/src/idempotency/appointment-idempotency.js';
import {
  at,
  BOOKING,
  CalendarWorld,
  clock,
  EVENT_ID,
  TYPED_ID
} from '../helpers/calendar-world.js';

/**
 * A title says 止鼾 for every operation. That is a word for the calendar only:
 * whatever comes back from Google, and whatever staff correct, the booking
 * keeps the items it was made with.
 */
const TITLE = '止鼾初診/合成患者丙0900000801 0404';
/** As an operation was written before it had a word. */
const OLD_TITLE = '初診/合成患者丙0900000801 0404';
/** Minutes from the start until the visit is to begin. */
const VISIT = (Date.parse(clock('12:00')) - Date.parse(at(0))) / 60_000;

let world: CalendarWorld;
beforeAll(() => {
  world = CalendarWorld.open('calendar-title-service');
});
afterAll(() => world.close());

const several = {
  itemId: 'procedure_septum',
  itemIds: ['procedure_septum', 'service_snoring', 'procedure_soft_palate']
};
const title = (id = EVENT_ID) => world.google.get(id)?.summary;
const appointment = () => world.db.collection('appointments').doc(BOOKING);

describe.each([
  ['one operation', { itemId: 'procedure_septum' }],
  ['several items', several]
])('a booking of %s', (_, items) => {
  beforeEach(async () => {
    await world.reset();
    await appointment().update(items);
    world.put(EVENT_ID, { summary: OLD_TITLE });
  });
  const expectSameItems = async () => {
    const { itemId, itemIds } = (await world.booking())!;
    expect({ itemId, ...(itemIds === undefined ? {} : { itemIds }) }).toEqual(
      items
    );
  };

  it('is written as 止鼾 at its next change, not before, and nobody is asked', async () => {
    const jobs = (await world.jobs()).length;
    await world.hourFrom(5);
    await world.fullSync(70);
    expect(title()).toBe(OLD_TITLE);
    expect((await world.jobs()).length).toBe(jobs);
    expect(await world.asked()).toEqual([]);

    await world.move('13:00', 75);
    await world.hourFrom(80);
    expect(title()).toBe(TITLE);
    expect(await world.asked()).toEqual([]);
    await expectSameItems();
  });

  it('keeps its items when staff write another word in Google', async () => {
    world.put(EVENT_ID, { summary: OLD_TITLE.replace('初診', '醫美初診') });
    await world.hourFrom(5);
    expect(await world.asked()).toEqual([]);
    await expectSameItems();
  });

  it('keeps its items when staff take the time in Google', async () => {
    world.drag('15:00');
    await world.sync(5);
    await world.answer('accept', 6);
    await world.hourFrom(7);
    expect((await world.booking())?.['startsAt']).toBe(clock('15:00'));
    expect(title()).toBe(TITLE);
    await expectSameItems();
  });

  it.each([
    ['moved', () => world.drag('15:00')],
    ['deleted', () => world.trash()]
  ])(
    'keeps its items when staff keep it after it was %s',
    async (_, change) => {
      change();
      await world.sync(5);
      await world.answer('reject', 6);
      await world.hourFrom(7);
      expect(world.shows()).toBe('12:00');
      expect(title()).toBe(TITLE);
      await expectSameItems();
    }
  );

  it('keeps its items with a typed event, and when it gives that up', async () => {
    await world.takeOver();
    world.put(TYPED_ID, { summary: TITLE });
    await world.move('13:00', 5);
    await world.hourFrom(6);
    expect(world.shows(TYPED_ID)).toBe('13:00');
    expect(title(TYPED_ID)).toBe(TITLE);
    await expectSameItems();

    // An event of a whole day cannot be the booking's any more.
    world.put(TYPED_ID, {
      start: { date: '2030-01-02' },
      end: { date: '2030-01-03' }
    });
    await world.sync(70);
    await world.answer('reject', 71);
    await world.hourFrom(72);
    expect(world.shows()).toBe('13:00');
    expect(title()).toBe(TITLE);
    await expectSameItems();
  });

  it.each(['no_show', 'arrive'] as const)(
    'keeps its items when staff correct %s',
    async (transition) => {
      const bookings = new FirestoreBookingRepository(world.db);
      const actor = { actorId: 'actor_manager_001', appointmentId: BOOKING };
      const change = (reasonCode: string, minutes: number) => ({
        appointmentId: BOOKING,
        requestedAt: at(minutes),
        audit: {
          actorId: actor.actorId,
          actorRole: 'manager',
          correlationId: `corr_${reasonCode}`,
          source: 'api' as const,
          reasonCode,
          policyVersion: null
        }
      });
      await bookings.transition({
        ...change('test_operator_action', VISIT + 5),
        transition,
        idempotency: transitionAppointmentIdempotency({
          ...actor,
          key: 'title_transition_0001',
          transition
        })
      });
      if (transition === 'no_show')
        await bookings.correctNoShow({
          ...change('no_show_staff_error', VISIT + 10),
          restoreTo: 'arrived',
          idempotency: correctNoShowIdempotency({
            ...actor,
            key: 'title_correct_0001',
            restoreTo: 'arrived',
            reasonCode: 'no_show_staff_error'
          })
        });
      else
        await bookings.correctArrival({
          ...change('arrival_wrong_patient', VISIT + 10),
          idempotency: correctArrivalIdempotency({
            ...actor,
            key: 'title_correct_0001',
            reasonCode: 'arrival_wrong_patient'
          })
        });
      await world.send(VISIT + 15);
      expect(title()).toBe(
        transition === 'no_show' ? `✅到診｜${TITLE}` : TITLE
      );
      await expectSameItems();
    }
  );
});
