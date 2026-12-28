import {
  CorrectArrivalRequestSchema,
  ResolveIdentityReviewRequestSchema
} from '@beauessence/contracts';
import {
  assertTransitionAllowed,
  isReschedulableStatus,
  mayAssignConsultant
} from '@beauessence/domain';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  nowLineIndex,
  renderToday,
  renderTodaySummary,
  todayEntries
} from '../public/modules/admin-view.js';
import {
  batchWhy,
  cardActions,
  IDENTITY_ACTIONS,
  renderCardBody,
  REVERT_REASONS
} from '../public/modules/appointment-card.js';
import { PERMISSIONS } from '../public/modules/constants.js';
import { consultantCell } from '../public/modules/consultant-ui.js';
import { mapInternalTestBookingRequest } from '../public/modules/internal-test-booking-transport.js';
import { initialState } from '../public/modules/state-schema.js';

// 固定的遠未來日期，測試不依賴今天。
const DAY = '2030-03-05';
const at = (hhmm: string) => `${DAY}T${hhmm}:00.000+08:00`;
const NOON = Date.parse(at('12:00'));

function row(id: string, hhmm: string, status = 'confirmed', extra = {}) {
  return {
    id,
    slotId: `slot_${id}`,
    startsAt: at(hhmm),
    patientId: 'p1',
    bookingKind: 'initial',
    status,
    itemIds: [],
    itemLabel: '合成療程',
    ...extra
  };
}
function build(
  appointments: any[],
  permissions: string[],
  role = 'front_desk'
) {
  return {
    ...initialState(),
    online: true,
    appointments,
    followUps: [],
    patients: [{ id: 'p1', name: '合成甲', phone: '0900000001' }],
    session: { permissions, account: { role } }
  };
}
const ids = (state: any, appointment: any, options = {}) =>
  cardActions(state, appointment, { today: DAY, ...options }).map(
    (action: any) => action.id
  );

// 卡片給的按鈕，伺服器都要收；伺服器收而卡片沒給的，也要一樣。按了一定被拒的按鈕，
// 重新整理再按還是一樣。
describe('卡片的按鈕和伺服器的規則一致', () => {
  const STATUSES = [
    'confirmed',
    'arrived',
    'cancellation_requested',
    'cancelled',
    'completed',
    'no_show'
  ] as const;
  const accepts = (work: () => void) => {
    try {
      work();
      return true;
    } catch {
      return false;
    }
  };
  const moves =
    (transition: Parameters<typeof assertTransitionAllowed>[0]) =>
    (status: (typeof STATUSES)[number]) =>
      accepts(() => assertTransitionAllowed(transition, status));
  /** 卡片上的動作 → 伺服器收不收。 */
  const SERVER = {
    arrive: moves('arrive'),
    complete: moves('complete'),
    complete_without_card: moves('complete'),
    no_show: moves('no_show'),
    cancel: moves('cancel'),
    card_reschedule: isReschedulableStatus,
    consultant: mayAssignConsultant
  };

  it.each(STATUSES)('%s', (status) => {
    const appointment = row('a1', '09:00', status);
    const state = {
      ...build([appointment], Object.values(PERMISSIONS), 'manager'),
      consultants: [
        {
          consultantId: 'consultant_a',
          displayName: '合成諮詢師',
          active: true
        }
      ]
    };
    const offered = cardActions(state, appointment as any, {
      find: true,
      today: DAY,
      now: NOON
    })
      .filter((action: any) => action.hidden !== true)
      .map((action: any) => action.id);
    if (consultantCell(state, appointment as any).includes('<select'))
      offered.push('consultant');
    const wrong = Object.entries(SERVER).flatMap(([action, takes]) => {
      const shown = offered.includes(action);
      return shown === takes(status)
        ? []
        : [`${action}：${shown ? '卡片有、伺服器不收' : '伺服器收、卡片沒有'}`];
    });
    // 已到診的「爽約」伺服器已經不收，卡片由工作臺那一包拿掉；拿掉之後這裡會紅，刪掉這個例外。
    expect(wrong).toEqual(
      status === 'arrived' ? ['no_show：卡片有、伺服器不收'] : []
    );
  });
});

// 找預約勾選後不能按的原因：條件由工具列算好傳進來，這裡只管怎麼說。
describe('batchWhy', () => {
  const of = (...statuses: string[]) =>
    statuses.map((status, index) => row(`b${index}`, '15:00', status));

  it('每一筆都能處理就不說話', () => {
    expect(batchWhy([], [], 3)).toEqual({ both: '', noShow: '' });
  });

  it('只勾一筆：直接說這一筆怎麼了', () => {
    const one = (status: string) => batchWhy(of(status), [], 1);
    expect(one('no_show').both).toBe('這筆已標記爽約，不能再取消或標記爽約。');
    expect(one('cancelled').both).toBe('這筆已取消，不能再取消或標記爽約。');
    expect(one('completed').both).toBe('這筆已完成，不能再取消或標記爽約。');
    // 已到診的單筆還能處理，只是不能在這裡一起做。
    expect(one('arrived').both).toBe('這筆已到診，要取消或標記爽約請打開它。');
    expect(batchWhy([], of('confirmed'), 1)).toEqual({
      both: '',
      noShow: '還沒開始的預約不能標記爽約。'
    });
  });

  it('多筆混在一起：說清楚是哪一種、幾筆擋住', () => {
    expect(
      batchWhy(of('no_show', 'completed', 'no_show'), of('confirmed'), 5)
    ).toEqual({
      both: '已標記爽約 2 筆、已完成 1 筆，不能一起取消或標記爽約。',
      noShow: '還沒開始 1 筆，不能標記爽約。'
    });
  });

  it('時間規則沒載到：說是載入問題，不說時間未到', () => {
    expect(batchWhy([], undefined, 2).noShow).toBe(
      '「標記爽約」目前無法載入，請重新整理後再試。'
    );
  });
});

const FRONT = [
  PERMISSIONS.CREATE_BOOKING,
  PERMISSIONS.CANCEL_BOOKING,
  PERMISSIONS.COMPLETE_VISIT
];
const MANAGER = [...FRONT, PERMISSIONS.DELETE_APPOINTMENT];

describe('角色 × 狀態：卡片裡看得到的動作', () => {
  it('櫃台：已約有改期與取消，沒有刪除與注意', () => {
    const a = row('a1', '10:00');
    const list = ids(build([a], FRONT), a);
    expect(list).toEqual(
      expect.arrayContaining(['card_reschedule', 'cancel', 'no_show'])
    );
    expect(list).not.toContain('delete');
    expect(list).not.toContain('flag_set');
  });

  it('櫃台被委派刪除時看得到刪除，排在最後', () => {
    const a = row('a1', '10:00');
    const state = build([a], FRONT);
    state.session.delegatable = [PERMISSIONS.DELETE_APPOINTMENT];
    expect(ids(state, a).slice(-3)).toEqual(['no_show', 'cancel', 'delete']);
    // 委派的只有刪除；注意標記與到診改回仍是主管與維護者的事。
    expect(ids(state, a)).not.toContain('flag_set');
  });

  it('主管：多了加上注意與刪除，危險動作排最後', () => {
    const a = row('a1', '10:00');
    const list = ids(build([a], MANAGER, 'manager'), a);
    expect(list).toContain('flag_set');
    expect(list.slice(-3)).toEqual(['no_show', 'cancel', 'delete']);
  });

  it('已有注意標記時給的是解除', () => {
    const a = row('a1', '10:00', 'confirmed', { patientFlagged: true });
    const list = ids(build([a], MANAGER, 'manager'), a);
    expect(list).toContain('flag_clear');
    expect(list).not.toContain('flag_set');
  });

  it('注意的原因、客人留言都當文字顯示，裡面的標記不會變成網頁', () => {
    const a = row('a1', '10:00', 'confirmed', {
      patientFlagged: true,
      patientFlagReason: '常改時間 <b>先打電話</b>',
      patientNote: '<img src=x onerror=alert(1)>'
    });
    const html = renderCardBody(build([a], FRONT), a);
    expect(html).toContain('常改時間 &lt;b&gt;先打電話&lt;/b&gt;');
    expect(html).not.toContain('<b>先打電話');
    expect(html).not.toContain('<img');
  });

  it('到診改回只給主管與維護者、只在當天已到診時', () => {
    const a = row('a1', '10:00', 'arrived');
    expect(ids(build([a], MANAGER, 'manager'), a)).toContain('revert_arrival');
    expect(ids(build([a], FRONT, 'front_desk'), a)).not.toContain(
      'revert_arrival'
    );
    const other = row('a2', '10:00', 'arrived');
    other.startsAt = '2030-03-06T10:00:00.000+08:00';
    expect(ids(build([other], MANAGER, 'manager'), other)).not.toContain(
      'revert_arrival'
    );
    // 本機示範沒有這個端點，不給按了會失敗的動作。
    const local = { ...build([a], MANAGER, 'manager'), online: false };
    expect(ids(local, a)).not.toContain('revert_arrival');
  });

  it('「待櫃台確認」的兩個出口：櫃台與主管在線上、有標的那筆才有', () => {
    const exits = Object.keys(IDENTITY_ACTIONS);
    const marked = { identityReviewRequired: true };
    for (const status of ['confirmed', 'arrived', 'completed', 'cancelled']) {
      const a = row('a1', '10:00', status, marked);
      for (const permissions of [FRONT, MANAGER])
        expect(ids(build([a], permissions), a)).toEqual(
          expect.arrayContaining(exits)
        );
    }
    const none = (state: any, appointment: any) =>
      expect(
        ids(state, appointment).filter((id: string) => exits.includes(id))
      ).toEqual([]);
    const a = row('a1', '10:00', 'confirmed', marked);
    none(build([a], []), a);
    none({ ...build([a], FRONT), online: false }, a);
    const plain = row('a2', '10:00');
    none(build([plain], FRONT), plain);
  });

  it('已完成沒有改期與取消；刪除仍在（有權限時）', () => {
    const a = row('a1', '10:00', 'completed');
    const list = ids(build([a], MANAGER, 'manager'), a);
    expect(list).not.toContain('cancel');
    expect(list).not.toContain('card_reschedule');
    expect(list).toContain('delete');
  });

  it('舊資料的「要求取消」當成已約：一樣能改期、取消', () => {
    const a = row('a1', '10:00', 'cancellation_requested');
    expect(ids(build([a], FRONT), a)).toEqual(
      expect.arrayContaining(['card_reschedule', 'cancel'])
    );
  });

  it('找預約的卡片補上列上沒有的主要動作', () => {
    const a = row('a1', '10:00', 'arrived');
    expect(ids(build([a], FRONT), a, { find: true })).toContain('complete');
    expect(ids(build([a], FRONT), a)).not.toContain('complete');
  });
});

describe('今天的清單：現在線', () => {
  // 「今天」要等於測試的那一天，現在線才會畫。
  beforeEach(() => {
    vi.useFakeTimers({ now: NOON, toFake: ['Date'] });
  });
  afterEach(() => vi.useRealTimers());

  const day = (entries: any[]) =>
    renderToday(build(entries, FRONT), {
      day: DAY,
      now: NOON
    });

  it('現在線插在已過與還沒到時間的列之間', () => {
    expect(nowLineIndex([1, 2, 3, 9, 10], 5)).toBe(3);
    expect(nowLineIndex([], 5)).toBe(0);
    expect(nowLineIndex([1, 2], 5)).toBe(2);
  });

  it('沒有預約的一天只有空狀態、沒有現在線', () => {
    expect(day([])).not.toContain('data-now-line');
  });

  it('全都過了時間：現在線排最後，且逾時的標成未到', () => {
    const html = day([row('a1', '09:00'), row('a2', '10:00')]);
    expect(html.indexOf('data-now-line')).toBeGreaterThan(
      html.lastIndexOf('data-appointment-card')
    );
    expect(html).toContain('未到');
  });

  // NO-SHOW-SPLIT-2026-12-23：未到只是顯示，客人晚到照常按「到診」，不必主管。
  it('滿 30 分鐘寫已約、再過一秒寫未到，兩種都還能按到診與爽約', () => {
    for (const [seconds, word] of [
      ['29:59', '已約'],
      ['30:00', '已約'],
      ['30:01', '未到']
    ] as const) {
      const now = Date.parse(at('10:00').replace('00:00', seconds));
      vi.setSystemTime(now);
      const a = row('a1', '10:00');
      const html = renderToday(build([a], FRONT), { day: DAY, now });
      expect(html, seconds).toContain(`<span>${word}</span>`);
      expect(html, seconds).toContain('data-appointment-action="arrive"');
      expect(
        cardActions(build([a], FRONT), a, { today: DAY }).find(
          (action: any) => action.id === 'no_show'
        )?.label
      ).toBe('爽約');
    }
  });

  it('已結束的列在前，之後是還沒結束的，並照時間排', () => {
    const html = day([
      row('late', '15:00'),
      row('done', '16:00', 'completed'),
      row('soon', '13:00')
    ]);
    const order = ['done', 'soon', 'late'].map((id) =>
      html.indexOf(`data-appointment-card="${id}"`)
    );
    expect([...order].sort((x, y) => x - y)).toEqual(order);
    expect(html.indexOf('data-now-line')).toBeLessThan(order[1]);
  });

  it('別天不畫現在線，今天只算當天台北時間的預約', () => {
    const state = build([row('a1', '10:00')], FRONT);
    expect(todayEntries(state, '2030-03-06')).toHaveLength(0);
    expect(renderToday(state, { day: '2030-03-06', now: NOON })).toContain(
      '這天沒有'
    );
  });

  it('摘要寫出總數、看完與等候，句子裡沒有「要求取消」', () => {
    const state = build(
      [row('a1', '10:00', 'completed'), row('a2', '13:00', 'arrived')],
      FRONT
    );
    const html = renderTodaySummary(state, DAY);
    expect(html).toContain('<span id="confirmed-count">2</span>');
    expect(html).toContain('<span id="completed-count">1</span>');
    expect(html).not.toContain('要求取消');
  });
});

describe('櫃台取消與改期要帶「是誰要改的」', () => {
  const body = (path: string, payload: object) =>
    mapInternalTestBookingRequest(path, 'POST', payload)?.body as any;

  it('櫃台的路徑帶 changeRequestedBy', () => {
    expect(
      body('/bookings/appointment_001/cancel', { changeRequestedBy: 'clinic' })
    ).toMatchObject({ changeRequestedBy: 'clinic' });
    expect(
      body('/bookings/appointment_001/reschedule', {
        slotId: 'slot_1',
        changeRequestedBy: 'patient'
      })
    ).toMatchObject({ changeRequestedBy: 'patient', targetSlotId: 'slot_1' });
  });

  it('客人自己改的路徑不帶，亂填的值也不帶', () => {
    expect(
      body('/patient/bookings/appointment_001/self-cancel', {
        changeRequestedBy: 'clinic'
      })
    ).not.toHaveProperty('changeRequestedBy');
    expect(
      body('/bookings/appointment_001/cancel', { changeRequestedBy: 'x' })
    ).not.toHaveProperty('changeRequestedBy');
  });
});

describe('「待櫃台確認」送出的內容', () => {
  it('每個選項都是合約收的結果與代碼', () => {
    for (const plan of Object.values<any>(IDENTITY_ACTIONS)) {
      expect(plan.reasons).toHaveLength(2);
      for (const { id } of plan.reasons) {
        const mapped = mapInternalTestBookingRequest(
          `/bookings/appointment_a/${plan.path}`,
          'POST',
          plan.body({ reasonCode: id })
        );
        expect(mapped?.url).toBe('/v1/bookings/appointment_a/identity-review');
        expect(
          ResolveIdentityReviewRequestSchema.safeParse(mapped?.body).success
        ).toBe(true);
      }
    }
  });
});

describe('到診改回送出的內容', () => {
  it('走伺服器的到診更正，理由是合約裡的代碼', () => {
    for (const { id } of REVERT_REASONS)
      expect(
        CorrectArrivalRequestSchema.safeParse({
          idempotencyKey: 'idem_synthetic_arrival',
          reasonCode: id
        }).success
      ).toBe(true);
    expect(
      mapInternalTestBookingRequest(
        '/bookings/appointment_a/arrival-correction',
        'POST',
        { reasonCode: 'arrival_wrong_patient' }
      )
    ).toMatchObject({
      url: '/v1/bookings/appointment_a/arrival-correction',
      method: 'POST',
      body: { reasonCode: 'arrival_wrong_patient' }
    });
  });
});

describe('完成看診之後補記或拿掉未帶卡', () => {
  const done = (extra = {}) => row('a1', '10:00', 'completed', extra);
  const withVisit = [...FRONT, PERMISSIONS.COMPLETE_VISIT];
  const card = (a: any, permissions = withVisit, options = {}) =>
    ids(build([a], permissions), a, options).filter((id: string) =>
      id.startsWith('nhi_card')
    );

  it('沒有註記給「補記」，有註記給「拿掉」，找預約與今天都有', () => {
    for (const find of [false, true]) {
      expect(card(done(), withVisit, { find })).toEqual(['nhi_card_set']);
      expect(card(done({ nhiCardMissing: true }), withVisit, { find })).toEqual(
        ['nhi_card_clear']
      );
    }
  });

  it('沒有完成看診權限、不是線上、或還沒完成的不給', () => {
    expect(
      card(
        done(),
        FRONT.filter((item) => item !== PERMISSIONS.COMPLETE_VISIT)
      )
    ).toEqual([]);
    const a = done();
    expect(ids({ ...build([a], withVisit), online: false }, a)).not.toContain(
      'nhi_card_set'
    );
    expect(card(row('a1', '10:00', 'arrived'))).toEqual([]);
  });

  it('按鈕文字與路徑', () => {
    const a = done();
    expect(renderCardBody(build([a], withVisit), a, { today: DAY })).toContain(
      '補記未帶卡'
    );
    expect(
      mapInternalTestBookingRequest(
        '/bookings/appointment_a/nhi-card',
        'POST',
        {
          nhiCardMissing: false
        }
      )
    ).toMatchObject({
      url: '/v1/bookings/appointment_a/nhi-card',
      method: 'POST',
      body: { nhiCardMissing: false }
    });
  });
});
