import type { Firestore, Transaction } from 'firebase-admin/firestore';
import {
  calendarEventIdForAppointment,
  calendarEventIdForRescheduled
} from '@beauessence/domain';
import { describe, expect, it, vi } from 'vitest';

import {
  CalendarTitleReadError,
  type CalendarTitleSource
} from './calendar-title-source.js';
import { GoogleCalendarClient } from './google-calendar.js';
import {
  APPOINTMENTS_COLLECTION,
  OUTBOX_COLLECTION,
  OutboxProcessor,
  PATIENTS_COLLECTION
} from './outbox-processor.js';

/**
 * CALENDAR-KEEP-EVENTS-2026-12-15, end to end through the real Google client
 * against a fake Calendar: the outbox worker never deletes the event of a
 * cancelled, no-show or rescheduled booking; it rewrites it.
 */

const NOW = '2028-02-29T00:00:00Z';
const FIRST = '2030-01-02T04:00:00.000Z';
const SECOND = '2030-01-02T05:00:00.000Z';
const THIRD = '2030-01-02T06:00:00.000Z';
const FOURTH = '2030-01-02T07:00:00.000Z';
const ARCHIVED_AT = '2028-02-28T00:00:00.000Z';
const APPOINTMENT_ID = 'appointment_alpha';
const MAIN_ID = calendarEventIdForAppointment(APPOINTMENT_ID);
const historyId = (startsAt: string) =>
  calendarEventIdForRescheduled(APPOINTMENT_ID, startsAt);
const TITLE = '止鼾初診/合成患者甲99999999 0520';

interface StoredEvent {
  id: string;
  summary: string;
  transparency?: string;
  start: { dateTime: string };
  end: { dateTime: string };
  extendedProperties: { private: Record<string, string> };
}

/** A Calendar that behaves like Google for insert (409), patch, delete (404) and list. */
function fakeGoogle() {
  const events = new Map<string, StoredEvent>();
  const calls: { method: string; id: string }[] = [];
  const answer = (status: number, body: unknown = {}) =>
    Promise.resolve({
      status,
      text: () => Promise.resolve(JSON.stringify(body))
    });
  const fetchImpl = (
    url: string,
    init: { method: string; body?: string }
  ): ReturnType<typeof answer> => {
    const path = new URL(url).pathname;
    if (init.method === 'GET') {
      const stored = events.get(path.split('/').pop() ?? '');
      if (stored !== undefined)
        return answer(200, { status: 'confirmed', etag: '"v1"', ...stored });
      return answer(path.endsWith('/events') ? 200 : 404);
    }
    const body = init.body === undefined ? {} : JSON.parse(init.body);
    const id =
      init.method === 'POST'
        ? (body as StoredEvent).id
        : decodeURIComponent(new URL(url).pathname.split('/').pop() ?? '');
    calls.push({ method: init.method, id });
    // Google refuses an event without a time.
    if (init.method !== 'DELETE' && (body as StoredEvent).start.dateTime === '')
      return answer(400);
    if (init.method === 'POST') {
      if (events.has(id)) return answer(409);
      events.set(id, body as StoredEvent);
      return answer(200, { status: 'confirmed' });
    }
    if (init.method === 'PATCH') {
      const stored = events.get(id);
      if (stored === undefined) return answer(404);
      events.set(id, { ...stored, ...(body as StoredEvent) });
      return answer(200, { status: 'confirmed' });
    }
    return events.delete(id) ? answer(204) : answer(404);
  };
  const client = new GoogleCalendarClient({
    calendarId: 'synthetic@group.calendar.google.com',
    getAccessToken: () => Promise.resolve('synthetic-token'),
    fetchImpl
  });
  return { client, events, calls };
}

interface Scenario {
  readonly job?: Record<string, unknown>;
  /** `undefined` means the record is gone. */
  readonly appointment: Record<string, unknown> | undefined;
  readonly patient?: Record<string, unknown>;
  readonly titleFor?: CalendarTitleSource['titleFor'];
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

async function run(
  calendar: ReturnType<typeof fakeGoogle>['client'],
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
    calendar,
    undefined,
    undefined,
    () => 0,
    'synthetic_worker',
    { titleFor: scenario.titleFor ?? (() => Promise.resolve(TITLE)) }
  );
  const summary = await processor.processDue(NOW, 1);
  return { summary, stored };
}

describe('a cancelled or no-show booking keeps its event (rules 1 and 2)', () => {
  it('cancel rewrites the event: title starts with 取消, free, nothing deleted', async () => {
    const { client, events, calls } = fakeGoogle();
    await run(client, {
      job: { appointmentStatus: 'confirmed' },
      appointment: booking()
    });
    const { summary } = await run(client, {
      job: { appointmentStatus: 'cancelled' },
      appointment: booking({ status: 'cancelled' })
    });
    expect(summary).toMatchObject({ completed: 1, deadLettered: 0 });
    expect(calls.map((call) => call.method)).not.toContain('DELETE');
    expect(events.size).toBe(1);
    const event = events.get(MAIN_ID);
    expect(event?.summary).toBe(`取消｜${TITLE}`);
    expect(event?.transparency).toBe('transparent');
  });

  it('no-show writes 爽約 and free; a correction brings the busy plain event back', async () => {
    const { client, events } = fakeGoogle();
    await run(client, {
      job: { appointmentStatus: 'no_show' },
      appointment: booking({ status: 'no_show' })
    });
    expect(events.get(MAIN_ID)?.summary).toBe(`爽約｜${TITLE}`);
    expect(events.get(MAIN_ID)?.transparency).toBe('transparent');

    await run(client, {
      job: { appointmentStatus: 'confirmed' },
      appointment: booking()
    });
    expect(events.size).toBe(1);
    expect(events.get(MAIN_ID)?.summary).toBe(TITLE);
    expect(events.get(MAIN_ID)?.transparency).toBe('opaque');
  });

  it('a visit correction (arrival undone, or restored) clears the prefix the same way', async () => {
    const { client, events } = fakeGoogle();
    await run(client, {
      appointment: booking({ status: 'arrived' })
    });
    expect(events.get(MAIN_ID)?.summary).toBe(`✅到診｜${TITLE}`);
    await run(client, { appointment: booking({ status: 'confirmed' }) });
    expect(events.get(MAIN_ID)?.summary).toBe(TITLE);
    expect(events.get(MAIN_ID)?.transparency).toBe('opaque');
  });

  it('a finished visit reads 已到診 and stays busy', async () => {
    const { client, events } = fakeGoogle();
    await run(client, { appointment: booking({ status: 'completed' }) });
    expect(events.get(MAIN_ID)?.summary).toBe(`已到診｜${TITLE}`);
    expect(events.get(MAIN_ID)?.transparency).toBe('opaque');
  });

  it('resending the same cancel job leaves one event', async () => {
    const { client, events } = fakeGoogle();
    for (let attempt = 0; attempt < 3; attempt += 1)
      await run(client, {
        job: { appointmentStatus: 'cancelled' },
        appointment: booking({ status: 'cancelled' })
      });
    expect(events.size).toBe(1);
  });

  it('a cancelled job whose record is already gone removes the event instead of writing', async () => {
    const { client, events } = fakeGoogle();
    await run(client, { appointment: booking() });
    await run(client, {
      job: { appointmentStatus: 'cancelled' },
      appointment: undefined
    });
    expect(events.size).toBe(0);
  });
});

describe('a reschedule keeps the booking event and leaves a 改期 event (rule 3)', () => {
  it('moves the same event and adds one free 30-minute event at the original time', async () => {
    const { client, events } = fakeGoogle();
    await run(client, { appointment: booking() });
    await run(client, {
      job: { historyStartsAt: [FIRST] },
      appointment: booking({
        startsAt: SECOND,
        calendarRescheduledFrom: [FIRST]
      })
    });
    expect(events.size).toBe(2);
    expect(events.get(MAIN_ID)?.start.dateTime).toBe(SECOND);
    const old = events.get(historyId(FIRST));
    expect(old?.summary).toBe(`改期｜${TITLE}`);
    expect(old?.transparency).toBe('transparent');
    expect(old?.start.dateTime).toBe(FIRST);
    expect(old?.end.dateTime).toBe('2030-01-02T04:30:00.000Z');
    // Never mistaken for the booking itself.
    expect(old?.extendedProperties.private).not.toHaveProperty(
      'beauessenceLinkId'
    );
  });

  it('three moves leave three 改期 events and one current event', async () => {
    const { client, events } = fakeGoogle();
    await run(client, { appointment: booking() });
    const starts = [FIRST, SECOND, THIRD, FOURTH];
    for (let index = 1; index < starts.length; index += 1)
      await run(client, {
        job: { historyStartsAt: starts.slice(0, index) },
        appointment: booking({
          startsAt: starts[index],
          calendarRescheduledFrom: starts.slice(0, index)
        })
      });
    expect(events.size).toBe(4);
    expect(
      [...events.values()].filter((event) => event.summary.startsWith('改期'))
    ).toHaveLength(3);
    expect(events.get(MAIN_ID)?.start.dateTime).toBe(FOURTH);
    expect(events.get(MAIN_ID)?.transparency).toBe('opaque');
  });

  it('moving back to the original time takes that 改期 event away', async () => {
    const { client, events } = fakeGoogle();
    await run(client, { appointment: booking() });
    await run(client, {
      job: { historyStartsAt: [FIRST] },
      appointment: booking({
        startsAt: SECOND,
        calendarRescheduledFrom: [FIRST]
      })
    });
    await run(client, {
      job: { historyStartsAt: [FIRST, SECOND] },
      appointment: booking({
        startsAt: FIRST,
        calendarRescheduledFrom: [FIRST, SECOND]
      })
    });
    expect(events.has(historyId(FIRST))).toBe(false);
    expect(events.has(historyId(SECOND))).toBe(true);
    expect(events.get(MAIN_ID)?.start.dateTime).toBe(FIRST);
    expect(events.size).toBe(2);
  });

  it('resending a reschedule job does not add a second 改期 event', async () => {
    const { client, events } = fakeGoogle();
    const again = {
      job: { historyStartsAt: [FIRST] },
      appointment: booking({
        startsAt: SECOND,
        calendarRescheduledFrom: [FIRST]
      })
    };
    for (let attempt = 0; attempt < 3; attempt += 1) await run(client, again);
    expect(events.size).toBe(2);
  });

  it('a late job cannot bring back a 改期 event a later move already took away', async () => {
    const { client, events } = fakeGoogle();
    // The booking is back at FIRST by the time the first move's job runs.
    await run(client, {
      job: { historyStartsAt: [FIRST] },
      appointment: booking({
        startsAt: FIRST,
        calendarRescheduledFrom: [FIRST, SECOND]
      })
    });
    expect(events.has(historyId(FIRST))).toBe(false);
  });

  it('a later move writes the 改期 event an earlier failed job never wrote', async () => {
    const { client, events } = fakeGoogle();
    await run(client, { appointment: booking() });
    // The FIRST → SECOND job never reached Google; SECOND → THIRD does.
    await run(client, {
      job: { historyStartsAt: [FIRST, SECOND] },
      appointment: booking({
        startsAt: THIRD,
        calendarRescheduledFrom: [FIRST, SECOND]
      })
    });
    expect(events.has(historyId(FIRST))).toBe(true);
    expect(events.has(historyId(SECOND))).toBe(true);
    expect(events.size).toBe(3);
  });
});

describe('deletion and archive take the 改期 events down too (rule 4)', () => {
  async function bookingWithTwoMoves() {
    const google = fakeGoogle();
    await run(google.client, { appointment: booking() });
    for (const [to, list] of [
      [SECOND, [FIRST]],
      [THIRD, [FIRST, SECOND]]
    ] as const)
      await run(google.client, {
        job: { historyStartsAt: list },
        appointment: booking({ startsAt: to, calendarRescheduledFrom: list })
      });
    expect(google.events.size).toBe(3);
    return google;
  }

  it('a permanent delete removes the booking event and every 改期 event, the record being gone', async () => {
    const { client, events } = await bookingWithTwoMoves();
    await run(client, {
      job: {
        appointmentStatus: 'deleted',
        historyStartsAt: [FIRST, SECOND]
      },
      appointment: undefined
    });
    expect(events.size).toBe(0);
  });

  it.each(['never delivered', 'delivered late', 'delivered'])(
    'a deletion after moving back removes everything (the move back was %s)',
    async (moveBack) => {
      const { client, events } = fakeGoogle();
      await run(client, { appointment: booking() });
      await run(client, {
        job: { historyStartsAt: [FIRST] },
        appointment: booking({
          startsAt: SECOND,
          calendarRescheduledFrom: [FIRST]
        })
      });
      const back = { historyStartsAt: [FIRST, SECOND] };
      if (moveBack === 'delivered')
        await run(client, {
          job: back,
          appointment: booking({
            startsAt: FIRST,
            calendarRescheduledFrom: [FIRST, SECOND]
          })
        });
      await run(client, {
        job: { ...back, appointmentStatus: 'deleted' },
        appointment: undefined
      });
      if (moveBack === 'delivered late')
        await run(client, {
          job: { ...back, appointmentStatus: 'confirmed' },
          appointment: undefined
        });
      expect([...events.keys()]).toEqual([]);
    }
  );

  it('a job queued before the deletion takes the events down, even when it runs first', async () => {
    const { client, events } = await bookingWithTwoMoves();
    await run(client, {
      job: {
        appointmentStatus: 'confirmed',
        historyStartsAt: [FIRST, SECOND]
      },
      appointment: undefined
    });
    expect(events.size).toBe(0);
  });

  it('an archive leaves nothing behind, whatever the booking status was', async () => {
    const { client, events } = await bookingWithTwoMoves();
    const archived = {
      job: {
        appointmentStatus: 'confirmed',
        retentionOperation: 'archive',
        retentionArchivedAt: ARCHIVED_AT
      },
      patient: { archivedAt: ARCHIVED_AT }
    };
    await run(client, {
      ...archived,
      appointment: booking({
        startsAt: THIRD,
        calendarRescheduledFrom: [FIRST, SECOND]
      })
    });
    expect(events.size).toBe(0);

    // A cancelled booking's kept event goes the same way.
    await run(client, { appointment: booking({ status: 'cancelled' }) });
    expect(events.size).toBe(1);
    await run(client, {
      ...archived,
      job: { ...archived.job, appointmentStatus: 'cancelled' },
      appointment: booking({ status: 'cancelled' })
    });
    expect(events.size).toBe(0);
  });
});

describe('a title that cannot be read', () => {
  const failsWith = (code: unknown) => () =>
    Promise.reject(new CalendarTitleReadError(code));

  function captureWarnings() {
    const lines: string[] = [];
    const spy = vi
      .spyOn(console, 'warn')
      .mockImplementation((line: string) => void lines.push(line));
    return { lines, restore: () => spy.mockRestore() };
  }

  // Cancelled, unknown, unavailable, unauthenticated, and no code at all.
  it.each([1, 2, 14, 16, undefined])(
    'retries a read that failed with code %s and leaves the event as it was',
    async (code) => {
      const { client, events, calls } = fakeGoogle();
      await run(client, { appointment: booking() });
      calls.length = 0;
      const { summary, stored } = await run(client, {
        appointment: booking({ status: 'arrived' }),
        titleFor: failsWith(code)
      });
      expect(summary).toMatchObject({ retried: 1, completed: 0 });
      expect(stored).toMatchObject({ status: 'pending', attempts: 1 });
      expect(calls).toEqual([]);
      expect(events.get(MAIN_ID)?.summary).toBe(TITLE);
    }
  );

  it.each([
    ['the attempt before the last one waits', 10, 'pending', 0],
    ['the last attempt writes the short title', 11, 'completed', 1]
  ])('%s', async (_name, attempts, status, written) => {
    const { client, events } = fakeGoogle();
    const { lines, restore } = captureWarnings();
    const { stored } = await run(client, {
      job: { attempts },
      appointment: booking(),
      titleFor: failsWith(4)
    });
    restore();
    expect(stored['status']).toBe(status);
    expect(events.size).toBe(written);
    expect(lines).toHaveLength(written);
    if (written === 0) return;
    expect(events.get(MAIN_ID)?.summary).not.toContain('合成患者甲');
    expect(JSON.parse(lines[0] ?? '')).toEqual({
      severity: 'WARNING',
      service: 'internal-test-outbox-worker',
      event: 'calendar_title_unavailable',
      errorCode: 'calendar_title_unavailable',
      appointmentId: APPOINTMENT_ID
    });
  });

  it('does not hold a booking back for a read failure that will not pass', async () => {
    const { client, events } = fakeGoogle();
    const { lines, restore } = captureWarnings();
    const { summary } = await run(client, {
      appointment: booking(),
      titleFor: failsWith(7)
    });
    restore();
    expect(summary).toMatchObject({ completed: 1, retried: 0 });
    expect(events.size).toBe(1);
    expect(lines).toHaveLength(1);
  });

  it.each([
    ['has no title', () => Promise.resolve(undefined)],
    ['fails for another reason', () => Promise.reject(new Error('synthetic'))]
  ])(
    'writes the short title at once when the source %s',
    async (_name, titleFor) => {
      const { client, events } = fakeGoogle();
      const { summary } = await run(client, {
        appointment: booking(),
        titleFor
      });
      expect(summary).toMatchObject({ completed: 1, retried: 0 });
      expect(events.size).toBe(1);
    }
  );

  it('stops waiting for a hanging read while there is still time to write', async () => {
    const { client, events } = fakeGoogle();
    const { restore } = captureWarnings();
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    // Shortens only the wait for the title; the projection keeps its own.
    const timeout = vi
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation((ms) => realTimeout(ms === 10_000 ? 5 : ms));
    const hang = () => new Promise<undefined>(() => undefined);
    const early = await run(client, {
      appointment: booking(),
      titleFor: hang
    });
    expect(early.summary).toMatchObject({ retried: 1 });
    expect(events.size).toBe(0);
    const last = await run(client, {
      job: { attempts: 11 },
      appointment: booking(),
      titleFor: hang
    });
    timeout.mockRestore();
    restore();
    expect(last.summary).toMatchObject({ completed: 1 });
    expect(events.size).toBe(1);
  }, 5_000);
});
