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
  // The next call of this method fails: a status answer, or `lost` (applied,
  // then the connection drops before the answer arrives).
  const faults: { method: string; fault: number | 'lost' }[] = [];
  const answer = (status: number, body: unknown = {}) =>
    Promise.resolve({
      status,
      text: () => Promise.resolve(JSON.stringify(body))
    });
  const apply = (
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
    if (init.method === 'GET' && path.endsWith('/events')) return answer(200);
    const stored = events.get(id);
    if (init.method === 'POST') {
      if (stored !== undefined) return answer(409);
      events.set(id, { version: 1, body });
      return answer(200, { status: 'confirmed', etag: '"v1"' });
    }
    if (stored === undefined) return answer(404);
    if (init.method === 'GET')
      return answer(200, {
        id,
        status: 'confirmed',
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
  const fetchImpl = async (
    url: string,
    init: { method: string; headers?: Record<string, string>; body?: string }
  ): ReturnType<typeof answer> => {
    const index = faults.findIndex((entry) => entry.method === init.method);
    const fault = index < 0 ? undefined : faults.splice(index, 1)[0]?.fault;
    if (fault === undefined) return apply(url, init);
    if (fault === 'lost') {
      await apply(url, init);
      throw new Error('connection reset');
    }
    return answer(fault);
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
    failNext(method: string, fault: number | 'lost'): void {
      faults.push({ method, fault });
    },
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
    /** Another worker run wrote our marker onto the event since this run read it. */
    writtenByAnotherRun(id: string): void {
      const stored = events.get(id);
      if (stored === undefined) return;
      stored.version += 1;
      stored.body = {
        ...stored.body,
        summary: TITLE,
        extendedProperties: {
          private: {
            beauessenceLinkId: APPOINTMENT_ID,
            beauessenceSource: 'clinic_db'
          }
        }
      };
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
  let readFailure: Error | undefined;
  return {
    get data() {
      return data;
    },
    failNextRead(error: Error) {
      readFailure = error;
    },
    failNextUpdates(times: number) {
      failUpdates = times;
    },
    doc: (id: string) => ({
      id,
      get: () => {
        const failure = readFailure;
        readFailure = undefined;
        if (failure !== undefined) return Promise.reject(failure);
        return Promise.resolve({
          exists: data !== undefined,
          data: () => data
        });
      },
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
    // No sync runs here.
    if (
      name === 'calendar_pilot_mirrors' ||
      name === 'calendar_pilot_configuration'
    )
      return {
        where: () => ({ get: () => Promise.resolve({ docs: [] }) }),
        doc: () => ({ get: () => Promise.resolve({ data: () => undefined }) })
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
  it('PATCHes it with If-Match, clears what staff attached, marks it ours', async () => {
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
      visibility: 'default',
      attachments: [],
      conferenceData: null,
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
    // One rejected write, one more look to tell another run from staff, and
    // nothing else to the hand-made event.
    expect(methodsOn(google, HAND_ID)).toEqual(['GET', 'PATCH', 'GET']);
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
      ['no_show', '爽約']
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

  it('an event staff edited since our last write is deleted: it is still ours', async () => {
    const { google, links } = await takenOver();
    google.edit(HAND_ID);
    const { summary } = await run(google, links, {
      job: { appointmentStatus: 'deleted' },
      appointment: undefined
    });
    expect(summary).toMatchObject({ completed: 1, deadLettered: 0 });
    expect(google.calls.find((call) => call.method === 'DELETE')).toMatchObject(
      { id: HAND_ID, ifMatch: '"v3"' }
    );
    expect(google.events.has(HAND_ID)).toBe(false);
    expect(links.data?.['state']).toBe('released');
  });

  it('a 412 on the delete is retried and records nothing', async () => {
    const { google, links } = await takenOver();
    google.failNext('DELETE', 412);
    const { summary } = await run(google, links, {
      job: { appointmentStatus: 'deleted' },
      appointment: undefined
    });
    expect(summary).toMatchObject({ retried: 1, completed: 0 });
    expect(google.events.has(HAND_ID)).toBe(true);
    expect(links.data?.['state']).toBe('taken_over');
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

  it.each([
    ['another booking', APPOINTMENT_ID + '_other', 'clinic_db'],
    ['another source', APPOINTMENT_ID, 'other_source']
  ])(
    'an event marked for %s is not deleted',
    async (_name, beauessenceLinkId, beauessenceSource) => {
      for (const state of ['pending', 'taken_over', 'manual_required']) {
        const google = fakeGoogle();
        google.seed(HAND_ID, {
          extendedProperties: {
            private: { beauessenceLinkId, beauessenceSource }
          }
        });
        const links = fakeLinks(
          link({
            state,
            ...(state === 'pending' ? {} : { lastEtag: '"v1"' }),
            ...(state === 'manual_required' ? { manualReason: 'not_ours' } : {})
          })
        );
        await run(google, links, {
          job: { appointmentStatus: 'deleted' },
          appointment: undefined
        });
        expect(methodsOn(google, HAND_ID)).toEqual(['GET']);
        expect(links.data?.['state']).toBe('manual_required');
      }
    }
  );

  it('an event staff made recurring is kept whole, and staff are told', async () => {
    const { google, links } = await takenOver();
    const stored = google.events.get(HAND_ID);
    if (stored !== undefined) stored.body['recurrence'] = ['RRULE:FREQ=WEEKLY'];
    const { summary } = await run(google, links, {
      job: { appointmentStatus: 'deleted' },
      appointment: undefined
    });
    expect(summary).toMatchObject({ completed: 1 });
    expect(google.events.has(HAND_ID)).toBe(true);
    expect(links.data).toMatchObject({
      state: 'manual_required',
      manualReason: 'delete_blocked'
    });
  });

  it('a recurring event staff already acknowledged asks once more, to delete it', async () => {
    const google = fakeGoogle();
    google.seed(HAND_ID, {
      recurrence: ['RRULE:FREQ=WEEKLY'],
      extendedProperties: {
        private: {
          beauessenceLinkId: APPOINTMENT_ID,
          beauessenceSource: 'clinic_db'
        }
      }
    });
    const acknowledged = { acknowledgedBy: 'staff_alpha', acknowledgedAt: NOW };
    const links = fakeLinks(
      link({
        state: 'manual_required',
        lastEtag: '"v1"',
        manualReason: 'recurring_or_all_day',
        ...acknowledged
      })
    );
    const deleted = {
      job: { appointmentStatus: 'deleted' },
      appointment: undefined
    };
    await run(google, links, deleted);
    expect(google.events.has(HAND_ID)).toBe(true);
    expect(links.data).toMatchObject({
      state: 'manual_required',
      manualReason: 'delete_blocked'
    });
    expect(links.data?.['acknowledgedBy']).toBeUndefined();
    // Acknowledged again: another removal leaves it so.
    await links.doc(APPOINTMENT_ID).update(acknowledged);
    const before = { ...links.data };
    await run(google, links, deleted);
    expect(links.data).toEqual(before);
  });

  it('an archive during the write keeps the job when the removal fails', async () => {
    const { google, links } = await takenOver();
    const before = google.calls.length;
    let failed = false;
    const { summary, stored } = await run(google, links, {
      appointment: booking(),
      // Archived once the update has reached Google.
      get patient() {
        const written = google.calls
          .slice(before)
          .some((call) => call.method === 'PATCH');
        if (!written) return {};
        // Once: the system's own event is deleted right after this one.
        if (!failed) google.failNext('DELETE', 503);
        failed = true;
        return { archivedAt: ARCHIVED_AT };
      }
    });
    expect(summary).toMatchObject({ retried: 1, completed: 0 });
    expect(stored['status']).toBe('pending');
    expect(google.events.has(HAND_ID)).toBe(true);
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

  it('a link never written to leaves the hand-made event alone and tells staff', async () => {
    const { google, links } = setup('pending');
    const { summary } = await run(google, links, {
      job: { appointmentStatus: 'deleted' },
      appointment: undefined
    });
    expect(summary).toMatchObject({ completed: 1, deadLettered: 0 });
    // Looked at, never changed or deleted.
    expect(methodsOn(google, HAND_ID)).toEqual(['GET']);
    expect(google.events.get(HAND_ID)?.body['summary']).toBe(
      'someone typed this'
    );
    expect(links.data).toMatchObject({
      state: 'manual_required',
      manualReason: 'never_taken_over'
    });
  });

  it('a link whose event staff already deleted is simply released', async () => {
    const { google, links } = setup('pending');
    google.events.delete(HAND_ID);
    await run(google, links, {
      job: { appointmentStatus: 'deleted' },
      appointment: undefined
    });
    expect(links.data?.['state']).toBe('released');
  });
});

describe('a write that landed but was never recorded (M1)', () => {
  const deleteJob = {
    job: { appointmentStatus: 'deleted' },
    appointment: undefined
  };

  it('a PATCH whose answer was lost, then the booking is deleted: the cell is deleted', async () => {
    const { google, links } = setup();
    google.failNext('PATCH', 'lost');
    const first = await run(google, links, { appointment: booking() });
    // The connection dropped: the job is tried again later, the link is still pending.
    expect(first.summary).toMatchObject({ retried: 1, completed: 0 });
    expect(links.data?.['state']).toBe('pending');
    expect(google.events.get(HAND_ID)?.body['summary']).toBe(TITLE);

    const second = await run(google, links, deleteJob);
    expect(second.summary).toMatchObject({ completed: 1, deadLettered: 0 });
    expect(google.events.size).toBe(0);
    expect(google.calls.find((call) => call.method === 'DELETE')).toMatchObject(
      { id: HAND_ID, ifMatch: '"v2"' }
    );
    expect(links.data?.['state']).toBe('released');
  });

  it('a PATCH that landed but whose record failed, then the booking is deleted: the cell is deleted', async () => {
    const { google, links } = setup();
    links.failNextUpdates(1);
    const first = await run(google, links, { appointment: booking() });
    expect(first.summary).toMatchObject({ completed: 0 });
    expect(links.data?.['state']).toBe('pending');
    expect(google.events.get(HAND_ID)?.version).toBe(2);

    await run(google, links, deleteJob);
    expect(google.events.size).toBe(0);
    expect(links.data?.['state']).toBe('released');
  });

  it('an edit between our read and the delete stops that run; the next one reads again', async () => {
    const { google, links } = setup();
    google.failNext('PATCH', 'lost');
    await run(google, links, { appointment: booking() });
    const original = google.client.getEvent.bind(google.client);
    vi.spyOn(google.client, 'getEvent').mockImplementationOnce(
      async (...args) => {
        const result = await original(...args);
        google.edit(HAND_ID);
        return result;
      }
    );
    const { summary } = await run(google, links, deleteJob);
    expect(summary).toMatchObject({ retried: 1, completed: 0 });
    expect(google.events.has(HAND_ID)).toBe(true);
    expect(links.data?.['state']).toBe('pending');
  });
});

describe('Google fails once (M2): the job is retried, not dead-lettered', () => {
  it.each([
    ['a 503 on the write', 503],
    ['a lost connection after the write', 'lost' as const]
  ])('first write, %s', async (_name, fault) => {
    const { google, links } = setup();
    google.failNext('PATCH', fault);
    const first = await run(google, links, { appointment: booking() });
    expect(first.summary).toMatchObject({ retried: 1, deadLettered: 0 });
    const second = await run(google, links, { appointment: booking() });
    expect(second.summary).toMatchObject({ completed: 1 });
    expect(google.events.size).toBe(1);
    expect(google.events.has(MAIN_ID)).toBe(false);
    expect(links.data?.['state']).toBe('taken_over');
  });

  it('a 503 on the read is retried too', async () => {
    const { google, links } = setup();
    google.failNext('GET', 503);
    const first = await run(google, links, { appointment: booking() });
    expect(first.summary).toMatchObject({ retried: 1, deadLettered: 0 });
    await run(google, links, { appointment: booking() });
    expect(links.data?.['state']).toBe('taken_over');
    expect(google.events.size).toBe(1);
  });

  async function takenOver() {
    const made = setup();
    await run(made.google, made.links, { appointment: booking() });
    return made;
  }

  it('a cancel', async () => {
    const { google, links } = await takenOver();
    google.failNext('PATCH', 503);
    const cancelled = {
      job: { appointmentStatus: 'cancelled' },
      appointment: booking({ status: 'cancelled' })
    };
    expect((await run(google, links, cancelled)).summary).toMatchObject({
      retried: 1,
      deadLettered: 0
    });
    await run(google, links, cancelled);
    expect(google.events.get(HAND_ID)?.body['summary']).toBe(`取消｜${TITLE}`);
    expect(google.events.size).toBe(1);
  });

  it('a move', async () => {
    const { google, links } = await takenOver();
    google.failNext('PATCH', 503);
    const moved = {
      job: { historyStartsAt: [FIRST] },
      appointment: booking({
        startsAt: SECOND,
        calendarRescheduledFrom: [FIRST]
      })
    };
    expect((await run(google, links, moved)).summary).toMatchObject({
      retried: 1,
      deadLettered: 0
    });
    await run(google, links, moved);
    expect(google.events.get(HAND_ID)?.body['start']).toMatchObject({
      dateTime: SECOND
    });
    expect(
      google.events.has(calendarEventIdForRescheduled(APPOINTMENT_ID, FIRST))
    ).toBe(true);
  });

  it('a permanent delete', async () => {
    const { google, links } = await takenOver();
    google.failNext('DELETE', 503);
    const removal = {
      job: { appointmentStatus: 'deleted' },
      appointment: undefined
    };
    expect((await run(google, links, removal)).summary).toMatchObject({
      retried: 1,
      deadLettered: 0
    });
    expect(google.events.has(HAND_ID)).toBe(true);
    await run(google, links, removal);
    expect(google.events.size).toBe(0);
    expect(links.data?.['state']).toBe('released');
  });
});

describe('details of the takeover', () => {
  it("after the conditional delete the ordinary removal runs too, so an older worker's event goes", async () => {
    const made = setup();
    await run(made.google, made.links, { appointment: booking() });
    // An older worker, running while versions overlapped, made the system's own event.
    made.google.seed(MAIN_ID);
    await run(made.google, made.links, {
      job: { appointmentStatus: 'deleted' },
      appointment: undefined
    });
    expect(made.google.events.size).toBe(0);
  });

  it('a 412 on the first write that another run caused is retried, not given up', async () => {
    const { google, links } = setup();
    // Between this run's read and its write, another run takes the event over.
    const original = google.client.getEvent.bind(google.client);
    vi.spyOn(google.client, 'getEvent').mockImplementationOnce(
      async (...args) => {
        const result = await original(...args);
        google.writtenByAnotherRun(HAND_ID);
        return result;
      }
    );
    const first = await run(google, links, { appointment: booking() });
    expect(first.summary).toMatchObject({ retried: 1, completed: 0 });
    expect(links.data?.['state']).toBe('pending');
    const second = await run(google, links, { appointment: booking() });
    expect(second.summary).toMatchObject({ completed: 1 });
    expect(links.data?.['state']).toBe('taken_over');
    expect(google.events.size).toBe(1);
  });

  it('every call carries the outbox deadline, not its own 90 seconds', async () => {
    const { google, links } = setup();
    const getEvent = vi.spyOn(google.client, 'getEvent');
    const patch = vi.spyOn(google.client, 'patchTakenOverEvent');
    await run(google, links, { appointment: booking() });
    const deadline = {
      signal: expect.any(AbortSignal) as unknown,
      timeoutMs: expect.any(Number) as unknown
    };
    expect(getEvent.mock.calls[0]?.[2]).toMatchObject(deadline);
    expect(patch.mock.calls[0]?.[4]).toMatchObject(deadline);
    const del = vi.spyOn(google.client, 'deleteTakenOverEvent');
    await run(google, links, {
      job: { appointmentStatus: 'deleted' },
      appointment: undefined
    });
    expect(del.mock.calls[0]?.[3]).toMatchObject(deadline);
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
    'a %s link: ordinary projection, the hand-made event never changed',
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
      // A removal only looks at a manual_required event.
      expect(methodsOn(google, HAND_ID)).toEqual(
        state === 'manual_required' ? ['GET'] : []
      );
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

describe('a removal that does not go through', () => {
  const deleted = {
    job: { appointmentStatus: 'deleted', historyStartsAt: [SECOND] },
    appointment: undefined
  };
  const HISTORY_ID = calendarEventIdForRescheduled(APPOINTMENT_ID, SECOND);
  const marked = {
    extendedProperties: {
      private: {
        beauessenceLinkId: APPOINTMENT_ID,
        beauessenceSource: 'clinic_db'
      }
    }
  };
  /** A taken-over event, plus the system's own main and history events. */
  function everything(state = 'taken_over') {
    const google = fakeGoogle();
    google.seed(HAND_ID, marked);
    google.seed(MAIN_ID);
    google.seed(HISTORY_ID);
    const links = fakeLinks(
      link({
        state,
        lastEtag: '"v1"',
        ...(state === 'manual_required'
          ? {
              manualReason: 'delete_blocked',
              acknowledgedBy: 'staff_alpha',
              acknowledgedAt: NOW
            }
          : {})
      })
    );
    return { google, links };
  }

  it.each(['GET', 'DELETE'])(
    'a failed %s of the taken-over event still removes our own events',
    async (method) => {
      const { google, links } = everything();
      google.failNext(method, 503);
      // Our own events are deleted with the same method: fail the first only.
      const { summary } = await run(google, links, deleted);
      expect(summary).toMatchObject({ retried: 1, completed: 0 });
      expect([...google.events.keys()]).toEqual([HAND_ID]);
      expect(links.data?.['state']).toBe('taken_over');
    }
  );

  it('a 403 on delete records the notice once and keeps the job', async () => {
    const { google, links } = everything();
    google.forbidden.add(HAND_ID);
    expect((await run(google, links, deleted)).summary).toMatchObject({
      retried: 1
    });
    expect([...google.events.keys()]).toEqual([HAND_ID]);
    expect(links.data).toMatchObject({
      state: 'manual_required',
      manualReason: 'forbidden'
    });
    // Staff acknowledge; the retry must not bring the notice back.
    await links.doc(APPOINTMENT_ID).update({
      acknowledgedBy: 'staff_alpha',
      acknowledgedAt: NOW
    });
    const acknowledged = { ...links.data };
    expect((await run(google, links, deleted)).summary).toMatchObject({
      retried: 1
    });
    expect(links.data).toEqual(acknowledged);
  });

  it('a manual_required event that is still ours is deleted and released', async () => {
    const { google, links } = everything('manual_required');
    const { summary } = await run(google, links, deleted);
    expect(summary).toMatchObject({ completed: 1 });
    expect(google.events.size).toBe(0);
    expect(links.data?.['state']).toBe('released');
    expect(links.data?.['manualReason']).toBeUndefined();
    expect(links.data?.['acknowledgedBy']).toBeUndefined();
    expect(links.data?.['acknowledgedAt']).toBeUndefined();
  });

  it('a manual_required event that is not ours: neither it nor the link is written', async () => {
    const { google, links } = everything('manual_required');
    google.seed(HAND_ID);
    const before = { ...links.data };
    const { summary } = await run(google, links, deleted);
    expect(summary).toMatchObject({ completed: 1 });
    expect(methodsOn(google, HAND_ID)).toEqual(['GET']);
    expect([...google.events.keys()]).toEqual([HAND_ID]);
    expect(links.data).toEqual(before);
  });

  const atLimit = (attempts: number) => ({
    ...deleted,
    job: { ...deleted.job, attempts }
  });

  it('stays queued at the limit and asks for a person', async () => {
    const { google, links } = everything();
    google.failNext('GET', 503);
    const { stored } = await run(google, links, atLimit(11));
    expect(stored).toMatchObject({
      status: 'pending',
      attempts: 12,
      needsOperator: true
    });
  });

  it.each([4, 8, 10, 13, 14])(
    'a transient Firestore fault (gRPC %i) is retried past the limit',
    async (code) => {
      const { google, links } = everything();
      links.failNextRead(Object.assign(new Error('synthetic'), { code }));
      const { stored } = await run(google, links, atLimit(30));
      expect(stored).toMatchObject({ status: 'pending', attempts: 31 });
    }
  );

  it('any other error keeps the ordinary limit, even for a removal', async () => {
    const { google, links } = everything();
    links.failNextRead(new Error('synthetic fault'));
    const { stored } = await run(google, links, atLimit(30));
    expect(stored).toMatchObject({ status: 'dead_letter', attempts: 31 });
  });

  it('a job that is no longer a removal starts a fresh allowance', async () => {
    const google = fakeGoogle();
    google.failNext('POST', 503);
    const { stored } = await run(google, fakeLinks(undefined), {
      job: { attempts: 30, needsOperator: true },
      appointment: booking()
    });
    expect(stored).toMatchObject({
      status: 'pending',
      attempts: 1,
      needsOperator: false
    });
  });
});
