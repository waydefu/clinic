import { describe, expect, it } from 'vitest';

import { CalendarError, InMemoryCalendar } from './calendar-port.js';
import { GoogleCalendarClient } from './google-calendar.js';

const CAL = 'cal_test@example.com';
const EVENT = 'manualevent01';

/** What reads an event that is gone from a calendar that is there. */
const GONE = [{ status: 404 }, { status: 200 }, { status: 404 }];
const isNamed = (url: string) => url.includes(`/events/${EVENT}`);

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

function fakeFetch(responses: Array<{ status: number; body?: string }>) {
  const calls: Call[] = [];
  const impl = (
    url: string,
    init: { method: string; headers: Record<string, string>; body?: string }
  ) => {
    calls.push({
      url,
      method: init.method,
      headers: init.headers,
      ...(init.body === undefined ? {} : { body: init.body })
    });
    const next = responses[calls.length - 1] ?? { status: 200 };
    return Promise.resolve({
      status: next.status,
      text: () => Promise.resolve(next.body ?? '{}')
    });
  };
  return { impl, calls };
}

function client(responses: Array<{ status: number; body?: string }>) {
  const fetchMock = fakeFetch(responses);
  return {
    calls: fetchMock.calls,
    client: new GoogleCalendarClient({
      calendarId: CAL,
      getAccessToken: () => Promise.resolve('token_synthetic'),
      fetchImpl: fetchMock.impl
    })
  };
}

describe('GoogleCalendarClient takeover primitives', () => {
  it('patchTakenOverEvent sends If-Match and returns the new etag', async () => {
    const { client: c, calls } = client([
      { status: 200, body: JSON.stringify({ etag: '"v2"' }) }
    ]);
    const result = await c.patchTakenOverEvent(
      CAL,
      EVENT,
      { summary: 'x', colorId: '5' },
      '"v1"'
    );
    expect(result).toEqual({ kind: 'patched', etag: '"v2"' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe('PATCH');
    expect(calls[0]?.headers['If-Match']).toBe('"v1"');
    expect(calls[0]?.url).toContain(`/events/${EVENT}`);
    expect(JSON.parse(calls[0]?.body ?? '{}')).toEqual({
      summary: 'x',
      colorId: '5'
    });
  });

  it('patch 412 returns precondition_failed with no second request', async () => {
    const { client: c, calls } = client([{ status: 412 }, { status: 200 }]);
    await expect(
      c.patchTakenOverEvent(CAL, EVENT, {}, '"v1"')
    ).resolves.toEqual({ kind: 'precondition_failed' });
    expect(calls).toHaveLength(1);
  });

  it('a PATCH answered 401 is sent again with the same If-Match, then 412 stands', async () => {
    const { client: c, calls } = client([{ status: 401 }, { status: 412 }]);
    await expect(
      c.patchTakenOverEvent(CAL, EVENT, {}, '"v1"')
    ).resolves.toEqual({ kind: 'precondition_failed' });
    expect(calls.map((call) => call.headers['If-Match'])).toEqual([
      '"v1"',
      '"v1"'
    ]);
  });

  it('keeps the classification of a token renewal that fails', async () => {
    const renewal = new CalendarError('Token exchange failed (400).', false);
    const c = new GoogleCalendarClient({
      calendarId: CAL,
      getAccessToken: (_signal, stale) =>
        stale === undefined
          ? Promise.resolve('token_synthetic')
          : Promise.reject(renewal),
      fetchImpl: fakeFetch([{ status: 401 }]).impl
    });
    await expect(c.getEvent(CAL, EVENT)).rejects.toBe(renewal);
  });

  it('patch maps 403 to forbidden and 404/410 to not_found', async () => {
    const forbidden = client([{ status: 403 }]);
    await expect(
      forbidden.client.patchTakenOverEvent(CAL, EVENT, {}, '"v1"')
    ).resolves.toEqual({ kind: 'forbidden' });
    for (const answers of [[{ status: 404 }, ...GONE], [{ status: 410 }]]) {
      const gone = client(answers);
      await expect(
        gone.client.patchTakenOverEvent(CAL, EVENT, {}, '"v1"')
      ).resolves.toEqual({ kind: 'not_found' });
    }
  });

  it('patch throws on other errors, all retryable: the worker reads before it writes again', async () => {
    await expect(
      client([{ status: 500 }]).client.patchTakenOverEvent(
        CAL,
        EVENT,
        {},
        '"v1"'
      )
    ).rejects.toMatchObject({ retryable: true });
    const quota = JSON.stringify({
      error: { errors: [{ reason: 'rateLimitExceeded' }] }
    });
    await expect(
      client([{ status: 403, body: quota }]).client.patchTakenOverEvent(
        CAL,
        EVENT,
        {},
        '"v1"'
      )
    ).rejects.toMatchObject({ retryable: true });
  });

  it('rejects a malformed etag before any request', async () => {
    const { client: c, calls } = client([]);
    await expect(
      c.patchTakenOverEvent(CAL, EVENT, {}, 'no-quotes')
    ).rejects.toMatchObject({ retryable: false });
    expect(calls).toHaveLength(0);
  });

  it('deleteTakenOverEvent sends If-Match and succeeds on 204', async () => {
    const { client: c, calls } = client([{ status: 204, body: '' }]);
    await expect(c.deleteTakenOverEvent(CAL, EVENT, '"v3"')).resolves.toEqual({
      kind: 'deleted'
    });
    expect(calls[0]?.method).toBe('DELETE');
    expect(calls[0]?.headers['If-Match']).toBe('"v3"');
  });

  it('delete 412 returns precondition_failed and never retries without If-Match', async () => {
    const { client: c, calls } = client([{ status: 412 }, { status: 204 }]);
    await expect(c.deleteTakenOverEvent(CAL, EVENT, '"v3"')).resolves.toEqual({
      kind: 'precondition_failed'
    });
    expect(calls).toHaveLength(1);
  });

  it('delete maps 404/410 to gone and 403 to forbidden', async () => {
    for (const answers of [[{ status: 404 }, ...GONE], [{ status: 410 }]]) {
      await expect(
        client(answers).client.deleteTakenOverEvent(CAL, EVENT, '"v3"')
      ).resolves.toEqual({ kind: 'gone' });
    }
    await expect(
      client([{ status: 403 }]).client.deleteTakenOverEvent(CAL, EVENT, '"v3"')
    ).resolves.toEqual({ kind: 'forbidden' });
  });

  it('getEvent flags recurring and all-day and reads private markers', async () => {
    const plain = client([
      {
        status: 200,
        body: JSON.stringify({
          etag: '"e1"',
          start: { dateTime: '2030-01-02T04:00:00Z' },
          extendedProperties: { private: { mark: 'x', n: 5 } }
        })
      }
    ]);
    await expect(plain.client.getEvent(CAL, EVENT)).resolves.toEqual({
      kind: 'found',
      etag: '"e1"',
      recurring: false,
      allDay: false,
      privateMarkers: { mark: 'x' }
    });
    expect(plain.calls[0]?.method).toBe('GET');
    expect(plain.calls[0]?.headers['If-Match']).toBeUndefined();

    const recurrence = client([
      {
        status: 200,
        body: JSON.stringify({ etag: '"e2"', recurrence: ['RRULE:FREQ=DAILY'] })
      }
    ]);
    await expect(recurrence.client.getEvent(CAL, EVENT)).resolves.toMatchObject(
      { recurring: true }
    );
    const instance = client([
      {
        status: 200,
        body: JSON.stringify({ etag: '"e3"', recurringEventId: 'base' })
      }
    ]);
    await expect(instance.client.getEvent(CAL, EVENT)).resolves.toMatchObject({
      recurring: true
    });
    const allDay = client([
      {
        status: 200,
        body: JSON.stringify({ etag: '"e4"', start: { date: '2030-01-02' } })
      }
    ]);
    await expect(allDay.client.getEvent(CAL, EVENT)).resolves.toMatchObject({
      allDay: true,
      recurring: false
    });
  });

  it('getEvent returns not_found on 404/410, once the calendar was found', async () => {
    for (const status of [404, 410]) {
      const { client: c, calls } = client([
        { status },
        { status: 200 },
        { status }
      ]);
      await expect(c.getEvent(CAL, EVENT)).resolves.toEqual({
        kind: 'not_found'
      });
      expect(calls.map(({ method, url }) => [method, isNamed(url)])).toEqual([
        ['GET', true],
        ['GET', false],
        ['GET', true]
      ]);
    }
  });

  it('getEvent does not take one 404 for an event that is gone', async () => {
    const event = { status: 200, body: JSON.stringify({ etag: '"e1"' }) };
    await expect(
      client([{ status: 404 }, { status: 200 }, event]).client.getEvent(
        CAL,
        EVENT
      )
    ).resolves.toMatchObject({ kind: 'found', etag: '"e1"' });
  });

  it('looks for the calendar the event is on, and for no other', async () => {
    const { client: c, calls } = client(GONE);
    await c.getEvent(CAL, EVENT);
    expect(
      calls.map(({ url }) =>
        decodeURIComponent(new URL(url).pathname.split('/')[4] ?? '')
      )
    ).toEqual([CAL, CAL, CAL]);
    const other = client(GONE);
    await expect(
      other.client.getEvent('other@example.com', EVENT)
    ).rejects.toMatchObject({
      message: 'Calendar is not the configured one.',
      retryable: false
    });
    expect(other.calls).toEqual([]);
  });

  it('looks for the calendar within the outbox deadline', async () => {
    const slow = new GoogleCalendarClient({
      calendarId: CAL,
      getAccessToken: () => Promise.resolve('token_synthetic'),
      fetchImpl: (url) =>
        isNamed(url)
          ? Promise.resolve({ status: 404, text: () => Promise.resolve('') })
          : new Promise(() => undefined)
    });
    await expect(
      slow.getEvent(CAL, EVENT, { timeoutMs: 20 })
    ).rejects.toMatchObject({ retryable: true });
  });

  it('a calendar that is not found fails every call, for all jobs and for now', async () => {
    const missing = Array.from({ length: 3 }, () => ({ status: 404 }));
    const { client: c } = client(missing);
    const fault = {
      message: 'Calendar list failed (404).',
      retryable: true,
      calendarWide: true
    };
    await expect(c.getEvent(CAL, EVENT)).rejects.toMatchObject(fault);
    await expect(
      client(missing).client.patchTakenOverEvent(CAL, EVENT, {}, '"v1"')
    ).rejects.toMatchObject(fault);
    await expect(
      client(missing).client.deleteTakenOverEvent(CAL, EVENT, '"v1"')
    ).rejects.toMatchObject(fault);
  });
});

describe('GoogleCalendarClient takeover safety', () => {
  it('patch refuses a non-allowlisted body and sends nothing', async () => {
    for (const body of [
      { attendees: [{ email: 'x@example.com' }] },
      { visibility: 'public' },
      { attachments: [{ fileUrl: 'https://example.com/file' }] },
      { conferenceData: { createRequest: { requestId: 'synthetic' } } },
      { diagnosis: 'synthetic' }
    ]) {
      const { client: c, calls } = client([{ status: 200 }]);
      await expect(
        c.patchTakenOverEvent(CAL, EVENT, body, '"v1"')
      ).rejects.toMatchObject({ retryable: false });
      expect(calls).toHaveLength(0);
    }
  });

  it('getEvent treats a cancelled event as not_found', async () => {
    const { client: c } = client([
      {
        status: 200,
        body: JSON.stringify({ etag: '"e1"', status: 'cancelled' })
      }
    ]);
    await expect(c.getEvent(CAL, EVENT)).resolves.toEqual({
      kind: 'not_found'
    });
  });

  it('refuses another calendar or an empty event id, no request', async () => {
    const { client: c, calls } = client([{ status: 200 }]);
    await expect(c.getEvent('other@example.com', EVENT)).rejects.toMatchObject({
      retryable: false
    });
    await expect(
      c.patchTakenOverEvent('other@example.com', EVENT, {}, '"v1"')
    ).rejects.toMatchObject({ retryable: false });
    await expect(
      c.deleteTakenOverEvent('other@example.com', EVENT, '"v1"')
    ).rejects.toMatchObject({ retryable: false });
    await expect(c.getEvent(CAL, '  ')).rejects.toMatchObject({
      retryable: false
    });
    await expect(c.deleteTakenOverEvent(CAL, '', '"v1"')).rejects.toMatchObject(
      { retryable: false }
    );
    expect(calls).toHaveLength(0);
  });

  // Spec change (M2): the worker GETs, recognises its marker and writes with the
  // etag it just read, so a rerun after an unknown outcome is never a blind write.
  it('delete 5xx and transport failure are retryable', async () => {
    await expect(
      client([{ status: 503 }]).client.deleteTakenOverEvent(CAL, EVENT, '"v1"')
    ).rejects.toMatchObject({ retryable: true });
    const failing = new GoogleCalendarClient({
      calendarId: CAL,
      getAccessToken: () => Promise.resolve('token_synthetic'),
      fetchImpl: () => Promise.reject(new Error('socket'))
    });
    await expect(
      failing.patchTakenOverEvent(CAL, EVENT, {}, '"v1"')
    ).rejects.toMatchObject({ retryable: true });
    await expect(
      failing.deleteTakenOverEvent(CAL, EVENT, '"v1"')
    ).rejects.toMatchObject({ retryable: true });
    await expect(failing.getEvent(CAL, EVENT)).rejects.toMatchObject({
      retryable: true
    });
  });

  it('uses the outbox deadline: an aborted signal sends nothing, a short budget wins', async () => {
    const stopped = client([{ status: 200 }]);
    const controller = new AbortController();
    controller.abort();
    await expect(
      stopped.client.getEvent(CAL, EVENT, { signal: controller.signal })
    ).rejects.toMatchObject({ retryable: true });
    expect(stopped.calls).toHaveLength(0);
    await expect(
      client([{ status: 200 }]).client.getEvent(CAL, EVENT, { timeoutMs: 0 })
    ).rejects.toMatchObject({ retryable: true });
    let seen: AbortSignal | undefined;
    const slow = new GoogleCalendarClient({
      calendarId: CAL,
      getAccessToken: () => Promise.resolve('token_synthetic'),
      fetchImpl: (_url, init) => {
        seen = init.signal;
        return new Promise(() => undefined);
      }
    });
    await expect(
      slow.deleteTakenOverEvent(CAL, EVENT, '"v1"', { timeoutMs: 20 })
    ).rejects.toMatchObject({ retryable: true });
    expect(seen?.aborted).toBe(true);
  });
});

describe('InMemoryCalendar takeover primitives', () => {
  it('rejects a stale etag with precondition_failed and accepts the fresh one', async () => {
    const cal = new InMemoryCalendar();
    const first = cal.seedTakeoverEvent(CAL, EVENT);
    cal.touchTakeoverEvent(CAL, EVENT);
    await expect(
      cal.patchTakenOverEvent(CAL, EVENT, {}, first)
    ).resolves.toEqual({ kind: 'precondition_failed' });
    await expect(cal.deleteTakenOverEvent(CAL, EVENT, first)).resolves.toEqual({
      kind: 'precondition_failed'
    });
    const found = await cal.getEvent(CAL, EVENT);
    if (found.kind !== 'found') throw new Error('expected found');
    const patched = await cal.patchTakenOverEvent(
      CAL,
      EVENT,
      { extendedProperties: { private: { mark: 'ours' } } },
      found.etag
    );
    expect(patched.kind).toBe('patched');
    await expect(cal.getEvent(CAL, EVENT)).resolves.toMatchObject({
      privateMarkers: { mark: 'ours' }
    });
    const again = await cal.getEvent(CAL, EVENT);
    if (again.kind !== 'found') throw new Error('expected found');
    await expect(
      cal.deleteTakenOverEvent(CAL, EVENT, again.etag)
    ).resolves.toEqual({ kind: 'deleted' });
    await expect(
      cal.deleteTakenOverEvent(CAL, EVENT, again.etag)
    ).resolves.toEqual({ kind: 'gone' });
  });

  it('reports forbidden and recurring/all-day flags', async () => {
    const cal = new InMemoryCalendar();
    cal.seedTakeoverEvent(CAL, EVENT, { recurring: true, allDay: true });
    await expect(cal.getEvent(CAL, EVENT)).resolves.toMatchObject({
      recurring: true,
      allDay: true
    });
    cal.forbidTakeoverWrites(CAL, EVENT);
    await expect(
      cal.patchTakenOverEvent(CAL, EVENT, {}, '"1"')
    ).resolves.toEqual({ kind: 'forbidden' });
    await expect(cal.getEvent(CAL, 'missing')).resolves.toEqual({
      kind: 'not_found'
    });
  });
});
