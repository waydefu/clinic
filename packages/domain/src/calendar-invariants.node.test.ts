import { describe, expect, it } from 'vitest';

import {
  calendarEventIdForAppointment,
  calendarEventIdForFollowUp,
  calendarEventIdForRescheduled
} from './calendar-event-id.js';
import {
  CALENDAR_INVARIANT_CODES,
  CALENDAR_JOB_NOT_SENT,
  CALENDAR_REVIEW_JOB_PREFIX,
  calendarInvariantWindow,
  calendarInvariantsPassed,
  checkCalendarInvariants,
  isCalendarDeliveryFailure,
  unresolvedCalendarFailures,
  type CalendarInvariantCode,
  type CalendarInvariantInput,
  type InvariantAppointment,
  type InvariantEvent,
  type InvariantJob,
  type InvariantReminder
} from './calendar-invariants.node.js';

const NOW = '2026-12-20T02:00:00.000Z';
const START = '2026-12-25T02:00:00.000Z';
const OLD_START = '2026-12-24T02:00:00.000Z';
const minutes = (iso: string, count: number): string =>
  new Date(Date.parse(iso) + count * 60_000).toISOString();
const window = calendarInvariantWindow(NOW);

function appointment(
  patch: Partial<InvariantAppointment> = {}
): InvariantAppointment {
  return {
    id: 'appt_a',
    status: 'confirmed',
    startsAt: START,
    patientActive: true,
    rescheduledFrom: [],
    ...patch
  };
}

function mainEvent(
  patch: Partial<InvariantEvent> = {},
  a: InvariantAppointment = appointment()
): InvariantEvent {
  return {
    id: calendarEventIdForAppointment(a.id),
    startsAt: a.startsAt,
    endsAt: minutes(a.startsAt, 30),
    transparency:
      a.status === 'cancelled' || a.status === 'no_show'
        ? 'transparent'
        : 'opaque',
    ours: true,
    linkId: a.id,
    statusMarker: a.status,
    ...patch
  };
}

function historyEvent(
  start: string,
  patch: Partial<InvariantEvent> = {}
): InvariantEvent {
  return {
    id: calendarEventIdForRescheduled('appt_a', start),
    startsAt: start,
    endsAt: minutes(start, 30),
    transparency: 'transparent',
    ours: true,
    role: 'history',
    ...patch
  };
}

function reminderEvent(
  start: string,
  patch: Partial<InvariantEvent> = {}
): InvariantEvent {
  return {
    id: calendarEventIdForFollowUp('appt_src'),
    startsAt: start,
    endsAt: minutes(start, 30),
    transparency: 'transparent',
    ours: true,
    linkId: 'appt_src',
    statusMarker: 'follow_up_required',
    ...patch
  };
}

function job(patch: Partial<InvariantJob> = {}): InvariantJob {
  return {
    appointmentId: 'appt_a',
    status: 'pending',
    createdAt: minutes(NOW, -2),
    ...patch
  };
}

function run(patch: Partial<CalendarInvariantInput>) {
  const report = checkCalendarInvariants({
    nowUtc: NOW,
    windowFromUtc: window.fromUtc,
    windowToUtc: window.toUtc,
    appointments: [],
    reminders: [],
    events: [],
    jobs: [],
    incomplete: false,
    ...patch
  });
  const get = (code: CalendarInvariantCode) => {
    const found = report.results.find((entry) => entry.code === code);
    if (found === undefined) throw new Error('missing code');
    return found;
  };
  return { report, get };
}

describe('calendar invariants', () => {
  it('reports every code, over thirty days back and 120 days ahead of Taipei midnight', () => {
    const { report } = run({});
    expect(report.results.map((entry) => entry.code)).toEqual([
      ...CALENDAR_INVARIANT_CODES
    ]);
    expect(window).toEqual({
      fromUtc: '2026-11-19T16:00:00.000Z',
      toUtc: '2027-04-18T16:00:00.000Z'
    });
    expect(calendarInvariantsPassed(report)).toBe(true);
  });

  it('never passes when the reading stopped early', () => {
    const { report } = run({ incomplete: true });
    expect(report.incomplete).toBe(true);
    expect(report.results.every((entry) => entry.violations === 0)).toBe(true);
    expect(calendarInvariantsPassed(report)).toBe(false);
  });

  describe('1 one main event per booking', () => {
    it('holds with exactly one event', () => {
      const { get } = run({
        appointments: [appointment()],
        events: [mainEvent()]
      });
      expect(get('one_main_event')).toMatchObject({
        checked: 1,
        violations: 0
      });
    });
    it('fails with none', () => {
      const { get } = run({ appointments: [appointment()] });
      expect(get('one_main_event').violations).toBe(1);
    });
    it('fails with one more that carries the booking link', () => {
      const { get } = run({
        appointments: [appointment()],
        events: [mainEvent(), mainEvent({ id: 'extraeventid1' })]
      });
      expect(get('one_main_event').violations).toBe(1);
    });
    it('fails when the one event is not the expected one', () => {
      const { get } = run({
        appointments: [appointment()],
        events: [mainEvent({ id: 'otherevent1' })]
      });
      expect(get('one_main_event').violations).toBe(1);
    });
    it('keeps all six live statuses and ignores a booking with no event status', () => {
      for (const status of [
        'confirmed',
        'cancellation_requested',
        'arrived',
        'completed',
        'cancelled',
        'no_show'
      ]) {
        const a = appointment({ status });
        const { report } = run({
          appointments: [a],
          events: [mainEvent({}, a)]
        });
        expect(calendarInvariantsPassed(report)).toBe(true);
      }
      const odd = appointment({ status: 'unknown_status' });
      const { get } = run({ appointments: [odd] });
      expect(get('one_main_event').checked).toBe(0);
    });
    it('uses the takeover link event for a taken-over booking', () => {
      const a = appointment({
        takeover: { state: 'taken_over', eventId: 'handmadeevent' }
      });
      const taken = run({
        appointments: [a],
        events: [mainEvent({ id: 'handmadeevent' })]
      });
      expect(taken.get('one_main_event').violations).toBe(0);
      expect(taken.get('no_orphan_events').violations).toBe(0);
      const systemMade = run({ appointments: [a], events: [mainEvent()] });
      expect(systemMade.get('one_main_event').violations).toBe(1);
    });
    it('does not ask a booking whose takeover gave up for the hand-made event', () => {
      const a = appointment({
        takeover: { state: 'manual_required', eventId: 'handmadeevent' }
      });
      const { report } = run({ appointments: [a], events: [mainEvent()] });
      expect(calendarInvariantsPassed(report)).toBe(true);
    });
    it('lets a takeover wait only while its job is within the limit', () => {
      const a = appointment({
        takeover: { state: 'pending', eventId: 'handmadeevent' }
      });
      expect(
        run({ appointments: [a], jobs: [job()] }).get('one_main_event')
      ).toMatchObject({ violations: 0, inProgress: 1 });
      for (const jobs of [[], [job({ createdAt: minutes(NOW, -11) })]])
        expect(
          run({ appointments: [a], jobs }).get('one_main_event').violations
        ).toBe(1);
    });
    it('asks a restored booking only for what the restore put back', () => {
      const missing = (patch: Partial<InvariantAppointment>) =>
        run({ appointments: [appointment({ restoredAt: NOW, ...patch })] }).get(
          'one_main_event'
        ).violations;
      expect(missing({})).toBe(1);
      expect(missing({ status: 'cancelled' })).toBe(0);
      expect(missing({ startsAt: minutes(NOW, -60) })).toBe(0);
      expect(missing({ startsAt: NOW })).toBe(1);
      // An event that is there must still be right.
      const past = appointment({
        status: 'completed',
        startsAt: minutes(NOW, -60),
        restoredAt: NOW
      });
      expect(
        run({
          appointments: [past],
          events: [mainEvent({ statusMarker: 'arrived' }, past)]
        }).get('event_matches_booking').violations
      ).toBe(1);
    });
    it('counts a difference a young job explains as in progress, an old one as wrong', () => {
      const young = run({
        appointments: [appointment()],
        jobs: [job()]
      });
      expect(young.get('one_main_event')).toMatchObject({
        violations: 0,
        inProgress: 1
      });
      const old = run({
        appointments: [appointment()],
        jobs: [job({ createdAt: minutes(NOW, -11) })]
      });
      expect(old.get('one_main_event').violations).toBe(1);
    });
  });

  describe('2 the event matches the booking', () => {
    const check = (patch: Partial<InvariantEvent>, a = appointment()) =>
      run({ appointments: [a], events: [mainEvent(patch, a)] }).get(
        'event_matches_booking'
      );
    it('holds for 30 minutes at the start with its status', () => {
      expect(check({})).toMatchObject({ checked: 1, violations: 0 });
    });
    it('checks nothing when there is no event (that is code 1)', () => {
      const { get } = run({ appointments: [appointment()] });
      expect(get('event_matches_booking').checked).toBe(0);
    });
    it('fails for another start', () => {
      expect(
        check({ startsAt: minutes(START, 30), endsAt: minutes(START, 60) })
          .violations
      ).toBe(1);
    });
    it('fails for another length', () => {
      expect(check({ endsAt: minutes(START, 60) }).violations).toBe(1);
    });
    it('fails for another status marker', () => {
      expect(check({ statusMarker: 'arrived' }).violations).toBe(1);
    });
    it('fails for a busy cancelled booking and a free confirmed one', () => {
      const cancelled = appointment({ status: 'cancelled' });
      expect(check({ transparency: 'opaque' }, cancelled).violations).toBe(1);
      expect(check({ transparency: 'transparent' }).violations).toBe(1);
    });
    it('sees an event that sits in the range whose booking moved away', () => {
      const moved = appointment({ startsAt: '2027-09-01T02:00:00.000Z' });
      const { get } = run({
        appointments: [moved],
        events: [
          mainEvent({ startsAt: START, endsAt: minutes(START, 30) }, moved)
        ]
      });
      expect(get('event_matches_booking').violations).toBe(1);
    });
  });

  describe('3 free reschedule events', () => {
    const moved = appointment({ rescheduledFrom: [OLD_START] });
    const base = [mainEvent({}, moved)];
    it('holds with one event per listed start', () => {
      const { get } = run({
        appointments: [moved],
        events: [...base, historyEvent(OLD_START)]
      });
      expect(get('reschedule_events')).toMatchObject({
        checked: 1,
        violations: 0
      });
    });
    it('fails with a listed start that has none', () => {
      const { get } = run({ appointments: [moved], events: base });
      expect(get('reschedule_events').violations).toBe(1);
    });
    it('fails with an event for a start that is not listed', () => {
      const { get } = run({
        appointments: [appointment()],
        events: [mainEvent(), historyEvent(OLD_START)]
      });
      expect(get('reschedule_events').violations).toBe(1);
    });
    it('fails for an event that is busy or has another length', () => {
      const busy = run({
        appointments: [moved],
        events: [...base, historyEvent(OLD_START, { transparency: 'opaque' })]
      });
      expect(busy.get('reschedule_events').violations).toBe(1);
      const long = run({
        appointments: [moved],
        events: [
          ...base,
          historyEvent(OLD_START, { endsAt: minutes(OLD_START, 60) })
        ]
      });
      expect(long.get('reschedule_events').violations).toBe(1);
    });
    it('wants none where the booking is back at a listed start', () => {
      const back = appointment({
        rescheduledFrom: [START, OLD_START],
        startsAt: START
      });
      const ok = run({
        appointments: [back],
        events: [mainEvent({}, back), historyEvent(OLD_START)]
      });
      expect(ok.get('reschedule_events').violations).toBe(0);
      const left = run({
        appointments: [back],
        events: [
          mainEvent({}, back),
          historyEvent(OLD_START),
          historyEvent(START)
        ]
      });
      expect(left.get('reschedule_events').violations).toBe(1);
    });
    it('misses none for a restored booking, but judges one that is there', () => {
      const a = appointment({ rescheduledFrom: [OLD_START], restoredAt: NOW });
      const events = [mainEvent()];
      expect(
        run({ appointments: [a], events }).get('reschedule_events').violations
      ).toBe(0);
      expect(
        run({
          appointments: [a],
          events: [
            ...events,
            historyEvent(OLD_START, { transparency: 'opaque' })
          ]
        }).get('reschedule_events').violations
      ).toBe(1);
    });
    it('ignores a listed start outside the range', () => {
      const far = appointment({
        rescheduledFrom: ['2020-01-01T02:00:00.000Z']
      });
      const { get } = run({
        appointments: [far],
        events: [mainEvent({}, far)]
      });
      expect(get('reschedule_events').checked).toBe(0);
    });
  });

  describe('4 no orphans', () => {
    it('holds when every event of ours belongs to something', () => {
      const a = appointment({ rescheduledFrom: [OLD_START] });
      const { get } = run({
        appointments: [a],
        reminders: [{ sourceId: 'appt_src', dueStartsAt: START }],
        events: [
          mainEvent({}, a),
          historyEvent(OLD_START),
          reminderEvent(START)
        ]
      });
      expect(get('no_orphan_events')).toMatchObject({
        checked: 3,
        violations: 0
      });
    });
    it('ignores an event that is not ours', () => {
      const { get } = run({
        events: [mainEvent({ ours: false, linkId: undefined })]
      });
      expect(get('no_orphan_events')).toMatchObject({
        checked: 0,
        violations: 0
      });
    });
    it('fails for an event of a booking that is gone', () => {
      const { get } = run({ events: [mainEvent()] });
      expect(get('no_orphan_events').violations).toBe(1);
    });
    it('fails for every event of an archived patient', () => {
      const a = appointment({
        patientActive: false,
        rescheduledFrom: [OLD_START]
      });
      const { get } = run({
        appointments: [a],
        events: [mainEvent({}, a), historyEvent(OLD_START)]
      });
      expect(get('no_orphan_events').violations).toBe(2);
      expect(get('one_main_event').checked).toBe(0);
    });
    it('fails for a copy that lost its id, a reminder without a record and a stray marker', () => {
      const { get } = run({
        appointments: [appointment()],
        events: [
          mainEvent(),
          historyEvent(OLD_START, { id: 'copyofhistory' }),
          reminderEvent(START),
          mainEvent({
            id: 'strayevent',
            linkId: undefined,
            statusMarker: undefined
          })
        ]
      });
      expect(get('no_orphan_events').violations).toBe(3);
    });
    it('counts a delete still on its way as in progress', () => {
      const { get } = run({
        events: [mainEvent()],
        jobs: [job()]
      });
      expect(get('no_orphan_events')).toMatchObject({
        violations: 0,
        inProgress: 1
      });
    });
  });

  describe('5 follow-up reminders', () => {
    const due: InvariantReminder = { sourceId: 'appt_src', dueStartsAt: START };
    it('holds with one event at the due start', () => {
      const { get } = run({
        reminders: [due],
        events: [reminderEvent(START)]
      });
      expect(get('follow_up_events')).toMatchObject({
        checked: 1,
        violations: 0
      });
    });
    it('fails with none', () => {
      expect(run({ reminders: [due] }).get('follow_up_events').violations).toBe(
        1
      );
    });
    it('fails with one more', () => {
      const { get } = run({
        reminders: [due],
        events: [
          reminderEvent(START),
          reminderEvent(START, { id: 'secondreminder' })
        ]
      });
      expect(get('follow_up_events').violations).toBe(1);
    });
    it('fails for another start, length or busy flag', () => {
      for (const patch of [
        { startsAt: minutes(START, 60), endsAt: minutes(START, 90) },
        { endsAt: minutes(START, 60) },
        { transparency: 'opaque' as const }
      ])
        expect(
          run({ reminders: [due], events: [reminderEvent(START, patch)] }).get(
            'follow_up_events'
          ).violations
        ).toBe(1);
    });
    it('wants none for a reminder that is booked or not needed', () => {
      const notDue: InvariantReminder = { sourceId: 'appt_src' };
      expect(
        run({ reminders: [notDue] }).get('follow_up_events').violations
      ).toBe(0);
      expect(
        run({ reminders: [notDue], events: [reminderEvent(START)] }).get(
          'follow_up_events'
        ).violations
      ).toBe(1);
    });
    it('sees an event in the range whose reminder is due outside it', () => {
      const later: InvariantReminder = {
        sourceId: 'appt_src',
        dueStartsAt: '2027-09-01T02:00:00.000Z'
      };
      expect(run({ reminders: [later] }).get('follow_up_events')).toMatchObject(
        { checked: 0, violations: 0 }
      );
      expect(
        run({ reminders: [later], events: [reminderEvent(START)] }).get(
          'follow_up_events'
        ).violations
      ).toBe(1);
    });
    it('asks a restored patient only for a reminder still ahead then', () => {
      const missing = (dueStartsAt: string) =>
        run({
          reminders: [{ sourceId: 'appt_src', dueStartsAt, restoredAt: NOW }]
        }).get('follow_up_events').violations;
      expect(missing(minutes(NOW, -1))).toBe(0);
      expect(missing(START)).toBe(1);
    });
    it('does not take a reminder for the booking’s own event', () => {
      const source = appointment({ id: 'appt_src', status: 'completed' });
      const { get } = run({
        appointments: [source],
        reminders: [due],
        events: [mainEvent({}, source), reminderEvent(START)]
      });
      expect(get('one_main_event').violations).toBe(0);
      expect(get('follow_up_events').violations).toBe(0);
    });
  });

  describe('6 delivery in time', () => {
    it('holds with no job', () => {
      expect(run({}).get('delivery_in_time')).toMatchObject({
        checked: 0,
        violations: 0
      });
    });
    it('treats a job up to ten minutes old as in progress', () => {
      expect(
        run({ jobs: [job({ createdAt: minutes(NOW, -10) })] }).get(
          'delivery_in_time'
        )
      ).toMatchObject({ violations: 0, inProgress: 1 });
    });
    it('lets a young finished job explain a difference, and never judges it', () => {
      const { get } = run({
        appointments: [appointment()],
        jobs: [job({ status: 'completed' })]
      });
      expect(get('one_main_event')).toMatchObject({
        violations: 0,
        inProgress: 1
      });
      expect(get('delivery_in_time')).toMatchObject({
        checked: 0,
        violations: 0
      });
    });
    it('fails past ten minutes, whether waiting or being worked', () => {
      for (const status of ['pending', 'in_progress'] as const)
        expect(
          run({
            jobs: [job({ status, createdAt: minutes(NOW, -10.5) })]
          }).get('delivery_in_time').violations
        ).toBe(1);
    });
    it('fails for a dead letter however young, and for a job with no readable age', () => {
      expect(
        run({ jobs: [job({ status: 'dead_letter' })] }).get('delivery_in_time')
          .violations
      ).toBe(1);
      expect(
        run({ jobs: [job({ createdAt: undefined })] }).get('delivery_in_time')
          .violations
      ).toBe(1);
    });
  });

  it('carries only counts: no id of a booking, event or job is in the report', () => {
    const { report } = run({
      appointments: [appointment()],
      events: [mainEvent({ id: 'strayevent' })],
      jobs: [job({ status: 'dead_letter' })]
    });
    const text = JSON.stringify(report);
    for (const secret of ['appt_a', 'strayevent'])
      expect(text).not.toContain(secret);
  });
});

describe('unresolvedCalendarFailures', () => {
  type Job = Record<string, unknown>;
  type Failed = Job & { readonly id: string };
  const at = (hour: number) =>
    `2026-12-20T${String(hour).padStart(2, '0')}:00:00.000Z`;
  const failed = (patch: Job = {}): Failed => ({
    id: 'outbox_a',
    idempotencyKey: 'key_a',
    status: 'dead_letter',
    createdAt: at(2),
    ...patch
  });
  const done = (patch: Job = {}): Job => ({
    idempotencyKey: 'key_a',
    status: 'completed',
    createdAt: at(3),
    ...patch
  });
  const moved = { historyStartsAt: ['2026-12-19T02:00:00.000Z'] };

  async function unresolved(failures: Failed[], finished: Job[]) {
    const asked: string[] = [];
    const left = await unresolvedCalendarFailures(
      failures,
      (job) => job,
      (key, createdAt) => {
        asked.push(key);
        return Promise.resolve(
          finished.filter(
            (job) =>
              job['idempotencyKey'] === key &&
              (job['createdAt'] as string) > createdAt
          )
        );
      }
    );
    return { left, asked };
  }

  it.each<[string, Failed, Job[], boolean]>([
    ['nothing went through since', failed(), [], true],
    ['a later job went through', failed(), [done()], false],
    ['only an earlier job did', failed(), [done({ createdAt: at(1) })], true],
    [
      'a job made at the same time did',
      failed({ createdAt: at(3) }),
      [done()],
      true
    ],
    [
      'the later job is for another event',
      failed(),
      [done({ idempotencyKey: 'key_b' })],
      true
    ],
    [
      'the later job was settled without being sent',
      failed(),
      [done({ lastError: CALENDAR_JOB_NOT_SENT })],
      true
    ],
    [
      'the later job went through at a second attempt',
      failed(),
      [done({ lastError: 'Synthetic calendar failure.' })],
      false
    ],
    [
      'one later job was not sent and another went through',
      failed(),
      [done({ lastError: CALENDAR_JOB_NOT_SENT }), done({ createdAt: at(4) })],
      false
    ],
    [
      'a move failed and only the main event was written since',
      failed(moved),
      [done()],
      true
    ],
    [
      'a move failed and a later empty list went through',
      failed(moved),
      [done({ historyStartsAt: [] })],
      true
    ],
    [
      'a move failed and a later move went through',
      failed(moved),
      [done(), done({ createdAt: at(4), ...moved })],
      false
    ],
    ['its key cannot be read', failed({ idempotencyKey: 7 }), [done()], true],
    [
      'its creation time cannot be read',
      failed({ createdAt: 'x' }),
      [done()],
      true
    ]
  ])('when %s', async (_name, failure, finished, stays) => {
    expect((await unresolved([failure], finished)).left).toEqual(
      stays ? [failure] : []
    );
  });

  describe('of something that staff refused', () => {
    const refused = (patch: Job = {}) =>
      failed({
        id: `${CALENDAR_REVIEW_JOB_PREFIX}card_a`,
        settledAt: at(6),
        ...patch
      });

    it.each<[string, Failed, Job[], boolean]>([
      [
        'a later job wrote after it',
        refused(),
        [done({ settledAt: at(7) })],
        false
      ],
      [
        'a later job wrote before it',
        refused(),
        [done({ settledAt: at(5) })],
        true
      ],
      [
        'one wrote at that very time',
        refused(),
        [done({ settledAt: at(6) })],
        true
      ],
      [
        'one wrote before and one after it',
        refused(),
        [done({ settledAt: at(5) }), done({ settledAt: at(7) })],
        false
      ],
      [
        'it says why it failed last, whatever that is',
        refused({ lastError: 'Calendar get failed (503).' }),
        [done({ settledAt: at(5) })],
        true
      ],
      [
        'a later job ended after it without being sent',
        refused(),
        [done({ settledAt: at(7), lastError: CALENDAR_JOB_NOT_SENT })],
        true
      ],
      ...['archive', 'restore'].map(
        (retentionOperation): [string, Failed, Job[], boolean] => [
          `a job of an ${retentionOperation} ended after it`,
          refused(),
          [done({ settledAt: at(7), retentionOperation })],
          true
        ]
      ),
      [
        'nobody knows when the later job ended',
        refused(),
        [done(), done({ settledAt: 'soon' })],
        true
      ],
      ...[undefined, 'soon'].map(
        (settledAt): [string, Failed, Job[], boolean] => [
          `it was tried last at ${settledAt}`,
          refused({ settledAt }),
          [done({ settledAt: at(7) })],
          true
        ]
      )
    ])('when %s', async (_name, failure, finished, stays) => {
      expect((await unresolved([failure], finished)).left).toEqual(
        stays ? [failure] : []
      );
    });

    it('changes nothing about any other job', async () => {
      const other = refused({ id: 'outbox_a' });
      for (const settledAt of [undefined, at(5), at(7)])
        expect((await unresolved([other], [done({ settledAt })])).left).toEqual(
          []
        );
    });
  });

  it('judges each failure of one event on its own and asks once', async () => {
    const old = failed({ createdAt: at(1) });
    const oldMove = failed({ createdAt: at(1), ...moved });
    const recent = failed({ createdAt: at(5) });
    const { left, asked } = await unresolved([recent, old, oldMove], [done()]);
    expect(left).toEqual([recent, oldMove]);
    expect(asked).toEqual(['key_a']);
  });

  it('calls a job failed when it gave up or asked for a person', () => {
    expect(isCalendarDeliveryFailure(failed())).toBe(true);
    for (const [status, expected] of [
      ['pending', true],
      ['in_progress', true],
      ['completed', false]
    ] as const) {
      expect(isCalendarDeliveryFailure({ status, needsOperator: true })).toBe(
        expected
      );
      expect(isCalendarDeliveryFailure({ status, needsOperator: false })).toBe(
        false
      );
    }
  });
});
