import { describe, expect, it } from 'vitest';

import { calendarBlockTakesSlot } from './calendar-slot-occupancy.js';

const at = (clock: string) => `2030-01-02T${clock}:00.000Z`;
const slot = {
  startsAt: at('05:00'),
  endsAt: at('05:30'),
  bookingKind: 'initial'
} as const;
const booking = (
  from: string,
  to: string,
  bookingKind: 'initial' | 'follow_up' | null = 'initial'
) => ({
  kind: 'appointment',
  bookingKind,
  startsAt: at(from),
  endsAt: at(to)
});

describe('calendarBlockTakesSlot', () => {
  it('counts any overlap on the same line, but not touching ends', () => {
    expect(calendarBlockTakesSlot(booking('05:00', '05:30'), slot)).toBe(true);
    expect(calendarBlockTakesSlot(booking('04:30', '05:01'), slot)).toBe(true);
    expect(calendarBlockTakesSlot(booking('05:29', '06:30'), slot)).toBe(true);
    expect(calendarBlockTakesSlot(booking('04:30', '05:00'), slot)).toBe(false);
    expect(calendarBlockTakesSlot(booking('05:30', '06:00'), slot)).toBe(false);
  });

  it('leaves the other line free unless it starts at the same time', () => {
    expect(
      calendarBlockTakesSlot(booking('05:15', '05:45', 'follow_up'), slot)
    ).toBe(false);
    expect(
      calendarBlockTakesSlot(booking('05:00', '05:30', 'follow_up'), slot)
    ).toBe(true);
  });

  it('takes both lines for a busy time, whichever side is busy', () => {
    const busy = { ...booking('05:15', '05:45', null), kind: 'busy' };
    for (const bookingKind of ['initial', 'follow_up'] as const)
      expect(calendarBlockTakesSlot(busy, { ...slot, bookingKind })).toBe(true);
    for (const line of ['initial', 'follow_up'] as const)
      expect(
        calendarBlockTakesSlot(booking('05:15', '05:45', line), {
          ...slot,
          bookingKind: null
        })
      ).toBe(true);
  });

  it('counts what it cannot read as taken', () => {
    expect(calendarBlockTakesSlot(booking('05:15', '05:45', null), slot)).toBe(
      true
    );
    for (const field of ['startsAt', 'endsAt'])
      expect(
        calendarBlockTakesSlot(
          { ...booking('05:00', '05:30'), [field]: 'not-a-time' },
          slot
        )
      ).toBe(true);
    // The part that can be read still rules it out.
    expect(
      calendarBlockTakesSlot(
        { ...booking('05:30', '06:00'), endsAt: 'not-a-time' },
        slot
      )
    ).toBe(false);
  });
});
