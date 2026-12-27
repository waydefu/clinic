import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  activeBookingsFor,
  createBooking,
  deleteAppointment,
  recordFollowUp,
  rescheduleAppointment,
  sortedAppointments,
  transitionAppointment
} from '../public/modules/appointment-domain.js';
import {
  assignCaseManager,
  buildOperationalTasks,
  buildWorkload,
  overdueAppointments
} from '../public/modules/case-management.js';
import { CLINIC as CANONICAL_CLINIC } from '../public/clinic-content.js';
import {
  CLINIC as BOOKING_CLINIC,
  PERMISSIONS
} from '../public/modules/constants.js';
import {
  appointmentPage,
  DEFAULT_APPOINTMENT_PAGE_SIZE,
  isTodayWork,
  renderAppointments,
  renderFollowUps,
  renderNextUp,
  bookableSlots,
  summaryCounts
} from '../public/modules/admin-view.js';
import {
  cardActions,
  renderCardBody
} from '../public/modules/appointment-card.js';

// 這一筆預約在卡片裡看得到的動作 id。
const cardIds = (state: any, options: { find?: boolean } = {}) =>
  cardActions(state, state.appointments[0], options).map(
    (action: any) => action.id
  );
import { renderAudit } from '../public/modules/settings-view.js';
import { renderIntakeSheet } from '../public/modules/intake-sheet.js';
import { followUpAllowed } from '../public/modules/slot-pickers.js';
import {
  bookingHorizonEndExclusive,
  calendarEventIdForAppointment,
  calendarEventIdForFollowUp
} from '../public/vendor/domain/index.js';
import {
  assertWithinSyntheticBookingWindow,
  followUpDueTimes,
  generateSlots,
  isUpcomingSlot,
  scheduleImpact
} from '../public/modules/schedule-engine.js';
import { initialState, isUsableState } from '../public/modules/state-schema.js';
import {
  layoutCalendarEvents,
  renderWeek
} from '../public/modules/week-page.js';
import { createAccount } from '../public/modules/workspace-domain.js';
import {
  cancelPatientAppointment,
  lookupPatientAppointments,
  patientCancellationEligibility,
  reschedulePatientAppointment
} from '../public/modules/patient-booking-management.js';
import { submitFailureText } from '../public/modules/api-client.js';

function finishVisit(state, appointmentId, actorId, action = 'complete') {
  transitionAppointment(state, appointmentId, 'arrive', actorId);
  transitionAppointment(state, appointmentId, action, actorId);
}

// 合成資料的可預約視窗自 2026-07-27 起由**今天**起算（P5，業主要求）。
//
// 這份測試裡有二十幾個 `slot_20300102_*`、`2030-01-02` 之類的字串。把它們逐一
// 改寫成「今天 + n 天」的計算式，會讓每一行都失去它現在帶著的資訊——讀的人
// 一眼就知道 01-02 是週三、01-06 是週日，換成算式之後那些都要重新推導。
//
// 所以改成把時鐘凍住。凍在 2030-01-01（週二，診所休診），視窗的第一個門診日
// 因此是 01-02 週三——與先前寫死 `SYNTHETIC_WINDOW_START = '2030-01-01'` 的
// 結果完全相同，那些日期於是重新變成確定的值，而且仍然是「相對於今天」算出來的。
//
// 「視窗真的跟著今天走」由本檔最後那一組測試以兩個不同的時鐘各驗一次。
const FROZEN_NOW = new Date('2030-01-01T00:00:00+08:00');
beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(FROZEN_NOW);
});
afterAll(() => {
  vi.useRealTimers();
});

describe('預約聯絡資料', () => {
  it('與 frozen clinic canonical contact source 完全一致', () => {
    expect(BOOKING_CLINIC.phoneDisplay).toBe(CANONICAL_CLINIC.phoneDisplay);
    expect(BOOKING_CLINIC.phoneHref).toBe(CANONICAL_CLINIC.phoneHref);
    expect(BOOKING_CLINIC.socialLinks).toEqual(CANONICAL_CLINIC.socialLinks);
  });
});

// 2026-09-22（BOOKING-MINIMIZATION-2026-09-22）：新預約只收姓名、電話、
// 月日生日與國籍。
const PATIENT_A = {
  name: '測試患者甲',
  phone: '0912345678',
  birthDate: '--05-20',
  nationality: 'domestic'
};
const PATIENT_B = {
  name: '測試患者乙',
  phone: '0922333444',
  birthDate: '--11-02',
  nationality: 'foreign'
};

describe('合成狀態的隱私證據邊界', () => {
  it('不保存不存在的正式政策版本或接受紀錄', () => {
    const state = initialState();
    expect(state).not.toHaveProperty('policyVersion');
    expect(JSON.stringify(state)).not.toMatch(
      /privacy-v\d|policyAcceptance|consent/i
    );
  });

  it('拒絕同版本卻夾帶舊政策版本欄位的瀏覽器狀態', () => {
    expect(
      isUsableState({
        ...initialState(),
        policyVersion: 'privacy-v1'
      })
    ).toBe(false);
  });
});

// 固定的「現在」：2029-12-31（週一，台北正午），不依賴跑測試的時間。
const NOW = Date.parse('2029-12-31T04:00:00.000Z');
const week = (state: any, start = '2029-12-31', compact = false) =>
  renderWeek(state, start, { today: start, now: NOW, compact });

describe('週曆事件排版', () => {
  const event = (id: string, startsAt: string) => ({ id, startsAt });

  it('沒有時間重疊時每筆事件使用完整欄寬', () => {
    const result = layoutCalendarEvents([
      event('appointment_001', '2030-01-02T04:00:00.000Z'),
      event('appointment_002', '2030-01-02T04:30:00.000Z')
    ]);

    expect(result.map(({ lane, laneCount }: any) => [lane, laneCount])).toEqual(
      [
        [0, 1],
        [0, 1]
      ]
    );
  });

  it('初診與回診時間交疊時才分成兩條視覺軌道', () => {
    const result = layoutCalendarEvents([
      event('appointment_001', '2030-01-02T04:00:00.000Z'),
      event('appointment_002', '2030-01-02T04:15:00.000Z')
    ]);

    expect(result.map(({ lane, laneCount }: any) => [lane, laneCount])).toEqual(
      [
        [0, 2],
        [1, 2]
      ]
    );
  });

  it('連鎖重疊群組維持穩定欄數，群組結束後恢復整欄', () => {
    const result = layoutCalendarEvents([
      event('appointment_001', '2030-01-02T04:00:00.000Z'),
      event('appointment_002', '2030-01-02T04:15:00.000Z'),
      event('appointment_003', '2030-01-02T04:30:00.000Z'),
      event('appointment_004', '2030-01-02T05:00:00.000Z')
    ]);

    expect(result.map(({ lane, laneCount }: any) => [lane, laneCount])).toEqual(
      [
        [0, 2],
        [1, 2],
        [0, 2],
        [0, 1]
      ]
    );
  });

  it('手機行程表與桌機週格用同一種日期寫法，事件都帶掛號別圖示（#3、#7）', () => {
    const state: any = initialState();
    state.patients.push({ id: 'patient_agenda', name: '合成患者' });
    state.appointments.push({
      id: 'appointment_agenda',
      patientId: 'patient_agenda',
      startsAt: '2030-01-02T04:30:00.000Z',
      bookingKind: 'initial',
      status: 'confirmed',
      itemLabel: ''
    });
    const grid = week(state);
    const list = week(state, '2029-12-31', true);
    // 桌機表頭與手機日期標題寫「1月2日」，不寫「01-02」；掛號別與營業時間都看得到。
    expect(grid).toContain('aria-label="1月2日（三）"');
    expect(grid).toContain('<span>週三</span>');
    expect(list).toContain(
      '<span class="phrase">1月2日</span><span class="phrase">（三）</span>'
    );
    for (const html of [grid, list]) {
      expect(html.replace(/<[^>]+>/g, '')).not.toContain('01-02');
      expect(html).toContain('data-week-event="appointment_agenda"');
    }
    expect(list).toContain('<span class="nowrap">12:00–20:00</span>');
    expect(list).toContain('初診');
  });

  it('已完成、爽約淡化顯示，已到診照常、已取消不顯示；全部處理完的那天不說「尚無預約」（W2）', () => {
    const state: any = initialState();
    state.patients.push({ id: 'patient_done', name: '合成患者' });
    const at = (id: string, startsAt: string, status: string) => ({
      id,
      patientId: 'patient_done',
      startsAt,
      bookingKind: 'initial',
      status,
      itemLabel: ''
    });
    state.appointments.push(
      // 1/2（三）只剩已處理的：完成、爽約、已取消。
      at('appointment_completed', '2030-01-02T04:00:00.000Z', 'completed'),
      at('appointment_no_show', '2030-01-02T04:30:00.000Z', 'no_show'),
      at('appointment_cancelled', '2030-01-02T05:00:00.000Z', 'cancelled'),
      // 1/3（四）一筆待到診、一筆已到診。
      at('appointment_waiting', '2030-01-03T04:00:00.000Z', 'confirmed'),
      at('appointment_arrived', '2030-01-03T04:30:00.000Z', 'arrived')
    );
    const agenda = week(state, '2029-12-31', true);
    const grid = week(state);
    for (const html of [agenda, grid]) {
      expect(html).not.toContain('data-week-event="appointment_cancelled"');
      for (const id of ['appointment_completed', 'appointment_no_show'])
        expect(html).toMatch(
          new RegExp(`class="[^"]*is-ended[^"]*" data-week-event="${id}"`)
        );
      // 待到診與已到診照常顯示（已到診還要按「完成看診」），不淡化。
      for (const id of ['appointment_waiting', 'appointment_arrived'])
        expect(html).toMatch(
          new RegExp(`class="[^"]*is-live[^"]*" data-week-event="${id}"`)
        );
    }
    const day = (date: string) =>
      agenda
        .split('<section class="wk-daysec')
        .find((part) => part.includes(`wk-head-${date}`))!;
    // 位數不含已取消與爽約，爽約另外寫（和今天頁同一個算法）。
    // 有預約的日子不說「沒有預約」，整天沒有預約的才說。
    expect(day('2030-01-02')).toContain(
      '<span class="phrase">1 位，</span><span class="phrase">另有爽約\u00a01</span>'
    );
    expect(day('2030-01-02')).not.toContain('沒有預約');
    expect(day('2030-01-03')).toContain('<span class="phrase">2 位</span>');
    // 沒有預約的日子只有日期加一行（按了才列時間），不重複平常的看診時間。
    expect(day('2030-01-04')).toContain('沒有預約');
    expect(day('2030-01-04').match(/class="wk-meta"/g)).toHaveLength(1);
    expect(day('2030-01-04')).not.toContain('12:00–20:00');
    expect(grid).toContain('，已完成"');
  });

  it('桌機只列有門診的日子，休診日寫在一句話裡，空的週格不製造事件', () => {
    const html = week(initialState());

    expect(html.match(/class="wk-headcell/g)).toHaveLength(4);
    expect(html).toContain(
      '<span class="phrase">週一、</span><span class="phrase">二、</span><span class="phrase">日休診。</span>'
    );
    expect(html).toContain('<span class="wk-off"></span>不開放');
    // 時間軸涵蓋 10:00（週六開診）到 20:00。
    expect(html).toContain('<span data-at="0">10:00</span>');
    expect(html).toContain('<span data-at="600">20:00</span>');
    expect(html).not.toContain('data-week-event');
    expect(html).not.toContain('style=');
  });

  // 2026-12-22（#864 web-booking-modules-9）改：以前整天不列，那位客人就看不到了。
  it('平常休診的日子有預約時照樣列出那位客人，日期旁寫休診，不寫成營業', () => {
    const state: any = initialState();
    state.patients.push({ id: 'patient_outside', name: '排班外患者' });
    state.appointments.push({
      id: 'appointment_outside',
      patientId: 'patient_outside',
      startsAt: '2029-12-31T04:00:00.000Z',
      bookingKind: 'initial',
      itemIds: ['service_snoring'],
      itemLabel: '睡眠呼吸中止症',
      status: 'confirmed'
    });

    const html = week(state);
    expect(html).toContain('data-week-event="appointment_outside"');
    expect(html).toContain('<small class="wk-extra">休診</small>');
    // 沒有預約的休診日照舊不列。
    expect(html).not.toContain('id="wk-head-2030-01-01"');
  });

  it('顯示原有門診與同日加開，不以加開覆寫固定門診', () => {
    const state: any = initialState();
    state.schedule.dateExceptions = [
      {
        date: '2030-01-02',
        kind: 'extra_open',
        intervals: [{ startLocalTime: '09:00', endLocalTime: '11:00' }]
      }
    ];
    const html = week(state, '2029-12-31', true);
    expect(html).toContain('加開');
    expect(html).toContain(
      '<span class="phrase"><span class="nowrap">09:00–11:00</span>、</span><span class="phrase"><span class="nowrap">12:00–20:00</span>，</span>'
    );
    // 桌機的時間軸從加開的 09:00 開始。
    expect(week(state)).toContain('<span data-at="0">09:00</span>');
  });

  it('加開時段與固定門診重疊或相接時合併，不重複顯示', () => {
    const state: any = initialState();
    state.schedule.dateExceptions = [
      {
        date: '2030-01-02',
        kind: 'extra_open',
        intervals: [
          { startLocalTime: '11:00', endLocalTime: '13:00' },
          { startLocalTime: '20:00', endLocalTime: '21:00' }
        ]
      }
    ];
    const html = week(state, '2029-12-31', true);
    expect(html).toContain('<span class="nowrap">11:00–21:00</span>');
    expect(html).not.toContain('11:00–13:00');
  });

  it('明示 extra_open 例外加入欄位並標示加開，closed 例外移除正常開放日', () => {
    const state: any = initialState();
    state.schedule.dateExceptions = [
      {
        date: '2030-01-01',
        kind: 'extra_open',
        intervals: [{ startLocalTime: '09:00', endLocalTime: '12:00' }]
      },
      { date: '2030-01-02', kind: 'closed', intervals: [] }
    ];

    const html = week(state);
    expect(html.match(/class="wk-headcell/g)).toHaveLength(4);
    expect(html).toContain('加開');
    expect(html).toContain('<span data-at="0">09:00</span>');
    // 1/2 被關掉：不再有那一欄，只在休診那句話裡出現。
    expect(html).not.toContain('wk-head-2030-01-02');
    expect(html).toContain('1月2日休診。');
  });
});

describe('病人查詢與自助取消', () => {
  const verification = {
    phone: PATIENT_A.phone,
    birthDate: PATIENT_A.birthDate
  };
  const bookedState = () => {
    const state: any = initialState();
    const appointment = createBooking(
      state,
      {
        slotId: openSlot(state, 'initial').id,
        patient: PATIENT_A,
        itemIds: ['service_snoring']
      },
      'patient_test_001'
    );
    return { state, appointment };
  };

  it('電話＋月日生日可查到，缺欄位或錯誤身分一律回通用失敗', () => {
    const { state, appointment } = bookedState();
    expect(lookupPatientAppointments(state, verification)).toEqual([
      appointment
    ]);
    for (const bad of [
      { phone: PATIENT_A.phone },
      { birthDate: PATIENT_A.birthDate },
      { ...verification, phone: '0900000000' },
      { ...verification, birthDate: '--05-21' },
      // 不存在的日期和查無此人看起來一樣。
      { ...verification, birthDate: '--02-31' },
      // 證件查詢模式已移除，帶年份的生日也不再是查詢格式。
      { ...verification, birthDate: '1990-05-20' }
    ])
      expect(() => lookupPatientAppointments(state, bad)).toThrow(
        '找不到符合的預約。請再確認電話和生日。還是找不到，或約的是初診，請打電話給我們。'
      );
  });

  it('舊紀錄的完整生日以月日比對', () => {
    const { state, appointment } = bookedState();
    state.patients[0].birthDate = '1990-05-20';
    expect(lookupPatientAppointments(state, verification)).toEqual([
      appointment
    ]);
  });

  it('同一組電話＋生日對到兩位患者時回通用失敗，不合併', () => {
    const { state } = bookedState();
    state.patients.push({
      id: 'patient_legacy_twin',
      name: '測試患者丁',
      phone: PATIENT_A.phone,
      birthDate: '1988-05-20'
    });
    expect(() => lookupPatientAppointments(state, verification)).toThrow(
      '找不到符合的預約。請再確認電話和生日。還是找不到，或約的是初診，請打電話給我們。'
    );
  });

  it.each([
    // 2030-01-02（週四）預約：截止是當日 10:00+08:00＝02:00Z。09:59 可，10:00 拒。
    ['2030-01-02T01:59:00.000Z', true, 'allowed'],
    ['2030-01-02T02:00:00.000Z', false, 'phone_required'],
    ['2030-01-01T12:00:00.000Z', true, 'allowed'],
    ['2030-01-03T00:00:00.000Z', false, 'phone_required']
  ])('%s 時 allowed=%s', (nowIso, allowed, code) => {
    expect(
      patientCancellationEligibility(
        { status: 'confirmed', startsAt: '2030-01-02T04:00:00.000Z' },
        Date.parse(nowIso)
      )
    ).toMatchObject({ allowed, code });
  });

  it('時間不可用時 fail closed', () => {
    expect(
      patientCancellationEligibility(
        { status: 'confirmed', startsAt: '2030-01-02T04:00:00.000Z' },
        Number.NaN
      )
    ).toMatchObject({ allowed: false, code: 'time_unavailable' });
    expect(
      patientCancellationEligibility(
        { status: 'confirmed', startsAt: 'not-a-time' },
        Date.parse('2030-01-01T00:00:00.000Z')
      )
    ).toMatchObject({ allowed: false, code: 'time_unavailable' });
  });

  it('成功直接進 canonical cancelled、釋放時段、各新增一次 audit/outbox', () => {
    const { state, appointment } = bookedState();
    const slot = state.slots.find(
      (item: any) => item.id === appointment.slotId
    );
    const before = {
      audit: state.auditEvents.length,
      outbox: state.outboxJobs.length
    };

    cancelPatientAppointment(
      state,
      appointment.id,
      verification,
      'actor_test_patient_001',
      Date.parse('2030-01-02T01:00:00.000Z')
    );

    expect(appointment.status).toBe('cancelled');
    expect(slot.reservationId).toBeUndefined();
    expect(state.auditEvents).toHaveLength(before.audit + 1);
    expect(state.auditEvents.at(-1).action).toBe('appointment_cancelled');
    expect(state.outboxJobs).toHaveLength(before.outbox + 1);
    expect(state.outboxJobs.at(-1).appointmentStatus).toBe('cancelled');
  });

  it('逾截止、錯誤身分與已取消重試都在 mutation 前拒絕', () => {
    const deniedCases = [
      // 預約當日 10:00+08:00（＝02:00Z）整點已逾：09:59 可，10:00 拒。
      (state: any, appointment: any) =>
        cancelPatientAppointment(
          state,
          appointment.id,
          verification,
          'actor_test_patient_001',
          Date.parse('2030-01-02T02:00:00.000Z')
        ),
      (state: any, appointment: any) =>
        cancelPatientAppointment(
          state,
          appointment.id,
          { ...verification, phone: '0900000000' },
          'actor_test_patient_001',
          Date.parse('2030-01-02T01:00:00.000Z')
        )
    ];
    for (const deny of deniedCases) {
      const { state, appointment } = bookedState();
      const before = JSON.stringify(state);
      expect(() => deny(state, appointment)).toThrow();
      expect(JSON.stringify(state)).toBe(before);
    }

    const { state, appointment } = bookedState();
    const now = Date.parse('2030-01-02T01:00:00.000Z');
    cancelPatientAppointment(
      state,
      appointment.id,
      verification,
      'actor_test_patient_001',
      now
    );
    const afterFirst = JSON.stringify(state);
    expect(() =>
      cancelPatientAppointment(
        state,
        appointment.id,
        verification,
        'actor_test_patient_001',
        now
      )
    ).toThrow('這筆預約已取消。');
    expect(JSON.stringify(state)).toBe(afterFirst);
  });
});

describe('病人自助改期', () => {
  const verification = {
    phone: PATIENT_A.phone,
    birthDate: PATIENT_A.birthDate
  };
  const bookedState = () => {
    const state: any = initialState();
    const appointment = createBooking(
      state,
      {
        slotId: openSlot(state, 'initial').id,
        patient: PATIENT_A,
        itemIds: ['service_snoring']
      },
      'patient_test_001'
    );
    return { state, appointment };
  };

  it('占用新時段並釋出原時段', () => {
    const { state, appointment } = bookedState();
    const original = appointment.slotId;
    const target = openSlot(state, 'initial');
    const before = {
      audit: state.auditEvents.length,
      outbox: state.outboxJobs.length
    };

    reschedulePatientAppointment(
      state,
      appointment.id,
      target.id,
      verification,
      'actor_test_patient_001',
      Date.parse('2030-01-02T01:00:00.000Z')
    );

    expect(appointment.slotId).toBe(target.id);
    expect(appointment.status).toBe('confirmed');
    expect(
      state.slots.find((item: { id: string }) => item.id === original)
        .reservationId
    ).toBeUndefined();
    expect(
      state.slots.find((item: { id: string }) => item.id === target.id)
        .reservationId
    ).toBe(appointment.id);
    expect(state.auditEvents).toHaveLength(before.audit + 1);
    expect(state.auditEvents.at(-1).action).toBe('appointment_rescheduled');
    expect(state.outboxJobs).toHaveLength(before.outbox + 1);
  });

  it('目標時段衝突、逾截止、錯誤身分與超出視窗都不會改動原預約', () => {
    const { state: occupiedState, appointment: occupiedAppointment } =
      bookedState();
    const occupiedOriginal = occupiedAppointment.slotId;
    const occupiedTarget = openSlot(occupiedState, 'initial');
    occupiedTarget.reservationId = 'appointment_other';
    expect(() =>
      reschedulePatientAppointment(
        occupiedState,
        occupiedAppointment.id,
        occupiedTarget.id,
        verification,
        'actor_test_patient_001',
        Date.parse('2030-01-02T01:00:00.000Z')
      )
    ).toThrow();
    expect(occupiedAppointment.slotId).toBe(occupiedOriginal);
    expect(
      occupiedState.slots.find(
        (item: { id: string }) => item.id === occupiedOriginal
      ).reservationId
    ).toBe(occupiedAppointment.id);
    expect(occupiedTarget.reservationId).toBe('appointment_other');

    const deniedCases = [
      (state: any, appointment: any) =>
        reschedulePatientAppointment(
          state,
          appointment.id,
          openSlot(state, 'initial').id,
          verification,
          'actor_test_patient_001',
          Date.parse('2030-01-02T02:00:00.000Z')
        ),
      (state: any, appointment: any) =>
        reschedulePatientAppointment(
          state,
          appointment.id,
          openSlot(state, 'initial').id,
          { ...verification, phone: '0900000000' },
          'actor_test_patient_001',
          Date.parse('2030-01-02T01:00:00.000Z')
        )
    ];
    for (const deny of deniedCases) {
      const { state, appointment } = bookedState();
      const before = JSON.stringify(state);
      expect(() => deny(state, appointment)).toThrow();
      expect(JSON.stringify(state)).toBe(before);
    }

    const { state: farState, appointment: farAppointment } = bookedState();
    const farOriginal = farAppointment.slotId;
    farState.slots.push({
      id: 'slot_20310601_1200',
      kind: 'initial',
      startsAt: '2031-06-01T04:00:00.000Z'
    });
    expect(() =>
      reschedulePatientAppointment(
        farState,
        farAppointment.id,
        'slot_20310601_1200',
        verification,
        'actor_test_patient_001',
        Date.parse('2030-01-02T01:00:00.000Z')
      )
    ).toThrow('3 個月預約範圍');
    expect(farAppointment.slotId).toBe(farOriginal);
    expect(
      farState.slots.find((item: { id: string }) => item.id === farOriginal)
        .reservationId
    ).toBe(farAppointment.id);
    expect(
      farState.slots.find(
        (item: { id: string }) => item.id === 'slot_20310601_1200'
      ).reservationId
    ).toBeUndefined();
  });
});

const localClock = (slot: { startsAt: string }) =>
  new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'Asia/Taipei'
  }).format(new Date(slot.startsAt));

const onDate = (state: any, date: string) =>
  state.slots.filter((slot: { id: string }) =>
    slot.id.startsWith(`slot_${date}_`)
  );

const openSlot = (state: any, kind: string) =>
  state.slots.find(
    (item: any) => item.kind === kind && item.reservationId === undefined
  );

describe('門診時段', () => {
  it('週日、週一、週二不開放', () => {
    const state = initialState();
    // 2030-01-06 週日、2030-01-07 週一、2030-01-08 週二
    expect(onDate(state, '20300106')).toHaveLength(0);
    expect(onDate(state, '20300107')).toHaveLength(0);
    expect(onDate(state, '20300108')).toHaveLength(0);
  });

  // 收診時間以**官網公告**為準：週三～週五 12:00–20:00（2026-07-27 負責人確認，
  // 先前程式排到 20:30）。門診窗是「最後一格必須在收診前結束」，所以最後一格
  // 初診 19:30、回診 19:15——不是 20:00 開始再看到 20:30。
  it('週三 12:00–20:00 產生初診 13 格、回診 12 格', () => {
    const state = initialState();
    const wednesday = onDate(state, '20300102');
    const initial = wednesday.filter((slot: any) => slot.kind === 'initial');
    const followUp = wednesday.filter((slot: any) => slot.kind === 'follow_up');

    // 初診 12:00 起每 30 分一格到 19:30 共 16 格，扣掉 13:00／15:00／17:00 三個
    // 醫師固定行程 = 13；回診 12:15 起到 19:15 共 15 格，扣掉三個 = 12。
    expect(initial).toHaveLength(13);
    expect(followUp).toHaveLength(12);
    expect(localClock(initial[0])).toBe('12:00');
    expect(localClock(initial.at(-1))).toBe('19:30');
    expect(localClock(followUp[0])).toBe('12:15');
    expect(localClock(followUp.at(-1))).toBe('19:15');
  });

  it('週六 10:00–18:00 產生初診 13 格、回診 12 格', () => {
    const state = initialState();
    const saturday = onDate(state, '20300105');
    expect(
      saturday.filter((slot: any) => slot.kind === 'initial')
    ).toHaveLength(13);
    expect(
      saturday.filter((slot: any) => slot.kind === 'follow_up')
    ).toHaveLength(12);
  });

  it('初診只落在整點與 30 分，回診只落在 15 分與 45 分', () => {
    const state = initialState();
    for (const slot of state.slots) {
      const minute = Number(localClock(slot).slice(3));
      if (slot.kind === 'initial') expect([0, 30]).toContain(minute);
      else expect([15, 45]).toContain(minute);
    }
  });

  it('排除固定不開放時間', () => {
    const state = initialState();
    const wednesday = onDate(state, '20300102').map(localClock);
    for (const blocked of [
      '13:00',
      '15:00',
      '17:00',
      '13:15',
      '15:15',
      '17:15'
    ])
      expect(wednesday).not.toContain(blocked);
  });

  it('回診目標時間依日期產生：營業日給 :15/:45 網格、未營業日為空', () => {
    const state = initialState();
    // 2030-01-02 週三 12:00–20:00：第一格 12:15、跳過固定不開放的 13:15。
    const wednesday = followUpDueTimes(state.schedule, '2030-01-02');
    expect(wednesday[0]).toBe('12:15');
    expect(wednesday).not.toContain('13:15');
    expect(wednesday).toContain('12:45');
    // 週日未營業與格式錯誤都回空陣列。
    expect(followUpDueTimes(state.schedule, '2030-01-06')).toEqual([]);
    expect(followUpDueTimes(state.schedule, 'not-a-date')).toEqual([]);
    // 休診例外日也不可選。
    const closed = {
      ...state.schedule,
      dateExceptions: [{ date: '2030-01-02', kind: 'closed', intervals: [] }]
    };
    expect(followUpDueTimes(closed, '2030-01-02')).toEqual([]);
  });

  it('可自訂固定不開放時間', () => {
    const state = initialState();
    const schedule = {
      ...state.schedule,
      blockedTimes: { initial: ['12:00'], follow_up: [] }
    };
    const times = generateSlots(schedule).map(localClock);
    expect(times).not.toContain('12:00');
    expect(times).toContain('13:00');
    expect(times).toContain('13:15');
  });

  it('偵測會影響既有預約的排班變更', () => {
    const state = initialState();
    createBooking(
      state,
      {
        slotId: openSlot(state, 'initial').id,
        patient: PATIENT_A,
        itemIds: ['service_snoring']
      },
      'admin_test_001'
    );
    const empty = { ...state.schedule, weeklyAvailability: [] };
    expect(
      scheduleImpact(state.appointments, empty, '2029-12-31T00:00:00.000Z')
    ).toHaveLength(1);
  });
});

describe('帳號治理', () => {
  it('拒絕重複的帳號標籤（標籤是清單上辨識帳號的唯一依據）', () => {
    const state = initialState();
    createAccount(state, { label: '測試櫃台 B', role: 'front_desk' });
    expect(() =>
      createAccount(state, { label: '測試櫃台 B', role: 'front_desk' })
    ).toThrowError(/已有名稱/);
    expect(() =>
      createAccount(state, { label: ' 測試櫃台 B ', role: 'admin' })
    ).toThrowError(/已有名稱/);
    expect(
      state.workspace.accounts.filter((item) => item.label === '測試櫃台 B')
    ).toHaveLength(1);
  });
});

describe('預約建立', () => {
  it('記錄患者資料、項目與備註標籤', () => {
    const state = initialState();
    const appointment = createBooking(
      state,
      {
        slotId: openSlot(state, 'initial').id,
        patient: PATIENT_A,
        itemIds: ['procedure_septum'],
        noteTags: ['same_day', 'overseas'],
        noteText: '需要輪椅'
      },
      'front_desk_test_001'
    );

    expect(appointment.itemLabel).toBe('鼻中膈彎曲');
    expect(appointment.noteTags).toEqual(['same_day', 'overseas']);
    expect(appointment.noteText).toBe('需要輪椅');
    expect(state.patients).toHaveLength(1);
    expect(state.patients[0].nationality).toBe('domestic');
    // 國籍是給櫃台看的到診資訊，同時記在這一筆預約上。
    expect(appointment.intakeNationality).toBe('domestic');
    for (const removed of ['nationalId', 'passportNumber', 'hasNhiCard'])
      expect(state.patients[0]).not.toHaveProperty(removed);
    for (const removed of ['sourceTags', 'referrerName'])
      expect(appointment).not.toHaveProperty(removed);
  });

  it('拒絕已不再收集的來源渠道與介紹人', () => {
    const state = initialState();
    for (const patch of [
      { sourceTags: ['web_search'] },
      { referrerName: '測試介紹人' }
    ])
      expect(() =>
        createBooking(
          state,
          {
            slotId: openSlot(state, 'initial').id,
            patient: PATIENT_A,
            itemIds: ['service_snoring'],
            ...patch
          },
          'admin_test_001'
        )
      ).toThrow('預約不再收集訊息來源或介紹人。');
    expect(state.appointments).toHaveLength(0);
  });

  it('同電話同生日但姓名不同時拒絕，不重用也不新建', () => {
    const state = initialState();
    createBooking(
      state,
      {
        slotId: openSlot(state, 'initial').id,
        patient: PATIENT_A,
        itemIds: ['service_snoring']
      },
      'admin_test_001'
    );
    expect(() =>
      createBooking(
        state,
        {
          slotId: openSlot(state, 'initial').id,
          patient: { ...PATIENT_A, name: '測試患者丙' },
          itemIds: ['service_snoring']
        },
        'admin_test_001'
      )
    ).toThrow('無法線上完成這筆預約，請直接來電診所，由櫃台協助。');
    expect(state.patients).toHaveLength(1);
    expect(state.appointments).toHaveLength(1);
  });

  it('掛號別必須與時段格對應', () => {
    const state = initialState();
    expect(() =>
      createBooking(
        state,
        {
          slotId: openSlot(state, 'follow_up').id,
          patient: PATIENT_A,
          itemIds: ['service_snoring'],
          bookingKind: 'initial'
        },
        'admin_test_001'
      )
    ).toThrow(/整點或 30 分/);
  });

  it('拒絕格式不正確的患者資料', () => {
    const state = initialState();
    const slotId = openSlot(state, 'initial').id;
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ name: '' }, /姓名/],
      [{ phone: 'abc' }, /09 開頭的 10\s碼手機/],
      // 2026-09-22 起生日只收月日（BOOKING-MINIMIZATION-2026-09-22），
      // 帶年份的完整日期也是格式錯誤。
      [{ birthDate: '90-05-20' }, /出生月份與日期/],
      [{ birthDate: '1990-05-20' }, /出生月份與日期/],
      [{ birthDate: '--02-30' }, /有效的月份與日期/],
      [{ nationality: '' }, /本國或外國/],
      [{ nationality: 'other' }, /本國或外國/]
    ];
    for (const [patch, message] of cases) {
      expect(() =>
        createBooking(
          state,
          {
            slotId,
            patient: { ...PATIENT_A, ...patch },
            itemIds: ['service_snoring']
          },
          'admin_test_001'
        )
      ).toThrow(message);
    }
  });

  it('同一人同時最多兩筆未完成預約', () => {
    const state = initialState();
    createBooking(
      state,
      {
        slotId: openSlot(state, 'initial').id,
        patient: PATIENT_A,
        itemIds: ['service_snoring']
      },
      'admin_test_001'
    );
    createBooking(
      state,
      {
        slotId: openSlot(state, 'initial').id,
        patient: PATIENT_A,
        itemIds: ['service_snoring']
      },
      'admin_test_001'
    );

    expect(() =>
      createBooking(
        state,
        {
          slotId: openSlot(state, 'initial').id,
          patient: PATIENT_A,
          itemIds: ['service_snoring']
        },
        'admin_test_001'
      )
    ).toThrow(/未完成的預約/);

    expect(() =>
      createBooking(
        state,
        {
          slotId: openSlot(state, 'initial').id,
          patient: PATIENT_B,
          itemIds: ['service_snoring']
        },
        'admin_test_001'
      )
    ).not.toThrow();
  });

  it('完成到診後同一人可再次預約', () => {
    const state = initialState();
    const appointment = createBooking(
      state,
      {
        slotId: openSlot(state, 'initial').id,
        patient: PATIENT_A,
        itemIds: ['service_snoring']
      },
      'admin_test_001'
    );
    finishVisit(state, appointment.id, 'front_desk_test_001');

    expect(activeBookingsFor(state, PATIENT_A)).toHaveLength(0);
    expect(() =>
      createBooking(
        state,
        {
          slotId: openSlot(state, 'initial').id,
          patient: PATIENT_A,
          itemIds: ['service_snoring']
        },
        'admin_test_001'
      )
    ).not.toThrow();
  });
});

describe('櫃台處置', () => {
  const book = (state: any, patient = PATIENT_A) =>
    createBooking(
      state,
      {
        slotId: openSlot(state, 'initial').id,
        patient,
        itemIds: ['service_snoring']
      },
      'front_desk_test_001'
    );

  it('爽約會釋出時段並保留紀錄', () => {
    const state = initialState();
    const appointment = book(state);
    const slotId = appointment.slotId;

    transitionAppointment(
      state,
      appointment.id,
      'no_show',
      'front_desk_test_001'
    );

    expect(state.appointments[0].status).toBe('no_show');
    expect(
      state.slots.find((item: any) => item.id === slotId).reservationId
    ).toBeUndefined();
  });

  it('改期會釋出原時段並占用新時段', () => {
    const state = initialState();
    const appointment = book(state);
    const original = appointment.slotId;
    const target = openSlot(state, 'initial');

    rescheduleAppointment(
      state,
      appointment.id,
      target.id,
      'front_desk_test_001'
    );

    expect(
      state.slots.find((item: any) => item.id === original).reservationId
    ).toBeUndefined();
    expect(
      state.slots.find((item: any) => item.id === target.id).reservationId
    ).toBe(appointment.id);
    expect(state.appointments[0].startsAt).toBe(target.startsAt);
  });

  it('改期不可跨掛號別', () => {
    const state = initialState();
    const appointment = book(state);
    const followUpSlot = openSlot(state, 'follow_up');
    expect(() =>
      rescheduleAppointment(
        state,
        appointment.id,
        followUpSlot.id,
        'admin_test_001'
      )
    ).toThrow(/和初診或回診對不上/);
  });

  it('目標時段已被占用時原預約不變', () => {
    const state = initialState();
    const appointment = book(state);
    const original = appointment.slotId;
    const target = openSlot(state, 'initial');
    target.reservationId = 'appointment_other';

    expect(() =>
      rescheduleAppointment(
        state,
        appointment.id,
        target.id,
        'front_desk_test_001'
      )
    ).toThrow();

    expect(appointment.slotId).toBe(original);
    expect(
      state.slots.find((item: { id: string }) => item.id === original)
        .reservationId
    ).toBe(appointment.id);
    expect(target.reservationId).toBe('appointment_other');
  });

  it('回診確認可記錄項目、備註與診斷書份數', () => {
    const state = initialState();
    const appointment = book(state);
    finishVisit(state, appointment.id, 'front_desk_test_001');

    const decision = recordFollowUp(
      state,
      appointment.id,
      {
        status: 'required',
        dueDate: '2030-02-01',
        dueTime: '12:15',
        tags: ['nose_follow_up', 'half_year_repair'],
        noteText: '追蹤鼻塞',
        certificateCopies: 2
      },
      'admin_test_001'
    );

    expect(decision.tags).toEqual(['nose_follow_up', 'half_year_repair']);
    expect(decision.certificateCopies).toBe(2);
    expect(decision.dueTime).toBe('12:15');
  });

  it('accepts required without a date or time and does not invent a calendar appointment', () => {
    const state: any = initialState();
    const appointment = book(state);
    finishVisit(state, appointment.id, 'front_desk_test_001');

    const decision = recordFollowUp(
      state,
      appointment.id,
      { status: 'required', tags: [] },
      'admin_test_001'
    );

    expect(decision.status).toBe('required');
    expect(decision).not.toHaveProperty('dueDate');
    expect(decision).not.toHaveProperty('dueTime');
    expect(
      state.outboxJobs.filter(
        (job: any) => job.appointmentStatus === 'follow_up_required'
      )
    ).toHaveLength(0);

    const queued = renderAppointments(state, {
      status: 'all',
      kind: 'all',
      query: ''
    });
    expect(queued).toContain('要回診');
    expect(queued).toContain('稍後再排');
    expect(queued).not.toContain('回診提醒已上日曆');
    expect(queued).toContain(appointment.id);
  });

  it('rejects a required target missing either half, and a not_required target', () => {
    const state = initialState();
    const appointment = book(state);
    finishVisit(state, appointment.id, 'front_desk_test_001');

    expect(() =>
      recordFollowUp(
        state,
        appointment.id,
        { status: 'required', dueDate: '2030-02-01', tags: [] },
        'admin_test_001'
      )
    ).toThrow(/成對/);
    expect(() =>
      recordFollowUp(
        state,
        appointment.id,
        { status: 'required', dueTime: '12:15', tags: [] },
        'admin_test_001'
      )
    ).toThrow(/成對/);
    expect(() =>
      recordFollowUp(
        state,
        appointment.id,
        {
          status: 'not_required',
          dueDate: '2030-02-01',
          dueTime: '12:15',
          tags: []
        },
        'admin_test_001'
      )
    ).toThrow(/無需回診/);
  });

  it('同日已過去的時段不可預約（5 點不能約 4 點）', () => {
    const at = (iso: string) => ({ id: 's', kind: 'initial', startsAt: iso });
    const now = Date.parse('2030-01-02T09:00:00.000Z');
    expect(isUpcomingSlot(at('2030-01-02T08:00:00.000Z'), now)).toBe(false);
    expect(isUpcomingSlot(at('2030-01-02T10:00:00.000Z'), now)).toBe(true);
  });

  it('確認需要回診會產生回診的日曆投影（上日曆），改成不需要則移除', () => {
    const state: any = initialState();
    state.session = {
      account: state.workspace.accounts[0],
      permissions: [PERMISSIONS.MANAGE_FOLLOW_UP]
    };
    const appointment = book(state);
    finishVisit(state, appointment.id, 'front_desk_test_001');

    recordFollowUp(
      state,
      appointment.id,
      { status: 'required', dueDate: '2030-02-01', dueTime: '12:15', tags: [] },
      'admin_test_001'
    );
    const followUpJobs = state.outboxJobs.filter(
      (job: any) => job.appointmentStatus === 'follow_up_required'
    );
    expect(followUpJobs).toHaveLength(1);
    // 回診提醒是與原就診分開的事件：鑰匙必須不同。
    const visitKey = calendarEventIdForAppointment(appointment.id);
    expect(followUpJobs[0].idempotencyKey).not.toBe(visitKey);
    expect(followUpJobs[0].idempotencyKey).toBe(
      calendarEventIdForFollowUp(appointment.id)
    );
    // 目標時間換算成 Asia/Taipei 12:15 = 04:15Z。
    expect(followUpJobs[0].startsAt).toBe('2030-02-01T04:15:00.000Z');
    const calendar = week(state, '2030-01-28');
    expect(calendar).not.toContain(`data-week-event="${appointment.id}"`);
    expect(calendar).not.toContain('回診提醒');

    // 已完成到診＋需要回診 → 櫃台處理清單顯示「待安排回診」的回診版卡片。
    const queued = renderAppointments(state, {
      status: 'all',
      kind: 'all',
      query: ''
    });
    expect(queued).toContain('要回診');
    expect(queued).toContain(appointment.id);

    // 改成「目前無需回診」後，那筆回診投影應被移除，且不再出現在櫃台清單。
    recordFollowUp(
      state,
      appointment.id,
      { status: 'not_required', tags: [] },
      'admin_test_001'
    );
    expect(
      state.outboxJobs.filter(
        (job: any) => job.appointmentStatus === 'follow_up_required'
      )
    ).toHaveLength(0);
    expect(
      state.outboxJobs.filter(
        (job: any) => job.appointmentStatus === 'follow_up_not_required'
      )
    ).toHaveLength(1);
    expect(week(state, '2030-01-28')).not.toContain(
      `data-week-event="${appointment.id}"`
    );

    // 2026-07-25 行為變更：改成「目前無需回診」之後，**回診**要消失，但那筆
    // 已完成的看診紀錄要留著。
    //
    // 先前這裡整筆從清單移除（理由是「後續無動作」），代價是一次真實發生過的
    // 看診從畫面上徹底消失——連切到「全部狀態」都找不回來，管理者也就再也無法
    // 刪除誤建的紀錄。日常畫面不受影響：預設的「當日」「待處理」篩選本來就不
    // 列出已完成的預約。
    const afterCancel = renderAppointments(state, {
      status: 'all',
      kind: 'all',
      query: ''
    });
    expect(afterCancel).toContain(appointment.id);
    expect(afterCancel).toContain('已完成');
    expect(afterCancel).not.toContain('待安排回診');
  });

  it('回診正式掛號後以新預約取代提醒，完成後仍可再安排下一次回診', () => {
    const state: any = initialState();
    const initialVisit = book(state);
    finishVisit(state, initialVisit.id, 'front_desk_test_001');
    recordFollowUp(
      state,
      initialVisit.id,
      { status: 'required', dueDate: '2030-01-02', dueTime: '12:15', tags: [] },
      'admin_test_001'
    );

    const followUpVisit = createBooking(
      state,
      {
        slotId: openSlot(state, 'follow_up').id,
        patient: PATIENT_A,
        bookingKind: 'follow_up',
        itemIds: ['service_snoring'],
        origin: 'patient'
      },
      'patient_test_001'
    );

    expect(
      state.followUps.find(
        (item: any) => item.appointmentId === initialVisit.id
      )?.scheduledAppointmentId
    ).toBe(followUpVisit.id);
    const bookedCalendar = week(state);
    // 已完成的初診淡化留在原位（W2），不是待到診的事件。
    expect(bookedCalendar).toMatch(
      new RegExp(
        `class="[^"]*is-ended[^"]*" data-week-event="${initialVisit.id}"`
      )
    );
    expect(bookedCalendar).toContain(`data-week-event="${followUpVisit.id}"`);
    expect(
      state.outboxJobs.find(
        (job: any) =>
          job.followUpSourceId === initialVisit.id &&
          job.appointmentStatus === 'follow_up_scheduled'
      )
    ).toBeDefined();

    finishVisit(state, followUpVisit.id, 'front_desk_test_001');
    recordFollowUp(
      state,
      followUpVisit.id,
      { status: 'required', dueDate: '2030-01-09', dueTime: '12:15', tags: [] },
      'admin_test_001'
    );

    const nextCalendar = week(state, '2030-01-07');
    expect(nextCalendar).not.toContain(`data-week-event="${followUpVisit.id}"`);
    expect(nextCalendar).not.toContain('待安排回診');
    const queued = renderAppointments(state, {
      status: 'all',
      kind: 'all',
      query: ''
    });
    expect(queued).toContain(followUpVisit.id);
    expect(queued).toContain('要回診');
  });

  it('缺 session 時回診版卡片不拋錯、且隱藏「調整回診」', () => {
    const state: any = initialState();
    state.session = {
      account: state.workspace.accounts[0],
      permissions: [PERMISSIONS.MANAGE_FOLLOW_UP]
    };
    const appointment = book(state);
    finishVisit(state, appointment.id, 'front_desk_001');
    recordFollowUp(
      state,
      appointment.id,
      { status: 'required', dueDate: '2030-02-01', dueTime: '12:15', tags: [] },
      'admin_001'
    );
    // 模擬登入前／測試夾具：拿掉 session 後渲染不得整個拋錯。
    state.session = undefined;
    let html = '';
    expect(() => {
      html = renderAppointments(state, {
        status: 'all',
        kind: 'all',
        query: ''
      });
    }).not.toThrow();
    expect(html).toContain('要回診');
    // 沒有權限（無 session）時不出現調整回診的入口。
    expect(html).not.toContain('data-follow-up-edit');
  });

  it('回診目標日期未營業或時間不在回診網格時拒絕', () => {
    const state = initialState();
    const appointment = book(state);
    finishVisit(state, appointment.id, 'front_desk_test_001');
    const record = (dueDate: string, dueTime: string) =>
      recordFollowUp(
        state,
        appointment.id,
        { status: 'required', dueDate, dueTime, tags: [] },
        'admin_test_001'
      );

    // 2030-02-03 週日、02-04 週一未營業；13:15 是固定不開放；12:00 非 :15/:45。
    expect(() => record('2030-02-03', '12:15')).toThrow(/未營業/);
    expect(() => record('2030-02-04', '12:15')).toThrow(/未營業/);
    expect(() => record('2030-02-01', '13:15')).toThrow(/回診可掛號時間/);
    expect(() => record('2030-02-01', '12:00')).toThrow(/回診可掛號時間/);
    expect(record('2030-02-01', '12:45').dueTime).toBe('12:45');
  });

  it('拒絕未定義的回診項目與超量診斷書', () => {
    const state = initialState();
    const appointment = book(state);
    finishVisit(state, appointment.id, 'front_desk_test_001');

    expect(() =>
      recordFollowUp(
        state,
        appointment.id,
        { status: 'not_required', tags: ['bogus'] },
        'a'
      )
    ).toThrow(/未定義/);
    expect(() =>
      recordFollowUp(
        state,
        appointment.id,
        { status: 'not_required', certificateCopies: 99 },
        'a'
      )
    ).toThrow(/份數/);
  });
});

describe('刪除預約紀錄', () => {
  const book = (state: any, patient = PATIENT_A) =>
    createBooking(
      state,
      {
        slotId: openSlot(state, 'initial').id,
        patient,
        itemIds: ['service_snoring']
      },
      'front_desk_test_001'
    );

  it('移出清單、釋出時段，並在稽核留下理由與刪除前狀態', () => {
    const state: any = initialState();
    const appointment = book(state);

    deleteAppointment(
      state,
      appointment.id,
      'duplicate_record',
      'admin_test_001'
    );

    expect(state.appointments).toHaveLength(0);
    expect(
      state.slots.find((item: any) => item.id === appointment.slotId)
        .reservationId
    ).toBeUndefined();
    const event = state.auditEvents.at(-1);
    expect(event).toMatchObject({
      action: 'appointment_deleted',
      appointmentId: appointment.id,
      actorId: 'admin_test_001',
      reasonCode: 'duplicate_record',
      previousStatus: 'confirmed'
    });
  });

  // 取消是「這筆預約不會發生」的事實，刪除是「這筆紀錄不該存在」。已取消的
  // 預約早就把時段還出去了，刪除不得再動那一格——否則會擠掉後來訂走的人。
  it('刪除已取消的紀錄不會搶走已被別人訂走的同一格', () => {
    const state: any = initialState();
    const first = book(state);
    const slotId = first.slotId;
    transitionAppointment(state, first.id, 'cancel', 'front_desk_test_001');
    const second = createBooking(
      state,
      { slotId, patient: PATIENT_B, itemIds: ['service_snoring'] },
      'front_desk_test_001'
    );

    deleteAppointment(state, first.id, 'created_in_error', 'admin_test_001');

    expect(
      state.slots.find((item: any) => item.id === slotId).reservationId
    ).toBe(second.id);
  });

  it('拒絕未知的刪除理由與不存在的預約', () => {
    const state: any = initialState();
    const appointment = book(state);
    expect(() =>
      deleteAppointment(state, appointment.id, 'because', 'admin_test_001')
    ).toThrow(/刪除理由/);
    expect(() =>
      deleteAppointment(state, appointment.id, undefined, 'admin_test_001')
    ).toThrow(/刪除理由/);
    expect(() =>
      deleteAppointment(state, 'appointment_404', 'wrong_patient', 'admin')
    ).toThrow(/找不到/);
    expect(state.appointments).toHaveLength(1);
  });

  // 刪掉正式回診門診不等於病患不必回診，否則整個回診就此人間蒸發。
  it('刪除回診門診會把來源回診放回待安排並讓提醒回到日曆', () => {
    const state: any = initialState();
    const initialVisit = book(state);
    finishVisit(state, initialVisit.id, 'front_desk_test_001');
    recordFollowUp(
      state,
      initialVisit.id,
      { status: 'required', dueDate: '2030-01-02', dueTime: '12:15', tags: [] },
      'admin_test_001'
    );
    const followUpVisit = createBooking(
      state,
      {
        slotId: openSlot(state, 'follow_up').id,
        patient: PATIENT_A,
        bookingKind: 'follow_up',
        itemIds: ['service_snoring'],
        origin: 'patient'
      },
      'patient_test_001'
    );

    deleteAppointment(
      state,
      followUpVisit.id,
      'created_in_error',
      'admin_test_001'
    );

    const source = state.followUps.find(
      (item: any) => item.appointmentId === initialVisit.id
    );
    expect(source.scheduledAppointmentId).toBeUndefined();
    const reminders = state.outboxJobs.filter(
      (job: any) => job.followUpSourceId === initialVisit.id
    );
    expect(reminders).toHaveLength(1);
    expect(reminders[0]).toMatchObject({
      appointmentStatus: 'follow_up_required',
      startsAt: '2030-01-02T04:15:00.000Z'
    });
  });

  it('刪除已決定回診的就診會一併收掉那筆回診提醒', () => {
    const state: any = initialState();
    const appointment = book(state);
    finishVisit(state, appointment.id, 'front_desk_test_001');
    recordFollowUp(
      state,
      appointment.id,
      { status: 'required', dueDate: '2030-02-01', dueTime: '12:15', tags: [] },
      'admin_test_001'
    );

    deleteAppointment(state, appointment.id, 'wrong_patient', 'admin_test_001');

    expect(state.followUps).toHaveLength(0);
    const reminders = state.outboxJobs.filter(
      (job: any) => job.followUpSourceId === appointment.id
    );
    expect(reminders).toHaveLength(1);
    expect(reminders[0].appointmentStatus).toBe('follow_up_not_required');
  });

  // 尚未送出的投影意圖若留著，刪除後那些工作會把事件又建回日曆。
  it('撤掉待送的投影並排入刪除事件，保留已完成的歷史', () => {
    const state: any = initialState();
    const appointment = book(state);
    state.outboxJobs[0].status = 'completed';
    rescheduleAppointment(
      state,
      appointment.id,
      openSlot(state, 'initial').id,
      'front_desk_test_001'
    );

    deleteAppointment(
      state,
      appointment.id,
      'duplicate_record',
      'admin_test_001'
    );

    const own = state.outboxJobs.filter(
      (job: any) => job.appointmentId === appointment.id
    );
    expect(own.filter((job: any) => job.status === 'pending')).toHaveLength(1);
    expect(own.at(-1)).toMatchObject({
      appointmentStatus: 'deleted',
      status: 'pending',
      idempotencyKey: calendarEventIdForAppointment(appointment.id)
    });
    expect(own.filter((job: any) => job.status === 'completed')).toHaveLength(
      1
    );
  });

  it('撤銷個管指派，月度工作量不再計入', () => {
    const state: any = initialState();
    const appointment = book(state);
    finishVisit(state, appointment.id, 'front_desk_test_001');
    assignCaseManager(
      state,
      appointment.id,
      'manager_test_001',
      'admin_test_001'
    );
    expect(buildWorkload(state)).toHaveLength(1);

    deleteAppointment(state, appointment.id, 'wrong_patient', 'admin_test_001');

    expect(buildWorkload(state)).toHaveLength(0);
    expect(state.caseAssignments[0]).toMatchObject({
      status: 'revoked',
      revokedBy: 'admin_test_001'
    });
  });

  it('只有具刪除權限者看得到刪除入口', () => {
    const state: any = initialState();
    book(state);

    state.session = {
      account: state.workspace.accounts[1],
      permissions: [PERMISSIONS.CREATE_BOOKING, PERMISSIONS.CANCEL_BOOKING]
    };
    expect(cardIds(state)).not.toContain('delete');

    state.session = {
      account: state.workspace.accounts[0],
      permissions: [PERMISSIONS.DELETE_APPOINTMENT]
    };
    expect(cardIds(state)).toContain('delete');
    // 被委派的櫃台看得到，按下去要輸入授權碼（D-006）。
    state.session = {
      account: state.workspace.accounts[1],
      permissions: [PERMISSIONS.CANCEL_BOOKING],
      delegatable: [PERMISSIONS.DELETE_APPOINTMENT]
    };
    expect(cardIds(state)).toContain('delete');
  });
});

describe('C-02 員工時段不自行擋 2 小時', () => {
  it('30 分鐘後開始的時段仍可在櫃台挑選（格網由伺服器決定）', () => {
    const state: any = initialState();
    const startsAt = new Date(Date.now() + 30 * 60_000).toISOString();
    state.slots = [
      { id: 'slot_soon', kind: 'initial', startsAt, endsAt: startsAt }
    ];
    expect(bookableSlots(state, 'initial').map((slot) => slot.id)).toEqual([
      'slot_soon'
    ]);
  });
});

describe('C-03 更正爽約入口', () => {
  function noShowState(startsAt: string, permissions: string[]) {
    const state: any = initialState();
    createBooking(
      state,
      {
        slotId: openSlot(state, 'initial').id,
        patient: PATIENT_A,
        itemIds: ['service_snoring']
      },
      'front_desk_test_001'
    );
    Object.assign(state.appointments[0], { status: 'no_show', startsAt });
    state.session = { account: state.workspace.accounts[0], permissions };
    state.online = true;
    return state;
  }

  it('只有主管、且爽約發生在今天（台北）才出現', () => {
    const action = 'correct_no_show';
    const now = new Date().toISOString();
    const local = noShowState(now, [PERMISSIONS.CORRECT_NO_SHOW]);
    local.online = false;
    expect(cardIds(local)).not.toContain(action);
    expect(cardIds(noShowState(now, [PERMISSIONS.CORRECT_NO_SHOW]))).toContain(
      action
    );
    expect(
      cardIds(noShowState(now, [PERMISSIONS.CANCEL_BOOKING]))
    ).not.toContain(action);
    expect(
      cardIds(
        noShowState('2020-01-02T04:00:00.000Z', [PERMISSIONS.CORRECT_NO_SHOW])
      )
    ).not.toContain(action);
  });

  it('稽核標籤認得 appointment_no_show_corrected', () => {
    const state: any = initialState();
    state.auditEvents = [
      {
        action: 'appointment_no_show_corrected',
        appointmentId: 'appointment_x',
        occurredAt: new Date().toISOString()
      }
    ];
    expect(renderAudit(state, 'appointment')).toContain('更正爽約');
  });
});

describe('預約清單排序', () => {
  it('未發生的由近到遠在前，已過去的排在後面', () => {
    const state = initialState();
    const slots = state.slots.filter((item: any) => item.kind === 'initial');
    createBooking(
      state,
      { slotId: slots[4].id, patient: PATIENT_A, itemIds: ['service_snoring'] },
      'admin_test_001'
    );
    createBooking(
      state,
      { slotId: slots[1].id, patient: PATIENT_B, itemIds: ['service_snoring'] },
      'admin_test_001'
    );

    const ordered = sortedAppointments(
      state,
      Date.parse('2029-12-31T00:00:00Z')
    );
    expect(ordered[0].slotId).toBe(slots[1].id);
    expect(ordered[1].slotId).toBe(slots[4].id);

    const afterwards = sortedAppointments(
      state,
      Date.parse('2031-01-01T00:00:00Z')
    );
    expect(afterwards[0].slotId).toBe(slots[4].id);
  });
});

describe('櫃台預約清單介面', () => {
  const filters = {
    status: 'active',
    kind: 'all',
    patientId: 'all',
    query: ''
  };

  it('成立中的預約在找預約的卡片裡有到診，今天的列上有主要動作', () => {
    const state: any = initialState();
    state.session = {
      account: state.workspace.accounts[0],
      permissions: [PERMISSIONS.MANAGE_FOLLOW_UP]
    };
    createBooking(
      state,
      {
        slotId: openSlot(state, 'initial').id,
        patient: PATIENT_A,
        itemIds: ['service_snoring']
      },
      'front_desk_test_001'
    );

    expect(cardIds(state, { find: true })).toContain('arrive');
    // 找預約的列自己不放動作，只有「打開」
    const html = renderAppointments(state, filters);
    expect(html).not.toContain('data-appointment-action');
    expect(html).toContain('data-appointment-open');
  });

  it('完成到診後只有具回診權限者看得到記錄回診捷徑', () => {
    const state: any = initialState();
    const appointment = createBooking(
      state,
      {
        slotId: openSlot(state, 'initial').id,
        patient: PATIENT_A,
        itemIds: ['service_snoring']
      },
      'front_desk_test_001'
    );
    finishVisit(state, appointment.id, 'front_desk_test_001');

    state.session = {
      account: state.workspace.accounts[1],
      permissions: []
    };
    expect(cardIds(state, { find: true })).not.toContain('follow_up_confirm');

    state.session = {
      account: state.workspace.accounts[0],
      permissions: [PERMISSIONS.MANAGE_FOLLOW_UP]
    };
    expect(cardIds(state, { find: true })).toContain('follow_up_confirm');
  });

  it('可用患者姓名與電話快速搜尋', () => {
    const state: any = initialState();
    state.session = {
      account: state.workspace.accounts[0],
      permissions: [PERMISSIONS.MANAGE_FOLLOW_UP]
    };
    createBooking(
      state,
      {
        slotId: openSlot(state, 'initial').id,
        patient: PATIENT_A,
        itemIds: ['service_snoring']
      },
      'front_desk_test_001'
    );

    expect(
      renderAppointments(state, { ...filters, query: '091234' })
    ).toContain('測試患者甲');
    expect(
      renderAppointments(state, { ...filters, query: '不存在' })
    ).toContain('沒有符合條件的預約');
  });

  it('每頁固定顯示 20 筆，保留總結果與目標預約所在位置', () => {
    const state: any = initialState();
    state.patients = [
      {
        id: 'patient_pagination',
        ...PATIENT_A
      }
    ];
    state.appointments = Array.from({ length: 25 }, (_, index) => ({
      id: `appointment_${String(index + 1).padStart(3, '0')}`,
      patientId: 'patient_pagination',
      slotId: `slot_pagination_${index + 1}`,
      bookingKind: 'initial',
      itemIds: ['service_snoring'],
      itemLabel: '睡眠呼吸評估',
      status: 'confirmed',
      startsAt: new Date(
        Date.parse('2030-01-02T01:00:00.000Z') + index * 60_000
      ).toISOString()
    }));
    const allFilters = { ...filters, status: 'all' };

    const first = appointmentPage(state, allFilters);
    expect(first).toMatchObject({
      page: 1,
      pageSize: DEFAULT_APPOINTMENT_PAGE_SIZE,
      totalCount: 25,
      totalPages: 2
    });
    expect(first.ids).toHaveLength(20);
    expect(first.ids[0]).toBe('appointment_001');
    expect(first.ids[19]).toBe('appointment_020');

    const second = appointmentPage(state, allFilters, undefined, { page: 2 });
    expect(second.ids).toEqual([
      'appointment_021',
      'appointment_022',
      'appointment_023',
      'appointment_024',
      'appointment_025'
    ]);
    expect(second.allIds.indexOf('appointment_025')).toBe(24);

    const html = renderAppointments(state, allFilters, undefined, new Set(), {
      page: 2
    });
    expect(html).toContain('data-appointment-card="appointment_021"');
    expect(html).toContain('data-appointment-card="appointment_025"');
    expect(html).not.toContain('data-appointment-card="appointment_020"');
  });
});

describe('個管月度工作量', () => {
  it('依完成到診計算不重複患者', () => {
    const state = initialState();
    for (const patient of [PATIENT_A, PATIENT_B]) {
      const appointment = createBooking(
        state,
        {
          slotId: openSlot(state, 'initial').id,
          patient,
          itemIds: ['service_snoring']
        },
        'admin_test_001'
      );
      finishVisit(state, appointment.id, 'front_desk_test_001');
      assignCaseManager(
        state,
        appointment.id,
        'manager_test_001',
        'admin_test_001'
      );
    }

    const workload = buildWorkload(state);
    expect(workload).toHaveLength(1);
    expect(workload[0]).toMatchObject({
      uniquePatientCount: 2,
      visitCount: 2,
      creditCount: 2
    });
  });
});

// T1-BOOK-02：可預約視窗改為「台北今天起三個月的同日，月底箝制」
//（領域 bookingHorizonEndExclusive 擁有規則）。
//
// 上面每一組測試都跑在凍住的 2030-01-01 上，所以它們證明的是「視窗的內容正確」，
// 不是「視窗跟著今天走」。這一組換兩個完全不同的時鐘各驗一次——那才是這次改動
// 真正要保證的事。
describe('可預約視窗跟著今天走', () => {
  const dayNumber = (slotId: string) => Number(slotId.slice(5, 13));
  const asNumber = (isoDate: string) => Number(isoDate.replaceAll('-', ''));

  afterAll(() => {
    vi.setSystemTime(FROZEN_NOW);
  });

  for (const today of ['2031-03-05', '2032-11-20']) {
    it(`${today} 產生的時段落在當月視窗內`, () => {
      vi.setSystemTime(new Date(`${today}T09:00:00+08:00`));
      const state = initialState();
      const days = state.slots.map((slot) => dayNumber(slot.id));
      const endExclusive = bookingHorizonEndExclusive(today);

      expect(days.length).toBeGreaterThan(0);
      // 一格都不在今天之前——那是「已經過去的時段」，患者不該看到。
      expect(Math.min(...days)).toBeGreaterThanOrEqual(asNumber(today));
      // 也不超過領域規則的排他終點。
      expect(Math.max(...days)).toBeLessThan(asNumber(endExclusive));
    });
  }

  it('視窗產滿到排他終點前的最後一個門診日', () => {
    vi.setSystemTime(new Date('2031-03-05T09:00:00+08:00'));
    // 2031-03-05 起三個月：終點 2031-06-06；06-05 是週四，是最後門診日。
    const days: Set<string> = new Set(
      initialState().slots.map((slot) => slot.id.slice(5, 13))
    );
    expect(days.has('20310605')).toBe(true);
    expect([...days].every((day) => asNumber(day) < 20310606)).toBe(true);
  });

  it('command boundary 接受視窗內並拒絕終點之後', () => {
    vi.setSystemTime(new Date('2031-03-05T09:00:00+08:00'));
    expect(() =>
      assertWithinSyntheticBookingWindow({
        startsAt: '2031-06-05T15:59:00.000Z'
      })
    ).not.toThrow();
    expect(() =>
      assertWithinSyntheticBookingWindow({
        startsAt: '2031-06-05T16:00:00.000Z'
      })
    ).toThrowError(/3 個月預約範圍/);
  });

  it('月底箝制：非閏年 11 月 30 日起只到 2 月 28 日', () => {
    vi.setSystemTime(new Date('2030-11-30T09:00:00+08:00'));
    expect(() =>
      assertWithinSyntheticBookingWindow({
        startsAt: '2031-02-28T04:00:00.000Z'
      })
    ).not.toThrow();
    expect(() =>
      assertWithinSyntheticBookingWindow({
        startsAt: '2031-03-01T04:00:00.000Z'
      })
    ).toThrowError(/3 個月預約範圍/);
  });

  it('月底箝制：閏年 11 月 30 日起含 2 月 29 日', () => {
    vi.setSystemTime(new Date('2031-11-30T09:00:00+08:00'));
    expect(() =>
      assertWithinSyntheticBookingWindow({
        startsAt: '2032-02-29T04:00:00.000Z'
      })
    ).not.toThrow();
    expect(() =>
      assertWithinSyntheticBookingWindow({
        startsAt: '2032-02-29T16:00:00.000Z'
      })
    ).toThrowError(/3 個月預約範圍/);
  });
});

// 2026-07-27 業主需求批次 5（工作臺）。
describe('工作臺批次的新行為', () => {
  const bookOne = (state: any, itemIds: string[]) =>
    createBooking(
      state,
      { slotId: openSlot(state, 'initial').id, patient: PATIENT_A, itemIds },
      'admin_test_001'
    );

  // W5：療程可複選。
  it('登記多個療程，標籤是所有項目串起來的快照', () => {
    const state = initialState();
    const appointment = bookOne(state, [
      'procedure_turbinate_rf',
      'procedure_septum'
    ]);
    expect(appointment.itemIds).toEqual([
      'procedure_turbinate_rf',
      'procedure_septum'
    ]);
    expect(appointment.itemLabel).toBe('下鼻甲 RF、鼻中膈彎曲');
  });

  it('重複的項目只算一次，空清單與未定義的 id 都拒絕', () => {
    const state = initialState();
    expect(
      bookOne(state, ['service_snoring', 'service_snoring']).itemIds
    ).toEqual(['service_snoring']);
    expect(() => bookOne(initialState(), [])).toThrow(/看診項目/);
    expect(() => bookOne(initialState(), ['not_a_real_item'])).toThrow(
      /看診項目/
    );
  });

  // W3：到診但忘了帶健保卡。
  it('忘記帶卡記在這一筆預約上，不寫到患者身上', () => {
    const state = initialState();
    const appointment = bookOne(state, ['service_snoring']);
    finishVisit(
      state,
      appointment.id,
      'front_desk_test_001',
      'complete_without_card'
    );
    expect(appointment.status).toBe('completed');
    expect(appointment.nhiCardMissing).toBe(true);
    // 這一次忘了帶是這一筆就診的事實，不是患者的長期屬性。
    expect(state.patients.at(-1)).not.toHaveProperty('hasNhiCard');
    expect(state.patients.at(-1)).not.toHaveProperty('nhiCardMissing');
    expect(
      state.auditEvents.some(
        (event: any) =>
          event.action === 'appointment_completed_without_nhi_card'
      )
    ).toBe(true);
  });

  it('一般到診不宣稱任何關於健保卡的事', () => {
    const state = initialState();
    const appointment = bookOne(state, ['service_snoring']);
    finishVisit(state, appointment.id, 'front_desk_test_001');
    // 不是 false，是**沒有回答**：櫃台沒有被問過這個問題。
    expect(appointment.nhiCardMissing).toBeUndefined();
  });

  // W4：病歷號碼。
  it('病歷號碼存在患者身上，跟著回診指示一起送出', () => {
    const state = initialState();
    const appointment = bookOne(state, ['service_snoring']);
    finishVisit(state, appointment.id, 'admin_test_001');
    recordFollowUp(
      state,
      appointment.id,
      {
        status: 'not_required',
        tags: [],
        medicalRecordNumber: '  A-00123  '
      },
      'admin_test_001'
    );
    // 前後空白去掉，其餘原樣保留：那是診所自編的號碼，沒有格式可驗。
    expect(state.patients.at(-1).medicalRecordNumber).toBe('A-00123');
  });

  it('病歷號碼可以用來搜尋預約', () => {
    const state = initialState();
    const appointment = bookOne(state, ['service_snoring']);
    finishVisit(state, appointment.id, 'admin_test_001');
    recordFollowUp(
      state,
      appointment.id,
      { status: 'not_required', tags: [], medicalRecordNumber: 'MR-777' },
      'admin_test_001'
    );
    const html = renderAppointments(state, {
      status: 'all',
      kind: 'all',
      query: 'mr-777'
    });
    expect(html).toContain(appointment.id);
    expect(
      renderAppointments(state, {
        status: 'all',
        kind: 'all',
        query: 'mr-888'
      })
    ).not.toContain(appointment.id);
  });

  // W2：已過時未處理。
  it('過了預約時間 30 分鐘還沒到診才算未到', () => {
    const state = initialState();
    const appointment = bookOne(state, ['service_snoring']);
    const startsAt = Date.parse(appointment.startsAt);
    expect(overdueAppointments(state, startsAt + 1_799_000)).toEqual([]);
    expect(overdueAppointments(state, startsAt + 1_800_000)).toEqual([]);
    expect(overdueAppointments(state, startsAt + 1_801_000)).toEqual([
      appointment.id
    ]);
    // 已到診、還沒按完成的不是未到：人已經來了，鈴鐺與今日提醒都不算。
    expect(
      overdueAppointments(
        { appointments: [{ ...appointment, status: 'arrived' }] },
        startsAt + 60 * 60_000
      )
    ).toEqual([]);
    // 已處理的就不再是待辦，不管過了多久。
    finishVisit(state, appointment.id, 'admin_test_001');
    expect(overdueAppointments(state, startsAt + 60 * 60_000)).toEqual([]);
  });

  it('過時的預約會進首頁待辦', () => {
    const state = initialState();
    const appointment = bookOne(state, ['service_snoring']);
    const tasks = buildOperationalTasks(
      state,
      Date.parse(appointment.startsAt) + 31 * 60_000
    );
    expect(tasks.overdueArrivals).toEqual([appointment.id]);
  });

  it.each([
    ['nationalId', 'A123456789', 'A*******89'],
    ['passportNumber', 'P12345678', 'P******78']
  ])('清單與下一位顯示完整手機，清單遮罩 %s', (field, document, masked) => {
    const state = initialState();
    const appointment = bookOne(state, ['service_snoring']);
    state.patients.at(-1)[field] = document;
    const list = renderAppointments(state, {
      status: 'all',
      kind: 'all',
      query: ''
    });
    const next = renderNextUp(state, Date.parse(appointment.startsAt) - 1);
    // 證件遮罩後只在展開的卡片裡；清單與下一位只有手機。
    const card = renderCardBody(state, appointment);
    expect(card).toContain(masked);
    expect(card).not.toContain(document);
    expect(list).not.toContain(document);
    for (const html of [list, next, card]) {
      // STAFF-LIST-PATIENT-DISPLAY-2026-11-23：手機完整顯示，證件仍遮罩。
      expect(html).toContain('0912345678');
      expect(html).not.toContain('*******678');
    }
  });

  // W7：初診資料列印頁。
  describe('初診基本資料列印頁', () => {
    const sheetFor = (state: any, appointmentId: string) =>
      renderIntakeSheet(state, appointmentId);

    it('兩頁結構：正面初診基本資料、背面門診紀錄表', () => {
      const state = initialState();
      const appointment = bookOne(state, ['service_snoring']);
      const html = sheetFor(state, appointment.id);
      expect(html.match(/<section class="intake-page /g)).toHaveLength(2);
      const [front, back] = html.split(
        '<section class="intake-page intake-back">'
      );
      expect(front).toContain('◎初診基本資料');
      expect(back).toContain('門診紀錄表');
      expect(back.match(/醫師門診紀錄/g)).toHaveLength(2);
      expect(back.match(/日期：/g)).toHaveLength(2);
      for (const art of ['nose-front', 'nose-side', 'mouth'])
        expect(
          back.match(new RegExp(`/intake-assets/${art}.svg`, 'g'))
        ).toHaveLength(2);
    });

    it('帶入姓名、生日、完整手機、初診日期，背面表頭帶入姓名與生日', () => {
      const state = initialState();
      const appointment = bookOne(state, ['service_snoring']);
      state.patients.at(-1).medicalRecordNumber = 'MR-123';
      const html = sheetFor(state, appointment.id);
      expect(html).toContain('測試患者甲');
      expect(html).toContain('0912345678');
      expect(html).toContain(' 年 05 月 20 日');
      expect(html.match(/病歷號碼/g)).toHaveLength(2);
      expect(html).not.toContain('MR-123');
      expect(html.match(/測試患者甲/g)).toHaveLength(2);
      expect(html).not.toContain('未填');
    });

    it('紙本的關鍵段落與勾選框逐字照印，且全部空白不帶任何勾選', () => {
      const state = initialState();
      const appointment = bookOne(state, ['service_snoring']);
      const html = sheetFor(state, appointment.id);
      for (const text of [
        '如何得知診所訊息：',
        '網路搜尋',
        'Threads',
        '◎自主健康評量表、過去健康狀況、病史、手術史、過敏史、生活習慣',
        '(鼻塞、鼻過敏、打呼患者以下請填寫)',
        '我最困擾的問題',
        '曾經治療紀錄',
        '止鼾牙套',
        '本診所於公共空間(候診區、走廊、通道等)',
        '(20260514 版)',
        '以上資料由本人確認無誤，簽名：'
      ])
        expect(html).toContain(text);
      expect(html).not.toMatch(/checked|data-checked/);
      // 患者自填的來源標籤、備註等不再印進表單。
      expect(html).not.toContain('看診項目');
    });

    it('生日只印月日、年份留白時仍有年份空白', () => {
      const state = initialState();
      const appointment = bookOne(state, ['service_snoring']);
      const html = sheetFor(state, appointment.id);
      expect(html).toContain('intake-blank');
      expect(html).not.toContain('intake-print-only');
    });

    // 身分證只在列印層顯示完整值。
    it('舊紀錄的身分證畫面遮罩、列印完整', () => {
      const state = initialState();
      const appointment = bookOne(state, ['service_snoring']);
      state.patients.at(-1).nationalId = 'A123456789';
      const html = sheetFor(state, appointment.id);
      expect(html).toContain(
        '<span class="intake-screen-only">A*******89</span>'
      );
      expect(html).toContain(
        '<span class="intake-print-only">A123456789</span>'
      );
    });

    it('列印層的舊身分證資料會跳脫 HTML', () => {
      const state = initialState();
      const appointment = bookOne(state, ['service_snoring']);
      state.patients.at(-1).nationalId = '<b>test</b>';
      const html = sheetFor(state, appointment.id);
      expect(html).toContain('&lt;b&gt;test&lt;/b&gt;');
      expect(html).not.toContain('<b>test</b>');
    });

    it('舊紀錄的護照號碼在畫面和列印均遮罩', () => {
      const state = initialState();
      const appointment = bookOne(state, ['service_snoring']);
      state.patients.at(-1).passportNumber = 'P12345678';
      const html = sheetFor(state, appointment.id);
      expect(html).toContain('P******78');
      expect(html).not.toContain('P12345678');
    });

    it('短證件在螢幕全部遮住、僅身分證列印完整；手機顯示完整', () => {
      const state = initialState();
      const appointment = bookOne(state, ['service_snoring']);
      const record = state.patients.at(-1);
      record.phone = '123';
      record.nationalId = 'AB12';
      const html = sheetFor(state, appointment.id);
      expect(html).toContain('>123</td>');
      expect(html).toContain('<span class="intake-print-only">AB12</span>');
      expect(html).toContain('<span class="intake-screen-only">****</span>');
    });

    // CSP 是 style-src 'self'：style 屬性會被整個擋掉，寬度必須走 class。
    it('不含任何 inline style 屬性', () => {
      const state = initialState();
      const appointment = bookOne(state, ['service_snoring']);
      expect(sheetFor(state, appointment.id)).not.toMatch(/\sstyle="/);
    });
  });
});

describe('工作臺語意 T2-WB-02', () => {
  const filtersAll = { status: 'all', kind: 'all', query: '' };

  it('療程欄顯示項目名稱，不顯示預約內部 ID', () => {
    const state: any = initialState();
    const appointment = createBooking(
      state,
      {
        slotId: openSlot(state, 'initial').id,
        patient: PATIENT_A,
        itemIds: ['service_snoring']
      },
      'admin_test_001'
    );
    const html = renderAppointments(state, filtersAll);
    expect(html).toContain(appointment.itemLabel);
    // 功能掛鉤（data-attributes、搜尋索引）保留，肉眼可見的裸 ID 移除。
    expect(html).toContain(`data-appointment-card="${appointment.id}"`);
    expect(html).not.toContain(`<span class="code">${appointment.id}</span>`);
  });

  // C1 伺服器清單只帶預約、不帶病患紀錄；國籍來自預約上的 intakeNationality。
  it('沒有病患紀錄時仍顯示預約上的國籍，病患紀錄的國籍不會蓋過它', () => {
    const state: any = initialState();
    const base = {
      slotId: 'slot_c1_nat',
      startsAt: '2030-01-02T04:00:00.000Z',
      bookingKind: 'initial',
      itemIds: ['service_snoring'],
      itemLabel: '止鼾',
      status: 'confirmed'
    };
    state.appointments.push(
      {
        ...base,
        id: 'appointment_c1_nat_1',
        patientId: 'patient_c1_only',
        intakeNationality: 'foreign'
      },
      { ...base, id: 'appointment_c1_nat_2', patientId: 'patient_c1_none' }
    );
    state.patients.push({
      id: 'patient_c1_none',
      name: '工作臺患者',
      phone: '0900000000',
      birthDate: '--05-20',
      nationality: 'domestic'
    });
    const html = renderAppointments(state, filtersAll);
    const row = (id: string) =>
      renderCardBody(
        state,
        state.appointments.find((item: any) => item.id === id)
      );
    expect(row('appointment_c1_nat_1')).toContain('<dt>國籍</dt><dd>外國</dd>');
    expect(row('appointment_c1_nat_2')).toContain('<dt>國籍</dt><dd>本國</dd>');
    // STAFF-LIST-PATIENT-DISPLAY-2026-11-23: staff lists show the full phone.
    expect(row('appointment_c1_nat_2')).toContain('0900000000');
    expect(html).toContain('工作臺患者');
    // N3-01: a bare month-day reads as an appointment date; label it and drop the zero.
    expect(row('appointment_c1_nat_2')).toContain(
      '<dt>生日</dt><dd>5月20日</dd>'
    );
  });

  it('C1 清單帶回全名與手機（沒有生日）時直接顯示全名與完整手機', () => {
    const state: any = initialState();
    state.patients.push({
      id: 'patient_c1_srv',
      name: '測試甲',
      phone: '0900000001'
    });
    state.appointments.push({
      id: 'appointment_c1_srv',
      patientId: 'patient_c1_srv',
      slotId: 'slot_c1_srv',
      startsAt: '2030-01-02T04:00:00.000Z',
      bookingKind: 'initial',
      itemIds: ['service_snoring'],
      itemLabel: '止鼾',
      status: 'confirmed',
      intakeNationality: 'domestic'
    });
    const html = renderAppointments(state, filtersAll);
    expect(html).toContain('測試甲');
    expect(html).toContain('0900000001');
    expect(renderCardBody(state, state.appointments.at(-1))).toContain(
      '<dt>國籍</dt><dd>本國</dd>'
    );
    expect(html).not.toContain('末 4 碼');
  });

  it('沒有病患紀錄時患者欄顯示（未留姓名），不印編號或整串雜湊', () => {
    const state: any = initialState();
    const patientId = 'e4f891aa00bb11cc22dd33ee44ff33ee';
    state.appointments.push({
      id: 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
      patientId,
      slotId: 'slot_c1_hash',
      startsAt: '2030-01-02T04:00:00.000Z',
      bookingKind: 'initial',
      itemIds: ['service_snoring'],
      itemLabel: '止鼾',
      status: 'confirmed'
    });
    const html = renderAppointments(state, filtersAll);
    expect(html).toContain('（未留姓名）');
    const visible = html.replace(/<[^>]*>/g, '');
    expect(visible).not.toMatch(/末 4 碼|[0-9a-f]{32}|_001|term_|409：/);
    expect(html).not.toContain(`>${patientId}<`);
  });

  it('回診待安排列不顯示來源 ID', () => {
    const state: any = initialState();
    state.patients.push({
      id: 'patient_wb02',
      name: '工作臺患者',
      birthDate: '1990-05-20'
    });
    state.appointments.push({
      id: 'appointment_wb02_followup',
      patientId: 'patient_wb02',
      startsAt: '2030-01-01T02:00:00.000Z',
      bookingKind: 'initial',
      itemIds: ['service_snoring'],
      itemLabel: '止鼾',
      status: 'completed'
    });
    state.followUps.push({
      appointmentId: 'appointment_wb02_followup',
      status: 'required',
      tags: [],
      dueDate: '2030-01-05',
      dueTime: '10:00'
    });
    const html = renderAppointments(state, filtersAll);
    expect(html).toContain('要回診');
    expect(html).not.toContain(
      '<span class="code">appointment_wb02_followup</span>'
    );
  });

  it('回診決策卡顯示項目，不顯示裸 ID', () => {
    const state: any = initialState();
    state.patients.push({ id: 'patient_wb02', name: '工作臺患者' });
    state.appointments.push({
      id: 'appointment_wb02_decision',
      patientId: 'patient_wb02',
      startsAt: '2030-01-01T02:00:00.000Z',
      bookingKind: 'initial',
      itemIds: ['service_snoring'],
      itemLabel: '止鼾',
      status: 'completed'
    });
    const html = renderFollowUps(state);
    expect(html).toContain('止鼾');
    expect(html).not.toContain('<span class="code">appointment_wb02_decision');
  });

  it('直接約回診時段只在角色同時能登錄回診與建立預約、且還沒約過時提供', () => {
    const build = (
      permissions: string[],
      scheduled = false,
      itemIds = ['a']
    ) => {
      const state: any = initialState();
      state.session = { account: state.workspace.accounts[0], permissions };
      state.appointments.push({
        id: 'appointment_slot',
        patientId: 'patient_slot',
        itemIds,
        status: 'completed'
      });
      if (scheduled)
        state.followUps.push({
          appointmentId: 'appointment_slot',
          status: 'required',
          scheduledAppointmentId: 'appointment_next'
        });
      return followUpAllowed(state, 'appointment_slot');
    };
    const both = [PERMISSIONS.MANAGE_FOLLOW_UP, PERMISSIONS.CREATE_BOOKING];
    expect(build(both)).toBe(true);
    expect(build([PERMISSIONS.MANAGE_FOLLOW_UP])).toBe(false);
    expect(build([PERMISSIONS.CREATE_BOOKING])).toBe(false);
    expect(build(both, true)).toBe(false);
    expect(build(both, false, [])).toBe(false);
  });

  it('summaryCounts 只算台北今天，與清單當日口徑一致', () => {
    const state: any = initialState();
    state.slots = [
      { id: 'slot_today_open', startsAt: '2030-01-01T02:00:00.000Z' },
      {
        id: 'slot_today_taken',
        startsAt: '2030-01-01T03:00:00.000Z',
        reservationId: 'appointment_taken'
      },
      { id: 'slot_tomorrow_open', startsAt: '2030-01-02T02:00:00.000Z' }
    ];
    state.patients.push({ id: 'patient_wb02', name: '工作臺患者' });
    const visit = (id: string, startsAt: string, status: string) => ({
      id,
      patientId: 'patient_wb02',
      startsAt,
      bookingKind: 'initial',
      itemLabel: '止鼾',
      status
    });
    state.appointments = [
      visit('a_today_confirmed', '2030-01-01T02:00:00.000Z', 'confirmed'),
      visit('a_tomorrow_confirmed', '2030-01-02T02:00:00.000Z', 'confirmed'),
      visit('a_today_completed', '2030-01-01T01:00:00.000Z', 'completed'),
      visit('a_past_completed', '2029-12-31T02:00:00.000Z', 'completed')
    ];
    expect(summaryCounts(state, '2030-01-01')).toEqual({
      available: 1,
      pending: 1,
      completed: 1
    });
    expect(isTodayWork(state, state.appointments[0], '2030-01-01')).toBe(true);
    expect(isTodayWork(state, state.appointments[1], '2030-01-01')).toBe(false);
  });
});

describe('a refused booking on the patient page', () => {
  it('O9 points every unexplained conflict to the counter, never the cause', () => {
    for (const reason of [undefined, 'PHONE_ACTIVE_BOOKING_LIMIT'])
      expect(
        submitFailureText({ code: 'CONFLICT', reason }, false, '原訊息')
      ).toBe('這次無法在網路上完成預約，請來電由櫃台協助。');
  });

  it('keeps the message for a lost slot and for any other failure', () => {
    expect(submitFailureText({ code: 'CONFLICT' }, true, '請另選時段。')).toBe(
      '請另選時段。'
    );
    expect(submitFailureText({ code: 'RATE_LIMITED' }, false, '請稍後。')).toBe(
      '請稍後。'
    );
  });
});
