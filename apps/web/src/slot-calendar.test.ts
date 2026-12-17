import { describe, expect, it } from 'vitest';

import {
  addDays,
  dayParts,
  dayText,
  firstDayIn,
  groupByDay,
  model,
  monthCells,
  moveFocus,
  moveListed,
  opening,
  shiftMonth,
  slotWhen,
  weekdayIndex
} from '../public/modules/slot-calendar.js';

const slot = (id: string, startsAt: string) => ({
  id,
  startsAt,
  kind: 'initial'
});
const slots = [
  slot('a', '2026-12-20T02:30:00Z'),
  slot('b', '2026-12-20T01:00:00Z'),
  // 2026-12-20 17:00Z is already 12-21 01:00 in Taipei.
  slot('c', '2026-12-20T17:00:00Z'),
  slot('d', '2027-01-05T02:00:00Z')
];

describe('slot calendar model', () => {
  it('groups slots by Taipei day, earliest first', () => {
    const days = groupByDay(slots);
    expect([...days.keys()]).toEqual([
      '2026-12-20',
      '2026-12-21',
      '2027-01-05'
    ]);
    expect(days.get('2026-12-20')!.map((item) => item.id)).toEqual(['b', 'a']);
  });

  it('spans months across a year boundary and opens on the first slot month', () => {
    const m = model(slots)!;
    expect([m.first, m.last]).toEqual(['2026-12', '2027-01']);
    expect(opening(m, undefined, slots).ym).toBe('2026-12');
    expect(opening(m, 'd', slots)).toEqual({
      ym: '2027-01',
      focusDate: '2027-01-05',
      selectedDay: '2027-01-05'
    });
    expect(model([])).toBeUndefined();
  });

  it('shifts months over the year boundary in both directions', () => {
    expect(shiftMonth('2026-12', 1)).toBe('2027-01');
    expect(shiftMonth('2027-01', -1)).toBe('2026-12');
    expect(shiftMonth('2026-01', -1)).toBe('2025-12');
  });

  it('lays a month out Sunday first with blanks before day one', () => {
    // 2026-12-01 is a Tuesday.
    const cells = monthCells('2026-12');
    expect(weekdayIndex('2026-12-01')).toBe(2);
    expect(cells.slice(0, 3)).toEqual([null, null, '2026-12-01']);
    expect(cells).toHaveLength(2 + 31);
    expect(cells.at(-1)).toBe('2026-12-31');
    expect(monthCells('2028-02').filter(Boolean)).toHaveLength(29);
  });

  it('opens on the first open day from the date the doctor asked for', () => {
    const m = model(slots)!;
    expect(opening(m, undefined, slots, '2027-01-02')).toEqual({
      ym: '2027-01',
      focusDate: '2027-01-05',
      selectedDay: undefined
    });
    // Nothing open from that day on in that month: show the month anyway.
    expect(opening(m, undefined, slots, '2027-01-20').ym).toBe('2027-01');
    // Outside the readable range the normal opening rule applies.
    expect(opening(m, undefined, slots, '2028-03-01').ym).toBe('2026-12');
    expect(opening(m, 'a', slots, '2027-01-02').selectedDay).toBe('2026-12-20');
  });

  it('splits a day into morning, afternoon and evening, skipping empty parts', () => {
    const at = (id: string, taipei: string) =>
      slot(id, new Date(`2026-12-20T${taipei}:00+08:00`).toISOString());
    const parts = (list: ReturnType<typeof slot>[]) =>
      dayParts(list).map(([name, items]: any) => [
        name,
        items.map((item: any) => item.id)
      ]);
    expect(
      parts([
        at('a', '11:59'),
        at('b', '12:00'),
        at('c', '17:59'),
        at('d', '18:00')
      ])
    ).toEqual([
      ['上午', ['a']],
      ['下午', ['b', 'c']],
      ['晚上', ['d']]
    ]);
    expect(parts([at('d', '19:30')])).toEqual([['晚上', ['d']]]);
    expect(parts([])).toEqual([]);
  });

  it('names the year only when it is not this year', () => {
    expect(dayText('2026-12-18', '2026-12-01')).toBe('12月18日（五）');
    expect(dayText('2027-01-05', '2026-12-31')).toBe('2027年1月5日（二）');
    expect(slotWhen('2031-03-03T06:00:00Z')).toBe('2031年3月3日（一）14:00');
  });

  it('a day without slots is not in the selectable set, the last day is', () => {
    const m = model([...slots, slot('z', '2027-01-31T02:00:00Z')])!;
    expect(m.days.has('2026-12-22')).toBe(false);
    expect(m.days.has('2027-01-31')).toBe(true);
    expect(m.last).toBe('2027-01');
  });
});

describe('slot calendar without a booking limit', () => {
  const near = ['2027-01', '2026-12'];

  it('opens on the first read month even when nothing is bookable there', () => {
    const m = model([], near)!;
    expect([m.first, m.last]).toEqual(['2026-12', '2099-12']);
    expect(opening(m, undefined, [])).toEqual({
      ym: '2026-12',
      focusDate: '2026-12-01',
      selectedDay: undefined
    });
  });

  it('moves past the read months and knows which ones were read', () => {
    const m = model(slots, near)!;
    expect(moveFocus('2027-01-31', 'PageDown', m)).toBe('2027-02-28');
    expect(moveFocus('2026-12-01', 'ArrowLeft', m)).toBe('2026-12-01');
    expect(m.read!.has('2027-01')).toBe(true);
    expect(m.read!.has('2027-02')).toBe(false);
  });
});

describe('slot calendar keyboard', () => {
  const bounds = { first: '2026-12', last: '2027-01' };

  it('arrow keys move by a day or a week and cross month ends', () => {
    expect(moveFocus('2026-12-20', 'ArrowRight', bounds)).toBe('2026-12-21');
    expect(moveFocus('2026-12-20', 'ArrowLeft', bounds)).toBe('2026-12-19');
    expect(moveFocus('2026-12-31', 'ArrowRight', bounds)).toBe('2027-01-01');
    expect(moveFocus('2026-12-28', 'ArrowDown', bounds)).toBe('2027-01-04');
    expect(moveFocus('2026-12-20', 'ArrowUp', bounds)).toBe('2026-12-13');
  });

  it('PageUp and PageDown change month and clamp the day', () => {
    expect(moveFocus('2026-12-31', 'PageDown', bounds)).toBe('2027-01-31');
    expect(moveFocus('2027-01-31', 'PageUp', bounds)).toBe('2026-12-31');
    expect(
      moveFocus('2027-01-31', 'PageUp', { first: '2026-01', last: '2027-02' })
    ).toBe('2026-12-31');
    expect(
      moveFocus('2027-02-28', 'PageDown', { first: '2027-01', last: '2027-03' })
    ).toBe('2027-03-28');
  });

  it('moves only between bookable days when the month is shown as a list', () => {
    const m = model(slots)!;
    expect(moveListed('2026-12-20', 'ArrowRight', m)).toBe('2026-12-21');
    expect(moveListed('2026-12-21', 'ArrowDown', m)).toBe('2027-01-05');
    expect(moveListed('2026-12-21', 'ArrowUp', m)).toBe('2026-12-20');
    expect(moveListed('2026-12-20', 'ArrowLeft', m)).toBe('2026-12-20');
    expect(moveListed('2027-01-05', 'ArrowRight', m)).toBe('2027-01-05');
    expect(moveListed('2026-12-20', 'Enter', m)).toBe('2026-12-20');
  });

  it('focuses the first bookable day after a month change', () => {
    const m = model(slots)!;
    expect(firstDayIn(m, '2027-01')).toBe('2027-01-05');
    expect(firstDayIn(m, '2027-02')).toBe('2027-02-01');
  });

  it('stays put outside the bookable months and for other keys', () => {
    expect(moveFocus('2026-12-01', 'ArrowLeft', bounds)).toBe('2026-12-01');
    expect(moveFocus('2027-01-31', 'ArrowRight', bounds)).toBe('2027-01-31');
    expect(moveFocus('2026-12-10', 'PageUp', bounds)).toBe('2026-12-10');
    expect(moveFocus('2026-12-10', 'Enter', bounds)).toBe('2026-12-10');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });
});
