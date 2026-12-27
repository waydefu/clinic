import { PhoneSchema } from '@beauessence/contracts';
import { describe, expect, it } from 'vitest';

import {
  managedCardHtml,
  returnInviteHtml
} from '../public/modules/patient-booking-cards.js';
import { patientRescheduleTargets } from '../public/modules/patient-booking-management.js';
import { lookupPhones } from '../public/modules/patient-app/lookup-phone.js';
// @ts-expect-error — the repository gate is plain ESM with no type declarations.
import { sourceWithParts } from '../../../scripts/web-merge.mjs';

const NOW = Date.parse('2026-12-11T02:00:00Z');
const appointment = {
  id: 'appointment_test_001',
  startsAt: '2026-12-18T06:00:00Z',
  status: 'confirmed',
  bookingKind: 'follow_up',
  itemLabel: '一般門診',
  slotId: 'slot_old'
};
const options = {
  state: undefined,
  canManage: true,
  busy: false,
  nowMs: NOW
};

// OWNER-ANSWERS-2026-12-27：手機自動填入的 886 本國手機先換成 09 開頭查，再用他打的查。
describe('return lookup phone', () => {
  it.each([
    ['+886912345678', '0912345678', '+886912345678'],
    ['886 912-345-678', '0912345678', '+886912345678'],
    ['(+886) 912.345.678', '0912345678', '+886912345678'],
    ['＋８８６９１２３４５６７８', '0912345678', '+886912345678'],
    ['0912345678', '0912345678'],
    // 外國號碼、市話、少一碼、多一碼、夾了文字的都原樣送出，只查一次。
    ['+1 415-555-0100', '+1 415-555-0100'],
    ['+886 2 2577 1314', '+886 2 2577 1314'],
    ['886 912-345-67', '886 912-345-67'],
    ['+886 0912 345 678', '+886 0912 345 678'],
    ['分機 886912345678', '分機 886912345678'],
    ['', ''],
    // 伺服器不收的寫法先整理，不然會說成「找不到」。
    ['0912.345.678', '0912345678'],
    ['\u202a0912\u200b345678\u202c', '0912345678'],
    ['０９１２－３４５－６７８', '0912-345-678'],
    ['+1.415.555.0100', '+14155550100']
  ])('%j → %j %j', (typed, ...asked) => {
    expect(lookupPhones(typed)).toEqual(asked);
    // 整理過的都是伺服器收的寫法。
    for (const phone of asked.filter((sent) => sent !== '' && sent !== typed))
      expect(PhoneSchema.safeParse(phone).success).toBe(true);
  });
});

describe('return invite card', () => {
  it('names the masked patient and the Taipei due date', () => {
    const html = returnInviteHtml({
      maskedName: '王○傑',
      followUpDueAt: '2026-12-19T16:15:00.000Z'
    });
    expect(html).toContain('王○傑，醫師建議 12月20日前回診。');
    expect(html).toContain('data-return-book');
  });

  it('still reads correctly when an older API sends neither field', () => {
    expect(returnInviteHtml({})).toContain(
      '已確認身分，醫師請您回診，請選一個時段預約。'
    );
  });

  it('escapes the name', () => {
    expect(returnInviteHtml({ maskedName: '<b>○' })).not.toContain('<b>');
  });
});

describe('managed booking card', () => {
  it('shows the masked name, status, kind and a cancel button, no booking code', () => {
    const html = managedCardHtml(
      { ...appointment, maskedName: '王○傑' },
      options
    );
    for (const text of ['王○傑', '預約成立', '回診 · 一般門診'])
      expect(html).toContain(text);
    expect(html).not.toMatch(/末碼|class="code/);
    expect(html).toContain('data-managed-cancel="appointment_test_001"');
    expect(html).not.toContain('data-managed-reschedule');
  });

  it.each([
    ['confirmed', '預約成立'],
    ['completed', '已完成到診'],
    ['follow_up_required', '待安排回診'],
    ['cancellation_requested', '取消處理中'],
    ['no_show', '未到']
  ])('客人看到的說法不跟著工作臺改短：%s', (status, label) => {
    expect(managedCardHtml({ ...appointment, status }, options)).toContain(
      label
    );
  });

  it('explains when there is no other slot to move to', () => {
    const taken = {
      id: 'slot_taken',
      kind: 'follow_up',
      startsAt: '2026-12-19T06:00:00Z',
      reservationId: 'reservation_1'
    };
    const none = { ...options, state: { slots: [taken] } };
    expect(managedCardHtml(appointment, none)).toContain(
      '沒有別的時段可改。先別取消，'
    );
    // 資料還沒載入、時段讀取失敗，或不能線上管理時，不能說「沒有時段」。
    expect(
      managedCardHtml(appointment, { ...options, state: { slots: [] } })
    ).not.toContain('別的時段可改');
    expect(managedCardHtml(appointment, options)).not.toContain('別的時段可改');
    expect(
      managedCardHtml(appointment, { ...none, canManage: false })
    ).not.toContain('別的時段可改');
  });

  it('lists other open slots of the same kind once the data is loaded', () => {
    const slot = { kind: 'follow_up', startsAt: '2026-12-19T06:00:00Z' };
    const state = {
      slots: [
        { ...slot, id: 'slot_new' },
        { ...slot, id: 'slot_old' },
        { ...slot, id: 'slot_taken', reservationId: 'r1' },
        { ...slot, id: 'slot_initial', kind: 'initial' }
      ]
    };
    expect(
      patientRescheduleTargets(state, appointment, NOW).map((item) => item.id)
    ).toEqual(['slot_new']);
    const html = managedCardHtml(appointment, { ...options, state });
    expect(html).toContain('data-managed-reschedule="appointment_test_001"');
    expect(html).not.toContain('data-managed-reschedule-slot');
    // 按了「改期」：月曆的位置出現，取消鍵先收起來，免得按錯。
    const picking = managedCardHtml(appointment, {
      ...options,
      state,
      picking: true
    });
    expect(picking).toContain(
      'data-managed-reschedule-slot="appointment_test_001"'
    );
    expect(picking).not.toContain('data-managed-cancel');
    // 送出中：不能再挑，改期與取消都停用。
    const busy = managedCardHtml(appointment, {
      ...options,
      state,
      picking: true,
      busy: true
    });
    expect(busy).not.toContain('data-managed-reschedule-slot');
    expect(busy.match(/ disabled>/g)).toHaveLength(2);
  });

  it('offers the phone instead of buttons without a usable identity', () => {
    const html = managedCardHtml(appointment, { ...options, canManage: false });
    expect(html).toContain('href="tel:');
    expect(html).not.toContain('data-managed-cancel');
  });

  it('keeps the patient wording for a pending cancellation', () => {
    const html = managedCardHtml(
      { ...appointment, status: 'cancellation_requested' },
      options
    );
    expect(html).toContain('取消處理中');
  });
});

// 卡片只在查詢或建立預約後才需要；靜態匯入會讓首屏多下載約 0.5 KiB。
it('the booking page loads the cards on demand only', () => {
  const source = sourceWithParts('patient-app.js');
  expect(source).toContain(
    "await import('./modules/patient-managed-actions.js')"
  );
  expect(source).not.toMatch(
    /from '\.(\/modules|\.)\/patient-(booking-cards|managed-actions)\.js'/
  );
});
