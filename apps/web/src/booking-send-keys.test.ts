import { describe, expect, it } from 'vitest';

import { stickyKey } from '../public/modules/booking-send-keys.js';

// OWNER-ANSWERS-2026-12-28：結果不明時再按一次，畫面可能已經重讀、「看到的」也換了。要做的
// 還是同一件事，編號就要一樣：伺服器才會回原本的結果，不會說成剛被別人改過。
describe('what the page showed is not part of what the key stands for', () => {
  const press = (action: string, content: object, key: string) => {
    const body: Record<string, unknown> = { idempotencyKey: key, ...content };
    stickyKey(
      {
        method: 'POST',
        url: `/v1/bookings/appointment_send_keys/${action}`,
        body
      },
      undefined
    );
    return body;
  };

  it.each([
    [
      'cancel',
      {},
      { seen: { slotId: 'slot_a', status: 'confirmed' } },
      { seen: { slotId: 'slot_a', status: 'arrived' } }
    ],
    [
      'follow-up',
      { decision: 'not_required' },
      { seenFollowUp: null },
      { seenFollowUp: { decision: 'not_required', dueAt: null } }
    ],
    [
      'consultant',
      { consultantId: 'consultant_a' },
      { seenConsultantId: null },
      { seenConsultantId: 'consultant_a' }
    ]
  ])(
    'keeps the key of %s, and sends what it shows now',
    (action, content, before, now) => {
      expect(
        press(action, { ...content, ...before }, `first-${action}`)
      ).toEqual({ idempotencyKey: `first-${action}`, ...content, ...before });
      expect(press(action, { ...content, ...now }, `again-${action}`)).toEqual({
        idempotencyKey: `first-${action}`,
        ...content,
        ...now
      });
    }
  );

  it('takes a new key for another request', () => {
    press('consultant', { consultantId: 'consultant_a' }, 'to-a');
    expect(
      press('consultant', { consultantId: 'consultant_b' }, 'to-b')
    ).toMatchObject({ idempotencyKey: 'to-b' });
  });
});
