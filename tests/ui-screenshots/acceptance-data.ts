// 驗收用截圖的合成資料：姓名是虛構的，電話一律 09000001xx；/v1 全部由 route 攔截。
/* eslint-disable */
// @ts-nocheck
import { initialState } from '../../apps/web/public/modules/state-schema.js';
import {
  listPublishedGrid,
  slotListingWindow
} from '../../apps/web/public/vendor/domain/index.js';
import type { Page } from '@playwright/test';
export const NOW = '2027-01-06T14:05:00+08:00';
export const iso = (day: string, time: string) =>
  new Date(`${day}T${time}:00+08:00`).toISOString();
export const plus = (i: string, m: number) =>
  new Date(Date.parse(i) + m * 60000).toISOString();
const pad = (n: number) => String(n).padStart(2, '0');
// 和伺服器同一份規則（schedule.application-service.ts 的 listSlots）：固定不開放的時間不列，
// 有人約的列出來但不能約。role 是 undefined 就是客人。
export function slots(taken: string[], month?: string, role?: string) {
  const at = new Date(NOW).toISOString();
  const { schedule } = initialState();
  const window = slotListingWindow(at, { month, actorRole: role });
  const occupied = taken.map((id) => ({ id, reservationId: 'reserved' }));
  return {
    slots: listPublishedGrid(
      schedule,
      occupied,
      at,
      window,
      undefined,
      role
    ).map((slot) => ({
      slotId: slot.id,
      kind: slot.kind,
      startsAt: slot.startsAt,
      endsAt: plus(slot.startsAt, 30),
      available: slot.reservationId === undefined
    })),
    months: window.months,
    lastMonth: window.lastMonth
  };
}
const P = [
  '王美玲',
  '張家豪',
  '李佩珊',
  '劉建國',
  '林志明',
  '陳小安',
  '黃俊傑',
  '吳淑芬',
  '周怡君',
  '許文彬',
  '蔡雅婷',
  '鄭宇翔',
  '謝淑惠',
  '洪志偉',
  '郭佳蓉',
  '曾國華',
  '廖麗珠',
  '賴冠宇',
  '徐靜怡',
  '葉承恩',
  '簡佩君',
  '范文雄',
  '江雅惠',
  '馬志遠',
  '彭秀蘭',
  '梁家瑋',
  '宋佳玲',
  '潘建宏',
  '石美惠',
  '邱俊凱',
  '高慧敏',
  '董國棟',
  '魏淑貞',
  '余宗翰',
  '杜怡萱',
  '溫明哲',
  '姚麗華',
  '方冠廷',
  '丁曉雯',
  '孟慶豐',
  '沈美雲',
  '石家銘',
  '龔淑娟',
  '白冠霖'
];
const T = '2027-01-06';
export const person = (i: number) => ({
  name: P[i % P.length],
  phone: `09000001${pad(i % 100)}`,
  birthMonthDay: `${pad((i % 12) + 1)}-${pad((i % 27) + 1)}`
});
export function bookings() {
  const today: [number, string, string, string, any?][] = [
    [
      0,
      '12:15',
      'completed',
      'follow_up',
      { followUp: { decision: 'not_required', dueAt: null } }
    ],
    [
      1,
      '12:30',
      'completed',
      'initial',
      {
        followUp: {
          decision: 'required',
          dueAt: iso('2027-01-20', '14:15'),
          current: true
        }
      }
    ],
    [2, '12:00', 'no_show', 'initial'],
    [3, '13:30', 'confirmed', 'initial'],
    [
      4,
      '14:00',
      'arrived',
      'initial',
      { noteTags: [], noteText: '太太陪同，怕太冷' }
    ],
    [
      5,
      '14:30',
      'confirmed',
      'initial',
      { patientNote: '睡覺打呼很久了，想先了解有哪些方式' }
    ],
    [6, '15:45', 'confirmed', 'follow_up'],
    [7, '16:00', 'cancelled', 'initial'],
    [8, '16:30', 'confirmed', 'initial'],
    [9, '17:45', 'confirmed', 'follow_up'],
    [10, '18:30', 'confirmed', 'initial'],
    [11, '19:00', 'confirmed', 'initial']
  ];
  const rows: any[] = today.map(([i, t, status, kind, x]) =>
    row(i, T, t, status, kind, x)
  );
  const wk: [string, string[]][] = [
    ['2027-01-07', ['12:00', '12:30', '14:15', '15:30', '18:00']],
    ['2027-01-08', ['13:30', '14:00', '14:15', '16:00', '17:45', '19:00']],
    [
      '2027-01-09',
      ['10:00', '10:30', '11:15', '13:30', '14:00', '15:30', '16:15', '17:30']
    ],
    ['2027-01-13', ['12:30', '15:30']],
    ['2027-01-14', ['14:45']]
  ];
  let i = 12;
  for (const [d, ts] of wk)
    for (const t of ts) {
      rows.push(
        row(i, d, t, 'confirmed', /[14]5$/.test(t) ? 'follow_up' : 'initial')
      );
      i++;
    }
  return rows;
}
function row(
  i: number,
  day: string,
  t: string,
  status: string,
  kind: string,
  x: any = {}
) {
  const s = iso(day, t);
  return {
    appointmentId: `appointment_${day.replaceAll('-', '')}_${i}`,
    status,
    startsAt: s,
    endsAt: plus(s, 30),
    bookingKind: kind,
    slotId: `slot_${day.replaceAll('-', '')}_${t.replace(':', '')}`,
    patientId: `patient_${i}`,
    serviceId: 'service_snoring',
    patient: person(i),
    consultant: i % 3 === 0 ? { consultantId: 'consultant_alpha' } : undefined,
    ...x
  };
}
const contact = (i: number, reason: string, x: any = {}) => ({
  target: { kind: 'appointment', id: `appointment_c${i}` },
  appointmentId: `appointment_c${i}`,
  reason,
  revision: 0,
  status: 'cancelled',
  startsAt: iso('2027-01-09', '11:00'),
  previousStartsAt: iso('2027-01-07', '14:00'),
  patient: person(i),
  openedAt: iso('2027-01-05', '10:00'),
  ...x
});
export const contacts = () => [
  // 改到的時間要和本週、找預約裡這位客人的預約同一筆。
  contact(15, 'rescheduled', {
    status: 'confirmed',
    startsAt: iso('2027-01-07', '15:30'),
    previousStartsAt: iso('2027-01-06', '15:30'),
    consultant: { consultantId: 'consultant_alpha' }
  }),
  contact(40, 'cancelled', {
    nextCallOn: '2027-01-06',
    lastOutcome: 'no_answer',
    lastOutcomeAt: iso('2027-01-05', '16:20')
  }),
  {
    ...contact(41, 'follow_up_unbooked'),
    target: { kind: 'follow_up', id: 'patient_41' }
  },
  contact(42, 'overdue', {
    status: 'confirmed',
    startsAt: iso('2027-01-02', '16:00')
  }),
  contact(43, 'cancelled', {
    previousStartsAt: iso('2027-01-08', '14:30'),
    nextCallOn: '2027-01-14',
    lastOutcome: 'call_later',
    lastOutcomeAt: iso('2027-01-05', '17:00')
  })
];
export type Opt = {
  noShow?: boolean;
  contactsDone?: boolean;
  /** 約好今天打的，改成昨天就該打。 */
  callPassed?: boolean;
  notFound?: boolean;
  /** 查到的是「可以約回診」，約好後還能自己改期。 */
  returning?: boolean;
  empty?: boolean;
  noSlots?: boolean;
  slotsHold?: boolean;
  fail?: string[];
  postFail?: any;
  done?: any;
};
export async function api(page: Page, o: Opt = {}) {
  let rows = o.empty
    ? []
    : bookings()
        .filter((x) => o.noShow || x.status !== 'no_show')
        .map((x) =>
          o.contactsDone && x.followUp
            ? { ...x, followUp: { decision: 'not_required', dueAt: null } }
            : x
        );
  const cts = o.empty || o.contactsDone ? [] : contacts();
  if (o.callPassed)
    for (const one of cts as any[])
      if (one.nextCallOn === '2027-01-06') one.nextCallOn = '2027-01-05';
  const past =
    o.empty || o.contactsDone
      ? []
      : ['2027-01-02', '2026-12-31', '2026-12-30'].flatMap((d, k) =>
          ['12:30', '13:30', '15:30'].map((t, j) => ({
            ...rows[0],
            appointmentId: `appointment_p${k}${j}`,
            patientId: `patient_p${k}${j}`,
            startsAt: iso(d, t),
            endsAt: plus(iso(d, t), 30),
            bookingKind: 'initial',
            followUp: j ? { decision: 'not_required', dueAt: null } : undefined,
            patient: person(k + j === 0 ? 5 : 32 + k * 3 + j - 1)
          }))
        );
  // 今天看完的王美玲還沒登錄回診：已結束那一行會寫出件數。
  if (past.length > 0) rows[0] = { ...rows[0], followUp: undefined };
  const mine = {
    appointmentId: 'appointment_synthetic_0114',
    status: 'confirmed',
    startsAt: iso('2027-01-14', '14:15'),
    endsAt: iso('2027-01-14', '14:45'),
    bookingKind: 'follow_up',
    slotId: 'slot_20270114_1415'
  };
  const gone = new Set<string>();
  const role = () =>
    new URL(page.url()).pathname === '/staff' ? 'front_desk' : undefined;
  // 取消的預約會把時段還回去；客人頁另外有自己那一筆回診。
  const taken = () => [
    ...rows.filter((x) => x.status !== 'cancelled').map((x) => x.slotId),
    ...(role() === undefined ? [mine.slotId] : []),
    ...gone
  ];
  await page.route(
    (u) => u.hostname !== '127.0.0.1',
    (r) => r.abort()
  );
  await page.route('**/v1/**', async (route) => {
    const u = new URL(route.request().url()),
      p = u.pathname,
      m = route.request().method();
    const j = (d: any, s = 200) => route.fulfill({ status: s, json: d });
    if (o.fail?.some((f) => p.startsWith(f)))
      return j({ error: { code: 'SERVICE_UNAVAILABLE' } }, 503);
    if (p === '/v1/slots') {
      if (o.slotsHold) return;
      const listed = slots(
        taken(),
        u.searchParams.get('month') ?? undefined,
        role()
      );
      return j(o.noSlots ? { ...listed, slots: [] } : listed);
    }
    if (p === '/v1/schedule' && m === 'GET')
      return j({
        publishedVersion: 3,
        publishedAt: iso('2026-12-24', '10:00'),
        schedule: initialState().schedule
      });
    if (p === '/v1/consultants')
      return j({
        consultants: [
          {
            consultantId: 'consultant_alpha',
            displayName: '方怡婷',
            active: true
          },
          {
            consultantId: 'consultant_beta',
            displayName: '沈佳穎',
            active: true
          }
        ]
      });
    if (p === '/v1/contacts') return j({ contacts: cts, truncated: false });
    if (p.startsWith('/v1/announcement'))
      return j({
        status: 'published',
        title: '春節休診',
        body: '2月5日到2月11日休診，2月12日恢復看診。',
        revision: 2,
        updatedAt: iso('2027-01-04', '11:00')
      });
    if (p === '/v1/bookings' && m === 'GET')
      return j({
        appointments: u.searchParams.get('range') === 'past' ? past : rows
      });
    if (p === '/v1/bookings' && m === 'POST') {
      if (o.postFail) {
        gone.add(route.request().postDataJSON().slotId);
        return j({ error: o.postFail.error }, o.postFail.status);
      }
      const b = route.request().postDataJSON();
      const s = slots(taken(), undefined, role()).slots.find(
        (x) => x.slotId === b.slotId
      );
      const made = {
        appointmentId: 'appointment_9b27d10c6e4f4a1fb8350c7d2f6e19c4',
        status: 'confirmed',
        startsAt: s.startsAt,
        endsAt: plus(s.startsAt, 30)
      };
      rows = [
        ...rows,
        {
          ...made,
          slotId: b.slotId,
          bookingKind: b.bookingKind ?? 'initial',
          serviceId: 'service_snoring',
          patientId: 'patient_new',
          patient: { name: b.intake?.name, phone: b.intake?.phone }
        }
      ];
      return j(made, 201);
    }
    if (p === '/v1/return-lookup' && o.notFound)
      return j({ error: { code: 'NOT_FOUND' } }, 404);
    if (p === '/v1/return-lookup' && o.returning)
      return j({
        outcome: 'schedule',
        sessionId: 'return_session_test_001',
        maskedName: '陳○安',
        expiresAt: new Date(Date.parse(NOW) + 9e5).toISOString()
      });
    if (p === '/v1/return-lookup')
      return j({
        outcome: 'existing',
        sessionId: 'return_session_test_001',
        appointmentId: mine.appointmentId,
        startsAt: mine.startsAt,
        maskedName: '陳○安',
        expiresAt: new Date(Date.parse(NOW) + 9e5).toISOString()
      });
    if (/^\/v1\/bookings\/appointment_synthetic_0114$/.test(p)) return j(mine);
    const step = /^\/v1\/bookings\/([^/]+)\/([a-z-]+)$/.exec(p);
    if (step) {
      const r = rows.find((x) => x.appointmentId === step[1]) ?? mine;
      const to: any = {
        arrive: 'arrived',
        complete: 'completed',
        'no-show': 'no_show',
        cancel: 'cancelled'
      };
      if (to[step[2]]) r.status = to[step[2]];
      if (step[2] === 'self-reschedule') {
        const { targetSlotId } = route.request().postDataJSON();
        const next = slots(taken(), undefined, role()).slots.find(
          (x) => x.slotId === targetSlotId
        );
        return j({
          appointmentId: r.appointmentId,
          status: 'confirmed',
          startsAt: next.startsAt,
          endsAt: plus(next.startsAt, 30)
        });
      }
      return j(r);
    }
    return j({ error: { code: 'NOT_FOUND' } }, 404);
  });
}
