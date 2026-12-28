import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { calendarEventIdForAppointment } from '@beauessence/domain';
import {
  BOOKING,
  CalendarWorld,
  EVENT_ID,
  TYPED_ID
} from '../helpers/calendar-world.js';

/** What an event of ours looks like after we wrote it, and after it had to go. */
let world: CalendarWorld;
beforeAll(() => {
  world = CalendarWorld.open('calendar-event-upkeep');
});
afterAll(() => world.close());
beforeEach(() => world.reset());

describe('an event we write', () => {
  it('has no guests and is not public, whatever was set in Google', async () => {
    world.put(EVENT_ID, {
      attendees: [{ email: 'guest@example.invalid' }],
      visibility: 'public'
    });
    await world.move('13:00', 5);
    await world.send(5);
    await world.hourFrom(6);
    expect(world.shows()).toBe('13:00');
    const event = world.google.get(EVENT_ID);
    expect(event?.['attendees']).toEqual([]);
    expect(event?.['visibility']).toBe('default');
  });
});

describe('an event that staff typed and a booking took over', () => {
  it('has no guests, files or call, and is not public', async () => {
    await world.takeOver();
    world.put(TYPED_ID, {
      attendees: [{ email: 'guest@example.invalid' }],
      visibility: 'public',
      attachments: [{ fileUrl: 'https://example.invalid/file' }],
      conferenceData: { conferenceId: 'synthetic' }
    });
    await world.move('13:00', 5);
    await world.hourFrom(6);
    expect(world.shows(TYPED_ID)).toBe('13:00');
    expect(world.google.get(TYPED_ID)).toMatchObject({
      attendees: [],
      visibility: 'default',
      attachments: [],
      conferenceData: null
    });
  });
});

/** Every removal somebody made necessary, as the clinic keeps it. */
const removedAgain = async () =>
  (
    await world.db
      .collection('calendar_pilot_audit_events')
      .where('action', '==', 'calendar_projection_removed_again')
      .get()
  ).docs.map((entry): unknown => entry.get('reason'));

describe('the event of a booking that was deleted for good', () => {
  const erased = async () => {
    await world.erase(5);
    await world.send(5);
    await world.sync(10);
    expect(world.shows()).toBeUndefined();
  };

  it('goes again whenever somebody puts it back', async () => {
    await erased();
    for (const times of [1, 2]) {
      world.put(EVENT_ID, { status: 'confirmed' });
      await world.hourFrom(times * 100);
      expect(world.shows()).toBeUndefined();
      expect(await world.asked()).toEqual([]);
      expect(await removedAgain()).toEqual(
        Array.from({ length: times }, () => 'deleted')
      );
    }
    expect(await world.notSent()).toEqual([]);
  });

  it.each([
    ['at another time', () => world.drag('15:00'), '15:00'],
    ['as free', () => world.put(EVENT_ID, { transparency: 'transparent' })],
    ['as cancelled', () => world.put(EVENT_ID, { summary: '取消｜合成標題' })]
  ])(
    'is asked about, not removed, when put back %s',
    async (...[, change, shown = '12:00']) => {
      await erased();
      world.put(EVENT_ID, { status: 'confirmed' });
      change();
      await world.hourFrom(15);
      expect(world.shows()).toBe(shown);
      expect(await world.asked()).toEqual([`unmatched ${shown}`]);
      expect(await removedAgain()).toEqual([]);
    }
  );

  it('asks nothing while the removal itself is on its way', async () => {
    await world.erase(5);
    world.put(EVENT_ID, { colorId: '1' });
    await world.sync(6);
    expect(await world.asked()).toEqual([]);
    expect(await removedAgain()).toEqual([]);
    await world.hourFrom(7);
    expect(world.shows()).toBeUndefined();
  });

  it('leaves a copy of it alone', async () => {
    const written = world.google.get(EVENT_ID);
    await erased();
    world.put('copiedevent001', { ...written, status: 'confirmed' });
    await world.hourFrom(15);
    expect(world.shows('copiedevent001')).toBe('12:00');
    expect(await removedAgain()).toEqual([]);
  });
});

describe('the event of an archived patient', () => {
  const archived = async () => {
    await world.archive(true, 5);
    await world.send(5);
    await world.sync(10);
    expect(world.shows()).toBeUndefined();
    world.put(EVENT_ID, { status: 'confirmed' });
  };

  it('goes again when somebody puts it back', async () => {
    await archived();
    await world.hourFrom(15);
    expect(world.shows()).toBeUndefined();
    expect(await world.asked()).toEqual([]);
    expect(await removedAgain()).toEqual(['archived']);
  });

  it('is asked about, not removed, when put back as free', async () => {
    await archived();
    world.put(EVENT_ID, { transparency: 'transparent' });
    await world.hourFrom(15);
    expect(world.shows()).toBe('12:00');
    expect(await world.asked()).toEqual(['unmatched 12:00']);
    await world.settle(80);
    await world.hourFrom(85);
    expect(await world.asked()).toEqual([]);
    expect(world.shows()).toBe('12:00');
  });

  it('is not asked about as deleted while the clinic puts it back', async () => {
    await world.archive(true, 5);
    await world.send(5);
    await world.archive(false, 6);
    await world.sync(7);
    expect(await world.asked()).toEqual([]);
    await world.hourFrom(8);
    expect(world.shows()).toBe('12:00');
    expect(await world.asked()).toEqual([]);
  });

  it.each([
    ['before the sync read it', false],
    ['after the sync read it', true]
  ])('stays when the patient is in use again %s', async (_, isRead) => {
    await archived();
    if (isRead) await world.sync(15);
    await world.archive(false, 16);
    await world.hourFrom(20);
    await world.fullSync(100);
    await world.hourFrom(105);
    expect(world.shows()).toBe('12:00');
    expect(await world.asked()).toEqual([]);
    expect(await world.notSent()).toEqual([]);
  });
});

describe('the event that staff typed, once its booking is gone', () => {
  const ways = [
    ['deleted for good', () => world.erase(5), 'deleted'],
    ['archived', () => world.archive(true, 5), 'archived']
  ] as const;

  it.each(ways)('goes again: %s', async (_, end, reason) => {
    await world.takeOver();
    await world.move('13:00', 3);
    await world.hourFrom(3);
    await end();
    await world.hourFrom(70);
    expect(world.shows(TYPED_ID)).toBeUndefined();
    for (const times of [1, 2]) {
      world.put(TYPED_ID, { status: 'confirmed' });
      await world.hourFrom(times * 200);
      expect(world.shows(TYPED_ID)).toBeUndefined();
      expect(await world.asked()).toEqual([]);
      expect(await removedAgain()).toEqual(
        Array.from({ length: times }, () => reason)
      );
    }
    expect(world.shows()).toBeUndefined();
    expect(await world.notSent()).toEqual([]);
  });

  it.each(ways)('stays when it was moved: %s', async (_, end) => {
    await world.takeOver();
    await world.move('13:00', 3);
    await world.hourFrom(3);
    await end();
    await world.hourFrom(70);
    world.put(TYPED_ID, { status: 'confirmed' });
    world.drag('15:00', TYPED_ID);
    await world.hourFrom(200);
    expect(world.shows(TYPED_ID)).toBe('15:00');
    expect(await removedAgain()).toEqual([]);
    expect(await world.asked()).toEqual(['unmatched 15:00']);
  });
});

describe('an event of ours whose booking the clinic never knew', () => {
  // After a restore these are the bookings made since the backup.
  const id = calendarEventIdForAppointment('appointment_since_backup');
  const unknown = () =>
    world.put(id, {
      ...world.google.get(EVENT_ID),
      extendedProperties: {
        private: {
          beauessenceLinkId: 'appointment_since_backup',
          beauessenceSource: 'clinic_db',
          beauessenceAppointmentStatus: 'confirmed'
        }
      }
    });

  it('stays, and staff are asked', async () => {
    unknown();
    await world.hourFrom(5);
    expect(world.shows(id)).toBe('12:00');
    expect(await world.asked()).toEqual(['unmatched 12:00']);
  });

  it('stays as well when the clinic wrote it once but never deleted the booking', async () => {
    await world.db.collection('appointments').doc(BOOKING).delete();
    world.put(EVENT_ID, { colorId: '1' });
    await world.hourFrom(5);
    expect(world.shows()).toBe('12:00');
    expect(await world.asked()).toEqual(['unmatched 12:00']);
    expect(await removedAgain()).toEqual([]);
  });

  it('is not asked about again when staff settled it and then deleted it', async () => {
    unknown();
    await world.sync(5);
    await world.settle(6);
    expect(await world.asked()).toEqual([]);
    world.trash(id);
    await world.sync(10);
    expect(await world.asked()).toEqual([]);
    await world.fullSync(24 * 60);
    await world.hourFrom(24 * 60 + 5);
    expect(world.shows(id)).toBeUndefined();
    expect(await world.asked()).toEqual([]);
  });
});
