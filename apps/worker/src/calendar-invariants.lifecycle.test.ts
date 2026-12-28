import {
  calendarEventIdForAppointment,
  outboxFor,
  planFollowUpProjection,
  planRescheduleHistory,
  planRetentionCalendarProjections
} from '@beauessence/domain';
import { FieldValue, type Firestore } from 'firebase-admin/firestore';
import { describe, expect, it } from 'vitest';
import {
  CALENDAR_INVARIANT_RUNS_COLLECTION,
  invariantStore,
  latestInvariantAlerts,
  runCalendarInvariants
} from './calendar-invariants.js';
import { GoogleCalendarClient } from './google-calendar.js';
import { OutboxProcessor } from './outbox-processor.js';

/**
 * The nightly check after real work: the outbox processor and the Google client
 * run for real, against a Calendar and a Firestore kept in memory, and the jobs
 * come from the same planners the API uses. A finished piece of work must show
 * no difference; a broken one must.
 */

type Data = Record<string, any>;
const CAL = 'synthetic@group.calendar.google.com';

function fakeDb() {
  const data = new Map<string, Map<string, Data>>();
  const writes: string[] = [];
  let inTx = 0;
  const coll = (n: string) => {
    if (!data.has(n)) data.set(n, new Map());
    return data.get(n)!;
  };
  const apply = (old: Data, patch: Data) => {
    const next = { ...old };
    for (const [k, v] of Object.entries(patch))
      if (
        v &&
        typeof v === 'object' &&
        'isEqual' in v &&
        v.isEqual(FieldValue.delete())
      )
        delete next[k];
      else next[k] = v;
    return next;
  };
  const snap = (n: string, id: string) => {
    const v = coll(n).get(id);
    return {
      id,
      exists: v !== undefined,
      data: () => (v === undefined ? undefined : { ...v }),
      ref: ref(n, id)
    };
  };
  function ref(n: string, id: string): any {
    return {
      id,
      n,
      get: () => Promise.resolve(snap(n, id)),
      set: (v: Data) => {
        writes.push(`set ${n}`);
        coll(n).set(id, v);
        return Promise.resolve();
      },
      update: (v: Data) => {
        writes.push(`update ${n}`);
        coll(n).set(id, apply(coll(n).get(id)!, v));
        return Promise.resolve();
      }
    };
  }
  const query = (
    n: string,
    f: any[] = [],
    o?: any,
    a?: any,
    m = Infinity
  ): any => ({
    where: (k: string, op: string, v: any) =>
      query(n, [...f, [k, op, v]], o, a, m),
    orderBy: (k: string, d = 'asc') => query(n, f, [k, d], a, m),
    startAfter: (s: any) => query(n, f, o, s.id, m),
    limit: (c: number) => query(n, f, o, a, c),
    doc: (id: string) => ref(n, id),
    get: () => {
      let rows = [...coll(n)]
        .filter(([, d]) =>
          f.every(([k, op, v]) => {
            const x = d[k];
            if (x === undefined || typeof x !== typeof v) return false;
            return op === '=='
              ? x === v
              : op === '>='
                ? x >= v
                : op === '<='
                  ? x <= v
                  : x < v;
          })
        )
        .sort(([ai, x], [bi, y]) => {
          const p = o
            ? (x[o[0]] < y[o[0]] ? -1 : x[o[0]] > y[o[0]] ? 1 : 0) *
              (o[1] === 'desc' ? -1 : 1)
            : 0;
          return p || (ai < bi ? -1 : 1);
        });
      if (a) rows = rows.slice(rows.findIndex(([i]) => i === a) + 1);
      const docs = rows.slice(0, m).map(([i]) => snap(n, i));
      return Promise.resolve({
        docs,
        size: docs.length,
        empty: docs.length === 0
      });
    }
  });
  const db = {
    collection: (n: string) => query(n),
    getAll: (...r: any[]) => Promise.all(r.map((x) => x.get())),
    runTransaction: async (w: any) => {
      inTx++;
      try {
        return await w({
          get: (r: any) => r.get(),
          update: (r: any, v: Data) => r.update(v),
          set: (r: any, v: Data) => r.set(v)
        });
      } finally {
        inTx--;
      }
    }
  };
  return { db: db as unknown as Firestore, coll, writes, inTx: () => inTx };
}

function fakeGoogle(inTx: () => number, pageCap = 200) {
  const events = new Map<string, { v: number; body: Data }>();
  const forbidden = new Set<string>();
  const calls: string[] = [];
  let onList: (() => void) | undefined;
  const ans = (status: number, body: unknown = {}) =>
    Promise.resolve({
      status,
      text: () => Promise.resolve(JSON.stringify(body))
    });
  const fetchImpl: any = (url: string, init: any) => {
    if (inTx() > 0) throw new Error('google in tx');
    calls.push(init.method);
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : undefined;
    const tail = u.pathname.split('/events')[1] ?? '';
    const id =
      init.method === 'POST' ? body.id : decodeURIComponent(tail.slice(1));
    if (init.method === 'GET' && tail === '') {
      const q = u.searchParams;
      const [pk, pv] = q.get('privateExtendedProperty')!.split('=');
      const all = [...events]
        .filter(([, e]) => e.body.extendedProperties?.private?.[pk!] === pv)
        .filter(
          ([, e]) =>
            Date.parse(e.body.end.dateTime) > Date.parse(q.get('timeMin')!) &&
            Date.parse(e.body.start.dateTime) < Date.parse(q.get('timeMax')!)
        )
        .map(([i, e]) => ({
          id: i,
          start: {
            dateTime:
              new Date(Date.parse(e.body.start.dateTime) + 8 * 3600e3)
                .toISOString()
                .slice(0, 19) + '+08:00',
            timeZone: 'Asia/Taipei'
          },
          end: {
            dateTime:
              new Date(Date.parse(e.body.end.dateTime) + 8 * 3600e3)
                .toISOString()
                .slice(0, 19) + '+08:00'
          },
          ...(e.body.transparency === 'transparent'
            ? { transparency: 'transparent' }
            : {}),
          extendedProperties: e.body.extendedProperties
        }));
      const from = Number(q.get('pageToken') ?? 0);
      const max = Math.min(Number(q.get('maxResults')), pageCap);
      const r = ans(200, {
        items: all.slice(from, from + max),
        ...(from + max < all.length
          ? { nextPageToken: String(from + max) }
          : {})
      });
      onList?.();
      return r;
    }
    const s = events.get(id);
    if (init.method === 'POST') {
      if (s) return ans(409);
      events.set(id, { v: 1, body });
      return ans(200, { status: 'confirmed' });
    }
    if (!s) return ans(404);
    if (init.method === 'GET')
      return ans(200, {
        id,
        status: 'confirmed',
        etag: `"v${s.v}"`,
        ...s.body
      });
    if (forbidden.has(id)) return ans(403, {});
    const im = init.headers?.['If-Match'];
    if (im && im !== `"v${s.v}"`) return ans(412);
    if (init.method === 'DELETE') {
      events.delete(id);
      return ans(204);
    }
    s.v++;
    s.body = {
      ...s.body,
      ...body,
      extendedProperties: {
        private: {
          ...(s.body.extendedProperties?.private ?? {}),
          ...(body.extendedProperties?.private ?? {})
        }
      }
    };
    return ans(200, { status: 'confirmed', etag: `"v${s.v}"` });
  };
  const client = new GoogleCalendarClient({
    calendarId: CAL,
    getAccessToken: () => Promise.resolve('t'),
    fetchImpl
  });
  return {
    events,
    client,
    forbidden,
    calls,
    setOnList: (f?: () => void) => {
      onList = f;
    }
  };
}

/**
 * Not only passed: nothing explained by work still young either. Compared whole,
 * since `toMatchObject({ differences: {} })` accepts any differences.
 */
function expectClean(run: {
  readonly passed: boolean;
  readonly incomplete: unknown;
  readonly differences: unknown;
}): void {
  const { passed, incomplete, differences } = run;
  expect({ passed, incomplete, differences }).toEqual({
    passed: true,
    incomplete: undefined,
    differences: {}
  });
}

const T0 = Date.parse('2026-12-17T02:00:00.000Z');
const at = (d: number, h = 2) =>
  new Date(
    Date.parse('2026-12-17T00:00:00.000Z') + d * 86400e3 + h * 3600e3
  ).toISOString();

function world(pageCap?: number) {
  const f = fakeDb();
  const g = fakeGoogle(f.inTx, pageCap);
  let clock = T0;
  let n = 0;
  const proc = () =>
    new OutboxProcessor(
      f.db,
      g.client,
      undefined,
      () => 0,
      () => 0,
      'w',
      { titleFor: () => Promise.resolve('合成標題') },
      { calendarId: CAL, port: g.client }
    );
  const now = () => new Date(clock).toISOString();
  const job = (j: any) =>
    f.coll('outbox_jobs').set(j.id, JSON.parse(JSON.stringify(j)));
  const w = {
    f,
    g,
    now,
    job,
    tick: (ms = 60e3) => {
      clock += ms;
    },
    drain: async () => {
      for (let i = 0; i < 10; i++) {
        const s = await proc().processDue(now(), 500);
        clock += 60e3;
        if (s.claimed === 0) break;
      }
    },
    create: (id: string, startsAt: string, extra: Data = {}) => {
      f.coll('appointments').set(id, {
        slotId: 's1',
        patientId: `p_${id}`,
        bookingKind: 'initial',
        status: 'confirmed',
        startsAt,
        createdAt: now(),
        ...extra
      });
      const pid = extra.patientId ?? `p_${id}`;
      if (!f.coll('patients').has(pid)) f.coll('patients').set(pid, {});
      job(outboxFor(id, 'confirmed', now(), 'corr_x', 'cause_x', `rec${++n}`));
    },
    status: (id: string, status: any) => {
      Object.assign(f.coll('appointments').get(id)!, { status });
      job(outboxFor(id, status, now(), 'corr_x', 'cause_x', `rec${++n}`));
    },
    deleted: (id: string) =>
      job(outboxFor(id, 'deleted', now(), 'corr_x', 'cause_x', `rec${++n}`)),
    move: (id: string, to: string) => {
      const a = f.coll('appointments').get(id)!;
      const h = planRescheduleHistory(
        a.calendarRescheduledFrom ?? [],
        a.startsAt,
        to
      );
      Object.assign(a, {
        startsAt: to,
        status: 'confirmed',
        calendarRescheduledFrom: h
      });
      job({
        ...outboxFor(id, 'confirmed', now(), 'corr_x', 'cause_x', `rec${++n}`),
        ...(h.length ? { historyStartsAt: h } : {})
      });
    },
    /** `mergedFrom`: the restore confirms that patient into this one. */
    retention: (op: any, pid: string, mergedFrom?: string) => {
      const apps = [...f.coll('appointments')].filter(
        ([, a]) => a.patientId === pid
      );
      const fus = [...f.coll('follow_ups')].filter(
        ([, a]) => a.patientId === pid
      );
      const when = now();
      const jobs = planRetentionCalendarProjections({
        operation: op,
        requestId: `req${++n}`,
        at: when,
        ...(op === 'archive' ? { archivedAt: when } : {}),
        appointments: apps.map(([id, a]) => ({
          id,
          status: a.status,
          startsAt: a.startsAt,
          calendarRescheduledFrom: a.calendarRescheduledFrom
        })),
        followUps: fus.map(([id, a]) => ({
          appointmentId: id,
          decision: a.decision,
          dueAt: a.dueAt
        }))
      });
      const p = f.coll('patients').get(pid)!;
      if (op !== 'permanent_delete')
        f.coll('bd_retention_log').set(`log${n}`, {
          schemaVersion: 1,
          action: mergedFrom === undefined ? op : 'confirm_identity',
          patientId: pid,
          at: when,
          ...(mergedFrom === undefined
            ? {}
            : { result: { provisionalPatientId: mergedFrom } })
        });
      if (op === 'archive') {
        p.archivedAt = when;
        apps.forEach(([, a]) => (a.patientArchived = true));
      }
      if (op === 'restore') {
        delete p.archivedAt;
        apps.forEach(([, a]) => delete a.patientArchived);
        for (const a of f.coll('appointments').values())
          if (a.patientId === mergedFrom) a.patientId = pid;
      }
      if (op === 'permanent_delete') {
        f.coll('patients').delete(pid);
        apps.forEach(([i]) => f.coll('appointments').delete(i));
        fus.forEach(([i]) => f.coll('follow_ups').delete(i));
        f.coll('patient_follow_up_states').delete(pid);
      }
      jobs.forEach(job);
    },
    followUp: (src: string, dueAt: string | null, decision = 'required') => {
      const pid = f.coll('appointments').get(src)!.patientId;
      f.coll('follow_ups').set(src, {
        schemaVersion: 1,
        appointmentId: src,
        patientId: pid,
        decision,
        dueAt
      });
      f.coll('patient_follow_up_states').set(pid, {
        required: decision === 'required',
        sourceAppointmentId: src,
        sourceFollowUpId: src
      });
      w.reminder(
        src,
        decision === 'required'
          ? 'follow_up_required'
          : 'follow_up_not_required',
        dueAt ?? undefined
      );
    },
    reminder: (src: string, status: any, startsAt?: string) =>
      job(
        planFollowUpProjection({
          sourceAppointmentId: src,
          status,
          requestedAt: now(),
          correlationId: 'corr_x',
          causationId: 'cause_x',
          occurrence: `o${++n}`,
          ...(startsAt ? { startsAt } : {})
        })
      ),
    link: (id: string, eventId: string, startsAt: string, extra: Data = {}) => {
      g.events.set(eventId, {
        v: 1,
        body: {
          summary: 'x',
          start: { dateTime: startsAt },
          end: {
            dateTime: new Date(Date.parse(startsAt) + 1800e3).toISOString()
          }
        }
      });
      f.coll('calendar_event_takeovers').set(id, {
        appointmentId: id,
        candidateId: 'c1',
        sourceId: 'src1',
        externalEventId: eventId,
        etagAtLink: '"v1"',
        state: 'pending',
        linkedBy: 'staff1',
        linkedAt: now(),
        updatedAt: now(),
        ...extra
      });
    },
    check: async (maxDurationMs?: number) => {
      const before = f.writes.length;
      const c0 = g.calls.length;
      const r = await runCalendarInvariants({
        store: invariantStore(f.db),
        calendar: g.client,
        now,
        ...(maxDurationMs === undefined ? {} : { maxDurationMs })
      });
      expect(f.writes.slice(before)).toEqual([
        `set ${CALENDAR_INVARIANT_RUNS_COLLECTION}`
      ]);
      expect(new Set(g.calls.slice(c0))).toEqual(new Set(['GET']));
      return {
        passed: r.passed,
        incomplete: r.incompleteReason,
        windowFromUtc: r.windowFromUtc,
        checked: Object.fromEntries(
          r.results.map((x) => [x.code, x.checked])
        ) as Record<string, number>,
        differences: Object.fromEntries(
          r.results
            .filter((x) => x.violations > 0 || x.inProgress > 0)
            .map((x) => [
              x.code,
              { violations: x.violations, inProgress: x.inProgress }
            ])
        ) as Record<string, { violations: number; inProgress: number }>
      };
    }
  };
  return w;
}
describe('nothing differs after finished work', () => {
  it('bookings moved, cancelled, missed, seen and deleted', async () => {
    const w = world(3); // Google hands the events over three at a time
    const ids = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8'];
    ids.forEach((id, i) => w.create(id, at(5 + i)));
    await w.drain();
    for (const day of [20, 5, 30]) {
      w.move('a1', at(day));
      await w.drain();
    }
    w.move('a2', at(21));
    w.move('a2', at(6));
    await w.drain();
    w.status('a2', 'cancelled');
    w.status('a3', 'cancellation_requested');
    w.status('a4', 'no_show');
    await w.drain();
    w.status('a4', 'arrived');
    w.status('a5', 'arrived');
    w.status('a5', 'completed');
    w.move('a6', at(22));
    w.move('a7', at(25));
    await w.drain();
    w.status('a6', 'no_show');
    w.retention('permanent_delete', 'p_a7');
    await w.drain();
    expectClean(await w.check());
  });

  it('a return visit: due, booked, cancelled again, not needed', async () => {
    const w = world();
    w.create('v1', at(-2));
    w.status('v1', 'completed');
    w.followUp('v1', at(14));
    await w.drain();
    expectClean(await w.check());
    const state = w.f.coll('patient_follow_up_states').get('p_v1')!;
    w.create('fu', at(15), {
      patientId: 'p_v1',
      bookingKind: 'follow_up',
      sourceAppointmentId: 'v1',
      sourceFollowUpId: 'v1'
    });
    state.activeFollowUpAppointmentId = 'fu';
    w.reminder('v1', 'follow_up_scheduled');
    await w.drain();
    expectClean(await w.check());
    w.status('fu', 'cancelled');
    delete state.activeFollowUpAppointmentId;
    w.reminder('v1', 'follow_up_required');
    await w.drain();
    expectClean(await w.check());
    w.followUp('v1', null, 'not_required');
    await w.drain();
    expectClean(await w.check());
  });

  it('a reminder whose due date moves while it is being written', async () => {
    const w = world();
    w.create('v1', at(-2));
    w.status('v1', 'completed');
    await w.drain();
    const write = w.g.client.project.bind(w.g.client);
    let moved = false;
    w.g.client.project = async (request, options) => {
      await write(request, options);
      if (moved || request.appointmentStatus !== 'follow_up_required') return;
      moved = true;
      // No job of its own: only the re-read after the write can follow this.
      w.f.coll('follow_ups').get('v1')!.dueAt = at(20);
    };
    w.followUp('v1', at(14));
    await w.drain();
    expect(moved).toBe(true);
    expectClean(await w.check());
  });

  it('a seen visit deleted while its reminder is due', async () => {
    const w = world();
    w.create('v1', at(-2));
    w.status('v1', 'completed');
    w.followUp('v1', at(14));
    await w.drain();
    expect(w.g.events.size).toBe(2);
    w.f.coll('appointments').delete('v1');
    w.deleted('v1');
    await w.drain();
    w.tick(3600e3);
    // Without its own job the reminder stays, and the check says so.
    expect((await w.check()).passed).toBe(false);
    w.reminder('v1', 'follow_up_not_required');
    await w.drain();
    expect(w.g.events.size).toBe(0);
    expectClean(await w.check());
  });

  it('a hand-made event taken over, given up on, and lost', async () => {
    const w = world();
    w.link('t1', 'handmade1', at(5));
    w.create('t1', at(5));
    w.link('t2', 'handmade2', at(6));
    w.g.events.get('handmade2')!.v = 2; // edited since it was approved
    w.create('t2', at(6));
    w.link('t3', 'handmade3', at(7));
    w.create('t3', at(7));
    await w.drain();
    expectClean(await w.check());
    w.move('t1', at(9));
    w.g.events.delete('handmade3');
    w.move('t3', at(8));
    await w.drain();
    w.status('t1', 'cancelled');
    await w.drain();
    expectClean(await w.check());
    w.retention('permanent_delete', 'p_t1');
    await w.drain();
    expectClean(await w.check());
  });

  it('a booking made while the check reads', async () => {
    const w = world();
    w.create('z1', at(5));
    await w.drain();
    w.g.setOnList(() => {
      w.g.setOnList();
      w.create('z2', at(6));
      for (const job of w.f.coll('outbox_jobs').values())
        job.status = 'completed';
    });
    expect(await w.check()).toMatchObject({
      passed: true,
      differences: { one_main_event: { violations: 0, inProgress: 1 } }
    });
  });
});

describe('a patient brought back from the archive', () => {
  it('misses nothing that the restore leaves out on purpose', async () => {
    const w = world();
    w.create('seen', at(-3), { patientId: 'p' });
    w.status('seen', 'completed');
    w.create('dropped', at(40), { patientId: 'p' });
    await w.drain();
    w.move('dropped', at(60));
    w.status('dropped', 'cancelled');
    w.create('overdue', at(-40), { patientId: 'p' });
    w.status('overdue', 'completed');
    w.followUp('overdue', at(-1));
    w.create('ahead', at(12), { patientId: 'p' });
    await w.drain();
    w.move('ahead', at(13));
    await w.drain();
    expectClean(await w.check());
    w.retention('archive', 'p');
    await w.drain();
    expectClean(await w.check());
    expect(w.g.events.size).toBe(0);
    w.retention('restore', 'p');
    await w.drain();
    w.tick(3600e3);
    expect(w.g.events.size).toBe(1);
    expectClean(await w.check());

    // What the restore does put back is still asked for.
    w.g.events.delete(calendarEventIdForAppointment('ahead'));
    expect((await w.check()).differences).toEqual({
      one_main_event: { violations: 1, inProgress: 0 }
    });
  });

  it('asks for every event of a booking made after it', async () => {
    const w = world();
    w.create('old', at(-3), { patientId: 'p' });
    w.status('old', 'completed');
    await w.drain();
    w.retention('archive', 'p');
    await w.drain();
    w.retention('restore', 'p');
    await w.drain();
    w.create('new', at(8), { patientId: 'p' });
    w.status('new', 'cancelled');
    await w.drain();
    w.tick(3600e3);
    expectClean(await w.check());
    w.g.events.delete(calendarEventIdForAppointment('new'));
    expect((await w.check()).differences).toEqual({
      one_main_event: { violations: 1, inProgress: 0 }
    });
  });

  it('asks for the events of a booking that came with a confirmed identity', async () => {
    const w = world();
    w.create('old', at(-3), { patientId: 'p' });
    w.status('old', 'completed');
    await w.drain();
    w.retention('archive', 'p');
    await w.drain();
    // Back under a new record; staff then confirm it is the archived one.
    w.create('new', at(8), { patientId: 'q' });
    await w.drain();
    w.retention('restore', 'p', 'q');
    w.move('new', at(9));
    await w.drain();
    w.status('new', 'completed');
    await w.drain();
    w.tick(3600e3);
    expect(w.f.coll('appointments').get('new')!.patientId).toBe('p');
    expect(w.g.events.size).toBe(2); // the booking and its "改期", not the old one
    expectClean(await w.check());
    w.g.events.clear();
    expect((await w.check()).differences).toEqual({
      one_main_event: { violations: 1, inProgress: 0 },
      reschedule_events: { violations: 1, inProgress: 0 }
    });
  });

  it('counts the archives of the record that was merged in', async () => {
    const w = world();
    w.create('old', at(-3), { patientId: 'p' });
    await w.drain();
    w.retention('archive', 'p');
    await w.drain();
    w.create('seen', at(-1), { patientId: 'q' });
    w.status('seen', 'completed');
    await w.drain();
    w.retention('archive', 'q');
    await w.drain();
    w.retention('restore', 'q');
    await w.drain();
    w.create('later', at(8), { patientId: 'q' });
    await w.drain();
    w.retention('restore', 'p', 'q');
    await w.drain();
    w.tick(3600e3);
    expect(w.g.events.size).toBe(1);
    expectClean(await w.check());
    // The one made after that archive is still asked for.
    w.g.events.clear();
    w.status('later', 'completed');
    w.f.coll('outbox_jobs').clear();
    expect((await w.check()).differences).toEqual({
      one_main_event: { violations: 1, inProgress: 0 }
    });
  });

  it('counts the archives of a record that was merged in twice over', async () => {
    const w = world();
    w.create('old', at(-3), { patientId: 'p' });
    await w.drain();
    w.retention('archive', 'p');
    await w.drain();
    w.create('mid', at(-2), { patientId: 'q' });
    w.status('mid', 'completed');
    w.create('seen', at(-1), { patientId: 'r' });
    w.status('seen', 'completed');
    await w.drain();
    w.retention('archive', 'r');
    await w.drain();
    w.retention('restore', 'r');
    await w.drain();
    // r is confirmed into q, then q into p: the archive of r counts for p.
    w.retention('restore', 'q', 'r');
    await w.drain();
    w.retention('restore', 'p', 'q');
    await w.drain();
    w.tick(3600e3);
    expect(w.f.coll('appointments').get('seen')!.patientId).toBe('p');
    expectClean(await w.check());
  });

  it('goes by the last of several returns', async () => {
    const w = world();
    w.create('first', at(0, 8), { patientId: 'p' });
    await w.drain();
    w.retention('archive', 'p');
    await w.drain();
    w.retention('restore', 'p');
    await w.drain();
    w.create('between', at(1), { patientId: 'p' });
    w.status('between', 'cancelled');
    await w.drain();
    w.tick(3600e3);
    expect(w.g.events.size).toBe(2);
    expectClean(await w.check());
    w.retention('archive', 'p');
    await w.drain();
    w.tick(6 * 3600e3); // the first booking's time passes in the archive
    w.retention('restore', 'p');
    await w.drain();
    w.tick(3600e3);
    expect(w.g.events.size).toBe(0);
    expectClean(await w.check());
  });

  it('cannot tell when the record of the restore is unreadable', async () => {
    const w = world();
    w.create('a', at(5), { patientId: 'p' });
    await w.drain();
    w.f
      .coll('bd_retention_log')
      .set('log', { action: 'restore', patientId: 'p', at: 'yesterday' });
    expect(await w.check()).toMatchObject({
      passed: false,
      incomplete: 'unreadable_record'
    });
  });
});

describe('a difference is seen', () => {
  it('a reminder event in the range whose due date has left it', async () => {
    const w = world();
    w.create('v1', at(-2));
    w.status('v1', 'completed');
    w.followUp('v1', at(14));
    await w.drain();
    for (const day of [200, 20]) {
      w.f.coll('follow_ups').get('v1')!.dueAt = at(day);
      w.tick(3600e3);
      expect((await w.check()).differences).toEqual({
        follow_up_events: { violations: 1, inProgress: 0 }
      });
    }
  });

  it('a takeover still waiting with no work left to do it', async () => {
    const w = world();
    w.link('t1', 'handmade1', at(9));
    w.create('t1', at(9));
    expect((await w.check()).differences['one_main_event']).toEqual({
      violations: 0,
      inProgress: 1
    });
    w.f.coll('outbox_jobs').clear();
    expect((await w.check()).differences).toEqual({
      one_main_event: { violations: 1, inProgress: 0 }
    });
  });

  it('a lost event, a copy, a stuck job and an event whose booking is gone', async () => {
    const w = world(2);
    const first = '2026-11-16T16:00:00.000Z'; // the first moment of the range
    w.create('e1', first);
    w.create('e2', at(5));
    w.create('e3', at(6));
    await w.drain();
    w.tick(3600e3);
    const clean = await w.check();
    expect(clean).toMatchObject({ passed: true, windowFromUtc: first });

    const id = calendarEventIdForAppointment('e1');
    const kept = w.g.events.get(id)!;
    w.g.events.delete(id);
    expect((await w.check()).passed).toBe(false);
    w.g.events.set(id, kept);
    w.g.events.set('copy1', structuredClone(kept));
    expect((await w.check()).passed).toBe(false);
    w.g.events.delete('copy1');
    expectClean(await w.check());

    w.f.coll('outbox_jobs').set('stuck', {
      appointmentId: 'e2',
      status: 'in_progress',
      createdAt: w.now()
    });
    expect(await w.check()).toMatchObject({
      passed: true,
      differences: { delivery_in_time: { violations: 0, inProgress: 1 } }
    });
    w.tick(11 * 60e3);
    expect((await w.check()).differences).toEqual({
      delivery_in_time: { violations: 1, inProgress: 0 }
    });
    w.f.coll('outbox_jobs').clear();

    w.f.coll('appointments').delete('e3');
    expect((await w.check()).differences).toEqual({
      no_orphan_events: { violations: 1, inProgress: 0 }
    });
  });
});

describe('a clinic with more records than one page', () => {
  it('reads every booking, event and job', async () => {
    const w = world();
    for (let i = 0; i < 230; i += 1)
      w.create(`many_${String(i).padStart(3, '0')}`, at(5 + (i % 90)));
    for (let i = 0; i < 3; i += 1) await w.drain();
    w.tick(3600e3);
    const run = await w.check();
    expectClean(run);
    expect(run.checked['one_main_event']).toBe(230);
    // The last start of all: with its event gone, only page two knows it.
    w.g.events.delete(calendarEventIdForAppointment('many_179'));
    expect((await w.check()).differences).toEqual({
      one_main_event: { violations: 1, inProgress: 0 }
    });
  });
});

it('tells the health read what the stored result says', async () => {
  const w = world();
  w.create('h1', at(5));
  await w.drain();
  w.tick(3600e3);
  w.g.events.clear();
  await w.check();
  expect(await latestInvariantAlerts(invariantStore(w.f.db), w.now())).toEqual([
    { code: 'calendar_invariants_violation', severity: 'weekday' }
  ]);
});
