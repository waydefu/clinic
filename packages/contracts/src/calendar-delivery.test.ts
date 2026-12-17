import { describe, expect, it } from 'vitest';

import { CalendarDeliveryFailuresResponseSchema } from './index.js';

const ITEM = {
  appointmentId: 'appointment_a',
  patientName: '合成患者甲',
  startsAt: '2026-12-22T02:00:00.000Z',
  action: 'update',
  lastAttemptAt: '2026-12-21T02:00:00.000Z'
};

describe('calendar delivery failures contract (OWNER-ANSWERS-2026-12-17)', () => {
  it('accepts a full row, a row without name or time, and an empty answer', () => {
    const { patientName: _n, startsAt: _s, ...bare } = ITEM;
    for (const items of [[ITEM], [bare], []])
      expect(
        CalendarDeliveryFailuresResponseSchema.safeParse({
          items,
          truncated: false
        }).success
      ).toBe(true);
  });

  it.each([
    ['an error text', { ...ITEM, lastError: 'boom' }],
    ['a payload', { ...ITEM, payload: {} }],
    ['an unknown action', { ...ITEM, action: 'cancel' }],
    ['a missing attempt time', { ...ITEM, lastAttemptAt: undefined }]
  ])('refuses %s', (_name, item) => {
    expect(
      CalendarDeliveryFailuresResponseSchema.safeParse({
        items: [item],
        truncated: false
      }).success
    ).toBe(false);
  });

  it('refuses more than fifty rows', () => {
    expect(
      CalendarDeliveryFailuresResponseSchema.safeParse({
        items: Array.from({ length: 51 }, () => ITEM),
        truncated: true
      }).success
    ).toBe(false);
  });
});
