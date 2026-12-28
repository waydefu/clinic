import {
  calendarEventIdForAppointment,
  calendarEventIdForRescheduled,
  isBookingRebuiltOnRestore
} from '@beauessence/domain';
import { CALENDAR_INVARIANT_CODES } from '@beauessence/domain/calendar-invariants.node';
import { InternalTestOutboxInvariantsResponseSchema } from '@beauessence/contracts';
import { Timestamp } from 'firebase-admin/firestore';
import { describe, expect, it } from 'vitest';

import {
  CALENDAR_INVARIANT_RUNS_COLLECTION,
  latestInvariantAlerts,
  runCalendarInvariants,
  type InvariantDocument,
  type InvariantQuery,
  type InvariantSnapshot,
  type InvariantStore
} from './calendar-invariants.js';
import {
  CLINIC_EVENT_COLOR_ID,
  InMemoryCalendar,
  clinicEventEnd,
  type CalendarEventPage,
  type CalendarReadPort
} from './calendar-port.js';

type Data = Record<string, unknown>;

/** A small in-memory Firestore: the reads the check makes, and a record of every write. */
class FakeStore implements InvariantStore {
  public readonly data = new Map<string, Map<string, Data>>();
  public readonly writes: { collection: string; id: string; data: Data }[] = [];

  public put(collection: string, id: string, value: Data): void {
    const docs = this.data.get(collection) ?? new Map<string, Data>();
    docs.set(id, value);
    this.data.set(collection, docs);
  }

  private snapshot(collection: string, id: string): InvariantSnapshot {
    const value = this.data.get(collection)?.get(id);
    return { id, exists: value !== undefined, data: () => value };
  }

  private document(collection: string, id: string): InvariantDocument {
    return {
      get: () => Promise.resolve(this.snapshot(collection, id)),
      set: (value) => {
        this.writes.push({ collection, id, data: value });
        this.put(collection, id, value);
        return Promise.resolve();
      }
    };
  }

  private query(
    collection: string,
    filters: { field: string; op: string; value: unknown }[] = [],
    order?: { field: string; desc: boolean },
    after?: string,
    max = Number.POSITIVE_INFINITY
  ): InvariantQuery {
    const next = (patch: {
      filters?: typeof filters;
      order?: typeof order;
      after?: string;
      max?: number;
    }): InvariantQuery =>
      this.query(
        collection,
        patch.filters ?? filters,
        patch.order ?? order,
        patch.after ?? after,
        patch.max ?? max
      );
    return {
      where: (field, op, value) =>
        next({ filters: [...filters, { field, op, value }] }),
      orderBy: (field, direction) =>
        next({ order: { field, desc: direction === 'desc' } }),
      startAfter: (snapshot) => next({ after: snapshot.id }),
      limit: (count) => next({ max: count }),
      get: () => {
        let docs = [...(this.data.get(collection) ?? new Map<string, Data>())]
          .filter(([, value]) =>
            filters.every(({ field, op, value: wanted }) => {
              const actual = value[field] as string;
              if (op === '==') return actual === wanted;
              if (op === '>') return actual > (wanted as string);
              if (op === '>=') return actual >= (wanted as string);
              return actual < (wanted as string);
            })
          )
          .sort(([aId, a], [bId, b]) => {
            const key = order?.field;
            const left = key === undefined ? '' : String(a[key]);
            const right = key === undefined ? '' : String(b[key]);
            const byField = left.localeCompare(right);
            if (byField === 0) return aId.localeCompare(bId);
            return order?.desc === true ? -byField : byField;
          });
        if (after !== undefined) {
          const index = docs.findIndex(([id]) => id === after);
          docs = docs.slice(index + 1);
        }
        return Promise.resolve({
          docs: docs.slice(0, max).map(([id]) => this.snapshot(collection, id))
        });
      }
    };
  }

  public collection(name: string) {
    return Object.assign(this.query(name), {
      doc: (id: string) => this.document(name, id)
    });
  }

  public getAll(...documents: InvariantDocument[]) {
    return Promise.all(documents.map((doc) => doc.get()));
  }
}

const NOW = '2026-12-20T02:00:00.000Z';
const START = '2026-12-25T02:00:00.000Z';
const RESTORED_AT = '2026-12-20T01:00:00.000Z';
const fixedNow = (): string => NOW;

function readPort(events: CalendarEventPage['events']): CalendarReadPort {
  return {
    listOurEvents: (input) => {
      const from = Number(input.pageToken ?? '0');
      const slice = events.slice(from, from + input.maxResults);
      return Promise.resolve({
        events: slice,
        ...(from + input.maxResults < events.length
          ? { nextPageToken: String(from + input.maxResults) }
          : {})
      });
    }
  };
}

const goodEvent = {
  id: calendarEventIdForAppointment('appt_a'),
  startsAt: START,
  endsAt: clinicEventEnd(START),
  transparency: 'opaque' as const,
  ours: true,
  linkId: 'appt_a',
  statusMarker: 'confirmed'
};

function seeded(): FakeStore {
  const store = new FakeStore();
  store.put('appointments', 'appt_a', {
    status: 'confirmed',
    startsAt: START,
    patientId: 'patient_a'
  });
  store.put('patients', 'patient_a', {});
  return store;
}

describe('runCalendarInvariants', () => {
  it('passes when bookings, events and jobs agree, and writes only the result', async () => {
    const store = seeded();
    const run = await runCalendarInvariants({
      store,
      calendar: readPort([goodEvent]),
      now: fixedNow
    });
    expect(run.passed).toBe(true);
    expect(run.incomplete).toBe(false);
    expect(run.results.map((entry) => entry.code)).toEqual([
      ...CALENDAR_INVARIANT_CODES
    ]);
    expect(store.writes).toHaveLength(1);
    expect(store.writes[0]?.collection).toBe(
      CALENDAR_INVARIANT_RUNS_COLLECTION
    );
    expect(run.purgeAt).toBe('2027-01-19T02:00:00.000Z');
    // A TTL policy only acts on a Timestamp field; text would be kept forever.
    expect(store.writes[0]?.data['purgeAt']).toEqual(
      Timestamp.fromDate(new Date(run.purgeAt))
    );
    // The stored document is what the HTTP route returns, and it has no id.
    expect(
      InternalTestOutboxInvariantsResponseSchema.safeParse(run).success
    ).toBe(true);
    const text = JSON.stringify(store.writes[0]?.data);
    for (const secret of ['appt_a', 'patient_a', goodEvent.id])
      expect(text).not.toContain(secret);
  });

  it('keeps the contract codes in step with the domain codes', () => {
    const shape = InternalTestOutboxInvariantsResponseSchema.shape.results;
    const options = (
      shape.element.shape.code as unknown as { options: string[] }
    ).options;
    expect(options).toEqual([...CALENDAR_INVARIANT_CODES]);
  });

  it('touches the calendar only through listOurEvents', async () => {
    const touched: string[] = [];
    const calendar = new Proxy(readPort([goodEvent]), {
      get(target, property, receiver) {
        touched.push(String(property));
        return Reflect.get(target, property, receiver) as unknown;
      }
    });
    await runCalendarInvariants({ store: seeded(), calendar, now: fixedNow });
    expect(new Set(touched)).toEqual(new Set(['listOurEvents']));
  });

  it('never writes to a booking, a job or a takeover link', async () => {
    const store = seeded();
    store.put('outbox_jobs', 'job_a', {
      appointmentId: 'appt_a',
      status: 'dead_letter',
      createdAt: NOW
    });
    store.put('calendar_event_takeovers', 'appt_a', { state: 'pending' });
    const before = JSON.stringify([...store.data]);
    // An unreadable takeover link makes the run incomplete, not a write.
    const run = await runCalendarInvariants({
      store,
      calendar: readPort([goodEvent]),
      now: fixedNow
    });
    expect(run.incompleteReason).toBe('unreadable_record');
    expect(store.writes.map((write) => write.collection)).toEqual([
      CALENDAR_INVARIANT_RUNS_COLLECTION
    ]);
    const after = new Map(store.data);
    after.delete(CALENDAR_INVARIANT_RUNS_COLLECTION);
    expect(JSON.stringify([...after])).toBe(before);
  });

  it('stops reporting a failure once a later job for the same event went through', async () => {
    const store = seeded();
    const job = (id: string, data: Data) =>
      store.put('outbox_jobs', id, {
        appointmentId: 'appt_a',
        settledAt: data['createdAt'],
        ...data
      });
    const violations = async () =>
      (
        await runCalendarInvariants({
          store,
          calendar: readPort([goodEvent]),
          now: fixedNow
        })
      ).results.find((entry) => entry.code === 'delivery_in_time')?.violations;
    job('job_visit', {
      idempotencyKey: 'key_visit',
      status: 'dead_letter',
      createdAt: '2026-12-18T02:00:00.000Z'
    });
    job('job_stuck', {
      idempotencyKey: 'key_visit',
      status: 'pending',
      needsOperator: true,
      createdAt: '2026-12-18T03:00:00.000Z'
    });
    job('job_reminder', {
      idempotencyKey: 'key_reminder',
      followUpSourceId: 'appt_a',
      status: 'dead_letter',
      createdAt: '2026-12-18T02:00:00.000Z'
    });
    expect(await violations()).toBe(3);

    // The visit's success says nothing about its reminder.
    job('job_visit_later', {
      idempotencyKey: 'key_visit',
      status: 'completed',
      createdAt: '2026-12-19T02:00:00.000Z'
    });
    expect(await violations()).toBe(1);

    job('job_reminder_later', {
      idempotencyKey: 'key_reminder',
      followUpSourceId: 'appt_a',
      status: 'completed',
      createdAt: '2026-12-19T02:00:00.000Z'
    });
    expect(await violations()).toBe(0);
  });

  it('reports a missing event, a dead letter and an overdue job', async () => {
    const store = seeded();
    store.put('outbox_jobs', 'job_dead', {
      appointmentId: 'appt_other',
      status: 'dead_letter',
      createdAt: NOW
    });
    store.put('outbox_jobs', 'job_late', {
      appointmentId: 'appt_other',
      status: 'pending',
      createdAt: '2026-12-20T01:00:00.000Z'
    });
    const run = await runCalendarInvariants({
      store,
      calendar: readPort([]),
      now: fixedNow
    });
    const by = (code: string) => run.results.find((r) => r.code === code);
    expect(run.passed).toBe(false);
    expect(by('one_main_event')?.violations).toBe(1);
    expect(by('delivery_in_time')?.violations).toBe(2);
  });

  it('counts a young job as in progress, not as a difference', async () => {
    const store = seeded();
    store.put('outbox_jobs', 'job_new', {
      appointmentId: 'appt_a',
      status: 'pending',
      createdAt: '2026-12-20T01:58:00.000Z'
    });
    const run = await runCalendarInvariants({
      store,
      calendar: readPort([]),
      now: fixedNow
    });
    expect(run.passed).toBe(true);
    expect(
      run.results.find((r) => r.code === 'one_main_event')?.inProgress
    ).toBe(1);
  });

  it('finds the booking of an event that sits in the range after the booking moved away', async () => {
    const store = seeded();
    store.put('appointments', 'appt_a', {
      status: 'confirmed',
      startsAt: '2027-09-01T02:00:00.000Z',
      patientId: 'patient_a'
    });
    const run = await runCalendarInvariants({
      store,
      calendar: readPort([goodEvent]),
      now: fixedNow
    });
    expect(
      run.results.find((r) => r.code === 'event_matches_booking')?.violations
    ).toBe(1);
    expect(
      run.results.find((r) => r.code === 'no_orphan_events')?.violations
    ).toBe(0);
  });

  it('is incomplete, never a pass, when Calendar cannot be read', async () => {
    const store = seeded();
    const run = await runCalendarInvariants({
      store,
      calendar: {
        listOurEvents: () => Promise.reject(new Error('Calendar list failed.'))
      },
      now: fixedNow
    });
    expect(run.incomplete).toBe(true);
    expect(run.incompleteReason).toBe('read_failed');
    expect(run.passed).toBe(false);
    // Nothing was judged, so no half-read difference is reported either.
    expect(run.results.every((entry) => entry.violations === 0)).toBe(true);
  });

  it('is incomplete when it runs past its time cap', async () => {
    let calls = 0;
    const clock = (): string =>
      new Date(Date.parse(NOW) + calls++ * 60_000).toISOString();
    const run = await runCalendarInvariants({
      store: seeded(),
      calendar: readPort([goodEvent]),
      now: clock,
      maxDurationMs: 90_000
    });
    expect(run.incompleteReason).toBe('deadline');
    expect(run.passed).toBe(false);
  });

  it('reads every page of events', async () => {
    const events = Array.from({ length: 450 }, (_, index) => ({
      ...goodEvent,
      id: `extraevent${index}`,
      linkId: 'appt_gone'
    }));
    const run = await runCalendarInvariants({
      store: seeded(),
      calendar: readPort([goodEvent, ...events]),
      now: fixedNow
    });
    expect(
      run.results.find((r) => r.code === 'no_orphan_events')
    ).toMatchObject({ checked: 451, violations: 450 });
  });
});

describe('latestInvariantAlerts', () => {
  const alert = (code: string) => ({ code, severity: 'weekday' });
  const result = (violations: number) =>
    CALENDAR_INVARIANT_CODES.map((code) => ({
      code,
      checked: 3,
      violations,
      inProgress: 0
    }));
  const complete: Data = {
    schemaVersion: 1,
    trigger: 'manual',
    startedAt: NOW,
    completedAt: NOW,
    windowFromUtc: NOW,
    windowToUtc: NOW,
    incomplete: false,
    passed: true,
    results: result(0),
    purgeAt: Timestamp.fromDate(new Date(NOW))
  };
  const stored = (patch: Data): FakeStore => {
    const store = new FakeStore();
    store.put(CALENDAR_INVARIANT_RUNS_COLLECTION, 'run_old', {
      ...complete,
      startedAt: '2026-12-01T00:00:00.000Z',
      incomplete: true,
      passed: false
    });
    store.put(CALENDAR_INVARIANT_RUNS_COLLECTION, 'run_new', {
      ...complete,
      ...patch
    });
    return store;
  };

  it('says nothing when the latest run passed, or there is none', async () => {
    expect(await latestInvariantAlerts(stored({}), NOW)).toEqual([]);
    expect(await latestInvariantAlerts(new FakeStore(), NOW)).toEqual([]);
  });

  it('reads back exactly what a run stores', async () => {
    const store = seeded();
    await runCalendarInvariants({
      store,
      calendar: readPort([goodEvent]),
      now: fixedNow
    });
    expect(await latestInvariantAlerts(store, NOW)).toEqual([]);
  });

  it('alerts on a difference and on a run that did not finish', async () => {
    expect(
      await latestInvariantAlerts(
        stored({ passed: false, results: result(2) }),
        NOW
      )
    ).toEqual([alert('calendar_invariants_violation')]);
    expect(
      await latestInvariantAlerts(stored({ results: result(1) }), NOW)
    ).toEqual([alert('calendar_invariants_violation')]);
    expect(
      await latestInvariantAlerts(
        stored({ incomplete: true, incompleteReason: 'deadline' }),
        NOW
      )
    ).toEqual([alert('calendar_invariants_incomplete')]);
  });

  it('never takes a result it cannot read for a pass', async () => {
    for (const patch of [
      { results: 'x' },
      { passed: undefined },
      { incomplete: undefined },
      { schemaVersion: 2 },
      { trigger: 'someone' }
    ])
      expect(await latestInvariantAlerts(stored(patch), NOW)).toEqual([
        alert('calendar_invariants_incomplete')
      ]);
    const failing = stored({});
    failing.collection = () => {
      throw new Error('store down');
    };
    expect(await latestInvariantAlerts(failing, NOW)).toEqual([
      alert('calendar_invariants_incomplete')
    ]);
  });

  it('alerts when the schedule stopped, not when a run by hand is old', async () => {
    const at = (hours: number): string =>
      new Date(Date.parse(NOW) + hours * 3_600_000).toISOString();
    const scheduled = stored({ trigger: 'schedule' });
    expect(await latestInvariantAlerts(scheduled, at(36))).toEqual([]);
    expect(await latestInvariantAlerts(scheduled, at(37))).toEqual([
      alert('calendar_invariants_stale')
    ]);
    expect(await latestInvariantAlerts(stored({}), at(900))).toEqual([]);
  });
});

// A model of what the outbox worker does for one booking, run against the fake
// calendar, after a seeded random life of bookings. The check must see no
// difference at the end.
describe('after a random life of bookings', () => {
  function random(seed: number): () => number {
    let state = seed;
    return () => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  interface Booking {
    status: string;
    startsAt: string;
    from: string[];
    archived: boolean;
    restored?: boolean;
  }

  function project(
    calendar: InMemoryCalendar,
    id: string,
    booking: Booking | undefined,
    history: readonly string[]
  ): void {
    const base = (key: string, role?: 'history') => ({
      idempotencyKey: key,
      appointmentId: id,
      correlationId: 'corr_a',
      causationId: 'cause_a',
      colorId: CLINIC_EVENT_COLOR_ID,
      bookingKind: 'initial',
      ...(role === undefined ? {} : { role })
    });
    const gone = booking === undefined || booking.archived;
    void calendar.project({
      ...base(calendarEventIdForAppointment(id)),
      action: gone ? 'cancel' : 'upsert',
      appointmentStatus: gone ? 'deleted' : booking.status,
      startsAt: gone ? '' : booking.startsAt,
      endsAt: gone ? '' : clinicEventEnd(booking.startsAt),
      transparency:
        !gone && ['cancelled', 'no_show'].includes(booking.status)
          ? 'transparent'
          : 'opaque'
    });
    for (const start of new Set(history)) {
      const cancel = gone || start === booking.startsAt;
      void calendar.project({
        ...base(calendarEventIdForRescheduled(id, start), 'history'),
        action: cancel ? 'cancel' : 'upsert',
        appointmentStatus: gone ? 'deleted' : booking.status,
        startsAt: start,
        endsAt: clinicEventEnd(start),
        transparency: 'transparent'
      });
    }
  }

  function world(seed: number) {
    const next = random(seed);
    const calendar = new InMemoryCalendar();
    const bookings = new Map<string, Booking>();
    let counter = 0;
    const slot = (): string =>
      new Date(
        Date.parse('2026-12-21T02:00:00.000Z') +
          Math.floor(next() * 100) * 86_400_000 +
          Math.floor(next() * 16) * 1_800_000
      ).toISOString();
    for (let step = 0; step < 400; step += 1) {
      const ids = [...bookings.keys()];
      const id = ids[Math.floor(next() * ids.length)];
      const booking = id === undefined ? undefined : bookings.get(id);
      const roll = next();
      if (booking === undefined || id === undefined || roll < 0.2) {
        counter += 1;
        const created = `appt_${'x'.repeat(counter % 7)}_${String.fromCharCode(97 + (counter % 26))}${'y'.repeat(Math.floor(counter / 26))}`;
        const fresh: Booking = {
          status: 'confirmed',
          startsAt: slot(),
          from: [],
          archived: false
        };
        bookings.set(created, fresh);
        project(calendar, created, fresh, []);
        continue;
      }
      if (roll < 0.4) {
        const old = booking.startsAt;
        booking.startsAt = slot();
        if (!booking.from.includes(old) && booking.from.length < 20)
          booking.from.push(old);
      } else if (roll < 0.5) booking.status = 'cancelled';
      else if (roll < 0.6) booking.status = 'no_show';
      else if (roll < 0.7) booking.status = 'confirmed';
      else if (roll < 0.8) booking.status = 'arrived';
      else if (roll < 0.9) {
        booking.archived = !booking.archived;
        if (!booking.archived) {
          // A restore puts back an open booking still ahead, and no more.
          booking.restored = true;
          if (isBookingRebuiltOnRestore(booking, RESTORED_AT))
            project(calendar, id, booking, []);
          continue;
        }
      } else {
        // Permanent delete: the record is gone, the job carries the list.
        const list = [...booking.from];
        bookings.delete(id);
        project(calendar, id, undefined, list);
        continue;
      }
      project(calendar, id, booking, booking.from);
    }
    return { calendar, bookings };
  }

  function check(calendar: InMemoryCalendar, bookings: Map<string, Booking>) {
    const store = new FakeStore();
    for (const [id, booking] of bookings) {
      store.put('appointments', id, {
        status: booking.status,
        startsAt: booking.startsAt,
        patientId: `patient_${id}`,
        calendarRescheduledFrom: booking.from
      });
      store.put(
        'patients',
        `patient_${id}`,
        booking.archived ? { archivedAt: NOW } : {}
      );
      if (booking.restored === true)
        store.put('bd_retention_log', `log_${id}`, {
          action: 'restore',
          patientId: `patient_${id}`,
          at: RESTORED_AT
        });
    }
    const events = [...calendar.events.values()].map((request) => ({
      id: request.idempotencyKey,
      startsAt: request.startsAt,
      endsAt: request.endsAt,
      transparency: request.transparency,
      ours: true,
      ...(request.role === 'history'
        ? { role: 'history' }
        : {
            linkId: request.appointmentId,
            statusMarker: request.appointmentStatus
          })
    }));
    return runCalendarInvariants({
      store,
      calendar: readPort(events),
      now: () => '2026-12-20T02:00:00.000Z'
    });
  }

  for (const seed of [1, 7, 42]) {
    it(`ends with no difference (seed ${seed})`, async () => {
      const { calendar, bookings } = world(seed);
      expect(bookings.size).toBeGreaterThan(10);
      expect(calendar.events.size).toBeGreaterThan(10);
      expect(
        [...calendar.events.values()].some((event) => event.role === 'history')
      ).toBe(true);
      const run = await check(calendar, bookings);
      expect(run.results.map((r) => r.violations)).toEqual([0, 0, 0, 0, 0, 0]);
      expect(run.passed).toBe(true);

      // The same world with one event lost, or one extra left behind, is seen.
      const firstKey = [...calendar.events].find(
        ([, event]) => bookings.get(event.appointmentId)?.restored !== true
      )?.[0];
      if (firstKey === undefined) throw new Error('no event');
      calendar.events.delete(firstKey);
      expect((await check(calendar, bookings)).passed).toBe(false);
    });
  }
});
