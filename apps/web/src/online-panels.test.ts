import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  appointmentPage,
  datedLabel,
  renderAppointments,
  renderCaseAssignments,
  renderToday,
  renderTodaySummary,
  searchLimit
} from '../public/modules/admin-view.js';
import {
  overdueAppointments,
  patientRescheduledAppointments
} from '../public/modules/case-management.js';
import { PERMISSIONS } from '../public/modules/constants.js';
import {
  applyOnlineStateLimits,
  notRequiredPrompt,
  scheduledFollowUp
} from '../public/modules/online-panels.js';
import { initialState } from '../public/modules/state-schema.js';

type Row = Record<string, unknown>;

function appt(id: string, startsAt: string, extra: Row = {}): Row {
  return {
    id,
    slotId: id,
    startsAt,
    patientId: 'p1',
    bookingKind: 'initial',
    status: 'completed',
    ...extra
  };
}

function build(appointments: Row[]) {
  return {
    appointments,
    followUps: [{ appointmentId: 'src', status: 'required' }],
    workspace: initialState().workspace,
    session: {
      permissions: [PERMISSIONS.DELETE_APPOINTMENT],
      delegatable: [PERMISSIONS.DELETE_APPOINTMENT, 'other']
    }
  };
}

const SRC = appt('src', '2030-01-01T02:00:00.000Z');
const FU = (status: string, startsAt = '2030-01-08T02:00:00.000Z') =>
  appt('fu', startsAt, { bookingKind: 'follow_up', status });

describe('authoritative online follow-up lineage', () => {
  const render = (current?: boolean, scheduledAppointmentId?: string) =>
    renderAppointments(
      applyOnlineStateLimits({
        ...initialState(),
        ...build([SRC, FU('confirmed')]),
        followUps: [
          {
            appointmentId: 'src',
            status: 'required',
            current,
            scheduledAppointmentId
          }
        ],
        session: {
          permissions: [PERMISSIONS.MANAGE_FOLLOW_UP],
          delegatable: []
        }
      }),
      { status: 'all', kind: 'all', query: '' }
    );

  it('never infers a live entitlement from historical or missing lineage', () => {
    for (const current of [undefined, false]) {
      const html = render(current);
      expect(html).not.toContain('data-follow-up-pending');
      expect(html).toContain('data-appointment-card="src"');
    }
  });

  it('shows pending only for a current unscheduled entitlement', () => {
    expect(render(true)).toContain('data-follow-up-pending="src"');
    const scheduled = render(true, 'fu');
    expect(scheduled).not.toContain('data-follow-up-pending');
    expect(scheduled).toContain('data-appointment-card="src"');
  });
});

describe('online state limits', () => {
  it('drops local announcement, maintenance and the delete delegation', () => {
    const input = build([SRC]);
    input.workspace.announcement = {
      ...input.workspace.announcement,
      body: '本機自訂'
    };
    input.workspace.maintenance = {
      ...input.workspace.maintenance,
      enabled: true
    };
    const state = applyOnlineStateLimits({
      ...input,
      maintenanceActive: true
    }) as typeof input & { maintenanceActive: boolean; online: boolean };
    expect(state.maintenanceActive).toBe(false);
    expect(state.workspace.maintenance.enabled).toBe(false);
    expect(state.workspace.announcement.body).not.toBe('本機自訂');
    // F-1201-12: the local-mode default says data stays on this device.
    // 看不見的換行點（\u200b）不算字。
    expect(state.workspace.announcement.body.replaceAll('\u200b', '')).toBe(
      '目前為測試版本，輸入的資料會送到診所的測試伺服器。'
    );
    expect(state.session.delegatable).toEqual(['other']);
    expect(state.session.permissions).toContain(PERMISSIONS.DELETE_APPOINTMENT);
    expect(state.online).toBe(true);
  });
});

describe('not-required prompt', () => {
  it('warns only for the authoritative scheduled appointment', () => {
    const input = build([SRC, FU('confirmed')]);
    expect(notRequiredPrompt(input, 'src')).not.toContain('回診預約');
    Object.assign(input.followUps[0], {
      current: true,
      scheduledAppointmentId: 'fu'
    });
    const text = notRequiredPrompt(input, 'src');
    expect(text).toContain(
      '這位患者還有一筆回診預約：1月8日（二）10:00，請另外取消。'
    );
    expect(scheduledFollowUp(input, 'src')?.id).toBe('fu');
    input.appointments.pop();
    expect(notRequiredPrompt(input, 'src')).toContain(
      '這位患者還有一筆回診預約，請另外取消。'
    );
  });
});

/** 只留字：引號裡的名稱外面有一層不拆行的標記。 */
const words = (html: string) => html.replace(/<[^>]*>/g, '');

describe('今天頁與找預約說清楚查得到哪些', () => {
  afterEach(() => vi.useRealTimers());
  // 2030-10-16 是週三；預設營業時間週三到週六。
  const NOW = Date.parse('2030-10-16T04:00:00.000Z');
  const online = (appointments: Row[] = []) => ({
    ...initialState(),
    ...build(appointments),
    patients: [{ id: 'p1', name: '王美玲', phone: '0912-345678' }],
    slots: [],
    followUps: [],
    caseAssignments: [],
    session: {
      permissions: [PERMISSIONS.ASSIGN_CASE],
      delegatable: []
    },
    online: true
  });
  const freeze = () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  };

  it('空的日子：沒開才說沒有門診，過去的不說休診，一週前的說只列還沒處理完的', () => {
    freeze();
    const day = (date: string) =>
      renderToday(online(), { day: date, now: NOW });
    // 上週五開診、沒有預約。
    expect(day('2030-10-11')).toContain('這天沒有預約');
    expect(day('2030-10-11').replace(/<[^>]+>/g, '')).not.toContain('營業時間');
    // 十天前。
    expect(day('2030-10-06')).toContain('一週前的預約只列還沒處理完的');
    expect(day('2030-10-06').replace(/<[^>]+>/g, '')).toContain(
      '這一天沒有還沒處理完的'
    );
    for (const [overdue, said] of [
      ['more', '過了時間還沒處理的太多，沒有列完。'],
      ['unread', '這次沒有讀到，請按「重新整理資料」。']
    ] as const) {
      const cut = { appointmentsBacklog: { overdue } };
      const page = renderToday(
        { ...online(), ...cut },
        { day: '2030-10-06', now: NOW }
      );
      expect(words(page)).toContain(said);
      expect(page.replace(/<[^>]+>/g, '')).not.toContain('沒有還沒處理完的');
      // 列得出幾筆的那天也要說。
      expect(
        words(
          renderTodaySummary(
            { ...online([appt('old', '2030-10-06T04:00:00.000Z')]), ...cut },
            '2030-10-06',
            NOW
          )
        )
      ).toContain(said);
    }
    // 有列出來的那天也不能寫成全天的人數。
    expect(
      renderTodaySummary(
        online([appt('old', '2030-10-06T04:00:00.000Z')]),
        '2030-10-06',
        NOW
      )
    ).toContain('1</span> 筆（一週前的只列還沒處理完的）');
    expect(day('2030-10-06').replace(/<[^>]+>/g, '')).not.toContain('門診');
    expect(renderTodaySummary(online(), '2030-10-06', NOW)).toBe('');
    expect(
      renderTodaySummary(online(), '2030-10-11', NOW).replace(/<[^>]+>/g, '')
    ).toContain('0\u00a0位');
    // 三個月後的週三有開，週一沒開。
    expect(day('2031-01-15')).toContain('這天沒有預約');
    expect(day('2031-01-13')).toContain('這天沒有門診');
  });

  it('線上找不到時說清楚一週前的只列還沒處理完的；本機沒有這個限制', () => {
    freeze();
    const filters = { status: 'all', kind: 'all', query: '李' };
    expect(
      renderAppointments(online(), filters).replace(/<[^>]+>/g, '')
    ).toContain('一週前的只列還沒處理完的。');
    const limit = (
      appointmentsBacklog: Record<string, string>,
      status = 'all'
    ) =>
      searchLimit({ ...online(), appointmentsBacklog }, { ...filters, status });
    expect(limit({ overdue: 'more' })).toContain('太多，沒有列完');
    // 翻太多筆才停的不是「太多沒處理」；只看過時的那張清單時與它無關。
    expect(limit({ undecided: 'more' })).toContain(
      '太久以前看完還沒登錄的只找了一部分。'
    );
    expect(limit({ undecided: 'more' }, 'overdue')).toMatch(/還沒處理完的。$/);
    expect(limit({ undecided: 'more', overdue: 'unread' })).toContain(
      '這次沒有讀到，請按「重新整理資料」'
    );
    expect(
      renderAppointments({ ...online(), online: false }, filters)
    ).not.toContain('一週前');
    // 只列今天的，不用提一週前。
    expect(
      renderAppointments(online(), { ...filters, status: 'today' })
    ).not.toContain('一週前');
  });

  it('電話用連字號、空格或全形數字都找得到', () => {
    freeze();
    const state = online([appt('a', '2030-10-18T02:00:00.000Z')]);
    const count = (query: string) =>
      appointmentPage(state, { status: 'all', kind: 'all', query }).totalCount;
    for (const query of [
      '0912345678',
      '0912 345 678',
      '（0912）345-678',
      '０９１２３４５６７８',
      '王美玲'
    ])
      expect(count(query), query).toBe(1);
    for (const query of ['09-9', '0912345679', '--', '美0912'])
      expect(count(query), query).toBe(0);
  });

  it('姓名裡有全形括號或全形英文，用全形或半形都找得到', () => {
    freeze();
    const state = online([appt('a', '2030-10-18T02:00:00.000Z')]);
    const count = (name: string, query: string) => {
      state.patients[0].name = name;
      return appointmentPage(state, { status: 'all', kind: 'all', query })
        .totalCount;
    };
    for (const query of ['林小明（甲）', '林小明(甲)', '（甲'])
      expect(count('林小明（甲）', query), query).toBe(1);
    for (const query of ['ＡＭＹ', 'ａｍｙ', 'Amy'])
      expect(count('陳ＡＭＹ', query), query).toBe(1);
  });

  it('客人自己改期：提醒和清單同一個條件，過了 30 分鐘的改列在未到', () => {
    freeze();
    const now = Date.now();
    const at = (minutes: number) =>
      new Date(now + minutes * 60_000).toISOString();
    const patientRescheduledAt = at(-60);
    const state = online([
      appt('late', at(-31), { status: 'confirmed', patientRescheduledAt }),
      appt('justPast', at(-29), { status: 'confirmed', patientRescheduledAt }),
      appt('soon', at(30), { status: 'confirmed', patientRescheduledAt })
    ]);
    const ids = (status: string) =>
      appointmentPage(state, { status, kind: 'all', query: '' }).allIds;
    expect(ids('moved')).toEqual(['justPast', 'soon']);
    expect(ids('moved')).toEqual(patientRescheduledAppointments(state));
    expect(ids('overdue')).toEqual(['late']);
    expect(ids('overdue')).toEqual(overdueAppointments(state));
    // 改列到「未到」的那一筆，列上仍看得出是客人自己改的。
    expect(
      renderAppointments(state, { status: 'overdue', kind: 'all', query: '' })
    ).toContain('客人自己改期');
  });

  it('篩選分得出客人自己改期、自己取消與已到診', () => {
    freeze();
    const at = '2030-10-18T02:00:00.000Z';
    const today = '2030-10-16T01:00:00.000Z';
    const state = online([
      appt('plain', at, { status: 'confirmed' }),
      appt('moved', at, { status: 'confirmed', patientRescheduledAt: today }),
      appt('clinic', at, { status: 'cancelled' }),
      appt('self', at, { status: 'cancelled', patientCancelledAt: today }),
      appt('here', today, { status: 'arrived' })
    ]);
    const ids = (status: string) =>
      appointmentPage(state, { status, kind: 'all', query: '' }).allIds;
    expect(ids('moved')).toEqual(['moved']);
    expect(ids('self')).toEqual(['self']);
    expect(ids('arrived')).toEqual(['here']);
    expect(ids('cancelled')).toEqual(['clinic', 'self']);
    expect(ids('confirmed')).toEqual(['plain', 'moved']);
  });

  it('不是今年的日期寫出年份：找預約、個管、不用回診的提醒', () => {
    freeze();
    const next = '2031-01-08T02:00:00.000Z';
    const state = online([
      appt('src', '2030-10-15T02:00:00.000Z'),
      appt('fu', next, { bookingKind: 'follow_up', status: 'confirmed' })
    ]);
    const filters = { status: 'all', kind: 'all', query: '' };
    const html = renderAppointments(state, filters);
    expect(words(html)).toContain('2031年1月8日（三）10:00');
    expect(words(html)).toContain('10月15日（二）10:00');
    expect(words(html)).not.toContain('2030年');
    expect(
      notRequiredPrompt(
        {
          ...state,
          followUps: [
            {
              appointmentId: 'src',
              status: 'required',
              current: true,
              scheduledAppointmentId: 'fu'
            }
          ]
        },
        'src',
        datedLabel
      )
    ).toContain('2031年1月8日（三）10:00');
    expect(
      renderCaseAssignments(online([appt('old', '2029-12-28T02:00:00.000Z')]))
    ).toContain('2029年12月28日（五）');
  });
});
