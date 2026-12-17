import {
  calendarEventIdForAppointment,
  calendarEventIdForRescheduled
} from '@beauessence/domain';
import {
  FieldValue,
  type Firestore,
  type Transaction
} from 'firebase-admin/firestore';
import { describe, expect, it, vi } from 'vitest';

import { CalendarTakeoverProjector } from './calendar-takeover.js';
import { GoogleCalendarClient } from './google-calendar.js';
import {
  APPOINTMENTS_COLLECTION,
  OUTBOX_COLLECTION,
  OutboxProcessor,
  PATIENTS_COLLECTION
} from './outbox-processor.js';

/**
 * Hand-made event takeover through the outbox worker, end to end through the
 * real Google client against a fake Calendar that keeps etags and honours
 * If-Match. The fake Firestore keeps the takeover link.
 */

const NOW = '2028-02-29T00:00:00Z';
const FIRST = '2030-01-02T04:00:00.000Z';
const SECOND = '2030-01-02T05:00:00.000Z';
const ARCHIVED_AT = '2028-02-28T00:00:00.000Z';
const APPOINTMENT_ID = 'appointment_alpha';
const MAIN_ID = calendarEventIdForAppointment(APPOINTMENT_ID);
const HAND_ID = 'handmadeevent01';
const CALENDAR_ID = 'synthetic@group.calendar.google.com';
const TITLE = '止鼾初診/合成患者甲0900000000 0520';
const ETAG_AT_LINK = '"v1"';

interface StoredEvent {
  version: number;
  body: Record<string, any>;
}

function fakeGoogle() {
  const events = new Map<string, StoredEvent>();
  const calls: {
    method: string;
    id: string;
    ifMatch?: string;
    sendUpdates?: string;
    body?: Record<string, any>;
  }[] = [];
  const forbidden = new Set<string>();
  const answer = (status: number, body: unknown = {}) =>
    Promise.resolve({
      status,
      text: () => Promise.resolve(JSON.stringify(body))
    });
  const fetchImpl = (
    url: string,
    init: { method: string; headers?: Record<string, string>; body?: string }
  ): ReturnType<typeof answer> => {
    const [path = '', query = ''] = url.split('?');
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    const id =
      init.method === 'POST'
        ? body.id
        : decodeURIComponent(path.split('/').pop() ?? '');
    const ifMatch = init.headers?.['If-Match'];
    calls.push({
      method: init.method,
      id,
      ...(ifMatch === undefined ? {} : { ifMatch }),
      ...(query === ''
        ? {}
        : { sendUpdates: new URLSearchParams(query).get('sendUpdates') ?? '' }),
      ...(body === undefined ? {} : { body })
    });
    const stored = events.get(id);
    if (init.method === 'POST') {
      if (stored !== undefined) return answer(409);
      events.set(id, { version: 1, body });
      return answer(200, { status: 'confirmed', etag: '"v1"' });
    }
    if (stored === undefined) return answer(404);
    if (init.method === 'GET')
      return answer(200, {
        etag: `"v${stored.version}"`,
        ...stored.body
      });
    if (forbidden.has(id)) return answer(403, {});
    if (ifMatch !== undefined && ifMatch !== `"v${stored.version}"`)
      return answer(412);
    if (init.method === 'DELETE') {
      events.delete(id);
      return answer(204);
    }
    stored.version += 1;
    stored.body = {
      ...stored.body,
      ...body,
      ...(body.extendedProperties === undefined
        ? {}
        : {
            extendedProperties: {
              private: {
                ...(stored.body['extendedProperties']?.private ?? {}),
                ...body.extendedProperties.private
              }
            }
          })
    };
    return answer(200, { status: 'confirmed', etag: `"v${stored.version}"` });
  };
  const client = new GoogleCalendarClient({
    calendarId: CALENDAR_ID,
    getAccessToken: () => Promise.resolve('synthetic-token'),
    fetchImpl
  });
  return {
    client,
    events,
    calls,
    forbidden,
    seed(id: string, extra: Record<string, unknown> = {}): void {
      events.set(id, {
        version: 1,
        body: {
          summary: 'someone typed this',
          description: 'a long private note',
          location: 'elsewhere',
          attendees: [{ email: 'guest@example.com' }],
          start: { dateTime: FIRST },
          end: { dateTime: '2030-01-02T04:30:00.000Z' },
          ...extra
        }
      });
    },
    /** Staff edit the event in Google. */
    edit(id: string): void {
      const stored = events.get(id);
      if (stored !== undefined) stored.version += 1;
    }
  };
}

type Google = ReturnType<typeof fakeGoogle>;

function fakeLinks(initial?: Record<string, unknown>) {
  let data: Record<string, unknown> | undefined = initial;
  let failUpdates = 0;
  return {
    get data() {
      return data;
    },
    failNextUpdates(times: number) {
      failUpdates = times;
    },
    doc: (id: string) => ({
      id,
      get: () =>
        Promise.resolve({
          exists: data !== undefined,
          data: () => data
        }),
      update: (patch: Record<string, unknown>) => {
        if (failUpdates > 0) {
          failUpdates -= 1;
          return Promise.reject(new Error('synthetic storage failure'));
        }
        const next = { ...data };
        for (const [key, value] of Object.entries(patch)) {
          if (
            typeof value === 'object' &&
            value !== null &&
            'isEqual' in value &&
            (value as { isEqual(other: unknown): boolean }).isEqual(
              FieldValue.delete()
            )
          )
            delete next[key];
          else next[key] = value;
        }
        data = next;
        return Promise.resolve();
      }
    })
  };
}

function link(overrides: Record<string, unknown> = {}) {
  return {
    appointmentId: APPOINTMENT_ID,
    candidateId: 'candidate_alpha',
    sourceId: 'source_alpha',
    externalEventId: HAND_ID,
    etagAtLink: ETAG_AT_LINK,
    state: 'pending',
    linkedBy: 'staff_alpha',
    linkedAt: NOW,
    updatedAt: NOW,
    ...overrides
  };
}

function booking(overrides: Record<string, unknown> = {}) {
  return {
    status: 'confirmed',
    startsAt: FIRST,
    bookingKind: 'initial',
    slotId: 'synthetic_slot',
    patientId: 'synthetic_patient',
    ...overrides
  };
}

interface Scenario {
  readonly job?: Record<string, unknown>;
  readonly appointment: Record<string, unknown> | undefined;
  readonly patient?: Record<string, unknown>;
}

async function run(
  calendar: Google,
  links: ReturnType<typeof fakeLinks>,
  scenario: Scenario
) {
  const stored: Record<string, unknown> = {
    appointmentId: APPOINTMENT_ID,
    correlationId: 'corr_synthetic_job',
    causationId: 'audit_synthetic_job',
    idempotencyKey: MAIN_ID,
    status: 'pending',
    attempts: 0,
    nextAttemptAt: NOW,
    ...scenario.job
  };
  const snapshot = {
    id: 'synthetic_job',
    exists: true,
    data: () => ({ ...stored })
  };
  const transaction = {
    get: vi.fn(() => Promise.resolve(snapshot)),
    update: vi.fn((_reference: unknown, patch: Record<string, unknown>) => {
      Object.assign(stored, patch);
    })
  };
  const query = {
    where: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    get: vi.fn(() => Promise.resolve({ docs: [snapshot] })),
    doc: (id: string) => ({ id })
  };
  const collection = vi.fn((name: string) => {
    if (name === OUTBOX_COLLECTION) return query;
    if (name === 'calendar_event_takeovers') return links;
    if (name === APPOINTMENTS_COLLECTION)
      return {
        doc: () => ({
          get: () =>
            Promise.resolve({
              id: APPOINTMENT_ID,
              exists: scenario.appointment !== undefined,
              data: () => scenario.appointment
            })
        })
      };
    if (name === PATIENTS_COLLECTION)
      return {
        doc: () => ({
          get: () =>
            Promise.resolve({
              exists: scenario.patient !== undefined,
              data: () => scenario.patient
            })
        })
      };
    throw new Error('Unexpected collection in synthetic fixture.');
  });
  const processor = new OutboxProcessor(
    {
      collection,
      runTransaction: vi.fn(
        async (work: (tx: Transaction) => Promise<unknown>) =>
          work(transaction as unknown as Transaction)
      )
    } as unknown as Firestore,
    calendar.client,
    undefined,
    undefined,
    () => 0,
    'synthetic_worker',
    { titleFor: () => Promise.resolve(TITLE) },
    { calendarId: CALENDAR_ID, port: calendar.client }
  );
  const summary = await processor.processDue(NOW, 1);
  return { summary, stored };
}

function setup(state = 'pending', extra: Record<string, unknown> = {}) {
  const google = fakeGoogle();
  google.seed(HAND_ID);
  return { google, links: fakeLinks(link({ state, ...extra })) };
}

const methodsOn = (google: Google, id: string) =>
  google.calls.filter((call) => call.id === id).map((call) => call.method);

describe('the first write takes the hand-made event over', () => {
  it('PATCHes it with If-Match, clears description and guests, marks it ours', async () => {
    const { google, links } = setup();
    const { summary } = await run(google, links, { appointment: booking() });
    expect(summary).toMatchObject({ completed: 1, deadLettered: 0 });
    const patch = google.calls.find((call) => call.method === 'PATCH');
    expect(patch).toMatchObject({
      id: HAND_ID,
      ifMatch: ETAG_AT_LINK,
      sendUpdates: 'none'
    });
    expect(patch?.body).toMatchObject({
      id: HAND_ID,
      summary: TITLE,
      description: '',
      attendees: [],
      transparency: 'opaque',
      start: { dateTime: FIRST },
      extendedProperties: {
        private: {
          beauessenceLinkId: APPOINTMENT_ID,
          beauessenceSource: 'clinic_db'
        }
      }
    });
    // The hand-made cell is the booking's event: no second one is created.
    expect(google.events.has(MAIN_ID)).toBe(false);
    expect(google.events.size).toBe(1);
    expect(links.data).toMatchObject({ state: 'taken_over', lastEtag: '"v2"' });
    expect(links.data?.['manualReason']).toBeUndefined();
  });

  it.each([
    ['recurring', { recurrence: ['RRULE:FREQ=WEEKLY'] }],
    ['an instance of a recurring event', { recurringEventId: 'series_one' }],
    ['all-day', { start: { date: '2030-01-02' }, end: { date: '2030-01-03' } }]
  ])(
    'does not touch a %s event: manual_required and the booking gets its own',
    async (_name, extra) => {
      const google = fakeGoogle();
      google.seed(HAND_ID, extra);
      const links = fakeLinks(link());
      const { summary } = await run(google, links, { appointment: booking() });
      expect(summary).toMatchObject({ completed: 1, deadLettered: 0 });
      expect(methodsOn(google, HAND_ID)).toEqual(['GET']);
      expect(google.events.has(MAIN_ID)).toBe(true);
      expect(links.data).toMatchObject({
        state: 'manual_required',
        manualReason: 'recurring_or_all_day'
      });
    }
  );

  it('a 403 is manual_required and the booking still gets its own event', async () => {
    const { google, links } = setup();
    google.forbidden.add(HAND_ID);
    const { summary } = await run(google, links, { appointment: booking() });
    expect(summary).toMatchObject({ completed: 1, deadLettered: 0 });
    expect(links.data).toMatchObject({
      state: 'manual_required',
      manualReason: 'forbidden'
    });
    expect(google.events.has(MAIN_ID)).toBe(true);
  });

  it('a deleted event is manual_required and the booking still gets its own event', async () => {
    const { google, links } = setup();
    google.events.delete(HAND_ID);
    await run(google, links, { appointment: booking() });
    expect(links.data).toMatchObject({
      state: 'manual_required',
      manualReason: 'event_gone'
    });
    expect(google.events.has(MAIN_ID)).toBe(true);
  });

  it('an event edited after approval is never taken over at its latest version (412)', async () => {
    const { google, links } = setup();
    google.edit(HAND_ID);
    const { summary } = await run(google, links, { appointment: booking() });
    expect(summary).toMatchObject({ completed: 1, deadLettered: 0 });
    // One rejected write, then nothing more to the hand-made event.
    expect(methodsOn(google, HAND_ID)).toEqual(['GET', 'PATCH']);
    expect(google.events.get(HAND_ID)?.body['summary']).toBe(
      'someone typed this'
    );
    expect(links.data).toMatchObject({
      state: 'manual_required',
      manualReason: 'changed_since_approval'
    });
    expect(google.events.has(MAIN_ID)).toBe(true);
  });

  it('a crash after the write and before the record carries on from our marker', async () => {
    const { google, links } = setup();
    const projector = new CalendarTakeoverProjector(
      {
        collection: () => links
      } as unknown as Firestore,
      { calendarId: CALENDAR_ID, port: google.client }
    );
    const request = {
      idempotencyKey: MAIN_ID,
      action: 'upsert' as const,
      appointmentId: APPOINTMENT_ID,
      correlationId: 'corr_synthetic_job',
      causationId: 'audit_synthetic_job',
      appointmentStatus: 'confirmed',
      startsAt: FIRST,
      endsAt: '2030-01-02T04:30:00.000Z',
      colorId: '10',
      transparency: 'opaque' as const,
      bookingKind: 'initial',
      title: TITLE
    };
    links.failNextUpdates(1);
    await expect(projector.project(request, NOW)).rejects.toThrow(
      'synthetic storage failure'
    );
    expect(links.data?.['state']).toBe('pending');
    // The event is already ours, one version later than the approved one.
    expect(google.events.get(HAND_ID)?.version).toBe(2);

    await expect(projector.project(request, NOW)).resolves.toBe('handled');
    expect(links.data).toMatchObject({ state: 'taken_over', lastEtag: '"v3"' });
    expect(links.data?.['manualReason']).toBeUndefined();
    const patches = google.calls.filter((call) => call.method === 'PATCH');
    // The second write is guarded by the etag just read, not the approved one.
    expect(patches.map((call) => call.ifMatch)).toEqual([ETAG_AT_LINK, '"v2"']);
    expect(google.events.size).toBe(1);
  });
});

describe('after the takeover every update goes to the same event', () => {
  async function takenOver() {
    const made = setup();
    await run(made.google, made.links, { appointment: booking() });
    expect(made.links.data?.['state']).toBe('taken_over');
    return made;
  }

  it('a cancel or no-show rewrites the event, free, and never deletes it', async () => {
    const { google, links } = await takenOver();
    for (const [status, word] of [
      ['cancelled', '取消'],
      ['no_show', '未到']
    ] as const) {
      await run(google, links, {
        job: { appointmentStatus: status },
        appointment: booking({ status })
      });
      const event = google.events.get(HAND_ID);
      expect(event?.body['summary']).toBe(`${word}｜${TITLE}`);
      expect(event?.body['transparency']).toBe('transparent');
    }
    expect(google.calls.map((call) => call.method)).not.toContain('DELETE');
    expect(google.events.has(MAIN_ID)).toBe(false);
    expect(links.data?.['state']).toBe('taken_over');
  });

  it('a move writes the new time to the same event and leaves a 改期 event at the old one', async () => {
    const { google, links } = await takenOver();
    await run(google, links, {
      job: { historyStartsAt: [FIRST] },
      appointment: booking({
        startsAt: SECOND,
        calendarRescheduledFrom: [FIRST]
      })
    });
    expect(google.events.get(HAND_ID)?.body['start']).toMatchObject({
      dateTime: SECOND
    });
    const history = google.events.get(
      calendarEventIdForRescheduled(APPOINTMENT_ID, FIRST)
    );
    expect(history?.body['summary']).toBe(`改期｜${TITLE}`);
    expect(history?.body['transparency']).toBe('transparent');
    // The 改期 event is the system's own, never the taken-over one.
    expect(google.events.has(MAIN_ID)).toBe(false);
    expect(google.events.size).toBe(2);
  });

  it('moving back takes the 改期 event of that cell away', async () => {
    const { google, links } = await takenOver();
    await run(google, links, {
      job: { historyStartsAt: [FIRST] },
      appointment: booking({
        startsAt: SECOND,
        calendarRescheduledFrom: [FIRST]
      })
    });
    await run(google, links, {
      job: { historyStartsAt: [FIRST, SECOND] },
      appointment: booking({
        startsAt: FIRST,
        calendarRescheduledFrom: [FIRST, SECOND]
      })
    });
    expect(
      google.events.has(calendarEventIdForRescheduled(APPOINTMENT_ID, FIRST))
    ).toBe(false);
    expect(
      google.events.has(calendarEventIdForRescheduled(APPOINTMENT_ID, SECOND))
    ).toBe(true);
    expect(google.events.get(HAND_ID)?.body['start']).toMatchObject({
      dateTime: FIRST
    });
  });

  it('an edit made in Google between our read and write is retried, not overwritten', async () => {
    const { google, links } = await takenOver();
    const fetchBefore = google.calls.length;
    // The edit lands after the GET: make the first PATCH see a newer version.
    const original = google.client.getEvent.bind(google.client);
    vi.spyOn(google.client, 'getEvent').mockImplementationOnce(
      async (calendarId, eventId) => {
        const result = await original(calendarId, eventId);
        google.edit(HAND_ID);
        return result;
      }
    );
    const { summary } = await run(google, links, {
      job: { appointmentStatus: 'cancelled' },
      appointment: booking({ status: 'cancelled' })
    });
    expect(summary).toMatchObject({ retried: 1, completed: 0 });
    expect(
      google.calls.slice(fetchBefore).filter((call) => call.method === 'PATCH')
    ).toHaveLength(1);
    expect(google.events.get(HAND_ID)?.body['summary']).toBe(TITLE);
  });

  it('a taken-over event staff deleted in Google is released, and the booking gets its own', async () => {
    const { google, links } = await takenOver();
    google.events.delete(HAND_ID);
    await run(google, links, {
      job: { appointmentStatus: 'cancelled' },
      appointment: booking({ status: 'cancelled' })
    });
    expect(links.data?.['state']).toBe('released');
    expect(google.events.has(MAIN_ID)).toBe(true);
  });
});

describe('removal of a taken-over event (O11)', () => {
  async function takenOver() {
    const made = setup();
    await run(made.google, made.links, { appointment: booking() });
    return made;
  }

  it('a permanent delete, the record being gone, deletes it with If-Match', async () => {
    const { google, links } = await takenOver();
    const { summary } = await run(google, links, {
      job: { appointmentStatus: 'deleted' },
      appointment: undefined
    });
    expect(summary).toMatchObject({ completed: 1, deadLettered: 0 });
    const del = google.calls.find((call) => call.method === 'DELETE');
    expect(del).toMatchObject({
      id: HAND_ID,
      ifMatch: '"v2"',
      sendUpdates: 'none'
    });
    expect(google.events.size).toBe(0);
    expect(links.data?.['state']).toBe('released');
  });

  it('an archived patient takes the event off the calendar', async () => {
    const { google, links } = await takenOver();
    await run(google, links, {
      job: {
        retentionOperation: 'archive',
        retentionArchivedAt: ARCHIVED_AT
      },
      appointment: booking(),
      patient: { archivedAt: ARCHIVED_AT }
    });
    expect(google.events.size).toBe(0);
    expect(links.data?.['state']).toBe('released');
  });

  it('an event staff edited since our last write is not deleted (412)', async () => {
    const { google, links } = await takenOver();
    google.edit(HAND_ID);
    const { summary } = await run(google, links, {
      job: { appointmentStatus: 'deleted' },
      appointment: undefined
    });
    expect(summary).toMatchObject({ completed: 1, deadLettered: 0 });
    expect(google.events.has(HAND_ID)).toBe(true);
    expect(links.data).toMatchObject({
      state: 'manual_required',
      manualReason: 'delete_blocked'
    });
  });

  it('an event that lost our marker is not deleted', async () => {
    const { google, links } = await takenOver();
    const stored = google.events.get(HAND_ID);
    if (stored !== undefined)
      stored.body['extendedProperties'] = { private: {} };
    await run(google, links, {
      job: { appointmentStatus: 'deleted' },
      appointment: undefined
    });
    expect(google.events.has(HAND_ID)).toBe(true);
    expect(links.data).toMatchObject({
      state: 'manual_required',
      manualReason: 'not_ours'
    });
  });

  it('a 403 on delete is manual_required', async () => {
    const { google, links } = await takenOver();
    google.forbidden.add(HAND_ID);
    await run(google, links, {
      job: { appointmentStatus: 'deleted' },
      appointment: undefined
    });
    expect(google.events.has(HAND_ID)).toBe(true);
    expect(links.data).toMatchObject({
      state: 'manual_required',
      manualReason: 'forbidden'
    });
  });

  it('a link never written to is given up and the hand-made event left alone', async () => {
    const { google, links } = setup('pending');
    await run(google, links, {
      job: { appointmentStatus: 'deleted' },
      appointment: undefined
    });
    expect(methodsOn(google, HAND_ID)).toEqual([]);
    expect(google.events.has(HAND_ID)).toBe(true);
    expect(links.data?.['state']).toBe('released');
  });
});

describe('a hand-made event without a takeover link is never touched', () => {
  it('no link: a deletion does not delete it, a projection does not write it', async () => {
    const google = fakeGoogle();
    google.seed(HAND_ID);
    const links = fakeLinks(undefined);
    await run(google, links, { appointment: booking() });
    await run(google, links, {
      job: { appointmentStatus: 'deleted' },
      appointment: undefined
    });
    expect(methodsOn(google, HAND_ID)).toEqual([]);
    expect(google.events.has(HAND_ID)).toBe(true);
  });

  it.each(['manual_required', 'released'] as const)(
    'a %s link: ordinary projection only, the hand-made event untouched',
    async (state) => {
      const google = fakeGoogle();
      google.seed(HAND_ID);
      const links = fakeLinks(
        link({
          state,
          ...(state === 'manual_required' ? { manualReason: 'forbidden' } : {})
        })
      );
      await run(google, links, { appointment: booking() });
      await run(google, links, {
        job: { appointmentStatus: 'deleted' },
        appointment: undefined
      });
      expect(methodsOn(google, HAND_ID)).toEqual([]);
      expect(google.events.has(HAND_ID)).toBe(true);
    }
  );

  it('an unreadable link fails the job closed instead of making a second event', async () => {
    const google = fakeGoogle();
    const links = fakeLinks({ state: 'taken_over' });
    const { summary } = await run(google, links, { appointment: booking() });
    expect(summary).toMatchObject({ deadLettered: 1 });
    expect(google.events.size).toBe(0);
  });
});
