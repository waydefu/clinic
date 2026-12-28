import { readFileSync } from 'node:fs';
import {
  APPOINTMENT_STATUS_LABELS as DOMAIN_LABELS,
  toBusinessExportRow,
  withCalendarStatusPrefix
} from '@beauessence/domain';
import { describe, expect, it } from 'vitest';

import {
  renderAppointments,
  STATUS_ROW
} from '../public/modules/admin-view.js';
import { renderCardBody } from '../public/modules/appointment-card.js';
import { APPOINTMENT_STATUS_LABELS as WEB_LABELS } from '../public/modules/constants.js';
import { initialState } from '../public/modules/state-schema.js';
import { renderWeek } from '../public/modules/week-page.js';

// 固定的遠未來日期：不會變成「未到」，也不依賴今天。2029-12-31 是週一。
const NOW = Date.parse('2030-01-02T11:00:00+08:00');
const stateWith = (status: string): any => {
  const state: any = initialState();
  state.patients.push({ id: 'patient_a', name: '合成客人' });
  state.appointments.push({
    id: 'appointment_a',
    patientId: 'patient_a',
    startsAt: '2030-01-02T06:00:00.000Z',
    bookingKind: 'initial',
    status,
    itemLabel: ''
  });
  return state;
};
const listWord = (status: string) =>
  /class="appt-status[^>]*>.*?<\/span><span>([^<]*)<\/span>/s.exec(
    renderAppointments(
      stateWith(status),
      { status: 'all', kind: 'all', query: '' },
      undefined,
      undefined,
      undefined,
      { now: NOW }
    )
  )?.[1];
const week = (status: string, compact: boolean) =>
  renderWeek(stateWith(status), '2029-12-31', {
    today: '2030-01-02',
    now: NOW,
    compact
  });

// 網頁那份因首頁大小預算不能 import domain；兩份逐鍵相同，CSV 與工作臺才不會各說各話。
describe('appointment status labels', () => {
  it('keeps the workbench copy identical to the domain export', () => {
    expect(DOMAIN_LABELS).toEqual(WEB_LABELS);
  });

  // 負責人 2026-12-23（issue 927）：員工畫面用短字，匯出檔跟著畫面。
  it('用短的說法', () => {
    expect(WEB_LABELS).toMatchObject({
      confirmed: '已約',
      completed: '已完成',
      follow_up_required: '要回診'
    });
  });

  // 負責人 2026-12-23（NO-SHOW-SPLIT-2026-12-23）：未到是系統看時間顯示的，爽約是櫃台確認的。
  it('no_show 在畫面、匯出檔與日曆標題都是爽約，overdue 是未到', () => {
    expect(listWord('no_show')).toBe('爽約');
    expect(toBusinessExportRow({ status: 'no_show' })['status']).toBe('爽約');
    expect(withCalendarStatusPrefix('no_show', '合成標題')).toBe(
      '爽約｜合成標題'
    );
    expect(STATUS_ROW.overdue[0]).toBe('未到');
    const at = (seconds: number) =>
      renderAppointments(
        stateWith('confirmed'),
        { status: 'all', kind: 'all', query: '' },
        undefined,
        undefined,
        undefined,
        { now: Date.parse('2030-01-02T06:00:00.000Z') + seconds * 1000 }
      );
    expect(at(1799)).toContain('<span>已約</span>');
    expect(at(1801)).toContain('<span>未到</span>');
  });

  // 「要求取消」不再是一種狀態（2026-12-17）：工作臺把舊資料當成已約，匯出照原值寫。
  const statuses = Object.entries<string>(WEB_LABELS).filter(
    ([status]) => status !== 'cancellation_requested'
  );

  it.each(statuses)('找預約、本週與匯出檔寫同一個詞：%s', (status, label) => {
    expect(listWord(status)).toBe(label);
    // 桌機週曆上面那一行說明、每一格的讀法，和手機清單的字。已取消的本週不畫。
    if (status !== 'cancelled') {
      const grid = week(status, false);
      expect(grid).toContain(`，${label}"`);
      const key = grid.split('<ul class="wk-key"')[1]!.split('</ul>')[0]!;
      expect(key.replace(/<svg.*?<\/svg>/gs, '')).toContain(
        `</span>${label}</li>`
      );
      expect(week(status, true).replace(/<svg.*?<\/svg>/gs, '')).toMatch(
        new RegExp(`class="wk-status[^>]*>.*?</span>${label}</span>`, 's')
      );
    }
    expect(toBusinessExportRow({ status })['status']).toBe(label);
  });

  it('舊資料的「要求取消」在清單與本週都寫成已約', () => {
    expect(listWord('cancellation_requested')).toBe(WEB_LABELS.confirmed);
    expect(week('cancellation_requested', false)).toContain(
      `，${WEB_LABELS.confirmed}"`
    );
  });

  it('展開的卡片提到狀態時也用同一個詞', () => {
    const card = (status: string) => {
      const state = stateWith(status);
      return renderCardBody(state, state.appointments[0]);
    };
    expect(card('arrived').replaceAll(/<[^>]*>/g, '')).toContain(
      '不改回改回還沒到診'
    );
    expect(card('cancellation_requested')).toContain(
      `現在當成${WEB_LABELS.confirmed}；`
    );
  });

  // 篩選選單是寫在 index.html 的靜態字，不經過共用表，所以在這裡對。
  it('找預約的狀態篩選和列上同一個詞', () => {
    const html = readFileSync(
      new URL('../public/index.html', import.meta.url),
      'utf8'
    );
    const filter = html
      .split('id="appointment-status-filter"')[1]!
      .split('</select>')[0]!;
    const options = Object.fromEntries(
      [...filter.matchAll(/<option value="(\w+)">([^<]*)</g)].map(
        ([, value, text]) => [value, text]
      )
    );
    for (const status of [
      'confirmed',
      'arrived',
      'completed',
      'cancelled',
      'no_show'
    ] as const)
      expect(options[status], status).toBe(WEB_LABELS[status]);
    expect(options['overdue']).toBe(STATUS_ROW.overdue[0]);
  });
});
