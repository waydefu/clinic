import type { Firestore } from 'firebase-admin/firestore';
import { once } from 'node:events';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';

import {
  CALENDAR_INVARIANT_RUNS_COLLECTION,
  type CalendarInvariantRun
} from './calendar-invariants.js';
import { GoogleCalendarClient } from './google-calendar.js';
import { createInternalTestOutboxServer } from './internal-test-outbox-main.js';
import { createInternalTestOutboxRuntime } from './internal-test-outbox-runtime.js';

const EMPTY = {
  pending: 0,
  inProgress: 0,
  deadLettered: 0,
  oldestPendingAgeSeconds: 0
};

function send(
  port: number,
  method: 'GET' | 'POST',
  path: string,
  headers: Record<string, string> = {}
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { hostname: '127.0.0.1', port, path, method, headers },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk) => chunks.push(chunk as Buffer));
        response.on('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8')
          })
        );
      }
    );
    req.on('error', reject);
    req.end();
  });
}

const run: CalendarInvariantRun = {
  schemaVersion: 1,
  trigger: 'manual',
  startedAt: '2026-12-20T02:00:00.000Z',
  completedAt: '2026-12-20T02:00:05.000Z',
  windowFromUtc: '2026-11-19T16:00:00.000Z',
  windowToUtc: '2027-04-18T16:00:00.000Z',
  incomplete: false,
  passed: true,
  results: [
    { code: 'one_main_event', checked: 3, violations: 0, inProgress: 0 }
  ],
  purgeAt: '2027-01-19T02:00:05.000Z'
};

async function call(
  runtime: Parameters<typeof createInternalTestOutboxServer>[0],
  method: 'GET' | 'POST' = 'POST',
  path = '/calendar/invariants',
  headers: Record<string, string> = {}
) {
  const server = createInternalTestOutboxServer(runtime);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    return await send(
      (server.address() as AddressInfo).port,
      method,
      path,
      headers
    );
  } finally {
    server.close();
    await once(server, 'close');
  }
}

describe('POST /calendar/invariants', () => {
  const base = {
    calendar: {},
    calendarReady: () => Promise.resolve(),
    inspect: () => Promise.resolve({ snapshot: EMPTY, alerts: [] }),
    run: () => Promise.reject(new Error('the drain must not run'))
  };
  it('returns the stored result, and does not run the drain', async () => {
    const reply = await call({
      ...base,
      checkInvariants: () => Promise.resolve(run)
    });
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.body)).toEqual(run);
  });
  it('labels the run the scheduler started', async () => {
    const triggers: unknown[] = [];
    const runtime = {
      ...base,
      checkInvariants: (trigger?: 'schedule' | 'manual') => {
        triggers.push(trigger);
        return Promise.resolve(run);
      }
    };
    await call(runtime, 'POST', '/calendar/invariants', {
      'X-CloudScheduler': 'true'
    });
    await call(runtime);
    expect(triggers).toEqual(['schedule', 'manual']);
  });
  it('is unavailable when no Calendar can be read', async () => {
    const reply = await call(base);
    expect(reply.status).toBe(503);
    expect(JSON.parse(reply.body)).toEqual({
      error: 'calendar_read_unavailable'
    });
  });
  it('is unavailable, not a pass, when the check itself fails', async () => {
    const reply = await call({
      ...base,
      checkInvariants: () => Promise.reject(new Error('store down'))
    });
    expect(reply.status).toBe(503);
    expect(JSON.parse(reply.body)).toEqual({ error: 'worker_unavailable' });
  });
});

describe('GET /health with the nightly result', () => {
  function db(latest: unknown): Firestore {
    const query = (name: string) => {
      const self = {
        where: () => self,
        orderBy: () => self,
        limit: () => self,
        get: () => {
          if (name !== CALENDAR_INVARIANT_RUNS_COLLECTION)
            return Promise.resolve({ docs: [], size: 0, empty: true });
          if (latest === 'unreachable')
            return Promise.reject(new Error('store down'));
          return Promise.resolve({
            docs: latest === undefined ? [] : [{ data: () => latest }]
          });
        }
      };
      return self;
    };
    return { collection: query } as unknown as Firestore;
  }
  async function health(latest: unknown, path: '/health' | '/ready') {
    const runtime = createInternalTestOutboxRuntime({
      db: db(latest),
      clock: () => '2026-12-20T03:00:00.000Z',
      maintenanceControl: {
        assertAvailable: () => Promise.resolve()
      } as never
    });
    const reply = await call(runtime, 'GET', path);
    const body = JSON.parse(reply.body) as { alerts?: { code: string }[] };
    return {
      status: reply.status,
      codes: body.alerts?.map((alert) => alert.code)
    };
  }
  it('shows a difference, an unreadable result and a stopped schedule', async () => {
    const codes = async (latest: unknown) => {
      // A weekday matter: it shows, and it never takes the worker out of service.
      expect((await health(latest, '/ready')).status).toBe(200);
      return health(latest, '/health');
    };
    expect(await codes(undefined)).toEqual({ status: 200, codes: [] });
    expect(await codes(run)).toEqual({ status: 200, codes: [] });
    for (const broken of [null, {}, { ...run, results: 'x' }, 'unreachable'])
      expect(await codes(broken)).toEqual({
        status: 200,
        codes: ['calendar_invariants_incomplete']
      });
    expect(await codes({ ...run, passed: false })).toEqual({
      status: 200,
      codes: ['calendar_invariants_violation']
    });
    expect(
      await codes({
        ...run,
        trigger: 'schedule',
        startedAt: '2026-12-18T02:00:00.000Z'
      })
    ).toEqual({ status: 200, codes: ['calendar_invariants_stale'] });
  });
});

describe('GoogleCalendarClient.listOurEvents', () => {
  function client(body: unknown) {
    const calls: { url: string; method: string }[] = [];
    return {
      calls,
      client: new GoogleCalendarClient({
        calendarId: 'cal_test@example.com',
        getAccessToken: () => Promise.resolve('token_synthetic'),
        fetchImpl: (url, init) => {
          calls.push({ url, method: init.method });
          return Promise.resolve({
            status: 200,
            text: () => Promise.resolve(JSON.stringify(body))
          });
        }
      })
    };
  }
  it('reads only: a GET for our events, with no title asked for', async () => {
    const { client: c, calls } = client({ items: [] });
    await c.listOurEvents({
      timeMin: '2026-11-19T16:00:00.000Z',
      timeMax: '2027-04-18T16:00:00.000Z',
      maxResults: 200
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe('GET');
    const url = new URL(calls[0]?.url ?? '');
    expect(url.pathname).toBe(
      '/calendar/v3/calendars/cal_test%40example.com/events'
    );
    expect(url.searchParams.get('privateExtendedProperty')).toBe(
      'beauessenceSource=clinic_db'
    );
    expect(url.searchParams.get('fields')).not.toMatch(
      /summary|description|attendees/u
    );
    expect(url.searchParams.get('sendUpdates')).toBeNull();
  });
  it('never takes an answer that is no list for an empty calendar', async () => {
    for (const body of [null, [], 'x', { error: { code: 500 } }, { items: {} }])
      await expect(
        client(body).client.listOurEvents({
          timeMin: 'a',
          timeMax: 'b',
          maxResults: 2
        })
      ).rejects.toThrow('unreadable body');
  });
  it('keeps the time, free flag and our markers, and no text', async () => {
    const { client: c } = client({
      nextPageToken: 'next_page',
      items: [
        {
          id: 'eventone',
          summary: 'must not be kept',
          start: { dateTime: '2026-12-25T10:00:00+08:00' },
          end: { dateTime: '2026-12-25T10:30:00+08:00' },
          transparency: 'transparent',
          extendedProperties: {
            private: {
              beauessenceSource: 'clinic_db',
              beauessenceLinkId: 'appt_a',
              beauessenceAppointmentStatus: 'cancelled'
            }
          }
        },
        {
          id: 'allday',
          start: { date: '2026-12-25' },
          end: { date: '2026-12-26' }
        }
      ]
    });
    const page = await c.listOurEvents({
      timeMin: 'a',
      timeMax: 'b',
      maxResults: 2
    });
    expect(page.nextPageToken).toBe('next_page');
    expect(page.events).toEqual([
      {
        id: 'eventone',
        startsAt: '2026-12-25T02:00:00.000Z',
        endsAt: '2026-12-25T02:30:00.000Z',
        transparency: 'transparent',
        ours: true,
        linkId: 'appt_a',
        statusMarker: 'cancelled'
      },
      {
        id: 'allday',
        startsAt: '',
        endsAt: '',
        transparency: 'opaque',
        ours: false
      }
    ]);
  });
});
