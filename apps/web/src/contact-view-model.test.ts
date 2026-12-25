import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  callCount,
  contactReason,
  contactReasonParts,
  dayText,
  itemNames,
  followUpBadge,
  followUpQueues,
  followUpTarget,
  isCallToday,
  lastResultText,
  splitContacts
} from '../public/modules/contact-view-model.js';
import { followUpCount } from '../public/modules/admin-view.js';
import { initialState } from '../public/modules/state-schema.js';

// 台北 12/18 14:00 = UTC 06:00；12/19 11:00 = UTC 03:00。
const OLD = '2026-12-18T06:00:00.000Z';
const NEW = '2026-12-19T03:00:00.000Z';
const row = (extra: Record<string, unknown> = {}) => ({
  target: { kind: 'appointment', id: 'appointment_alpha' },
  reason: 'rescheduled',
  revision: 0,
  ...extra
});

// 不是今年的日期會寫出年份：固定今天，測試跨年也不會壞。
beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse(OLD), toFake: ['Date'] });
});
afterEach(() => vi.useRealTimers());

describe('contactReason', () => {
  it('不是今年的日期寫出年份', () => {
    expect(dayText('2026-12-22')).toBe('12月22日（二）');
    expect(dayText('2027-06-22')).toBe('2027年6月22日（二）');
    expect(
      contactReason(
        row({
          reason: 'follow_up_unbooked',
          dueAt: '2027-06-22T03:00:00.000Z'
        })
      )
    ).toBe('需要回診，還沒約：醫師希望 2027年6月22日（二）');
  });
  it('writes the old and the new time into the sentence', () => {
    expect(contactReason(row({ previousStartsAt: OLD, startsAt: NEW }))).toBe(
      '診所改期：12月18日（五）14:00 改到 12月19日（六）11:00'
    );
  });
  it('names the cancelled time, the unbooked follow-up and the overdue one', () => {
    expect(
      contactReason(row({ reason: 'cancelled', previousStartsAt: OLD }))
    ).toBe('診所取消：12月18日（五）14:00');
    expect(contactReason(row({ reason: 'follow_up_unbooked' }))).toBe(
      '需要回診，還沒約'
    );
    expect(contactReason(row({ reason: 'overdue' }))).toBe('過了時間還沒處理');
  });
  it('says which appointment is overdue and which day the doctor wanted', () => {
    const late = (after: number, status = 'confirmed') =>
      contactReason(
        row({ reason: 'overdue', startsAt: OLD, status }),
        Date.parse(OLD) + after
      );
    expect(late(1_801_000)).toBe('未到：12月18日（五）14:00');
    // 伺服器從開始時間就列進來，也列到了但沒按完成的：這兩種都不能說成未到。
    expect(late(1_799_000)).toBe('過了時間還沒處理：12月18日（五）14:00');
    expect(late(86_400_000, 'arrived')).toBe(
      '過了時間還沒處理：12月18日（五）14:00'
    );
    expect(
      contactReason(
        row({
          reason: 'follow_up_unbooked',
          dueAt: NEW,
          serviceIds: ['service_snoring']
        })
      )
    ).toBe('需要回診，還沒約：醫師希望 12月19日（六），止鼾');
    expect(
      contactReason(
        row({ reason: 'follow_up_unbooked', serviceIds: ['service_snoring'] })
      )
    ).toBe('需要回診，還沒約：止鼾');
  });
  it('bolds only the days and times, and never shows an unknown item code', () => {
    const parts = contactReasonParts(
      row({ previousStartsAt: OLD, startsAt: NEW })
    );
    expect(
      parts
        .filter((part: { strong?: boolean }) => part.strong)
        .map((part: { text: string }) => part.text)
    ).toEqual(['12月18日（五）14:00', '12月19日（六）11:00']);
    expect(itemNames(['service_snoring', 'service_unknown_code'])).toBe('止鼾');
    expect(itemNames(undefined)).toBe('');
  });
});

describe('lastResultText', () => {
  it('says nothing was recorded yet, or what and when', () => {
    expect(lastResultText(row())).toBe('還沒打過');
    expect(
      lastResultText(
        row({
          lastOutcome: 'no_answer',
          lastOutcomeAt: '2026-12-17T02:00:00.000Z'
        })
      )
    ).toBe('沒接（12月17日）');
  });
});

describe('splitContacts', () => {
  const today = '2026-12-18';
  const rows = [
    row({ target: { kind: 'appointment', id: 'first' } }),
    row({ target: { kind: 'appointment', id: 'second' }, nextCallOn: today }),
    row({
      target: { kind: 'appointment', id: 'third' },
      nextCallOn: '2026-12-20'
    }),
    row({
      target: { kind: 'appointment', id: 'fourth' },
      nextCallOn: '2026-12-01'
    })
  ];
  it('puts the ones whose day came first, keeps the server order otherwise, and sets the future ones aside', () => {
    const { now, later } = splitContacts(rows, today);
    expect(now.map((item) => item.target.id)).toEqual([
      'second',
      'fourth',
      'first'
    ]);
    expect(later.map((item) => item.target.id)).toEqual(['third']);
    expect(isCallToday(rows[1], today)).toBe(true);
    expect(isCallToday(rows[2], today)).toBe(false);
    expect(isCallToday(rows[0], today)).toBe(false);
  });
});

describe('the menu badge', () => {
  const state: any = initialState();
  state.online = true;
  state.appointments = [
    { id: 'visit_a', status: 'completed' },
    { id: 'visit_b', status: 'completed' },
    { id: 'visit_c', status: 'completed' },
    { id: 'visit_d', status: 'completed' }
  ];
  state.followUps = [
    { appointmentId: 'visit_b', status: 'required', current: true },
    {
      appointmentId: 'visit_c',
      status: 'required',
      current: true,
      scheduledAppointmentId: 'next_c'
    },
    { appointmentId: 'visit_d', status: 'not_required', current: true }
  ];
  it('the two lists on the page add up to followUpCount, the only count', () => {
    const { unregistered, unbooked } = followUpQueues(state);
    expect(unregistered.map((item: any) => item.id)).toEqual(['visit_a']);
    expect(unbooked.map((item: any) => item.appointment.id)).toEqual([
      'visit_b'
    ]);
    expect(unregistered.length + unbooked.length).toBe(followUpCount(state));
  });
  it('adds the calls to make, and leaves out the unbooked, overdue and postponed ones', () => {
    const today = '2026-12-18';
    const rows = [
      row(),
      row({ reason: 'cancelled', nextCallOn: today }),
      row({ reason: 'cancelled', nextCallOn: '2026-12-25' }),
      row({ reason: 'follow_up_unbooked' }),
      row({ reason: 'overdue' })
    ];
    expect(callCount(rows, today)).toBe(2);
    expect(followUpBadge(state, rows, today)).toBe(2 + 2);
    // no list (offline, or not allowed): only the two lists
    expect(followUpBadge(state, undefined, today)).toBe(2);
  });
});

describe('followUpTarget (P07)', () => {
  const schedule = initialState().schedule; // 週三到週六有門診
  const today = '2026-12-14'; // 星期一
  it('sends nothing when left empty', () => {
    expect(followUpTarget({ schedule, wait: '', today })).toEqual({});
  });
  it('turns “about a week” into the first open day after it, on a bookable follow-up time', () => {
    const target: any = followUpTarget({ schedule, wait: '7', today });
    expect(target.dueDate).toBe('2026-12-23'); // 12/21 是星期一，休診
    expect(target.dueTime).toMatch(/:(15|45)$/);
  });
  it('checks a chosen date: needed, not in the past, open that day', () => {
    expect(
      followUpTarget({ schedule, wait: 'custom', customDate: '', today })
    ).toEqual({
      error: '請選一個日期。'
    });
    expect(
      followUpTarget({
        schedule,
        wait: 'custom',
        customDate: '2026-12-01',
        today
      })
    ).toEqual({ error: '請選今天以後的日期。' });
    expect(
      followUpTarget({
        schedule,
        wait: 'custom',
        customDate: '2026-12-21',
        today
      })
    ).toEqual({ error: '那天沒有門診，請改選別天。' });
    expect(
      (
        followUpTarget({
          schedule,
          wait: 'custom',
          customDate: '2026-12-23',
          today
        }) as any
      ).dueDate
    ).toBe('2026-12-23');
  });
});
