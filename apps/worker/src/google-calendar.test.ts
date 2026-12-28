import { generateKeyPairSync } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import {
  calendarEventIdForAppointment,
  calendarEventIdForRescheduled
} from '@beauessence/domain';
import {
  CalendarError,
  InMemoryCalendar,
  type CalendarProjectionRequest
} from './calendar-port.js';
import {
  CALENDAR_AUTH_CLOUD_ADC,
  CALENDAR_SCOPE,
  GoogleCalendarClient,
  METADATA_TOKEN_URL,
  createCalendarPort,
  createCloudAdcTokenProvider,
  createServiceAccountTokenProvider
} from './google-calendar.js';

const KEY = calendarEventIdForAppointment('appointment_001');
const TEST_PRIVATE_KEY = generateKeyPairSync('rsa', {
  modulusLength: 2048
}).privateKey.export({ type: 'pkcs8', format: 'pem' });
const SERVICE_ACCOUNT = {
  type: 'service_account',
  client_email: 'svc@example.iam.gserviceaccount.com',
  private_key: TEST_PRIVATE_KEY,
  token_uri: 'https://oauth2.googleapis.com/token'
};

const request = (
  overrides: Partial<CalendarProjectionRequest> = {}
): CalendarProjectionRequest => ({
  idempotencyKey: KEY,
  correlationId: 'corr_calendar_001',
  causationId: 'audit_appointment_001_confirmed',
  action: 'upsert',
  appointmentId: 'appointment_001',
  appointmentStatus: 'confirmed',
  startsAt: '2030-01-02T04:00:00.000Z',
  endsAt: '2030-01-02T05:00:00.000Z',
  colorId: '10',
  transparency: 'opaque',
  bookingKind: 'initial',
  ...overrides
});

interface Call {
  url: string;
  method: string;
  body?: string;
  signal: AbortSignal | undefined;
  headers?: Record<string, string>;
}

/** 依序回應預先排好的狀態碼，並記錄每次呼叫。 */
function fakeFetch(statuses: number[], bodies: string[] = []) {
  const calls: Call[] = [];
  let index = 0;
  const impl = (
    url: string,
    init: {
      method: string;
      headers: Record<string, string>;
      body?: string;
      signal?: AbortSignal;
    }
  ) => {
    calls.push({
      url,
      method: init.method,
      body: init.body,
      signal: init.signal,
      headers: init.headers
    });
    const status = statuses[index] ?? 200;
    const body = bodies[index] ?? '{}';
    index += 1;
    return Promise.resolve({ status, text: () => Promise.resolve(body) });
  };
  return { impl, calls };
}

function calendarErrorBody(reason: string): string {
  return JSON.stringify({
    error: {
      errors: [{ domain: 'usageLimits', reason }],
      code: 403,
      message: 'Synthetic Calendar API error'
    }
  });
}

function captureConsoleMessages(): {
  readonly messages: string[];
  restore(): void;
} {
  const messages: string[] = [];
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(
    (method) =>
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        messages.push(JSON.stringify(args));
      })
  );
  return {
    messages,
    restore() {
      for (const spy of spies) spy.mockRestore();
    }
  };
}

function abortingFetch(
  _url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  }
): Promise<{ status: number; text: () => Promise<string> }> {
  return new Promise((_resolve, reject) => {
    const signal = init.signal;
    if (signal === undefined) {
      reject(new Error('missing timeout signal'));
      return;
    }
    const rejectOnAbort = () =>
      reject(
        signal.reason instanceof Error ? signal.reason : new Error('aborted')
      );
    if (signal.aborted) rejectOnAbort();
    else signal.addEventListener('abort', rejectOnAbort, { once: true });
  });
}

const client = (fetchImpl: ReturnType<typeof fakeFetch>['impl']) =>
  new GoogleCalendarClient({
    calendarId: 'test-calendar@group.calendar.google.com',
    getAccessToken: () => Promise.resolve('fake-token'),
    fetchImpl
  });

const codeOf = async (run: () => Promise<unknown>) => {
  try {
    await run();
    return { retryable: undefined as boolean | undefined };
  } catch (error) {
    return {
      retryable:
        error instanceof CalendarError ? error.retryable : 'not-calendar-error'
    };
  }
};

describe('GoogleCalendarClient', () => {
  it('upsert 走 events.insert，帶自訂 ID 與最小欄位', async () => {
    const { impl, calls } = fakeFetch([201]);
    await client(impl).project(request());

    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.url).toContain('/events');
    const body = JSON.parse(calls[0]?.body ?? '{}');
    expect(body.id).toBe(KEY);
    expect(body.summary).toBe('一森渼診所 初診');
    expect(body.extendedProperties.private.beauessenceSource).toBe('clinic_db');
    expect(body.extendedProperties.private.beauessenceLinkId).toBe(
      'appointment_001'
    );
    expect(body.start.dateTime).toBe('2030-01-02T04:00:00.000Z');
    expect(body.end.dateTime).toBe('2030-01-02T05:00:00.000Z');
    expect(body.colorId).toBe('10');
    expect(body).not.toHaveProperty('correlationId');
    expect(body).not.toHaveProperty('causationId');
  });

  // Without an approved title, the legacy minimum remains unchanged.
  it('沒有標題時維持最小摘要且不含病患欄位', async () => {
    const { impl, calls } = fakeFetch([201]);
    await client(impl).project(request());
    const raw = calls[0]?.body ?? '';
    for (const secret of [
      '合成患者甲',
      '99999999',
      '合成證件字串',
      '止鼾',
      '合成服務項目',
      'dateOfBirth',
      'nationalId',
      'passport',
      'diagnosis',
      'anesthesia',
      'paymentAmount',
      'settlementAmount'
    ])
      expect(raw).not.toContain(secret);
  });

  it('writes the approved title on the appointment event', async () => {
    const { impl, calls } = fakeFetch([201]);
    await client(impl).project(
      request({
        title: '止鼾初診/合成患者甲99999999 0520/流程詢問'
      })
    );
    expect(JSON.parse(calls[0]?.body ?? '{}').summary).toBe(
      '止鼾初診/合成患者甲99999999 0520/流程詢問'
    );
  });

  it('arrived and completed patch the same event id and keep Calendar history', async () => {
    const { impl, calls } = fakeFetch([409, 200, 409, 200]);
    await client(impl).project(request({ appointmentStatus: 'arrived' }));
    await client(impl).project(request({ appointmentStatus: 'completed' }));
    expect(calls.map((call) => call.method)).toEqual([
      'POST',
      'PATCH',
      'POST',
      'PATCH'
    ]);
    expect(JSON.parse(calls[1]?.body ?? '{}').id).toBe(KEY);
    expect(JSON.parse(calls[1]?.body ?? '{}').summary).toContain('✅到診');
    expect(JSON.parse(calls[3]?.body ?? '{}').id).toBe(KEY);
    expect(JSON.parse(calls[3]?.body ?? '{}').summary).toContain('已到診');
  });

  it('writes a cancelled booking as a free event with the status word, never a delete', async () => {
    const { impl, calls } = fakeFetch([409, 200]);
    await client(impl).project(
      request({
        appointmentStatus: 'cancelled',
        transparency: 'transparent',
        title: '止鼾初診/合成患者甲99999999 0520'
      })
    );
    expect(calls.map((call) => call.method)).toEqual(['POST', 'PATCH']);
    for (const call of calls) {
      const body = JSON.parse(call.body ?? '{}');
      expect(body.summary).toBe('取消｜止鼾初診/合成患者甲99999999 0520');
      expect(body.transparency).toBe('transparent');
    }
  });

  it('sends transparency explicitly on every ordinary write', async () => {
    const { impl, calls } = fakeFetch([201]);
    await client(impl).project(request());
    expect(JSON.parse(calls[0]?.body ?? '{}').transparency).toBe('opaque');
  });

  it('writes the 改期 event free, at the original time, with no booking link', async () => {
    const HISTORY_KEY = calendarEventIdForRescheduled(
      'appointment_001',
      '2030-01-02T04:00:00.000Z'
    );
    const { impl, calls } = fakeFetch([201]);
    await client(impl).project(
      request({
        idempotencyKey: HISTORY_KEY,
        role: 'history',
        transparency: 'transparent',
        title: '止鼾初診/合成患者甲99999999 0520'
      })
    );
    const body = JSON.parse(calls[0]?.body ?? '{}');
    expect(body.id).toBe(HISTORY_KEY);
    expect(body.summary).toBe('改期｜止鼾初診/合成患者甲99999999 0520');
    expect(body.transparency).toBe('transparent');
    expect(body.extendedProperties.private).not.toHaveProperty(
      'beauessenceLinkId'
    );
    expect(body.extendedProperties.private.beauessenceRole).toBe('history');
  });

  it('insert 回 409 時改 patch，維持一個事件（冪等）', async () => {
    const confirmed = JSON.stringify({ id: KEY, status: 'confirmed' });
    const { impl, calls } = fakeFetch([409, 200], ['{}', confirmed]);
    await client(impl).project(request());

    expect(calls).toHaveLength(2);
    expect(calls[0]?.method).toBe('POST');
    expect(calls[1]?.method).toBe('PATCH');
    expect(calls[1]?.url).toContain(encodeURIComponent(KEY));
    expect(JSON.parse(calls[1]?.body ?? '{}').status).toBe('confirmed');
  });

  it('rejects 409 patch when provider keeps cancelled status', async () => {
    const cancelled = JSON.stringify({ id: KEY, status: 'cancelled' });
    const { impl, calls } = fakeFetch([409, 200], ['{}', cancelled]);
    const err = await codeOf(() => client(impl).project(request()));

    expect(calls).toHaveLength(2);
    expect(err.retryable).toBe(false);
  });

  it('rejects insert 201 when provider returns cancelled status', async () => {
    const cancelled = JSON.stringify({ id: KEY, status: 'cancelled' });
    const { impl } = fakeFetch([201], [cancelled]);
    const err = await codeOf(() => client(impl).project(request()));

    expect(err.retryable).toBe(false);
  });

  it('fails closed on 409 when allowConflictFallback is false', async () => {
    const { impl, calls } = fakeFetch([409]);
    const result = await codeOf(() =>
      client(impl).project(request(), { allowConflictFallback: false })
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe('POST');
    expect(result.retryable).toBe(false);
  });

  it.each([
    [[204], ['DELETE']],
    [[410], ['DELETE']],
    [
      [404, 200, 404],
      ['DELETE', 'GET', 'DELETE']
    ],
    [
      [404, 200, 410],
      ['DELETE', 'GET', 'DELETE']
    ],
    // The event was there all the same.
    [
      [404, 200, 204],
      ['DELETE', 'GET', 'DELETE']
    ]
  ])('cancel 走 events.delete，回 %j 都算成功', async (statuses, methods) => {
    const { impl, calls } = fakeFetch(statuses);
    await client(impl).project(request({ action: 'cancel' }));
    expect(calls.map(({ method }) => method)).toEqual(methods);
  });

  it.each([
    ['cancel', [404, 404], 'Calendar list failed (404).', true, true],
    ['cancel', [404, 200, 503], 'Calendar delete failed (503).', true, false],
    ['cancel', [404, 200, 403], 'Calendar delete failed (403).', true, true],
    ['cancel', [404, 200, 400], 'Calendar delete failed (400).', false, false],
    ['upsert', [404], 'Calendar insert failed (404).', true, true],
    // After a 409 it may be the event that is gone.
    ['upsert', [409, 404], 'Calendar patch failed (404).', true, false]
  ])(
    'the %s that gets %j is not done',
    async (action, statuses, message, retryable, calendarWide) => {
      await expect(
        client(fakeFetch(statuses).impl).project(
          request({ action: action as CalendarProjectionRequest['action'] })
        )
      ).rejects.toMatchObject({ message, retryable, calendarWide });
    }
  );

  it.each(['GET', 'DELETE'])(
    'a removal whose second look, the %s, gets no answer in time is tried again',
    async (hangs) => {
      const methods: string[] = [];
      const slow = new GoogleCalendarClient({
        calendarId: 'test-calendar@group.calendar.google.com',
        getAccessToken: () => Promise.resolve('fake-token'),
        fetchImpl: (_url, { method }) => {
          methods.push(method);
          return methods.length > 1 && method === hangs
            ? new Promise(() => undefined)
            : Promise.resolve({
                status: method === 'GET' ? 200 : 404,
                text: () => Promise.resolve('{}')
              });
        }
      });
      await expect(
        slow.project(request({ action: 'cancel' }), { timeoutMs: 20 })
      ).rejects.toMatchObject({ retryable: true });
      expect(methods.at(-1)).toBe(hangs);
    }
  );

  it('408／429／5xx 與 401／403 可重試；400／422 不可重試', async () => {
    const retryableOf = async (status: number, action: 'upsert' | 'cancel') =>
      (
        await codeOf(() =>
          client(fakeFetch([status]).impl).project(request({ action }))
        )
      ).retryable;

    expect(await retryableOf(408, 'upsert')).toBe(true);
    expect(await retryableOf(500, 'upsert')).toBe(true);
    expect(await retryableOf(503, 'cancel')).toBe(true);
    expect(await retryableOf(429, 'upsert')).toBe(true);
    expect(await retryableOf(403, 'upsert')).toBe(true);
    expect(await retryableOf(400, 'upsert')).toBe(false);
    expect(await retryableOf(422, 'cancel')).toBe(false);
  });

  it.each(['userRateLimitExceeded', 'rateLimitExceeded', 'quotaExceeded'])(
    '403 %s 依官方語意套用退避重試',
    async (reason) => {
      const result = await codeOf(() =>
        client(fakeFetch([403], [calendarErrorBody(reason)]).impl).project(
          request()
        )
      );
      expect(result.retryable).toBe(true);
    }
  );

  it('keeps a 403 about one event out of the calendar-wide faults', async () => {
    await expect(
      client(
        fakeFetch([403], [calendarErrorBody('forbiddenForNonOrganizer')]).impl
      ).project(request())
    ).rejects.toMatchObject({ retryable: true, calendarWide: false });
  });

  it('403 非配額錯誤與無效本文可重試，並標為整本日曆的問題', async () => {
    for (const body of [
      calendarErrorBody('insufficientPermissions'),
      'not-json'
    ])
      await expect(
        client(fakeFetch([403], [body]).impl).project(request())
      ).rejects.toMatchObject({ retryable: true, calendarWide: true });
  });

  it('keeps the meaning of a rate-limit 403 and of 400', async () => {
    const limited = fakeFetch([403], [calendarErrorBody('rateLimitExceeded')]);
    await expect(client(limited.impl).project(request())).rejects.toMatchObject(
      { retryable: true, calendarWide: false }
    );
    await expect(
      client(fakeFetch([400]).impl).project(request())
    ).rejects.toMatchObject({ retryable: false, calendarWide: false });
  });

  function expiringTokens(statuses: number[]) {
    const { impl, calls } = fakeFetch(statuses);
    const rejected: (string | undefined)[] = [];
    let issued = 1;
    const calendar = new GoogleCalendarClient({
      calendarId: 'test-calendar@group.calendar.google.com',
      getAccessToken: (_signal, stale) => {
        rejected.push(stale);
        if (stale === `token_${issued}`) issued += 1;
        return Promise.resolve(`token_${issued}`);
      },
      fetchImpl: impl
    });
    const tokens = () => calls.map((call) => call.headers?.['Authorization']);
    return { calendar, calls, rejected, tokens };
  }

  it.each(['upsert', 'cancel'] as const)(
    'renews a rejected token once and retries the %s',
    async (action) => {
      const { calendar, rejected, tokens } = expiringTokens([401, 200]);
      await calendar.project(request({ action }));
      expect(tokens()).toEqual(['Bearer token_1', 'Bearer token_2']);
      expect(rejected).toEqual([undefined, 'token_1']);
    }
  );

  it('recovers when the call after a renewal still holds the old token', async () => {
    const { calendar, tokens } = expiringTokens([401, 409, 401, 200]);
    await calendar.project(request());
    expect(tokens()).toEqual(
      ['1', '2', '1', '2'].map((n) => `Bearer token_${n}`)
    );
  });

  it('retries a takeover request with a renewed token too', async () => {
    const { calendar, tokens } = expiringTokens([401, 404, 200, 404]);
    await expect(calendar.getEvent(calendar.calendarId, KEY)).resolves.toEqual({
      kind: 'not_found'
    });
    expect(tokens()).toEqual(
      ['1', '2', '2', '2'].map((n) => `Bearer token_${n}`)
    );
  });

  it('gives up after the second 401 as a calendar-wide, retryable fault', async () => {
    const { calendar, calls } = expiringTokens([401, 401, 401]);
    await expect(calendar.project(request())).rejects.toMatchObject({
      message: 'Calendar insert failed (401).',
      retryable: true,
      calendarWide: true
    });
    expect(calls).toHaveLength(2);
  });

  it('keeps the classification of a failed token renewal', async () => {
    const calendar = new GoogleCalendarClient({
      calendarId: 'test-calendar@group.calendar.google.com',
      getAccessToken: (_signal, stale) =>
        stale === undefined
          ? Promise.resolve('token_1')
          : Promise.reject(
              new CalendarError('Token exchange failed (403).', true, true)
            ),
      fetchImpl: fakeFetch([401]).impl
    });
    await expect(calendar.project(request())).rejects.toMatchObject({
      message: 'Token exchange failed (403).',
      calendarWide: true
    });
  });

  it('asks Google to mail nobody on insert, patch and delete', async () => {
    const written = fakeFetch([409, 200, 204]);
    await client(written.impl).project(request());
    await client(written.impl).project(request({ action: 'cancel' }));
    expect(
      written.calls.map((call) => [
        call.method,
        new URL(call.url).searchParams.get('sendUpdates')
      ])
    ).toEqual([
      ['POST', 'none'],
      ['PATCH', 'none'],
      ['DELETE', 'none']
    ]);
  });

  it.each(['service-account', 'cloud-adc'])(
    'drops the cached %s token once Google has rejected it',
    async (kind) => {
      const { impl, calls } = fakeFetch(
        [200, 200],
        ['token_1', 'token_2'].map((token) =>
          JSON.stringify({ access_token: token, expires_in: 3600 })
        )
      );
      const provider =
        kind === 'cloud-adc'
          ? createCloudAdcTokenProvider(impl)
          : createServiceAccountTokenProvider(
              JSON.stringify(SERVICE_ACCOUNT),
              impl
            );
      await expect(provider()).resolves.toBe('token_1');
      await expect(provider(undefined, 'token_1')).resolves.toBe('token_2');
      // A second caller holding the old token gets the new one from the cache.
      await expect(provider(undefined, 'token_1')).resolves.toBe('token_2');
      expect(calls).toHaveLength(2);
    }
  );

  it('網路層錯誤可重試', async () => {
    const throwing = (
      _url: string,
      _init: {
        method: string;
        headers: Record<string, string>;
        body?: string;
        signal?: AbortSignal;
      }
    ): Promise<{ status: number; text: () => Promise<string> }> =>
      Promise.reject(new Error('ECONNRESET'));
    const result = await codeOf(() => client(throwing).project(request()));
    expect(result.retryable).toBe(true);
  });

  it('Calendar HTTP 超時會中止並歸為可重試', async () => {
    const timedClient = new GoogleCalendarClient({
      calendarId: 'test-calendar@group.calendar.google.com',
      getAccessToken: () => Promise.resolve('fake-token'),
      fetchImpl: abortingFetch,
      requestTimeoutMs: 5
    });
    await expect(timedClient.project(request())).rejects.toMatchObject({
      message: 'Calendar request failed.',
      retryable: true
    });
  });

  it('cold token、insert 409 與 patch 共用一個短於租約的總 deadline', async () => {
    const calls: Call[] = [];
    const stagedFetch = (
      url: string,
      init: {
        method: string;
        headers: Record<string, string>;
        body?: string;
        signal?: AbortSignal;
      }
    ): Promise<{ status: number; text: () => Promise<string> }> => {
      calls.push({
        url,
        method: init.method,
        body: init.body,
        signal: init.signal
      });
      if (url === 'https://oauth2.googleapis.com/token')
        return Promise.resolve({
          status: 200,
          text: () =>
            Promise.resolve(
              JSON.stringify({ access_token: 'cold-token', expires_in: 3600 })
            )
        });
      if (init.method === 'POST')
        return Promise.resolve({
          status: 409,
          text: () => Promise.resolve('{}')
        });
      return abortingFetch(url, init);
    };
    const provider = createServiceAccountTokenProvider(
      JSON.stringify(SERVICE_ACCOUNT),
      stagedFetch,
      Date.now,
      60_000
    );
    const deadlineClient = new GoogleCalendarClient({
      calendarId: 'test-calendar@group.calendar.google.com',
      getAccessToken: provider,
      fetchImpl: stagedFetch,
      requestTimeoutMs: 60_000,
      projectionTimeoutMs: 60_000
    });

    await expect(
      deadlineClient.project(request(), { timeoutMs: 250 })
    ).rejects.toMatchObject({
      message: 'Calendar request failed.',
      retryable: true
    });
    expect(
      calls.map(({ url, method }) => ({
        target: url.includes('oauth2') ? 'token' : 'calendar',
        method
      }))
    ).toEqual([
      { target: 'token', method: 'POST' },
      { target: 'calendar', method: 'POST' },
      { target: 'calendar', method: 'PATCH' }
    ]);
    expect(calls.every((call) => call.signal?.aborted === true)).toBe(true);
  });

  it('租約訊號已過期時不取得 token、也不發 Calendar HTTP', async () => {
    let tokenCalls = 0;
    const { impl, calls } = fakeFetch([200]);
    const deadlineClient = new GoogleCalendarClient({
      calendarId: 'test-calendar@group.calendar.google.com',
      getAccessToken: () => {
        tokenCalls += 1;
        return Promise.resolve('fake-token');
      },
      fetchImpl: impl
    });
    const expired = new AbortController();
    expired.abort();

    await expect(
      deadlineClient.project(request(), {
        timeoutMs: 30_000,
        signal: expired.signal
      })
    ).rejects.toMatchObject({
      message: 'Calendar projection deadline exceeded.',
      retryable: true
    });
    expect(tokenCalls).toBe(0);
    expect(calls).toEqual([]);
  });

  it('拒絕會吃掉 worker 租約安全餘裕的總 deadline', () => {
    expect(
      () =>
        new GoogleCalendarClient({
          calendarId: 'test-calendar@group.calendar.google.com',
          getAccessToken: () => Promise.resolve('fake-token'),
          fetchImpl: fakeFetch([200]).impl,
          projectionTimeoutMs: 110_001
        })
    ).toThrow(/stays below the worker lease/u);
  });
});

describe('GoogleCalendarClient.readEventState', () => {
  const read = (status: number, body?: unknown) => {
    const { impl, calls } = fakeFetch(
      [status],
      [typeof body === 'string' ? body : JSON.stringify(body ?? null)]
    );
    return { state: client(impl).readEventState(KEY), calls };
  };

  it('reads the event with its version, time and markers, and no title', async () => {
    const event = {
      id: KEY,
      etag: '"3"',
      status: 'confirmed',
      start: { dateTime: '2030-01-02T04:00:00.000Z' },
      end: { dateTime: '2030-01-02T04:30:00.000Z' },
      extendedProperties: { private: { beauessenceLinkId: 'appointment_001' } }
    };
    const { state, calls } = read(200, { ...event, summary: 'A17' });
    expect(await state).toEqual(event);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: 'GET', body: undefined });
    expect(calls[0]!.url).toContain(`/events/${KEY}`);
  });

  it.each([
    ['with its version', { etag: '"4"' }, { etag: '"4"' }],
    ['without a version', {}, {}],
    ['with a blank version', { etag: ' ' }, {}]
  ])('reads a deleted event %s', async (_, given, expected) => {
    const { state } = read(200, { id: KEY, status: 'cancelled', ...given });
    expect(await state).toEqual({ id: KEY, status: 'cancelled', ...expected });
  });

  it.each([404, 410])(
    'counts an unknown event as deleted: %i',
    async (code) => {
      expect(await read(code).state).toEqual({ id: KEY, status: 'cancelled' });
    }
  );

  it.each([
    ['no event', null],
    ['no JSON', '{'],
    ['another event', { id: 'other', etag: '"3"', status: 'confirmed' }],
    ['no status', { id: KEY, etag: '"3"' }],
    ['a live event without a version', { id: KEY, status: 'confirmed' }]
  ])('takes nothing from an answer with %s', async (_, body) => {
    await expect(read(200, body).state).rejects.toMatchObject({
      name: 'CalendarError',
      retryable: true
    });
  });

  it.each([
    [400, false],
    [403, true],
    [429, true],
    [500, true]
  ])('fails like every other request: %i', async (status, retryable) => {
    expect(await codeOf(() => read(status).state)).toEqual({ retryable });
  });
});

describe('createCalendarPort', () => {
  it('沒有憑證時回退到假日曆，不會意外對外呼叫', () => {
    expect(createCalendarPort({})).toBeInstanceOf(InMemoryCalendar);
    expect(
      createCalendarPort({ GOOGLE_CALENDAR_INTEGRATION_MODE: 'disabled' })
    ).toBeInstanceOf(InMemoryCalendar);
  });

  it('半套憑證或停用模式夾帶憑證時直接失敗', () => {
    expect(() =>
      createCalendarPort({
        GOOGLE_CALENDAR_INTEGRATION_MODE: 'test',
        GOOGLE_CALENDAR_ID: 'only-id'
      })
    ).toThrow(/CLOUD_ADC or GOOGLE_SERVICE_ACCOUNT_JSON/u);
    expect(() =>
      createCalendarPort({
        GOOGLE_CALENDAR_INTEGRATION_MODE: 'test',
        GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify(SERVICE_ACCOUNT)
      })
    ).toThrow(/GOOGLE_CALENDAR_ID/u);
    expect(() =>
      createCalendarPort({
        GOOGLE_CALENDAR_ID: 'test-calendar',
        GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify(SERVICE_ACCOUNT)
      })
    ).toThrow(/INTEGRATION_MODE is disabled/u);
  });

  it('只有明確 test 模式且兩個 env 齊備時回傳真實用戶端', () => {
    const port = createCalendarPort({
      GOOGLE_CALENDAR_INTEGRATION_MODE: 'test',
      GOOGLE_CALENDAR_ID: 'test-calendar',
      GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify(SERVICE_ACCOUNT)
    });
    expect(port).toBeInstanceOf(GoogleCalendarClient);
  });

  it('未知整合模式直接失敗', () => {
    expect(() =>
      createCalendarPort({ GOOGLE_CALENDAR_INTEGRATION_MODE: 'production' })
    ).toThrow(/must be disabled or test/u);
  });

  it('Stage F CLOUD_ADC 不需要金鑰 JSON 或 GOOGLE_APPLICATION_CREDENTIALS', () => {
    const port = createCalendarPort({
      GOOGLE_CALENDAR_INTEGRATION_MODE: 'test',
      GOOGLE_CALENDAR_AUTH: CALENDAR_AUTH_CLOUD_ADC,
      GOOGLE_CALENDAR_ID: 'test-calendar'
    });
    expect(port).toBeInstanceOf(GoogleCalendarClient);
    expect(() =>
      createCalendarPort({
        GOOGLE_CALENDAR_INTEGRATION_MODE: 'test',
        GOOGLE_CALENDAR_AUTH: CALENDAR_AUTH_CLOUD_ADC,
        GOOGLE_CALENDAR_ID: 'test-calendar',
        GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify(SERVICE_ACCOUNT)
      })
    ).toThrow(/forbids GOOGLE_SERVICE_ACCOUNT_JSON/u);
    expect(() =>
      createCalendarPort({
        GOOGLE_CALENDAR_INTEGRATION_MODE: 'test',
        GOOGLE_CALENDAR_AUTH: CALENDAR_AUTH_CLOUD_ADC,
        GOOGLE_CALENDAR_ID: 'test-calendar',
        GOOGLE_APPLICATION_CREDENTIALS: '/var/secrets/key.json'
      })
    ).toThrow(/forbids GOOGLE_APPLICATION_CREDENTIALS/u);
  });
});

describe('createServiceAccountTokenProvider', () => {
  it('拒絕非服務帳號、無效金鑰與非官方 token_uri', () => {
    expect(() =>
      createServiceAccountTokenProvider(
        JSON.stringify({ ...SERVICE_ACCOUNT, type: 'authorized_user' })
      )
    ).toThrow(/type must be service_account/u);
    expect(() =>
      createServiceAccountTokenProvider(
        JSON.stringify({ ...SERVICE_ACCOUNT, private_key: 'not-a-key' })
      )
    ).toThrow(/PKCS#8 private_key/u);
    expect(() =>
      createServiceAccountTokenProvider(
        JSON.stringify({
          ...SERVICE_ACCOUNT,
          // A real header and footer around a body that is not a key.
          private_key: TEST_PRIVATE_KEY.replace(/\n[^-]+\n/u, '\nMIIfake\n')
        })
      )
    ).toThrow(/valid RSA private key/u);
    expect(() =>
      createServiceAccountTokenProvider(
        JSON.stringify({
          ...SERVICE_ACCOUNT,
          token_uri: 'https://example.invalid/token'
        })
      )
    ).toThrow(/official Google OAuth endpoint/u);
  });

  it('只呼叫官方 token endpoint，JWT audience 亦固定為官方 endpoint', async () => {
    const { impl, calls } = fakeFetch(
      [200],
      [JSON.stringify({ access_token: 'token-123', expires_in: 3600 })]
    );
    const provider = createServiceAccountTokenProvider(
      JSON.stringify(SERVICE_ACCOUNT),
      impl,
      () => Date.UTC(2030, 0, 1)
    );

    await expect(provider()).resolves.toBe('token-123');
    expect(calls[0]?.url).toBe('https://oauth2.googleapis.com/token');
    const body = new URLSearchParams(calls[0]?.body);
    const assertion = body.get('assertion') ?? '';
    const encodedClaims = assertion.split('.')[1] ?? '';
    const claims = JSON.parse(
      Buffer.from(encodedClaims, 'base64url').toString('utf8')
    );
    expect(claims.aud).toBe('https://oauth2.googleapis.com/token');
  });

  // scope 先前只存在於一個常數裡，沒有任何測試看著它——改寬了不會有人發現。
  // 這裡刻意用字面值而非匯入 CALENDAR_SCOPE 比對：匯入的話，把常數改成
  // `auth/calendar` 兩邊會一起變，測試照樣綠，等於沒有守住任何東西。
  it('JWT 只請求 calendar.events，不得放寬成整本日曆的 calendar scope', async () => {
    const { impl, calls } = fakeFetch(
      [200],
      [JSON.stringify({ access_token: 'token-123', expires_in: 3600 })]
    );
    const provider = createServiceAccountTokenProvider(
      JSON.stringify(SERVICE_ACCOUNT),
      impl,
      () => Date.UTC(2030, 0, 1)
    );

    await expect(provider()).resolves.toBe('token-123');
    const assertion =
      new URLSearchParams(calls[0]?.body).get('assertion') ?? '';
    const claims = JSON.parse(
      Buffer.from(assertion.split('.')[1] ?? '', 'base64url').toString('utf8')
    );

    expect(claims.scope).toBe(
      'https://www.googleapis.com/auth/calendar.events'
    );
    // 這個用戶端只 insert／patch／delete 事件，永遠不需要分享或永久刪除整本日曆。
    expect(claims.scope).not.toBe('https://www.googleapis.com/auth/calendar');
    expect(CALENDAR_SCOPE).toBe(claims.scope);
  });

  // CAL-PILOT 的兩個身分要各自不同的 scope，所以這個參數是安全相關的：
  // 傳進去的值必須真的出現在簽出的 JWT 裡，不能被預設值默默蓋掉。
  it('傳入的 scope 會真的出現在 JWT claims 裡', async () => {
    const { impl, calls } = fakeFetch(
      [200],
      [JSON.stringify({ access_token: 'token-123', expires_in: 3600 })]
    );
    const readonlyScope =
      'https://www.googleapis.com/auth/calendar.events.readonly';
    const provider = createServiceAccountTokenProvider(
      JSON.stringify(SERVICE_ACCOUNT),
      impl,
      () => Date.UTC(2030, 0, 1),
      undefined,
      readonlyScope
    );

    await expect(provider()).resolves.toBe('token-123');
    const assertion =
      new URLSearchParams(calls[0]?.body).get('assertion') ?? '';
    const claims = JSON.parse(
      Buffer.from(assertion.split('.')[1] ?? '', 'base64url').toString('utf8')
    );

    expect(claims.scope).toBe(readonlyScope);
    // 預設值不得覆蓋呼叫端明確指定的 scope。
    expect(claims.scope).not.toBe(CALENDAR_SCOPE);
  });

  it('拒絕非 https 的 scope', () => {
    expect(() =>
      createServiceAccountTokenProvider(
        JSON.stringify(SERVICE_ACCOUNT),
        undefined,
        undefined,
        undefined,
        'calendar.events'
      )
    ).toThrowError(/scope/iu);
  });

  it.each([
    ['non-JSON', 'not-json'],
    ['missing token', JSON.stringify({ expires_in: 3600 })],
    ['empty token', JSON.stringify({ access_token: '', expires_in: 3600 })],
    [
      'missing expiry',
      JSON.stringify({ access_token: 'token-without-expiry' })
    ],
    ['short expiry', JSON.stringify({ access_token: 'token', expires_in: 60 })],
    [
      'non-integer expiry',
      JSON.stringify({ access_token: 'token', expires_in: 3600.5 })
    ]
  ])('拒絕異常 token 回應：%s', async (_label, body) => {
    const provider = createServiceAccountTokenProvider(
      JSON.stringify(SERVICE_ACCOUNT),
      fakeFetch([200], [body]).impl
    );
    await expect(provider()).rejects.toBeInstanceOf(CalendarError);
  });

  it('把 token endpoint 的網路失敗歸為可重試且不洩漏底層訊息', async () => {
    const provider = createServiceAccountTokenProvider(
      JSON.stringify(SERVICE_ACCOUNT),
      () => Promise.reject(new Error('secret upstream detail'))
    );
    await expect(provider()).rejects.toMatchObject({
      message: 'Token exchange request failed.',
      retryable: true
    });
  });

  it.each([408, 429, 500, 503])(
    '把 token endpoint 暫時性 HTTP %s 歸為可重試',
    async (status) => {
      const provider = createServiceAccountTokenProvider(
        JSON.stringify(SERVICE_ACCOUNT),
        fakeFetch([status]).impl
      );
      await expect(provider()).rejects.toMatchObject({ retryable: true });
    }
  );

  it('把 token endpoint 永久性 HTTP 400 歸為不可重試', async () => {
    const provider = createServiceAccountTokenProvider(
      JSON.stringify(SERVICE_ACCOUNT),
      fakeFetch([400]).impl
    );
    await expect(provider()).rejects.toMatchObject({ retryable: false });
  });

  it.each([401, 403])(
    'treats token endpoint HTTP %s as a calendar-wide, retryable fault',
    async (status) => {
      const provider = createServiceAccountTokenProvider(
        JSON.stringify(SERVICE_ACCOUNT),
        fakeFetch([status]).impl
      );
      await expect(provider()).rejects.toMatchObject({
        retryable: true,
        calendarWide: true
      });
    }
  );

  it('token HTTP 超時會中止並歸為可重試', async () => {
    const provider = createServiceAccountTokenProvider(
      JSON.stringify(SERVICE_ACCOUNT),
      abortingFetch,
      Date.now,
      5
    );
    await expect(provider()).rejects.toMatchObject({
      message: 'Token exchange request failed.',
      retryable: true
    });
  });

  it('拒絕可能跨過 worker 租約的 HTTP timeout', () => {
    expect(() =>
      createServiceAccountTokenProvider(
        JSON.stringify(SERVICE_ACCOUNT),
        fakeFetch([200]).impl,
        Date.now,
        60_001
      )
    ).toThrow(/between 1 and 60000 milliseconds/u);
  });
});

describe('createCloudAdcTokenProvider', () => {
  const SECRET_TOKEN = 'adc-access-token-never-log-this';

  it('reads a short-lived token from the metadata server with calendar.events scope', async () => {
    const { impl, calls } = fakeFetch(
      [200],
      [JSON.stringify({ access_token: SECRET_TOKEN, expires_in: 3600 })]
    );
    const provider = createCloudAdcTokenProvider(impl, () =>
      Date.UTC(2030, 0, 1)
    );
    const captured = captureConsoleMessages();
    try {
      await expect(provider()).resolves.toBe(SECRET_TOKEN);
    } finally {
      captured.restore();
    }
    expect(calls[0]?.method).toBe('GET');
    expect(calls[0]?.headers?.['Metadata-Flavor']).toBe('Google');
    expect(calls[0]?.url).toBe(
      `${METADATA_TOKEN_URL}?scopes=${encodeURIComponent(
        'https://www.googleapis.com/auth/calendar.events'
      )}`
    );
    expect(JSON.stringify(calls)).not.toContain(SECRET_TOKEN);
    expect(captured.messages.join('\n')).not.toContain(SECRET_TOKEN);
    expect(calls[0]?.url).not.toContain('auth%2Fcalendar%3F');
    expect(decodeURIComponent(calls[0]?.url ?? '')).toContain(
      'auth/calendar.events'
    );
  });

  it('does not require GOOGLE_APPLICATION_CREDENTIALS or a key JSON file', async () => {
    const { impl } = fakeFetch(
      [200],
      [JSON.stringify({ access_token: SECRET_TOKEN, expires_in: 3600 })]
    );
    const provider = createCloudAdcTokenProvider(impl);
    await expect(provider()).resolves.toBe(SECRET_TOKEN);
    expect(process.env['GOOGLE_APPLICATION_CREDENTIALS']).toBeUndefined();
  });

  it('keeps token failures opaque and never includes the access token', async () => {
    const provider = createCloudAdcTokenProvider(() =>
      Promise.reject(new Error(`upstream ${SECRET_TOKEN}`))
    );
    await expect(provider()).rejects.toMatchObject({
      message: 'Token exchange request failed.',
      retryable: true
    });
    try {
      await provider();
    } catch (error) {
      expect(String(error)).not.toContain(SECRET_TOKEN);
    }
  });

  it('invalid metadata JSON fails closed without logging the body', async () => {
    const provider = createCloudAdcTokenProvider(
      fakeFetch([200], ['not-json']).impl
    );
    await expect(provider()).rejects.toMatchObject({
      message: 'Token response was not valid JSON.',
      retryable: false
    });
  });
});

describe('GoogleCalendarClient.ready', () => {
  const SECRET_TOKEN = 'ready-access-token-never-log-this';

  it('proves token access without logging the credential', async () => {
    const captured = captureConsoleMessages();
    try {
      const readyClient = new GoogleCalendarClient({
        calendarId: 'test-calendar@group.calendar.google.com',
        getAccessToken: () => Promise.resolve(SECRET_TOKEN),
        fetchImpl: fakeFetch([200]).impl
      });
      await expect(readyClient.ready()).resolves.toBeUndefined();
    } finally {
      captured.restore();
    }
    expect(captured.messages.join('\n')).not.toContain(SECRET_TOKEN);
  });

  it('fails closed when Calendar token access is unavailable', async () => {
    const readyClient = new GoogleCalendarClient({
      calendarId: 'test-calendar@group.calendar.google.com',
      getAccessToken: () =>
        Promise.reject(
          new CalendarError('Token exchange failed (401).', false)
        ),
      fetchImpl: fakeFetch([200]).impl
    });
    await expect(readyClient.ready()).rejects.toMatchObject({
      message: 'Token exchange failed (401).',
      retryable: false
    });
  });
});
