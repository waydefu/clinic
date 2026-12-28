import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { CalendarPilotApplicationService } from '../../apps/api/src/calendar/calendar-pilot.application-service.js';
import { ClinicCalendarReviewApplicationService } from '../../apps/api/src/calendar/clinic-calendar-review.application-service.js';
import { FirestoreBookingRepository } from '../../apps/api/src/firestore/booking.repository.js';
import { FirestoreCalendarPilotRepository } from '../../apps/api/src/firestore/calendar-pilot.repository.js';
import { FirestoreClinicCalendarCandidateStore } from '../../apps/api/src/firestore/clinic-calendar-review.repository.js';
import {
  at,
  BOOKING,
  CalendarWorld,
  clock,
  EVENT_ID
} from '../helpers/calendar-world.js';

/**
 * A card about a booking is still on the page after the booking was deleted or
 * has ended. Whatever staff press, the answer may not say that the booking was
 * kept, and the card is done with.
 */
/** Minutes from the start until the visit is to begin. */
const VISIT = (Date.parse(clock('12:00')) - Date.parse(at(0))) / 60_000;
let now: string;
let world: CalendarWorld;
beforeAll(() => {
  world = CalendarWorld.open('calendar-review-gone-booking');
});
afterAll(() => world.close());
beforeEach(() => {
  now = at(180);
  return world.reset();
});

/** As the page sends it: through both review services. */
const reviews = () =>
  new CalendarPilotApplicationService(
    new FirestoreCalendarPilotRepository(world.db),
    { nowUtc: () => now },
    new ClinicCalendarReviewApplicationService(
      new FirestoreClinicCalendarCandidateStore(
        world.db,
        new FirestoreBookingRepository(world.db)
      ),
      () => now,
      () => undefined
    )
  );
async function press(action: 'accept' | 'reject', again = false) {
  const [card] = again ? [pressed] : await world.openCards();
  pressed = card!;
  return reviews().reviewCandidate(
    String(pressed['candidateId']),
    action,
    {
      idempotencyKey: `gone_${action}_request_0001`,
      expectedVersion: Number(pressed['expectedVersion'])
    },
    { actorId: 'manager_001', actorRole: 'manager' }
  );
}
let pressed: Record<string, unknown>;
/** What a refusal queues to put the event back, on either way. */
const restores = async () =>
  (await world.db.collection('calendar_pilot_outbox').get()).size +
  (await world.jobs()).filter(({ id }) =>
    id.startsWith('outbox_calendar_review_')
  ).length;

const changes = [
  ['deleted the event', () => world.trash()],
  ['moved the event', () => world.drag('16:00')]
] as const;

describe.each(changes)('staff in Google %s', (_, change) => {
  it.each(['accept', 'reject'] as const)(
    'and the booking was deleted for good: %s closes the card and queues nothing',
    async (action) => {
      change();
      await world.sync(5);
      expect(await world.openCards()).toHaveLength(1);
      await world.erase(6);

      const first = await press(action);
      expect(first.candidate.status).toBe('superseded');
      expect(await press(action, true)).toEqual(first);
      await world.hourFrom(10);
      expect(await world.booking()).toBeUndefined();
      expect(world.shows()).toBeUndefined();
      expect(await world.openCards()).toEqual([]);
      expect(await restores()).toBe(0);
    }
  );

  describe.each([
    ['cancelled', () => world.cancel(6), 10, /^取消｜/u],
    [
      'no_show',
      async () => {
        await world.db
          .collection('calendar_pilot_configuration')
          .doc('active')
          .update({ expiresAt: '2030-02-01T00:00:00Z' });
        await world.noShow(VISIT + 5);
      },
      VISIT + 10,
      /^爽約｜/u
    ]
  ] as const)('and the booking became %s', (status, end, later, title) => {
    it.each(['accept', 'reject'] as const)(
      '%s closes the card and keeps nothing',
      async (action) => {
        change();
        await world.sync(5);
        await end();
        now = at(later);

        expect((await press(action)).candidate.status).toBe('superseded');
        await world.hourFrom(later);
        expect((await world.booking())?.['status']).toBe(status);
        expect(world.google.get(EVENT_ID)).toMatchObject({
          summary: expect.stringMatching(title) as string,
          transparency: 'transparent'
        });
        expect(world.shows()).toBe('12:00');
        expect(await world.openCards()).toEqual([]);
        expect(await restores()).toBe(0);
      }
    );
  });

  it('and the booking is as it was: keeping it is what happens', async () => {
    change();
    await world.sync(5);
    expect((await press('reject')).candidate.status).toBe('rejected');
    await world.hourFrom(185);
    expect(await world.booking()).toMatchObject({
      status: 'confirmed',
      startsAt: clock('12:00')
    });
    expect(world.shows()).toBe('12:00');
    expect(await world.openCards()).toEqual([]);
    expect(await world.notSent()).not.toContain(BOOKING);
  });
});

describe('a card that became a conflict, because the time cannot be booked', () => {
  it.each([
    ['cancelled', () => world.cancel(7)],
    ['deleted for good', () => world.erase(7)]
  ])('is closed when the booking was %s', async (_, end) => {
    world.drag('16:05');
    await world.sync(5);
    expect((await press('accept')).candidate.status).toBe('conflict');
    await end();
    const [card] = await world.openCards();
    const answer = await reviews().resolveCandidate(
      String(card!['candidateId']),
      {
        idempotencyKey: 'gone_resolve_request_0001',
        expectedVersion: Number(card!['expectedVersion']),
        resolution: 'system'
      },
      { actorId: 'manager_001', actorRole: 'manager' }
    );
    expect(answer.candidate.status).toBe('superseded');
    expect(await world.openCards()).toEqual([]);
    expect(await restores()).toBe(0);
  });
});
