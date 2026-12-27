import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { phraseBreaks } from '../public/modules/ui-format.js';
import {
  headcount,
  noShowText,
  renderNextUp,
  renderToday,
  renderTodaySummary
} from '../public/modules/admin-view.js';
import { followUpQueues } from '../public/modules/contact-view-model.js';
import { initialState } from '../public/modules/state-schema.js';
import { syncText } from '../public/modules/workbench-sync.js';

// 今天頁的位數、收起來的已結束、沒有預約時的畫面，與「現在更新不了」那一塊的字。
// 台北 2030-01-02（三）12:00。
const NOW = Date.parse('2030-01-02T04:00:00.000Z');
const at = (time: string, day = '2030-01-02') =>
  new Date(`${day}T${time}:00+08:00`).toISOString();

const PEOPLE = ['王美玲', '張家豪', '李佩珊', '劉建國', '陳小安'];
function stateWith(...rows: [string, string][]): any {
  const state: any = initialState();
  state.appointments = [];
  state.slots = [];
  rows.forEach(([time, status], index) => {
    state.patients.push({ id: `patient_${index}`, name: PEOPLE[index] });
    state.appointments.push({
      id: `appointment_${index}`,
      patientId: `patient_${index}`,
      startsAt: at(time),
      bookingKind: 'initial',
      status,
      itemLabel: ''
    });
  });
  return state;
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
});
afterEach(() => vi.useRealTimers());

describe('今天幾位', () => {
  it('取消與爽約都不算進位數，爽約另外寫', () => {
    expect(
      headcount(['confirmed', 'completed', 'no_show', 'cancelled'])
    ).toEqual({ total: 2, noShow: 1 });
    expect(noShowText(1)).toBe('，另有爽約\u00a01');
    expect(noShowText(0)).toBe('');
    const text = renderTodaySummary(
      stateWith(
        ['10:00', 'completed'],
        ['10:30', 'no_show'],
        ['14:00', 'confirmed']
      )
    ).replace(/<[^>]+>/g, '');
    expect(text).toContain(
      '2\u00a0位，看完\u00a01，在等\u00a00，另有爽約\u00a01'
    );
  });
});

describe('已結束的收成一行', () => {
  const state = stateWith(
    ['10:00', 'completed'],
    ['10:30', 'no_show'],
    ['11:00', 'cancelled'],
    ['14:00', 'confirmed']
  );
  it('平常收著，寫幾位；裡面每一筆都還在，其他人不在裡面', () => {
    const html = renderToday(state);
    expect(html).toContain(
      '<details data-ended><summary><span>已結束 3\u00a0位'
    );
    const fold = html.slice(
      html.indexOf('<details'),
      html.indexOf('</details>')
    );
    for (const name of ['王美玲', '張家豪', '李佩珊'])
      expect(fold).toContain(name);
    expect(fold).not.toContain('劉建國');
    expect(html).toContain('劉建國');
  });
  it('員工按過的、裡面有展開中的那一筆、或今天都看完了，就是打開的', () => {
    const open = '<details data-ended open>';
    expect(renderToday(state, { endedOpen: true })).toContain(open);
    expect(
      renderToday(state, { endedOpen: false, openId: 'appointment_1' })
    ).toContain(open);
    expect(renderToday(stateWith(['10:00', 'completed']))).toContain(open);
    expect(
      renderToday(stateWith(['10:00', 'completed']), { endedOpen: false })
    ).not.toContain(open);
  });
  it('收起來的人還有事沒做，就在那一行寫出件數，算法和回診頁同一個', () => {
    const line = (todo: any) =>
      /<summary>(.*?)<\/summary>/
        .exec(renderToday(todo))![1]
        .replace(/<[^>]+>/g, '')
        .replaceAll('\u00a0', ' ');
    const todo = stateWith(
      ['10:00', 'completed'],
      ['10:30', 'completed'],
      ['11:00', 'no_show'],
      ['14:00', 'confirmed']
    );
    todo.followUps = [
      { appointmentId: 'appointment_0', status: 'not_required' }
    ];
    expect(line(todo)).toBe('已結束 3 位（1 位還沒登錄回診）');
    expect(followUpQueues(todo).unregistered).toHaveLength(1);
    todo.appointments[2].identityReviewRequired = true;
    expect(line(todo)).toBe('已結束 3 位（1 位還沒登錄回診，1 位待櫃台確認）');
    // 還沒看的人的待辦在他自己那一列，不算進來。
    todo.appointments[3].identityReviewRequired = true;
    todo.followUps.push({
      appointmentId: 'appointment_1',
      status: 'not_required'
    });
    expect(line(todo)).toBe('已結束 3 位（1 位待櫃台確認）');
    todo.appointments[2].identityReviewRequired = false;
    expect(line(todo)).toBe('已結束 3 位');
  });
  it('沒有已結束的就沒有這一行', () => {
    expect(renderToday(stateWith(['14:00', 'confirmed']))).not.toContain(
      '已結束'
    );
  });
});

describe('今天沒有預約', () => {
  it('大字寫今天沒有預約，小字寫日期與可約幾個時段，摘要和清單不再說一次', () => {
    const state = stateWith(['11:00', 'cancelled']);
    state.slots = [
      { id: 'slot_a', kind: 'initial', startsAt: at('14:00') },
      { id: 'slot_b', kind: 'initial', startsAt: at('14:30') }
    ];
    const html = renderNextUp(state, NOW);
    expect(html).toContain('<strong>今天<wbr>沒有預約</strong>');
    expect(html).toContain(`<span>${phraseBreaks('1月2日（三）')}</span>`);
    expect(html).toContain('<span>可約 2 個時段</span>');
    expect(html).not.toContain('is-banner');
    expect(renderTodaySummary(state)).not.toContain('位');
  });
  it('公休日寫「今天沒有門診」，沒有空時段就不寫那一行', () => {
    const monday = Date.parse('2029-12-31T04:00:00.000Z');
    vi.setSystemTime(monday);
    const html = renderNextUp(stateWith(), monday);
    expect(html).toContain('<strong>今天<wbr>沒有門診</strong>');
    expect(html.replace(/<[^>]+>/g, '')).not.toContain('還可約');
    expect(html).not.toContain('<span></span>');
  });
  it('只剩爽約的那天不是沒有預約', () => {
    const html = renderNextUp(stateWith(['10:30', 'no_show']), NOW);
    expect(html).toContain('今天沒有下一位了。');
    expect(html).not.toContain('data-clear');
  });
});

describe('更新不了的時候', () => {
  const read = Date.parse(at('11:05'));
  it('寫明畫面上是幾點的資料，不是今天讀的連日期一起寫', () => {
    expect(syncText({ ok: true, at: read, waiting: false })).toBe(
      '資料更新於 11:05'
    );
    expect(syncText({ ok: false, at: read, waiting: false })).toBe(
      '這是 11:05 的資料，可能不是最新的。'
    );
    expect(syncText({ ok: false, at: read - 86_400_000, waiting: false })).toBe(
      '這是 1月1日（二）11:05 的資料，可能不是最新的。'
    );
  });
  it('從沒讀到過就不寫時間', () => {
    expect(syncText({ ok: false, at: 0, waiting: false })).toBe('');
  });
});
