import { describe, expect, it, vi } from 'vitest';

import { deletionEtag } from './deletion-etag.js';
import {
  GoogleCalendarEventReader,
  GoogleCalendarEventWriter,
  GoogleCalendarSyncError,
  GoogleCalendarWatchClient,
  isRefusedCalendarRequest
} from './google-sync-client.js';
import {
  CalendarSyncEngine,
  CalendarSyncTokenExpiredError,
  type CalendarSyncRepository
} from './sync-engine.js';

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

/** No clinic record is gone: a marker always names one. */
const nothingReleased = () => Promise.resolve(false);

describe('GoogleCalendarEventReader', () => {
  it('pages the whole calendar without hiding events without our marker', async () => {
    const fetchImpl = vi.fn((_input: RequestInfo | URL, _init?: RequestInit) =>
      Promise.resolve(
        response({
          items: [
            {
              id: 'owned',
              extendedProperties: { private: { beauessenceLinkId: 'link_a' } }
            },
            { id: 'unmarked', recurrence: ['RRULE:FREQ=DAILY'] }
          ],
          nextPageToken: 'next-page'
        })
      )
    );
    const reader = new GoogleCalendarEventReader(
      'synthetic',
      () => Promise.resolve('synthetic-token'),
      fetchImpl
    );
    await expect(
      reader.listWholeCalendarInventory(2, 'page-a')
    ).resolves.toEqual({
      events: [
        { id: 'owned', linkId: 'link_a', recurring: false },
        { id: 'unmarked', recurring: true }
      ],
      nextPageToken: 'next-page'
    });
    const request = fetchImpl.mock.calls[0]?.[0];
    if (typeof request !== 'string') throw new Error('Expected URL string.');
    const url = new URL(request);
    expect(url.searchParams.get('maxResults')).toBe('2');
    expect(url.searchParams.get('pageToken')).toBe('page-a');
    expect(url.searchParams.get('singleEvents')).toBe('false');
    expect(url.searchParams.get('showDeleted')).toBe('true');
    expect(url.searchParams.has('privateExtendedProperty')).toBe(false);
    expect(url.searchParams.has('timeMin')).toBe(false);
    expect(url.searchParams.has('timeMax')).toBe(false);
  });

  it('fails closed on an oversized full-calendar page', async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(response({ items: [{ id: 'a' }, { id: 'b' }] }))
    );
    const reader = new GoogleCalendarEventReader(
      'synthetic',
      () => Promise.resolve('synthetic-token'),
      fetchImpl
    );
    await expect(reader.listWholeCalendarInventory(1)).rejects.toThrow(
      'exceeded its bound'
    );
  });

  it('reads a Firestore-designated original even without link metadata', async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(
        response({
          id: 'original',
          etag: '"v1"',
          status: 'confirmed',
          summary: 'synthetic',
          start: { dateTime: '2026-11-06T01:00:00Z' },
          end: { dateTime: '2026-11-06T01:30:00Z' }
        })
      )
    );
    const reader = new GoogleCalendarEventReader(
      'synthetic',
      () => Promise.resolve('synthetic-token'),
      fetchImpl
    );
    await expect(
      reader.getReconciliationOriginal('original', 'link_a', nothingReleased)
    ).resolves.toMatchObject({
      id: 'original',
      linkId: 'link_a',
      etag: '"v1"'
    });
  });

  describe('the version of a deletion that was listed without one', () => {
    const read = (reply: Response) => {
      const fetchImpl = vi.fn<typeof fetch>(() => Promise.resolve(reply));
      const version = new GoogleCalendarEventReader(
        'synthetic',
        () => Promise.resolve('synthetic-token'),
        fetchImpl
      ).getDeletedEventVersion('event/a');
      return { fetchImpl, version };
    };

    it('is what Google says when the event is read', async () => {
      const { fetchImpl, version } = read(
        response({ id: 'event/a', etag: '"v3"', status: 'cancelled' })
      );
      await expect(version).resolves.toBe('"v3"');
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      const [url, init] = fetchImpl.mock.calls[0]!;
      expect(url).toBe(
        'https://www.googleapis.com/calendar/v3/calendars/synthetic/events/event%2Fa'
      );
      expect(init?.method).toBe('GET');
    });

    it.each([
      ['an event that is back', { etag: '"v4"', status: 'confirmed' }],
      ['an event without a version', { status: 'cancelled' }],
      ['an event with a blank version', { etag: ' ', status: 'cancelled' }]
    ])('is unknown for %s', async (_, event) => {
      await expect(
        read(response({ id: 'event/a', ...event })).version
      ).resolves.toBeUndefined();
    });

    it.each([404, 410])('is unknown after a %i', async (status) => {
      await expect(
        read(new Response(null, { status })).version
      ).resolves.toBeUndefined();
    });

    // One event we may not read would otherwise stop every other one.
    it.each([400, 403])('is unknown after a refusal: %i', async (status) => {
      await expect(
        read(new Response(null, { status })).version
      ).resolves.toBeUndefined();
    });

    it.each([401, 408, 429, 500, 503])(
      'is not made up after a %i',
      async (status) => {
        await expect(
          read(new Response(null, { status })).version
        ).rejects.toMatchObject({ status });
      }
    );

    it('is not made up after a 403 for the usage limit', async () => {
      const body = { error: { errors: [{ reason: 'rateLimitExceeded' }] } };
      await expect(
        read(Response.json(body, { status: 403 })).version
      ).rejects.toMatchObject({ status: 403, usageLimited: true });
    });

    it('is not made up after an unreadable answer', async () => {
      await expect(read(new Response('{')).version).rejects.toThrow(
        'Google Calendar returned an invalid response.'
      );
    });
  });

  describe('an event that is read alone', () => {
    const read = (reply: Response) => {
      const fetchImpl = vi.fn<typeof fetch>(() => Promise.resolve(reply));
      const event = new GoogleCalendarEventReader(
        'synthetic',
        () => Promise.resolve('synthetic-token'),
        fetchImpl
      ).readEvent('event/a');
      return { fetchImpl, event };
    };
    const shown = {
      id: 'event/a',
      etag: '"v3"',
      status: 'confirmed',
      summary: 'synthetic',
      start: { dateTime: '2026-11-06T01:00:00Z' }
    };

    it('is what Google shows', async () => {
      const { fetchImpl, event } = read(response(shown));
      await expect(event).resolves.toEqual(shown);
      const [url, init] = fetchImpl.mock.calls[0]!;
      expect(url).toBe(
        'https://www.googleapis.com/calendar/v3/calendars/synthetic/events/event%2Fa'
      );
      expect(init?.method).toBe('GET');
    });

    it('is a deletion with our own version when Google gives none', async () => {
      await expect(
        read(response({ id: 'event/a', status: 'cancelled' })).event
      ).resolves.toEqual({
        id: 'event/a',
        etag: deletionEtag('event/a'),
        status: 'cancelled'
      });
    });

    it.each([404, 410])('is not found after a %i', async (status) => {
      await expect(read(new Response(null, { status })).event).resolves.toBe(
        'not_found'
      );
    });

    it.each([
      ['a 400', new Response(null, { status: 400 })],
      ['a 403', new Response(null, { status: 403 })],
      ['no version', response({ ...shown, etag: undefined })],
      ['no status', response({ ...shown, status: undefined })],
      ['another event', response({ ...shown, id: 'other' })]
    ])('is unreadable, and no deletion, after %s', async (_, reply) => {
      await expect(read(reply).event).resolves.toBe('unreadable');
    });

    it.each([401, 408, 429, 500, 503])(
      'is a failure after a %i',
      async (status) => {
        await expect(
          read(new Response(null, { status })).event
        ).rejects.toMatchObject({ status });
      }
    );

    it('is a failure after a 403 for the usage limit, and after no JSON', async () => {
      const body = { error: { errors: [{ reason: 'rateLimitExceeded' }] } };
      await expect(
        read(Response.json(body, { status: 403 })).event
      ).rejects.toMatchObject({ status: 403, usageLimited: true });
      await expect(read(new Response('{')).event).rejects.toThrow(
        'Google Calendar returned an invalid response.'
      );
    });
  });

  it('rejects a returned original with a different ID', async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(
        response({ id: 'other', etag: '"v1"', status: 'cancelled' })
      )
    );
    const reader = new GoogleCalendarEventReader(
      'synthetic',
      () => Promise.resolve('synthetic-token'),
      fetchImpl
    );
    await expect(
      reader.getReconciliationOriginal('original', 'link_a', nothingReleased)
    ).rejects.toThrow();
  });

  it.each([
    ['confirmed', '"v1"'],
    ['cancelled', '"v2"']
  ])(
    'reads a %s original whose marker names a record that is gone as unmarked',
    async (status, etag) => {
      const reader = new GoogleCalendarEventReader(
        'synthetic',
        () => Promise.resolve('synthetic-token'),
        () =>
          Promise.resolve(
            response({
              id: 'original',
              etag,
              status,
              summary: 'synthetic',
              start: { dateTime: '2026-11-06T01:00:00Z' },
              end: { dateTime: '2026-11-06T01:30:00Z' },
              extendedProperties: { private: { beauessenceLinkId: 'old_link' } }
            })
          )
      );
      const isReleasedLink = vi.fn((link: string) =>
        Promise.resolve(link === 'old_link')
      );
      const event = await reader.getReconciliationOriginal(
        'original',
        'link_a',
        isReleasedLink
      );
      expect(event).toMatchObject({ id: 'original', linkId: 'link_a', etag });
      expect(event).not.toHaveProperty('linkMarker');
      expect(isReleasedLink).toHaveBeenCalledTimes(1);
    }
  );

  it('returns a returned original with another link as an unreadable event, not an error', async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(
        response({
          id: 'original',
          etag: '"v1"',
          status: 'cancelled',
          extendedProperties: { private: { beauessenceLinkId: 'other_link' } }
        })
      )
    );
    const reader = new GoogleCalendarEventReader(
      'synthetic',
      () => Promise.resolve('synthetic-token'),
      fetchImpl
    );
    await expect(
      reader.getReconciliationOriginal('original', 'link_a', nothingReleased)
    ).resolves.toMatchObject({ id: 'original', linkId: '', etag: '' });
  });

  it('reads a strict paginated reconciliation inventory by link', async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(
        response({
          items: [
            {
              id: 'event-a',
              etag: '"v1"',
              status: 'confirmed',
              summary: 'synthetic',
              start: { dateTime: '2026-11-06T01:00:00Z' },
              end: { dateTime: '2026-11-06T01:30:00Z' },
              creator: { email: 'worker@synthetic.invalid' },
              extendedProperties: { private: { beauessenceLinkId: 'link_a' } }
            }
          ],
          nextPageToken: 'next-page'
        })
      )
    );
    const reader = new GoogleCalendarEventReader(
      'synthetic',
      () => Promise.resolve('synthetic-token'),
      fetchImpl
    );
    await expect(
      reader.listReconciliationEvents('link_a', 'page-a')
    ).resolves.toEqual({
      events: [
        {
          id: 'event-a',
          etag: '"v1"',
          status: 'confirmed',
          title: 'synthetic',
          linkId: 'link_a',
          linkMarker: 'link_a',
          creatorEmail: 'worker@synthetic.invalid',
          startsAt: '2026-11-06T01:00:00Z',
          endsAt: '2026-11-06T01:30:00Z',
          transparency: 'opaque'
        }
      ],
      nextPageToken: 'next-page'
    });
    const url = new URL(String(fetchImpl.mock.calls[0]?.[0]));
    expect(url.searchParams.get('privateExtendedProperty')).toBe(
      'beauessenceLinkId=link_a'
    );
    expect(url.searchParams.get('pageToken')).toBe('page-a');
    expect(url.searchParams.get('showDeleted')).toBe('true');
    expect(url.searchParams.has('timeMin')).toBe(false);
    expect(url.searchParams.has('timeMax')).toBe(false);
  });

  it('reads an event Google marked free as free', async () => {
    const reader = new GoogleCalendarEventReader(
      'synthetic',
      () => Promise.resolve('synthetic-token'),
      vi.fn(() =>
        Promise.resolve(
          response({
            items: [
              {
                id: 'event-a',
                etag: '"v1"',
                status: 'confirmed',
                summary: '取消｜synthetic',
                transparency: 'transparent',
                start: { dateTime: '2026-11-06T01:00:00Z' },
                end: { dateTime: '2026-11-06T01:30:00Z' },
                extendedProperties: {
                  private: { beauessenceLinkId: 'link_a' }
                }
              }
            ]
          })
        )
      )
    );
    await expect(
      reader.listReconciliationEvents('link_a')
    ).resolves.toMatchObject({ events: [{ transparency: 'transparent' }] });
  });

  it.each([
    { id: 'event-a', etag: '"v1"', status: 'cancelled' },
    {
      id: 'event-a',
      etag: 'W/"v1"',
      status: 'cancelled',
      extendedProperties: { private: { beauessenceLinkId: 'link_a' } }
    }
  ])(
    'returns one unreadable reconciliation event for a conflict instead of failing the page: %j',
    async (item: unknown) => {
      const reader = new GoogleCalendarEventReader(
        'synthetic',
        () => Promise.resolve('synthetic-token'),
        vi.fn(() => Promise.resolve(response({ items: [item] })))
      );
      await expect(
        reader.listReconciliationEvents('link_a')
      ).resolves.toMatchObject({
        events: [{ id: 'event-a', linkId: '', etag: '' }]
      });
    }
  );

  it('accepts an all-day event that carries only a date', async () => {
    const reader = new GoogleCalendarEventReader(
      'synthetic',
      () => Promise.resolve('synthetic-token'),
      vi.fn(() =>
        Promise.resolve(
          response({
            items: [
              {
                id: 'event-day',
                etag: '"v1"',
                status: 'confirmed',
                summary: '[忙碌] 其他',
                start: { date: '2026-11-06' },
                end: { date: '2026-11-07' },
                extendedProperties: {
                  private: { beauessenceLinkId: 'link_a' }
                }
              },
              { id: 'event-bad', etag: '"v1"', status: 'confirmed' }
            ]
          })
        )
      )
    );
    const page = await reader.listReconciliationEvents('link_a');
    expect(page.events[0]).toMatchObject({
      id: 'event-day',
      linkId: 'link_a',
      startsAt: '2026-11-06',
      endsAt: '2026-11-07'
    });
    expect(page.events[1]).toMatchObject({ id: 'event-bad', linkId: '' });
  });

  it('marks one whole-calendar event with an unreadable link instead of failing the page', async () => {
    const reader = new GoogleCalendarEventReader(
      'synthetic',
      () => Promise.resolve('synthetic-token'),
      vi.fn(() =>
        Promise.resolve(
          response({
            items: [
              {
                id: 'odd',
                extendedProperties: { private: { beauessenceLinkId: 'a/b' } }
              },
              { id: 'fine' }
            ]
          })
        )
      )
    );
    await expect(reader.listWholeCalendarInventory(2)).resolves.toEqual({
      events: [
        { id: 'odd', recurring: false, linkId: '' },
        { id: 'fine', recurring: false }
      ]
    });
  });

  it.each([{ items: [], nextPageToken: '' }, { items: 'invalid' }])(
    'fails closed on malformed reconciliation inventory',
    async (body: unknown) => {
      const reader = new GoogleCalendarEventReader(
        'synthetic',
        () => Promise.resolve('synthetic-token'),
        vi.fn(() => Promise.resolve(response(body)))
      );
      await expect(reader.listReconciliationEvents('link_a')).rejects.toThrow();
    }
  );

  it('uses bounded filters only for full sync and never logs raw error bodies', async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(response({ items: [], nextSyncToken: 'next-token' }))
    );
    const reader = new GoogleCalendarEventReader(
      'calendar@example.invalid',
      () => Promise.resolve('access-token'),
      fetchImpl
    );
    await reader.listEvents({
      timeMin: '2026-07-29T00:00:00.000Z',
      timeMax: '2026-10-27T00:00:00.000Z'
    });
    const fullUrl = new URL(String(fetchImpl.mock.calls[0]?.[0]));
    expect(fullUrl.searchParams.get('timeMin')).toBe(
      '2026-07-29T00:00:00.000Z'
    );
    expect(fullUrl.searchParams.get('showDeleted')).toBe('true');
    expect(fullUrl.searchParams.get('maxResults')).toBe('100');

    await reader.listEvents({ syncToken: 'sync-token' });
    const incrementalUrl = new URL(String(fetchImpl.mock.calls[1]?.[0]));
    expect(incrementalUrl.searchParams.get('syncToken')).toBe('sync-token');
    expect(incrementalUrl.searchParams.get('maxResults')).toBe('100');
    expect(incrementalUrl.searchParams.has('timeMin')).toBe(false);
    expect(incrementalUrl.searchParams.has('timeMax')).toBe(false);
  });

  it.each(
    ['nextPageToken', 'nextSyncToken'].flatMap((field) =>
      [null, 0, {}, [], '', ' '].map((value) => ({ field, value }))
    )
  )(
    'rejects present malformed $field without silently treating it as absent: $value',
    async ({ field, value }) => {
      const body = {
        items: [],
        ...(field === 'nextPageToken'
          ? { nextSyncToken: 'would-be-final' }
          : { nextPageToken: 'next' }),
        [field]: value,
        debug: 'SYNTHETIC_PRIVATE_CANARY'
      };
      const reader = new GoogleCalendarEventReader(
        'calendar@example.invalid',
        () => Promise.resolve('synthetic-token'),
        () => Promise.resolve(response(body))
      );
      await expect(reader.listEvents({})).rejects.toMatchObject({
        name: 'GoogleCalendarSyncError',
        status: 200,
        retryable: false,
        message: 'Google Calendar returned an invalid response.'
      });
    }
  );
  it.each([null, {}, 3].map((items) => ({ items })))(
    'rejects an explicitly malformed items container rather than checkpointing an empty page: $items',
    async ({ items }) => {
      const reader = new GoogleCalendarEventReader(
        'calendar@example.invalid',
        () => Promise.resolve('synthetic-token'),
        () =>
          Promise.resolve(response({ items, nextSyncToken: 'would-be-final' }))
      );
      await expect(reader.listEvents({})).rejects.toBeInstanceOf(
        GoogleCalendarSyncError
      );
    }
  );
  it.each([
    null,
    {},
    { id: 'synthetic', status: 'confirmed' },
    { id: 'synthetic', etag: 'v1', status: 'unknown' },
    { id: 'synthetic', etag: 'v1', status: ['confirmed'] },
    { id: 'synthetic', etag: 'v1', status: ['cancelled'] },
    { id: 'synthetic', etag: 'v1', status: 0 },
    { id: ' ', etag: 'v1', status: 'confirmed' },
    { id: 'synthetic', status: 'tentative' },
    { id: 'synthetic', etag: ' ', status: 'confirmed' },
    { id: ' ', status: 'cancelled' }
  ])(
    'drops malformed event %j, counts it and keeps the rest of the page',
    async (item) => {
      const valid = { id: 'valid', etag: 'v1', status: 'confirmed' };
      const reader = new GoogleCalendarEventReader(
        'synthetic',
        () => Promise.resolve('synthetic-token'),
        () =>
          Promise.resolve(
            response({ items: [valid, item], nextSyncToken: 'next-token' })
          )
      );
      await expect(reader.listEvents({})).resolves.toEqual({
        events: [valid],
        malformedEvents: 1,
        nextSyncToken: 'next-token'
      });
    }
  );

  // Google guarantees only the id of a deleted event:
  // https://developers.google.com/workspace/calendar/api/v3/reference/events
  it.each([{}, { etag: '' }, { etag: 42 }])(
    'keeps a deleted event whose etag is missing (%j), with a fixed stand-in',
    async (fields) => {
      const reader = new GoogleCalendarEventReader(
        'synthetic',
        () => Promise.resolve('synthetic-token'),
        () =>
          Promise.resolve(
            response({
              items: [{ id: 'synthetic', status: 'cancelled', ...fields }],
              nextSyncToken: 'next-token'
            })
          )
      );
      await expect(reader.listEvents({})).resolves.toEqual({
        events: [
          { id: 'synthetic', etag: 'cancelled:synthetic', status: 'cancelled' }
        ],
        nextSyncToken: 'next-token'
      });
    }
  );

  it('reports only the count when several malformed events carry private fields', async () => {
    const reader = new GoogleCalendarEventReader(
      'synthetic',
      () => Promise.resolve('synthetic-token'),
      () =>
        Promise.resolve(
          response({
            items: [{ summary: 'SYNTHETIC_PRIVATE_CANARY' }, null],
            nextSyncToken: 'next-token'
          })
        )
    );
    const page = await reader.listEvents({});
    expect(page).toMatchObject({ events: [], malformedEvents: 2 });
    expect(JSON.stringify(page)).not.toContain('SYNTHETIC_PRIVATE_CANARY');
  });

  it.each([100, 101])(
    'enforces the requested page bound for %i synthetic events',
    async (count) => {
      const items = Array.from({ length: count }, (_, index) => ({
        id: `event_${index}`,
        etag: 'v1',
        status: 'confirmed'
      }));
      const reader = new GoogleCalendarEventReader(
        'synthetic',
        () => Promise.resolve('synthetic-token'),
        () => Promise.resolve(response({ items, nextSyncToken: 'next-token' }))
      );
      if (count === 100) {
        await expect(reader.listEvents({})).resolves.toMatchObject({
          events: items,
          nextSyncToken: 'next-token'
        });
      } else {
        await expect(reader.listEvents({})).rejects.toMatchObject({
          name: 'GoogleCalendarSyncError',
          retryable: false,
          message: 'Google Calendar returned an invalid response.'
        });
      }
    }
  );

  it('keeps valid confirmed and cancelled events on a terminal page', async () => {
    const items = [
      { id: 'first', etag: 'v1', status: 'confirmed' },
      { id: 'second', etag: 'v2', status: 'cancelled' }
    ];
    const reader = new GoogleCalendarEventReader(
      'synthetic',
      () => Promise.resolve('synthetic-token'),
      () => Promise.resolve(response({ items, nextSyncToken: 'next-token' }))
    );
    await expect(reader.listEvents({})).resolves.toEqual({
      events: items,
      nextSyncToken: 'next-token'
    });
  });

  it('tells which series a day is from, and which event is a series', async () => {
    const day = {
      id: 'series_20260902',
      etag: 'v1',
      status: 'cancelled',
      recurringEventId: 'series',
      originalStartTime: { dateTime: '2026-09-02T04:00:00Z' }
    };
    const rule = ['RRULE:FREQ=WEEKLY'];
    const plain = { id: 'plain', etag: 'v2', status: 'confirmed' };
    const reader = new GoogleCalendarEventReader(
      'synthetic',
      () => Promise.resolve('synthetic-token'),
      () =>
        Promise.resolve(
          response({
            items: [
              day,
              { ...plain, id: 'series', recurrence: rule },
              { ...plain, recurrence: [] },
              // Not what Google documents: as if it had said nothing.
              { ...plain, recurringEventId: 7, originalStartTime: 'noon' }
            ],
            nextSyncToken: 'next-token'
          })
        )
    );
    await expect(reader.listEvents({})).resolves.toEqual({
      events: [day, { ...plain, id: 'series', repeats: true }, plain, plain],
      nextSyncToken: 'next-token'
    });
  });

  it('keeps an omitted items property valid for a genuine empty final page', async () => {
    const reader = new GoogleCalendarEventReader(
      'calendar@example.invalid',
      () => Promise.resolve('synthetic-token'),
      () => Promise.resolve(response({ nextSyncToken: 'empty-final' }))
    );
    await expect(reader.listEvents({})).resolves.toEqual({
      events: [],
      nextSyncToken: 'empty-final'
    });
  });
  it.each([
    {
      items: [],
      nextPageToken: { malformed: true },
      nextSyncToken: 'must-not-commit'
    },
    {
      items: { id: 'synthetic' },
      nextSyncToken: 'must-not-commit'
    }
  ])('rejects malformed pages before any commit', async (body) => {
    const commitSync = vi.fn(() => Promise.resolve());
    const repository: CalendarSyncRepository = {
      loadConfiguration: () =>
        Promise.resolve({
          activeSourceId: 'synthetic-source',
          sourceVersion: 0,
          expiresAt: '2027-01-01T00:00:00Z',
          pseudonymKey: 'synthetic-pseudonym-key',
          knownPatientCodes: new Set()
        }),
      loadSyncState: () => Promise.resolve({ sourceId: 'synthetic-source' }),
      findMirror: () => Promise.resolve(undefined),
      matchesManagedProjection: () => Promise.resolve({ matches: false }),
      loadAdoptedBusy: () => Promise.resolve(undefined),
      loadAuthoritativeAppointment: () => Promise.resolve(undefined),
      hasPendingClinicProjection: () => Promise.resolve(false),
      commitSync,
      clearSyncToken: () => Promise.resolve()
    };
    const reader = new GoogleCalendarEventReader(
      'calendar@example.invalid',
      () => Promise.resolve('synthetic-token'),
      () => Promise.resolve(response(body))
    );
    await expect(
      new CalendarSyncEngine(reader, repository).run('2026-09-01T00:00:00Z')
    ).rejects.toBeInstanceOf(GoogleCalendarSyncError);
    expect(commitSync).not.toHaveBeenCalled();
  });

  it('converts 410 into the dedicated rebuild signal', async () => {
    const reader = new GoogleCalendarEventReader(
      'calendar@example.invalid',
      () => Promise.resolve('access-token'),
      () =>
        Promise.resolve(
          response({ error: { message: 'sensitive event title' } }, 410)
        )
    );
    await expect(
      reader.listEvents({ syncToken: 'expired' })
    ).rejects.toBeInstanceOf(CalendarSyncTokenExpiredError);
  });

  it('returns a safe status-only error', async () => {
    const reader = new GoogleCalendarEventReader(
      'calendar@example.invalid',
      () => Promise.resolve('access-token'),
      () =>
        Promise.resolve(
          response({ error: { message: 'patient-like content' } }, 403)
        )
    );
    await expect(reader.listEvents({ syncToken: 'token' })).rejects.toEqual(
      expect.objectContaining<Partial<GoogleCalendarSyncError>>({
        message: 'Google Calendar list failed (403).',
        retryable: false
      })
    );
  });
});

describe('GoogleCalendarEventWriter', () => {
  it('writes only the normalized title, time and private opaque link', async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(response({ id: 'event-id' }, 200))
    );
    const writer = new GoogleCalendarEventWriter(
      'calendar@example.invalid',
      () => Promise.resolve('access-token'),
      fetchImpl
    );
    await writer.upsert({
      eventId: 'calpilotevent001',
      title: '[預約] A17｜初診｜止鼾',
      startsAt: '2026-09-02T06:00:00.000Z',
      endsAt: '2026-09-02T06:30:00.000Z',
      linkId: 'appointment_001'
    });
    const request = fetchImpl.mock.calls[0]?.[1];
    expect(JSON.parse(String(request?.body))).toEqual({
      id: 'calpilotevent001',
      summary: '[預約] A17｜初診｜止鼾',
      transparency: 'opaque',
      start: {
        dateTime: '2026-09-02T06:00:00.000Z',
        timeZone: 'Asia/Taipei'
      },
      end: {
        dateTime: '2026-09-02T06:30:00.000Z',
        timeZone: 'Asia/Taipei'
      },
      extendedProperties: {
        private: { beauessenceLinkId: 'appointment_001' }
      }
    });
  });

  it('falls back to patch on an idempotent insert conflict', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(response({}, 409))
      .mockResolvedValueOnce(
        response(
          {
            id: 'calpilotevent001',
            etag: '"etag-001"',
            status: 'cancelled',
            extendedProperties: { private: { beauessenceLinkId: 'block_001' } }
          },
          200
        )
      )
      .mockResolvedValueOnce(
        response({ id: 'calpilotevent001', status: 'confirmed' }, 200)
      );
    const writer = new GoogleCalendarEventWriter(
      'calendar@example.invalid',
      () => Promise.resolve('access-token'),
      fetchImpl
    );
    await writer.upsert({
      eventId: 'calpilotevent001',
      title: '[忙碌] 會議',
      startsAt: '2026-09-02T06:00:00.000Z',
      endsAt: '2026-09-02T07:00:00.000Z',
      linkId: 'block_001'
    });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(fetchImpl.mock.calls[1]?.[1]?.method).toBe('GET');
    expect(fetchImpl.mock.calls[2]?.[1]?.method).toBe('PATCH');
    expect(
      new Headers(fetchImpl.mock.calls[2]?.[1]?.headers).get('If-Match')
    ).toBe('"etag-001"');
    const patchBody = JSON.parse(String(fetchImpl.mock.calls[2]?.[1]?.body));
    expect(patchBody).not.toHaveProperty('id');
    expect(patchBody.status).toBe('confirmed');
  });

  it('rejects 409 restore when provider remains cancelled', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(response({}, 409))
      .mockResolvedValueOnce(
        response(
          {
            id: 'calpilotevent001',
            etag: '"etag-001"',
            status: 'cancelled',
            extendedProperties: { private: { beauessenceLinkId: 'block_001' } }
          },
          200
        )
      )
      .mockResolvedValueOnce(
        response({ id: 'calpilotevent001', status: 'cancelled' }, 200)
      );
    const writer = new GoogleCalendarEventWriter(
      'calendar@example.invalid',
      () => Promise.resolve('access-token'),
      fetchImpl
    );
    await expect(
      writer.upsert({
        eventId: 'calpilotevent001',
        title: '[忙碌] 會議',
        startsAt: '2026-09-02T06:00:00.000Z',
        endsAt: '2026-09-02T07:00:00.000Z',
        linkId: 'block_001'
      })
    ).rejects.toEqual(
      expect.objectContaining({
        name: 'GoogleCalendarSyncError',
        retryable: false
      })
    );
  });

  it('rejects upsert POST when provider returns cancelled status', async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(
        response({ id: 'calpilotevent001', status: 'cancelled' }, 200)
      )
    );
    const writer = new GoogleCalendarEventWriter(
      'calendar@example.invalid',
      () => Promise.resolve('access-token'),
      fetchImpl
    );
    await expect(
      writer.upsert({
        eventId: 'calpilotevent001',
        title: '[忙碌] 會議',
        startsAt: '2026-09-02T06:00:00.000Z',
        endsAt: '2026-09-02T07:00:00.000Z',
        linkId: 'block_001'
      })
    ).rejects.toEqual(
      expect.objectContaining({
        name: 'GoogleCalendarSyncError',
        retryable: false
      })
    );
  });

  it('does not patch a conflicting event owned by another link', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(response({}, 409))
      .mockResolvedValueOnce(
        response({
          id: 'calpilotevent001',
          etag: '"etag-001"',
          extendedProperties: { private: { beauessenceLinkId: 'other_link' } }
        })
      );
    const writer = new GoogleCalendarEventWriter(
      'calendar@example.invalid',
      () => Promise.resolve('token'),
      fetchImpl
    );
    await expect(
      writer.upsert({
        eventId: 'calpilotevent001',
        title: '[忙碌] 合成',
        startsAt: '2026-09-02T06:00:00.000Z',
        endsAt: '2026-09-02T07:00:00.000Z',
        linkId: 'block_001'
      })
    ).rejects.toThrow(/identity/iu);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[0]?.[1]?.method).toBe('POST');
    expect(fetchImpl.mock.calls[1]?.[1]?.method).toBe('GET');
  });

  describe('writing an event back under its own id', () => {
    const event = {
      eventId: 'typed_by_staff_001',
      title: '[忙碌] 合成',
      startsAt: '2026-09-02T06:00:00.000Z',
      endsAt: '2026-09-02T07:00:00.000Z',
      linkId: 'appointment_new'
    };
    /** `reads`: what each read gets; the event itself once they run out. */
    const setup = (
      stored: Record<string, unknown>,
      reads: readonly number[] = [],
      inserted = 409
    ) => {
      const statuses = [...reads];
      const fetchImpl = vi.fn((_url: string, init?: RequestInit) => {
        if (init?.method === 'POST')
          return Promise.resolve(response({ status: 'confirmed' }, inserted));
        if (init?.method === 'PATCH')
          return Promise.resolve(response({ status: 'confirmed' }));
        return Promise.resolve(
          response(
            { id: event.eventId, etag: '"now"', ...stored },
            statuses.shift() ?? 200
          )
        );
      });
      const writer = new GoogleCalendarEventWriter(
        'calendar@example.invalid',
        () => Promise.resolve('token'),
        fetchImpl
      );
      const methods = () =>
        fetchImpl.mock.calls.map(([, init]) => (init as RequestInit).method);
      return { fetchImpl, writer, methods };
    };
    const marked = (linkId: string) => ({
      extendedProperties: { private: { beauessenceLinkId: linkId } }
    });

    it.each([
      ['no marker', {}, undefined],
      ['an empty marker', marked(''), undefined],
      ['an old marker', marked('appointment_old'), 'appointment_old']
    ])(
      'reports %s and leaves the new one behind',
      async (_, stored, linkId) => {
        const { fetchImpl, writer, methods } = setup({
          ...stored,
          status: 'cancelled'
        });
        const mayWrite = vi.fn(() => Promise.resolve(true));
        await expect(writer.restore(event, mayWrite)).resolves.toBe(true);
        expect(mayWrite).toHaveBeenCalledExactlyOnceWith({
          etag: '"now"',
          deleted: true,
          ...(linkId === undefined ? {} : { linkId })
        });
        expect(methods()).toEqual(['GET', 'PATCH']);
        const patch = fetchImpl.mock.calls[1]?.[1] as RequestInit;
        expect(new Headers(patch.headers).get('If-Match')).toBe('"now"');
        expect(JSON.parse(patch.body as string)).toMatchObject(
          marked('appointment_new')
        );
      }
    );

    it('writes nothing when the caller refuses or fails', async () => {
      const refused = setup(marked('other_live'));
      await expect(
        refused.writer.restore(event, () => Promise.resolve(false))
      ).resolves.toBe(false);
      expect(refused.methods()).toEqual(['GET']);

      const failed = setup(marked('other_live'));
      await expect(
        failed.writer.restore(event, () => Promise.reject(new Error('live')))
      ).rejects.toThrow('live');
      expect(failed.methods()).toEqual(['GET']);
    });

    it('never asks about an event Google returned under another id', async () => {
      const { writer, methods } = setup({ id: 'another_event' });
      const mayWrite = vi.fn(() => Promise.resolve(true));
      await expect(writer.restore(event, mayWrite)).rejects.toThrow(
        /identity/iu
      );
      expect(mayWrite).not.toHaveBeenCalled();
      expect(methods()).toEqual(['GET']);
    });

    it.each([404, 410])(
      'adds the event only when Google no longer knows it: %i',
      async (status) => {
        const { writer, methods } = setup({}, [status], 200);
        const mayWrite = vi.fn(() => Promise.resolve(true));
        await expect(writer.restore(event, mayWrite)).resolves.toBe(true);
        expect(mayWrite).not.toHaveBeenCalled();
        expect(methods()).toEqual(['GET', 'POST']);
      }
    );

    it('asks again when somebody added the event after the read', async () => {
      const { writer, methods } = setup({}, [404]);
      const mayWrite = vi.fn(() => Promise.resolve(false));
      await expect(writer.restore(event, mayWrite)).resolves.toBe(false);
      expect(mayWrite).toHaveBeenCalledOnce();
      expect(methods()).toEqual(['GET', 'POST', 'GET']);
    });

    describe('when an earlier attempt already wrote the event', () => {
      const written = {
        ...marked('appointment_new'),
        status: 'confirmed',
        summary: event.title,
        start: { dateTime: '2026-09-02T14:00:00+08:00' },
        end: { dateTime: '2026-09-02T15:00:00+08:00' }
      };

      it('is done without another write', async () => {
        const { writer, methods } = setup(written);
        const mayWrite = vi.fn(() => Promise.resolve(false));
        await expect(writer.restore(event, mayWrite)).resolves.toBe(true);
        expect(mayWrite).not.toHaveBeenCalled();
        expect(methods()).toEqual(['GET']);
      });

      it.each([
        ['deleted', { status: 'cancelled' }],
        ['renamed', { summary: '老師開會' }],
        ['moved', { start: { dateTime: '2026-09-02T14:30:00+08:00' } }],
        ['marked for another record', marked('other_live')],
        ['without a marker', { extendedProperties: undefined }]
      ])('asks when the event is %s', async (_, change) => {
        const { writer, methods } = setup({ ...written, ...change });
        const mayWrite = vi.fn(() => Promise.resolve(false));
        await expect(writer.restore(event, mayWrite)).resolves.toBe(false);
        expect(mayWrite).toHaveBeenCalledOnce();
        expect(methods()).toEqual(['GET']);
      });
    });

    // A plain projection and a removal only ever name events we created.
    it.each([
      ['no marker', {}],
      ['an old marker', marked('appointment_old')]
    ])('still refuses %s outside a restore', async (_, stored) => {
      const projection = setup(stored);
      await expect(projection.writer.upsert(event)).rejects.toThrow(
        /identity/iu
      );
      expect(projection.methods()).toEqual(['POST', 'GET']);

      const removal = setup(stored);
      removal.fetchImpl
        .mockReset()
        .mockResolvedValueOnce(
          response({ id: event.eventId, etag: '"now"', ...stored })
        );
      await expect(
        removal.writer.remove(event.eventId, event.linkId)
      ).rejects.toThrow(/identity/iu);
      expect(removal.methods()).toEqual(['GET']);
    });
  });

  it('deletes only with the etag of the matching link and stops on 412', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        response(
          {
            id: 'calpilotevent001',
            etag: '"etag-001"',
            extendedProperties: { private: { beauessenceLinkId: 'block_001' } }
          },
          200
        )
      )
      .mockResolvedValueOnce(response({}, 412));
    const writer = new GoogleCalendarEventWriter(
      'calendar@example.invalid',
      () => Promise.resolve('token'),
      fetchImpl
    );
    await expect(
      writer.remove('calpilotevent001', 'block_001')
    ).rejects.toEqual(
      expect.objectContaining({ status: 412, retryable: false })
    );
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[1]?.[1]?.method).toBe('DELETE');
    expect(
      new Headers(fetchImpl.mock.calls[1]?.[1]?.headers).get('If-Match')
    ).toBe('"etag-001"');
  });

  it('does not delete when the stored link differs', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      response(
        {
          id: 'calpilotevent001',
          etag: '"etag-001"',
          extendedProperties: { private: { beauessenceLinkId: 'another_link' } }
        },
        200
      )
    );
    const writer = new GoogleCalendarEventWriter(
      'calendar@example.invalid',
      () => Promise.resolve('token'),
      fetchImpl
    );
    await expect(
      writer.remove('calpilotevent001', 'block_001')
    ).rejects.toThrow(/identity/iu);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it('does not fetch a new etag or retry after a patch precondition failure', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(response({}, 409))
      .mockResolvedValueOnce(
        response(
          {
            id: 'calpilotevent001',
            etag: '"etag-001"',
            extendedProperties: { private: { beauessenceLinkId: 'block_001' } }
          },
          200
        )
      )
      .mockResolvedValueOnce(response({}, 412));
    const writer = new GoogleCalendarEventWriter(
      'calendar@example.invalid',
      () => Promise.resolve('token'),
      fetchImpl
    );
    await expect(
      writer.upsert({
        eventId: 'calpilotevent001',
        title: '[忙碌] 會議',
        startsAt: '2026-09-02T06:00:00.000Z',
        endsAt: '2026-09-02T07:00:00.000Z',
        linkId: 'block_001'
      })
    ).rejects.toEqual(
      expect.objectContaining({ status: 412, retryable: false })
    );
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(
      new Headers(fetchImpl.mock.calls[2]?.[1]?.headers).get('If-Match')
    ).toBe('"etag-001"');
  });

  it('asks Google not to mail guests on every event write, and only there', async () => {
    const stored = {
      id: 'calpilotevent001',
      etag: '"etag-001"',
      status: 'confirmed',
      extendedProperties: { private: { beauessenceLinkId: 'block_001' } }
    };
    const calls: { method: string | undefined; url: URL }[] = [];
    const fetchImpl = vi.fn(
      (url: string | URL | Request, init?: RequestInit) => {
        calls.push({
          method: init?.method,
          url: new URL(url instanceof Request ? url.url : url)
        });
        return Promise.resolve(
          response(stored, init?.method === 'POST' ? 409 : 200)
        );
      }
    );
    const writer = new GoogleCalendarEventWriter(
      'calendar@example.invalid',
      () => Promise.resolve('access-token'),
      fetchImpl
    );
    await writer.upsert({
      eventId: 'calpilotevent001',
      title: '[忙碌] 會議',
      startsAt: '2026-09-02T06:00:00.000Z',
      endsAt: '2026-09-02T07:00:00.000Z',
      linkId: 'block_001'
    });
    await writer.remove('calpilotevent001', 'block_001');
    expect(
      calls.map(({ method, url }) => [
        method,
        url.pathname.split('/').at(-1),
        url.search
      ])
    ).toEqual([
      ['POST', 'events', '?sendUpdates=none'],
      ['GET', 'calpilotevent001', ''],
      ['PATCH', 'calpilotevent001', '?sendUpdates=none'],
      ['GET', 'calpilotevent001', ''],
      ['DELETE', 'calpilotevent001', '?sendUpdates=none']
    ]);
  });

  it('updates the existing event with If-Match and never sends insert-only id', async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(response({}, 200)));
    const writer = new GoogleCalendarEventWriter(
      'calendar@example.invalid',
      () => Promise.resolve('access-token'),
      fetchImpl
    );
    await writer.update(
      {
        eventId: 'originalevent001',
        title: '[忙碌] 會議',
        startsAt: '2026-09-02T06:00:00.000Z',
        endsAt: '2026-09-02T07:00:00.000Z',
        linkId: 'block_001'
      },
      '"etag-001"'
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const request = fetchImpl.mock.calls[0]?.[1];
    expect(request?.method).toBe('PATCH');
    expect(String(fetchImpl.mock.calls[0]?.[0])).toContain(
      '/events/originalevent001'
    );
    expect(new Headers(request?.headers).get('If-Match')).toBe('"etag-001"');
    expect(JSON.parse(String(request?.body))).toEqual({
      summary: '[忙碌] 會議',
      transparency: 'opaque',
      // PATCH merges, so an all-day `date` left by staff must be cleared.
      start: {
        date: null,
        dateTime: '2026-09-02T06:00:00.000Z',
        timeZone: 'Asia/Taipei'
      },
      end: {
        date: null,
        dateTime: '2026-09-02T07:00:00.000Z',
        timeZone: 'Asia/Taipei'
      },
      extendedProperties: {
        private: { beauessenceLinkId: 'block_001' }
      }
    });
  });

  it('clears the timed fields when an event becomes all-day', async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(response({}, 200)));
    const writer = new GoogleCalendarEventWriter(
      'calendar@example.invalid',
      () => Promise.resolve('access-token'),
      fetchImpl
    );
    await writer.update(
      {
        eventId: 'originalevent001',
        title: '[忙碌] 會議',
        allDay: true,
        startDate: '2026-09-02',
        endDate: '2026-09-03',
        linkId: 'block_001'
      },
      '"etag-001"'
    );
    expect(
      JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))
    ).toMatchObject({
      start: { date: '2026-09-02', dateTime: null, timeZone: null },
      end: { date: '2026-09-03', dateTime: null, timeZone: null }
    });
  });

  it('treats a rejected If-Match precondition as a non-retryable conflict', async () => {
    const writer = new GoogleCalendarEventWriter(
      'calendar@example.invalid',
      () => Promise.resolve('access-token'),
      () => Promise.resolve(response({}, 412))
    );
    await expect(
      writer.update(
        {
          eventId: 'originalevent001',
          title: '[忙碌] 會議',
          startsAt: '2026-09-02T06:00:00.000Z',
          endsAt: '2026-09-02T07:00:00.000Z',
          linkId: 'block_001'
        },
        '"etag-001"'
      )
    ).rejects.toEqual(
      expect.objectContaining<Partial<GoogleCalendarSyncError>>({
        status: 412,
        retryable: false,
        message: 'Google Calendar write failed (412).'
      })
    );
  });

  it('preserves an all-day cross-day range with exclusive Google end date', async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(response({}, 200)));
    const writer = new GoogleCalendarEventWriter(
      'calendar@example.invalid',
      () => Promise.resolve('access-token'),
      fetchImpl
    );
    await writer.upsert({
      eventId: 'existingevent001',
      title: '[忙碌] 休假',
      allDay: true,
      startDate: '2026-09-02',
      endDate: '2026-09-04',
      linkId: 'block_001'
    });
    expect(
      JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))
    ).toMatchObject({
      id: 'existingevent001',
      start: { date: '2026-09-02' },
      end: { date: '2026-09-04' }
    });
  });
});

describe('GoogleCalendarWatchClient (unwired)', () => {
  it('opens a webhook channel and stops it without echoing event bodies', async () => {
    const fetchImpl = vi.fn((url: string) => {
      if (String(url).endsWith('/events/watch')) {
        return Promise.resolve(
          response({
            id: 'chan-1',
            resourceId: 'res-9',
            expiration: '1780000000000'
          })
        );
      }
      return Promise.resolve(response({}, 200));
    });
    const client = new GoogleCalendarWatchClient(
      'calendar@example.invalid',
      () => Promise.resolve('access-token'),
      fetchImpl
    );
    await expect(
      client.watch({
        channelId: 'chan-1',
        address: 'https://example.invalid/calendar-watch',
        token: 'channel-token',
        expirationMs: 1_780_000_000_000
      })
    ).resolves.toEqual({
      channelId: 'chan-1',
      resourceId: 'res-9',
      expirationMs: 1_780_000_000_000
    });
    const watchUrl = new URL(String(fetchImpl.mock.calls[0]?.[0]));
    expect(watchUrl.pathname).toContain('/events/watch');
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).toEqual({
      id: 'chan-1',
      type: 'web_hook',
      address: 'https://example.invalid/calendar-watch',
      token: 'channel-token',
      expiration: 1_780_000_000_000
    });
    await client.stop({ channelId: 'chan-1', resourceId: 'res-9' });
    expect(String(fetchImpl.mock.calls[1]?.[0])).toBe(
      'https://www.googleapis.com/calendar/v3/channels/stop'
    );
  });

  it('treats stop 404 as idempotent success', async () => {
    const client = new GoogleCalendarWatchClient(
      'calendar@example.invalid',
      () => Promise.resolve('access-token'),
      () => Promise.resolve(response({}, 404))
    );
    await expect(
      client.stop({ channelId: 'chan-1', resourceId: 'res-9' })
    ).resolves.toBeUndefined();
  });
});

describe('a refused Calendar request', () => {
  const failure = async (status: number, body: unknown): Promise<unknown> =>
    new GoogleCalendarEventWriter(
      'synthetic',
      () => Promise.resolve('synthetic-token'),
      () =>
        Promise.resolve(
          new Response(typeof body === 'string' ? body : JSON.stringify(body), {
            status
          })
        )
    )
      .removeWithEtag('synthetic_event', '"synthetic-etag"')
      .catch((error: unknown) => error);
  const withReason = (reason: string) => ({
    error: { errors: [{ reason, message: 'synthetic private detail' }] }
  });

  it.each([
    [403, withReason('rateLimitExceeded'), true],
    [403, withReason('userRateLimitExceeded'), true],
    [403, withReason('quotaExceeded'), true],
    [429, {}, true],
    [403, withReason('forbiddenForNonOrganizer'), false],
    [403, 'not json', false],
    [400, withReason('rateLimitExceeded'), false]
  ])('%i %j is a usage limit: %s', async (status, body, usageLimited) => {
    const error = await failure(status, body);
    expect(error).toMatchObject({
      message: `Google Calendar write failed (${status}).`,
      retryable: status === 429,
      usageLimited
    });
    // Google does not say that a usage limit left the calendar unchanged.
    expect(isRefusedCalendarRequest(error)).toBe(!usageLimited);
  });
});
