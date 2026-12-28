import { describe, expect, it } from 'vitest';

import {
  carryCallToFollowUp,
  changeRequestedByOf,
  contactOwnerOf,
  contactReasonFitsStatus,
  followUpContactOf,
  isAppointmentContactOpen,
  isOverdueAppointment,
  missedContactOf,
  parseContactRecord,
  planAppointmentContact,
  planContactOutcome,
  planContactOwner,
  type ContactRecord,
  type ContactPlanTarget
} from './contact-list.js';

// 2026-12-20 12:00 Taipei
const NOW = '2026-12-20T04:00:00.000Z';
const APPOINTMENT: ContactPlanTarget = { kind: 'appointment' };
const ROUND: ContactPlanTarget = {
  kind: 'follow_up',
  sourceAppointmentId: 'appt_src',
  sourceFollowUpId: 'fu_src'
};
const OPEN: ContactRecord = {
  revision: 2,
  reason: 'rescheduled',
  openedAt: '2026-12-19T00:00:00.000Z',
  openUntil: '2026-12-25T02:00:00.000Z',
  previousStartsAt: '2026-12-22T02:00:00.000Z',
  lastOutcome: 'no_answer',
  lastOutcomeAt: '2026-12-19T05:00:00.000Z',
  nextCallOn: '2026-12-21',
  ownerConsultantId: 'consultant_001'
};

describe('parseContactRecord', () => {
  it('reads a well-formed record and refuses anything else', () => {
    expect(parseContactRecord(OPEN)).toEqual(OPEN);
    expect(parseContactRecord(undefined)).toBeUndefined();
    expect(parseContactRecord([])).toBeUndefined();
    expect(parseContactRecord({ revision: -1 })).toBeUndefined();
    expect(parseContactRecord({ revision: 1, name: 'x' })).toBeUndefined();
    expect(
      parseContactRecord({ revision: 1, openUntil: 'soon' })
    ).toBeUndefined();
    expect(
      parseContactRecord({ revision: 1, nextCallOn: '2026-02-31' })
    ).toBeUndefined();
    expect(
      parseContactRecord({ revision: 1, lastOutcome: 'ok' })
    ).toBeUndefined();
    expect(
      parseContactRecord({ revision: 1, ownerConsultantId: 'a/b' })
    ).toBeUndefined();
  });
});

describe('planAppointmentContact', () => {
  const clinic = {
    requestedBy: 'clinic',
    now: NOW,
    change: 'reschedule'
  } as const;

  it('opens until the later of the known time and the new time (moved later)', () => {
    const record = planAppointmentContact({
      ...clinic,
      existing: undefined,
      previousStartsAt: '2026-12-22T02:00:00.000Z',
      startsAt: '2026-12-29T02:00:00.000Z'
    });
    expect(record).toEqual({
      revision: 1,
      reason: 'rescheduled',
      openedAt: NOW,
      openUntil: '2026-12-29T02:00:00.000Z',
      previousStartsAt: '2026-12-22T02:00:00.000Z'
    });
  });

  it('opens until the known time when moved earlier', () => {
    const record = planAppointmentContact({
      ...clinic,
      existing: undefined,
      previousStartsAt: '2026-12-29T02:00:00.000Z',
      startsAt: '2026-12-22T02:00:00.000Z'
    });
    expect(record?.openUntil).toBe('2026-12-29T02:00:00.000Z');
  });

  it('does not open when both times are already past', () => {
    expect(
      planAppointmentContact({
        ...clinic,
        change: 'cancel',
        existing: undefined,
        previousStartsAt: '2026-12-19T02:00:00.000Z',
        startsAt: '2026-12-19T02:00:00.000Z'
      })
    ).toBeUndefined();
  });

  it('keeps one contact over three changes: first known time, last reason, owner, revision + 1', () => {
    let existing: ContactRecord | undefined = undefined;
    existing = planAppointmentContact({
      ...clinic,
      existing,
      previousStartsAt: '2026-12-22T02:00:00.000Z',
      startsAt: '2026-12-23T02:00:00.000Z'
    });
    existing = {
      ...existing!,
      ownerConsultantId: 'consultant_001',
      lastOutcome: 'no_answer',
      lastOutcomeAt: NOW,
      nextCallOn: '2026-12-21'
    };
    existing = planAppointmentContact({
      ...clinic,
      existing,
      previousStartsAt: '2026-12-23T02:00:00.000Z',
      startsAt: '2026-12-24T02:00:00.000Z'
    });
    existing = planAppointmentContact({
      ...clinic,
      change: 'cancel',
      existing,
      previousStartsAt: '2026-12-24T02:00:00.000Z',
      startsAt: '2026-12-24T02:00:00.000Z'
    });
    expect(existing).toEqual({
      revision: 3,
      reason: 'cancelled',
      openedAt: NOW,
      openUntil: '2026-12-24T02:00:00.000Z',
      previousStartsAt: '2026-12-22T02:00:00.000Z',
      ownerConsultantId: 'consultant_001'
    });
  });

  it('uses the pre-change time when the earlier contact has ended', () => {
    const record = planAppointmentContact({
      ...clinic,
      existing: {
        revision: 4,
        settledAt: NOW,
        previousStartsAt: '2026-12-01T02:00:00.000Z'
      },
      previousStartsAt: '2026-12-23T02:00:00.000Z',
      startsAt: '2026-12-24T02:00:00.000Z'
    });
    expect(record).toMatchObject({
      revision: 5,
      previousStartsAt: '2026-12-23T02:00:00.000Z'
    });
    expect(record).not.toHaveProperty('settledAt');
  });

  it('does not open for a patient request and ends an open contact', () => {
    expect(
      planAppointmentContact({
        ...clinic,
        requestedBy: 'patient',
        existing: undefined,
        previousStartsAt: '2026-12-22T02:00:00.000Z',
        startsAt: '2026-12-29T02:00:00.000Z'
      })
    ).toBeUndefined();
    const closed = planAppointmentContact({
      ...clinic,
      requestedBy: 'patient',
      existing: OPEN,
      previousStartsAt: '2026-12-25T02:00:00.000Z',
      startsAt: '2026-12-29T02:00:00.000Z'
    });
    expect(closed).toMatchObject({ revision: 3, settledAt: NOW });
    expect(closed).not.toHaveProperty('openUntil');
    expect(closed?.lastOutcome).toBe('no_answer');
  });

  // A → B → A: the patient never heard of B, so there is nothing to call about.
  it('ends the contact when the clinic moves back to the time the patient knows', () => {
    const closed = planAppointmentContact({
      ...clinic,
      existing: OPEN,
      previousStartsAt: '2026-12-25T02:00:00.000Z',
      startsAt: OPEN.previousStartsAt
    });
    expect(closed).toMatchObject({ revision: 3, settledAt: NOW });
    expect(closed).not.toHaveProperty('openUntil');
    expect(closed?.ownerConsultantId).toBe('consultant_001');
  });

  it('opens a new contact when the patient was already told of the other time', () => {
    const { openUntil: _open, ...told } = OPEN;
    expect(
      planAppointmentContact({
        ...clinic,
        existing: { ...told, lastOutcome: 'reached', settledAt: NOW },
        previousStartsAt: '2026-12-25T02:00:00.000Z',
        startsAt: OPEN.previousStartsAt
      })
    ).toMatchObject({
      revision: 3,
      reason: 'rescheduled',
      openUntil: '2026-12-25T02:00:00.000Z',
      previousStartsAt: '2026-12-25T02:00:00.000Z'
    });
  });

  it('keeps the contact open when the appointment back at the known time is cancelled', () => {
    expect(
      planAppointmentContact({
        ...clinic,
        change: 'cancel',
        existing: OPEN,
        previousStartsAt: OPEN.previousStartsAt,
        startsAt: OPEN.previousStartsAt
      })
    ).toMatchObject({ reason: 'cancelled', openUntil: OPEN.previousStartsAt });
  });

  it('ends an open contact on a visit and leaves a closed one alone', () => {
    const closed = planAppointmentContact({
      change: 'visit',
      requestedBy: 'clinic',
      now: NOW,
      existing: OPEN
    });
    expect(closed).toMatchObject({ revision: 3, settledAt: NOW });
    expect(closed).not.toHaveProperty('openUntil');
    expect(
      planAppointmentContact({
        change: 'visit',
        requestedBy: 'clinic',
        now: NOW,
        existing: { revision: 1, settledAt: NOW }
      })
    ).toBeUndefined();
  });

  it('is open exactly until openUntil', () => {
    const record = { revision: 1, openUntil: NOW };
    expect(isAppointmentContactOpen(record, '2026-12-20T03:59:59.999Z')).toBe(
      true
    );
    expect(isAppointmentContactOpen(record, NOW)).toBe(false);
    expect(isAppointmentContactOpen(undefined, NOW)).toBe(false);
  });
});

describe('changeRequestedByOf', () => {
  it('trusts only the verified identity, then the staff declaration, then clinic', () => {
    expect(
      changeRequestedByOf({ verifiedPatient: true, declared: 'clinic' })
    ).toBe('patient');
    expect(
      changeRequestedByOf({ verifiedPatient: false, declared: 'patient' })
    ).toBe('patient');
    expect(changeRequestedByOf({ verifiedPatient: false })).toBe('clinic');
  });
});

describe('planContactOutcome', () => {
  it('refuses a stale revision', () => {
    expect(
      planContactOutcome({
        target: APPOINTMENT,
        existing: OPEN,
        expectedRevision: 1,
        outcome: 'reached',
        now: NOW
      })
    ).toEqual({ ok: false, reason: 'revision_conflict' });
  });

  it('keeps the contact open for no_answer and call_later and ends it for reached and do_not_contact', () => {
    const base = {
      target: APPOINTMENT,
      existing: OPEN,
      expectedRevision: 2,
      now: NOW
    };
    const noAnswer = planContactOutcome({ ...base, outcome: 'no_answer' });
    expect(noAnswer).toMatchObject({ ok: true, open: true });
    expect(noAnswer.ok && noAnswer.record).toMatchObject({
      revision: 3,
      lastOutcome: 'no_answer',
      openUntil: OPEN.openUntil
    });
    expect(noAnswer.ok && noAnswer.record).not.toHaveProperty('nextCallOn');
    const later = planContactOutcome({
      ...base,
      outcome: 'call_later',
      nextCallOn: '2026-12-23'
    });
    expect(later.ok && later.record.nextCallOn).toBe('2026-12-23');
    for (const outcome of ['reached', 'do_not_contact'] as const) {
      const done = planContactOutcome({ ...base, outcome });
      expect(done).toMatchObject({ ok: true, open: false });
      expect(done.ok && done.record).not.toHaveProperty('openUntil');
      expect(done.ok && done.record).not.toHaveProperty('nextCallOn');
      expect(done.ok && done.record.settledAt).toBe(NOW);
    }
  });

  it('refuses an ended or missing appointment contact', () => {
    for (const existing of [undefined, { revision: 3, settledAt: NOW }]) {
      expect(
        planContactOutcome({
          target: APPOINTMENT,
          existing,
          expectedRevision: existing?.revision ?? 0,
          outcome: 'reached',
          now: NOW
        })
      ).toEqual({ ok: false, reason: 'closed' });
    }
  });

  it('requires nextCallOn for call_later, allows it for no_answer, forbids it otherwise', () => {
    const base = {
      target: APPOINTMENT,
      existing: OPEN,
      expectedRevision: 2,
      now: NOW
    };
    const bad = { ok: false, reason: 'invalid_next_call_on' };
    expect(planContactOutcome({ ...base, outcome: 'call_later' })).toEqual(bad);
    expect(
      planContactOutcome({
        ...base,
        outcome: 'reached',
        nextCallOn: '2026-12-21'
      })
    ).toEqual(bad);
    expect(
      planContactOutcome({
        ...base,
        outcome: 'do_not_contact',
        nextCallOn: '2026-12-21'
      })
    ).toEqual(bad);
    expect(
      planContactOutcome({
        ...base,
        outcome: 'no_answer',
        nextCallOn: '2026-12-21'
      }).ok
    ).toBe(true);
  });

  it('judges nextCallOn by the Taipei date, with today allowed and a year ahead the limit', () => {
    const base = {
      target: APPOINTMENT,
      existing: OPEN,
      expectedRevision: 2,
      outcome: 'call_later'
    } as const;
    // 2026-12-20T17:00Z is already 2026-12-21 in Taipei.
    const lateUtc = '2026-12-20T17:00:00.000Z';
    expect(
      planContactOutcome({ ...base, now: lateUtc, nextCallOn: '2026-12-20' }).ok
    ).toBe(false);
    expect(
      planContactOutcome({ ...base, now: lateUtc, nextCallOn: '2026-12-21' }).ok
    ).toBe(true);
    expect(
      planContactOutcome({ ...base, now: NOW, nextCallOn: '2026-12-19' }).ok
    ).toBe(false);
    expect(
      planContactOutcome({ ...base, now: NOW, nextCallOn: '2027-12-20' }).ok
    ).toBe(true);
    expect(
      planContactOutcome({ ...base, now: NOW, nextCallOn: '2027-12-21' }).ok
    ).toBe(false);
    expect(
      planContactOutcome({ ...base, now: NOW, nextCallOn: '2026-02-31' }).ok
    ).toBe(false);
    expect(
      planContactOutcome({ ...base, now: NOW, nextCallOn: '2026-12-2' }).ok
    ).toBe(false);
  });

  // OWNER-ANSWERS-2026-12-28：約好改天再打的，留到約好的那一天。
  it('keeps the contact to the end of the promised day in Taipei, even past the visit', () => {
    const after = (
      existing: ContactRecord,
      outcome: 'call_later' | 'no_answer',
      nextCallOn?: string,
      now = NOW
    ) => {
      const plan = planContactOutcome({
        target: APPOINTMENT,
        existing,
        expectedRevision: existing.revision,
        outcome,
        nextCallOn,
        now
      });
      if (!plan.ok) throw new Error(plan.reason);
      return plan.record;
    };
    for (const outcome of ['call_later', 'no_answer'] as const) {
      const promised = after(OPEN, outcome, '2026-12-28');
      expect(promised.openUntil).toBe('2026-12-28T16:00:00.000Z');
      expect(
        isAppointmentContactOpen(promised, '2026-12-28T15:59:59.000Z')
      ).toBe(true);
      expect(
        isAppointmentContactOpen(promised, '2026-12-28T16:00:00.000Z')
      ).toBe(false);
    }
    // Nobody answers on that day either: still there until it is over.
    const promised = after(OPEN, 'call_later', '2026-12-28');
    expect(
      after(promised, 'no_answer', undefined, '2026-12-28T04:00:00.000Z')
        .openUntil
    ).toBe('2026-12-28T16:00:00.000Z');
    // A day before the visit does not cut it short.
    expect(after(OPEN, 'call_later', '2026-12-21').openUntil).toBe(
      OPEN.openUntil
    );
  });

  it('starts a follow-up record at revision 0 bound to the round', () => {
    const result = planContactOutcome({
      target: ROUND,
      existing: undefined,
      expectedRevision: 0,
      outcome: 'no_answer',
      now: NOW
    });
    expect(result).toEqual({
      ok: true,
      open: true,
      record: {
        revision: 1,
        sourceAppointmentId: 'appt_src',
        sourceFollowUpId: 'fu_src',
        lastOutcome: 'no_answer',
        lastOutcomeAt: NOW
      }
    });
    const settled = planContactOutcome({
      target: ROUND,
      existing: undefined,
      expectedRevision: 0,
      outcome: 'do_not_contact',
      now: NOW
    });
    expect(settled).toMatchObject({ ok: true, open: false });
  });
});

describe('carryCallToFollowUp', () => {
  const CALL = {
    lastOutcome: 'reached',
    lastOutcomeAt: NOW
  } as const;
  it('says on the follow-up what the call about the cancelled visit came to', () => {
    expect(
      carryCallToFollowUp({ target: ROUND, existing: undefined, call: CALL })
    ).toEqual({
      revision: 1,
      sourceAppointmentId: 'appt_src',
      sourceFollowUpId: 'fu_src',
      ...CALL
    });
    expect(
      carryCallToFollowUp({
        target: ROUND,
        existing: {
          revision: 4,
          sourceAppointmentId: 'appt_src',
          ownerConsultantId: 'consultant_001',
          nextCallOn: '2026-12-21'
        },
        call: { ...CALL, lastOutcome: 'no_answer' }
      })
    ).toEqual({
      revision: 5,
      sourceAppointmentId: 'appt_src',
      ownerConsultantId: 'consultant_001',
      ...CALL,
      lastOutcome: 'no_answer'
    });
  });
  // 「不要再聯絡」不只結束那一筆預約：同一輪的回診也不再請員工打。
  it('ends the round when the patient asked not to be called', () => {
    const ended = (lastOutcome: 'do_not_contact' | 'reached') =>
      carryCallToFollowUp({
        target: ROUND,
        existing: undefined,
        call: { ...CALL, lastOutcome, settledAt: NOW }
      });
    expect(ended('do_not_contact')).toMatchObject({
      sourceAppointmentId: 'appt_src',
      lastOutcome: 'do_not_contact',
      settledAt: NOW
    });
    // Reached about the cancelled visit: the return visit is still to book.
    expect(ended('reached')).not.toHaveProperty('settledAt');
  });
  it('leaves a follow-up that is already finished alone', () => {
    expect(
      carryCallToFollowUp({
        target: ROUND,
        existing: { revision: 1, settledAt: NOW },
        call: CALL
      })
    ).toBeUndefined();
  });
});

describe('followUpContactOf', () => {
  it('ignores a record from another round', () => {
    const record = {
      revision: 3,
      sourceAppointmentId: 'appt_old',
      sourceFollowUpId: 'fu_old'
    };
    expect(
      followUpContactOf(record, {
        sourceAppointmentId: 'appt_old',
        sourceFollowUpId: 'fu_old'
      })
    ).toBe(record);
    expect(
      followUpContactOf(record, {
        sourceAppointmentId: 'appt_new',
        sourceFollowUpId: 'fu_old'
      })
    ).toBeUndefined();
    expect(
      followUpContactOf(record, {
        sourceAppointmentId: 'appt_old',
        sourceFollowUpId: 'fu_new'
      })
    ).toBeUndefined();
    expect(followUpContactOf(record, {})).toBeUndefined();
    const round = {
      sourceAppointmentId: 'appt_old',
      sourceFollowUpId: 'fu_old'
    };
    const bound = { ...record, openedAt: NOW };
    expect(followUpContactOf(bound, { ...round, openedAt: NOW })).toBe(bound);
    expect(
      followUpContactOf(bound, {
        ...round,
        openedAt: '2026-12-21T04:00:00.000Z'
      })
    ).toBeUndefined();
    expect(
      followUpContactOf(undefined, { sourceAppointmentId: 'appt_old' })
    ).toBeUndefined();
  });
});

describe('planContactOwner', () => {
  it('changes or clears the owner and checks the revision', () => {
    const base = { target: APPOINTMENT, existing: OPEN, now: NOW };
    const moved = planContactOwner({
      ...base,
      expectedRevision: 2,
      ownerConsultantId: 'consultant_002'
    });
    expect(moved.ok && moved.record).toMatchObject({
      revision: 3,
      ownerConsultantId: 'consultant_002'
    });
    const cleared = planContactOwner({
      ...base,
      expectedRevision: 2,
      ownerConsultantId: null
    });
    expect(cleared.ok && cleared.record).not.toHaveProperty(
      'ownerConsultantId'
    );
    expect(
      planContactOwner({
        ...base,
        expectedRevision: 1,
        ownerConsultantId: null
      })
    ).toEqual({
      ok: false,
      reason: 'revision_conflict'
    });
    expect(
      planContactOwner({
        ...base,
        existing: undefined,
        expectedRevision: 0,
        ownerConsultantId: 'consultant_002'
      })
    ).toEqual({ ok: false, reason: 'closed' });
  });

  it('lets a follow-up with no record take an owner', () => {
    const result = planContactOwner({
      target: ROUND,
      existing: undefined,
      expectedRevision: 0,
      ownerConsultantId: 'consultant_002',
      now: NOW
    });
    expect(result).toMatchObject({ ok: true, open: true });
  });
});

describe('listing rules', () => {
  it('follows the transferred owner, else the appointment consultant', () => {
    expect(contactOwnerOf(OPEN, 'consultant_009')).toBe('consultant_001');
    expect(contactOwnerOf({ revision: 1 }, 'consultant_009')).toBe(
      'consultant_009'
    );
    expect(contactOwnerOf(undefined, undefined)).toBeUndefined();
  });

  it('lists a reason only while the status still fits it', () => {
    expect(contactReasonFitsStatus('rescheduled', 'confirmed')).toBe(true);
    expect(contactReasonFitsStatus('rescheduled', 'no_show')).toBe(true);
    expect(contactReasonFitsStatus('rescheduled', 'cancelled')).toBe(false);
    expect(contactReasonFitsStatus('rescheduled', 'completed')).toBe(false);
    expect(contactReasonFitsStatus('cancelled', 'cancelled')).toBe(true);
    expect(contactReasonFitsStatus('cancelled', 'confirmed')).toBe(false);
    expect(contactReasonFitsStatus(undefined, 'confirmed')).toBe(false);
  });

  it('calls an unfinished appointment overdue with no age limit', () => {
    expect(
      isOverdueAppointment(
        { status: 'confirmed', startsAt: '2026-12-20T03:59:00.000Z' },
        NOW
      )
    ).toBe(true);
    expect(
      isOverdueAppointment(
        { status: 'confirmed', startsAt: '2026-01-02T02:00:00.000Z' },
        NOW
      )
    ).toBe(true);
    expect(
      isOverdueAppointment(
        {
          status: 'cancellation_requested',
          startsAt: '2026-12-01T02:00:00.000Z'
        },
        NOW
      )
    ).toBe(true);
    expect(
      isOverdueAppointment(
        { status: 'confirmed', startsAt: '2026-12-20T04:00:00.000Z' },
        NOW
      )
    ).toBe(false);
    expect(
      isOverdueAppointment(
        { status: 'completed', startsAt: '2026-01-02T02:00:00.000Z' },
        NOW
      )
    ).toBe(false);
  });

  it('judges arrived by the Taipei day', () => {
    // 16:00Z is 00:00 the next day in Taipei.
    expect(
      isOverdueAppointment(
        { status: 'arrived', startsAt: '2026-12-19T15:59:00.000Z' },
        NOW
      )
    ).toBe(true);
    expect(
      isOverdueAppointment(
        { status: 'arrived', startsAt: '2026-12-19T16:00:00.000Z' },
        NOW
      )
    ).toBe(false);
    expect(
      isOverdueAppointment(
        { status: 'arrived', startsAt: '2026-12-19T03:00:00.000Z' },
        NOW
      )
    ).toBe(true);
    expect(
      isOverdueAppointment(
        { status: 'arrived', startsAt: '2026-12-20T00:00:00.000Z' },
        '2026-12-20T15:59:00.000Z'
      )
    ).toBe(false);
    expect(
      isOverdueAppointment(
        { status: 'arrived', startsAt: '2026-12-20T00:00:00.000Z' },
        '2026-12-20T16:00:00.000Z'
      )
    ).toBe(true);
  });
});

describe('missedContactOf', () => {
  const START = '2026-12-20T04:00:00.000Z';
  const END = '2026-12-20T05:00:00.000Z';
  const judge = (
    record: Partial<ContactRecord> | undefined,
    more: Partial<Parameters<typeof missedContactOf>[0]> = {}
  ) =>
    missedContactOf({
      record: record && {
        revision: 1,
        reason: 'rescheduled',
        openUntil: END,
        ...record
      },
      status: 'confirmed',
      startsAt: START,
      now: END,
      ...more
    });

  it('says so once the contact has run out, whatever the visit became', () => {
    for (const status of [
      'confirmed',
      'cancellation_requested',
      'cancelled',
      'no_show'
    ] as const)
      expect(judge({}, { status }), status).toEqual({});
    expect(judge({ lastOutcome: 'no_answer', lastOutcomeAt: START })).toEqual({
      lastOutcome: 'no_answer',
      lastOutcomeAt: START
    });
    expect(judge({ lastOutcome: 'call_later' })).toEqual({
      lastOutcome: 'call_later'
    });
    expect(judge({}, { startsAt: END })).toEqual({});
  });

  it('says nothing otherwise', () => {
    expect(judge(undefined)).toBeUndefined();
    // Still open, by one second.
    expect(judge({}, { now: '2026-12-20T04:59:59.000Z' })).toBeUndefined();
    // Reached, or the patient already knew: no end time is left.
    expect(judge({ openUntil: undefined as never })).toBeUndefined();
    for (const lastOutcome of ['reached', 'do_not_contact'] as const)
      expect(judge({ lastOutcome })).toBeUndefined();
    for (const status of ['arrived', 'completed'] as const)
      expect(judge({}, { status }), status).toBeUndefined();
    // Moved again after it ended: the record is about the earlier time.
    expect(
      judge(
        {},
        {
          startsAt: '2026-12-25T04:00:00.000Z',
          now: '2026-12-26T04:00:00.000Z'
        }
      )
    ).toBeUndefined();
  });
});
