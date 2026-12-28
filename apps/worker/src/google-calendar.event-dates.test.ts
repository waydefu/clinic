import { describe, expect, it } from 'vitest';

import { calendarEventIdForAppointment } from '@beauessence/domain';
import { GoogleCalendarClient } from './google-calendar.js';

const KEY = calendarEventIdForAppointment('appointment_001');

/** The project call of a booking whose event is there, and what it sent. */
function patchOver(...answers: { status?: number; body: object | string }[]) {
  const calls: { method: string; body: string }[] = [];
  const client = new GoogleCalendarClient({
    calendarId: 'calendar_001',
    getAccessToken: () => Promise.resolve('fake-token'),
    fetchImpl: (_url, init) => {
      calls.push({ method: init.method, body: init.body ?? '' });
      const { status = 200, body } = [{ status: 409, body: {} }, ...answers][
        calls.length - 1
      ]!;
      return Promise.resolve({
        status,
        text: () =>
          Promise.resolve(
            typeof body === 'string' ? body : JSON.stringify(body)
          )
      });
    }
  });
  const done = client.project({
    idempotencyKey: KEY,
    correlationId: 'corr_calendar_001',
    causationId: 'audit_appointment_001_confirmed',
    action: 'upsert',
    appointmentId: 'appointment_001',
    appointmentStatus: 'confirmed',
    startsAt: '2030-01-02T04:00:00.000Z',
    endsAt: '2030-01-02T05:00:00.000Z',
    colorId: '10',
    bookingKind: 'initial'
  });
  return { calls, done };
}

describe('GoogleCalendarClient event dates', () => {
  it('PATCH 明確清掉整天事件的 date，insert 不帶', async () => {
    const { calls, done } = patchOver({
      body: { id: KEY, status: 'confirmed' }
    });
    await done;

    expect(calls.map((call) => call.method)).toEqual(['POST', 'PATCH']);
    // PATCH 是合併：員工把事件改成整天時留下的 date 要明確清掉。
    expect(JSON.parse(calls[1]?.body ?? '{}')).toMatchObject({
      start: { date: null },
      end: { date: null }
    });
    expect(calls[0]?.body).not.toContain('"date"');
  });

  const RULE = { recurrence: ['RRULE:FREQ=WEEKLY'] };

  it.each([{ status: 'confirmed' }, {}])(
    'PATCH 之後 Google 說還在重複（%j），才多送一次把規則清掉',
    async (rest) => {
      const { calls, done } = patchOver(
        { body: { id: KEY, ...RULE, ...rest } },
        { body: { id: KEY, status: 'confirmed' } }
      );
      await expect(done).resolves.toBeUndefined();

      expect(calls.map((call) => call.method)).toEqual([
        'POST',
        'PATCH',
        'PATCH'
      ]);
      expect(calls[0]?.body).not.toContain('recurrence');
      expect(calls[1]?.body).not.toContain('recurrence');
      expect(JSON.parse(calls[2]?.body ?? '{}')).toEqual({ recurrence: null });
    }
  );

  it.each([{}, { recurrence: [] }, { recurrence: null }])(
    'PATCH 之後回應 %j，是單次，不多送',
    async (rest) => {
      const { calls, done } = patchOver({
        body: { id: KEY, status: 'confirmed', ...rest }
      });
      await expect(done).resolves.toBeUndefined();
      expect(calls).toHaveLength(2);
      expect(calls[1]?.body).not.toContain('recurrence');
    }
  );

  it.each([
    [
      '清了還在重複',
      { body: { id: KEY, status: 'confirmed', ...RULE } },
      'Calendar patch left the event repeating.',
      false
    ],
    [
      '清的時候被拒絕',
      { status: 400, body: {} },
      'Calendar patch failed (400).',
      false
    ],
    [
      '清的時候 Google 出錯',
      { status: 503, body: {} },
      'Calendar patch failed (503).',
      true
    ]
  ])('%s，這筆不算寫好', async (_name, second, message, retryable) => {
    const { done } = patchOver(
      { body: { id: KEY, status: 'confirmed', ...RULE } },
      second
    );
    await expect(done).rejects.toMatchObject({ message, retryable });
  });

  // Google 收下了，但看不出那一格還在不在重複：不可以當成沒有。先讀一次，不直接
  // 重寫，因為員工可能剛好改過。
  describe.each([
    ['空的', ''],
    ['壞掉的 JSON', '{"id":'],
    ['不是一個事件', '[]'],
    [
      '超過 65,536 字',
      JSON.stringify({ status: 'confirmed', attendees: 'x'.repeat(65_536) })
    ]
  ])('PATCH 成功但回應是%s', (_name, body) => {
    const single = { body: { id: KEY, status: 'confirmed' } };
    const repeating = { body: { id: KEY, status: 'confirmed', ...RULE } };
    const methods = (calls: readonly { readonly method: string }[]) =>
      calls.map(({ method }) => method);

    it('第一次更新就這樣，讀一次就知道，不重寫', async () => {
      const { calls, done } = patchOver({ body }, single);
      await expect(done).resolves.toBeUndefined();
      expect(methods(calls)).toEqual(['POST', 'PATCH', 'GET']);
    });

    it('讀到還在重複，只清掉重複', async () => {
      const { calls, done } = patchOver({ body }, repeating, single);
      await expect(done).resolves.toBeUndefined();
      expect(methods(calls)).toEqual(['POST', 'PATCH', 'GET', 'PATCH']);
      expect(calls[3]?.body).toBe('{"recurrence":null}');
    });

    it('清掉重複的那次這樣，讀一次就知道', async () => {
      const { calls, done } = patchOver(repeating, { body }, single);
      await expect(done).resolves.toBeUndefined();
      expect(methods(calls)).toEqual(['POST', 'PATCH', 'PATCH', 'GET']);
    });

    it('清掉之後讀到還在重複，這筆不算寫好', async () => {
      const { done } = patchOver(repeating, { body }, repeating);
      await expect(done).rejects.toMatchObject({
        message: 'Calendar patch left the event repeating.',
        retryable: false
      });
    });

    it('再讀也讀不懂，等下一次重試', async () => {
      const { calls, done } = patchOver({ body }, { body });
      await expect(done).rejects.toMatchObject({ retryable: true });
      expect(methods(calls)).toEqual(['POST', 'PATCH', 'GET']);
    });

    it('再讀時已經被刪掉，本來還在重複，也不再寫', async () => {
      const { calls, done } = patchOver(
        { body },
        { body: { id: KEY, status: 'cancelled', ...RULE } }
      );
      await expect(done).resolves.toBeUndefined();
      expect(methods(calls)).toEqual(['POST', 'PATCH', 'GET']);
    });

    it('再讀時 Google 已經查不到，不把它寫回來', async () => {
      const gone = { status: 404, body: {} };
      const { calls, done } = patchOver(
        { body },
        gone,
        { body: { items: [] } },
        gone
      );
      await expect(done).resolves.toBeUndefined();
      expect(methods(calls)).toEqual(['POST', 'PATCH', 'GET', 'GET', 'GET']);
    });

    it('再讀時整本日曆讀不到，等下一次重試', async () => {
      const gone = { status: 404, body: {} };
      const { done } = patchOver({ body }, gone, gone);
      await expect(done).rejects.toMatchObject({ retryable: true });
    });
  });
});
