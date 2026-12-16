import { icon } from './icons.js';
import { taipeiDate } from './taipei-time.js';
import { assertRenderable } from './trusted-html.js';
import { escapeHtml, formatTime } from './ui-format.js';

/**
 * 選時段的月曆：先選日期，再選當天的時段。
 *
 * 只在櫃台打開「建立預約」或「改期」時才以動態 import 載入，不進首頁的
 * 初始載入。日期一律是台北日期（YYYY-MM-DD），整個檔案只用字串與 UTC 運算，
 * 不碰本機時區。週一起始，與 week-view.js 的週檢視一致。
 */

const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];
const pad = (n) => String(n).padStart(2, '0');
const utc = (date) => new Date(`${date}T00:00:00Z`);

export function addDays(date, days) {
  const next = utc(date);
  next.setUTCDate(next.getUTCDate() + days);
  return next.toISOString().slice(0, 10);
}

export function shiftMonth(ym, months) {
  const [year, month] = ym.split('-').map(Number);
  const total = year * 12 + month - 1 + months;
  return `${Math.floor(total / 12)}-${pad((total % 12) + 1)}`;
}

const daysInMonth = (ym) => {
  const [year, month] = ym.split('-').map(Number);
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
};

/** 週一為 0、週日為 6。 */
export const weekdayIndex = (date) => (utc(date).getUTCDay() + 6) % 7;

/** 依台北日期分組，每天的時段由早到晚。 */
export function groupByDay(slots) {
  const days = new Map();
  for (const slot of slots) {
    const key = taipeiDate(slot.startsAt);
    days.set(key, [...(days.get(key) ?? []), slot]);
  }
  for (const list of days.values())
    list.sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
  return days;
}

/** 一個月的格子：前面補空白到週一，null 是空格。 */
export function monthCells(ym) {
  const first = `${ym}-01`;
  return [
    ...Array.from({ length: weekdayIndex(first) }, () => null),
    ...Array.from(
      { length: daysInMonth(ym) },
      (_, index) => `${ym}-${pad(index + 1)}`
    )
  ];
}

/**
 * 鍵盤移動：方向鍵動一天或一週，PageUp／PageDown 動一個月。
 * 走出可約的月份範圍就停在原地。
 */
export function moveFocus(date, key, bounds) {
  const ym = date.slice(0, 7);
  let next;
  if (key === 'ArrowLeft') next = addDays(date, -1);
  else if (key === 'ArrowRight') next = addDays(date, 1);
  else if (key === 'ArrowUp') next = addDays(date, -7);
  else if (key === 'ArrowDown') next = addDays(date, 7);
  else if (key === 'PageUp' || key === 'PageDown') {
    const month = shiftMonth(ym, key === 'PageUp' ? -1 : 1);
    next = `${month}-${pad(Math.min(Number(date.slice(8)), daysInMonth(month)))}`;
  } else return date;
  const nextMonth = next.slice(0, 7);
  return nextMonth < bounds.first || nextMonth > bounds.last ? date : next;
}

const dayLabel = (date) =>
  `${Number(date.slice(5, 7))} 月 ${Number(date.slice(8))} 日`;
const fullDayLabel = (date) =>
  `${dayLabel(date)}（週${WEEKDAYS[weekdayIndex(date)]}）`;

/** 沒有時段時回傳 undefined；其餘是畫面需要的月份範圍與每天的時段。 */
export function model(slots) {
  const days = groupByDay(slots);
  const keys = [...days.keys()].sort();
  if (keys.length === 0) return undefined;
  return {
    days,
    keys,
    first: keys[0].slice(0, 7),
    last: keys[keys.length - 1].slice(0, 7)
  };
}

/** 打開時停在哪個月、哪一天：已選的時段優先，其次第一個有時段的日子。 */
export function opening(m, selectedSlotId, slots) {
  const chosen = slots.find((slot) => slot.id === selectedSlotId);
  const day = chosen === undefined ? undefined : taipeiDate(chosen.startsAt);
  return {
    ym: (day ?? m.keys[0]).slice(0, 7),
    focusDate: day ?? m.keys[0],
    selectedDay: day
  };
}

function loadSlotCalendarStyles(documentRef = globalThis.document) {
  if (documentRef.querySelector('link[data-slot-calendar-style]'))
    return Promise.resolve();
  const stylesheet = documentRef.createElement('link');
  stylesheet.rel = 'stylesheet';
  stylesheet.href = '../slot-calendar.css';
  stylesheet.dataset.slotCalendarStyle = '';
  return new Promise((resolve, reject) => {
    stylesheet.addEventListener('load', resolve, { once: true });
    stylesheet.addEventListener(
      'error',
      () => {
        stylesheet.remove();
        reject(new Error('時段月曆的樣式目前無法載入'));
      },
      { once: true }
    );
    documentRef.head.append(stylesheet);
  });
}

// 樣式隨模組一起載入：動態 import 會等到這裡完成，失敗時呼叫端一併顯示重試。
if (typeof document !== 'undefined') await loadSlotCalendarStyles();

export function mountSlotCalendar(
  container,
  { slots, selectedSlotId, onSelect }
) {
  let current = { slots, selectedSlotId };
  let m = model(slots);
  let view = m === undefined ? {} : opening(m, selectedSlotId, slots);

  const monthOptions = () => {
    const options = [];
    for (let ym = m.first; ym <= m.last; ym = shiftMonth(ym, 1)) {
      const has = m.keys.some((key) => key.startsWith(ym));
      options.push(
        `<option value="${ym}"${ym === view.ym ? ' selected' : ''}>${Number(ym.slice(0, 4))} 年 ${Number(ym.slice(5))} 月${has ? '' : '（沒有時段）'}</option>`
      );
    }
    return options.join('');
  };

  const dayCell = (date) => {
    if (date === null) return '<span></span>';
    const count = m.days.get(date)?.length ?? 0;
    const label =
      count === 0
        ? `${dayLabel(date)}，沒有時段`
        : `${dayLabel(date)}，${count} 個時段`;
    const state = `${count === 0 ? ' is-empty' : ''}${date === view.selectedDay ? ' is-selected' : ''}`;
    return `<button class="sc-day${state}" type="button" data-sc-key="d${date}" data-slot-day="${date}" aria-label="${escapeHtml(label)}" aria-pressed="${date === view.selectedDay}"${count === 0 ? ' aria-disabled="true"' : ''} tabindex="${date === view.focusDate ? 0 : -1}"><span aria-hidden="true">${Number(date.slice(8))}</span><span class="sc-count" aria-hidden="true">${count === 0 ? '' : count}</span></button>`;
  };

  const timesHtml = () => {
    const list = m.days.get(view.selectedDay);
    if (list === undefined)
      return '<p class="sc-note">請先選一個有時段的日子。</p>';
    const chips = list
      .map((slot) => {
        const selected = slot.id === current.selectedSlotId;
        return `<button class="slot-chip${selected ? ' is-selected' : ''}" type="button" data-sc-key="s${escapeHtml(slot.id)}" data-select-slot="${escapeHtml(slot.id)}" aria-pressed="${selected}">${escapeHtml(formatTime(slot.startsAt))}${selected ? `<span class="slot-chip-mark" aria-hidden="true">${icon('check')}</span>` : ''}</button>`;
      })
      .join('');
    return `<h4 class="sc-times-title">${escapeHtml(fullDayLabel(view.selectedDay))}</h4><div class="slot-chip-row">${chips}</div>`;
  };

  const pickedText = () => {
    const slot = current.slots.find((s) => s.id === current.selectedSlotId);
    return slot === undefined
      ? '還沒選時段。'
      : `已選：${fullDayLabel(taipeiDate(slot.startsAt))}${formatTime(slot.startsAt)}`;
  };

  // 「已選：…」是固定不重畫的 live region，選時段時才會被報讀。
  const body = document.createElement('div');
  body.className = 'sc';
  const picked = document.createElement('p');
  picked.className = 'sc-picked';
  picked.setAttribute('role', 'status');
  container.replaceChildren(body, picked);

  const render = () => {
    const active = container.contains(document.activeElement)
      ? document.activeElement.dataset.scKey
      : undefined;
    if (m === undefined) {
      body.innerHTML = assertRenderable(
        '<p class="sc-note">目前沒有可預約時段。</p>'
      );
      picked.textContent = '';
      return;
    }
    const nav = (step, name, text) =>
      `<button class="sc-nav-button" type="button" data-sc-key="${name}" data-sc-step="${step}" aria-label="${text}"${shiftMonth(view.ym, step) < m.first || shiftMonth(view.ym, step) > m.last ? ' aria-disabled="true"' : ''}>${step < 0 ? '‹' : '›'}</button>`;
    body.innerHTML = assertRenderable(
      `<div class="sc-nav">${nav(-1, 'prev', '上一個月')}<select class="sc-month" data-sc-key="month" data-sc-month aria-label="年份與月份">${monthOptions()}</select>${nav(1, 'next', '下一個月')}</div><div class="sc-grid" role="group" aria-label="${view.ym.slice(0, 4)} 年 ${Number(view.ym.slice(5))} 月，選日期">${WEEKDAYS.map((name) => `<span class="sc-weekday" aria-hidden="true">${name}</span>`).join('')}${monthCells(view.ym).map(dayCell).join('')}</div><p class="sc-legend" aria-hidden="true">日期下的數字是當天還能約的時段數。</p><div class="sc-times">${timesHtml()}</div>`
    );
    picked.textContent = pickedText();
    if (active !== undefined)
      container.querySelector(`[data-sc-key="${CSS.escape(active)}"]`)?.focus();
  };

  const goTo = (ym, focusDate) => {
    view = { ...view, ym, focusDate };
    render();
  };

  container.addEventListener('click', (event) => {
    if (m === undefined) return;
    const step = event.target.closest('[data-sc-step]');
    if (step !== null) {
      const ym = shiftMonth(view.ym, Number(step.dataset.scStep));
      if (ym >= m.first && ym <= m.last) goTo(ym, `${ym}-01`);
      return;
    }
    const day = event.target.closest('[data-slot-day]');
    if (day !== null) {
      if (!m.days.has(day.dataset.slotDay)) return;
      view = {
        ...view,
        selectedDay: day.dataset.slotDay,
        focusDate: day.dataset.slotDay
      };
      render();
      return;
    }
    const chip = event.target.closest('[data-select-slot]');
    if (chip === null) return;
    current = { ...current, selectedSlotId: chip.dataset.selectSlot };
    render();
    onSelect(current.selectedSlotId);
  });

  container.addEventListener('change', (event) => {
    if (m === undefined || !event.target.matches('[data-sc-month]')) return;
    goTo(event.target.value, `${event.target.value}-01`);
  });
  container.addEventListener('keydown', (event) => {
    const day = event.target.closest?.('[data-slot-day]');
    if (m === undefined || day === null || day === undefined) return;
    const next = moveFocus(day.dataset.slotDay, event.key, m);
    if (next === day.dataset.slotDay) return;
    event.preventDefault();
    goTo(next.slice(0, 7), next);
    // 換月之後焦點要跟著新的日期，不留在已被換掉的格子上。
    container.querySelector(`[data-slot-day="${next}"]`)?.focus();
  });

  render();
  return {
    update(next) {
      // 只有呼叫端指定了不同的已選時段才跳過去；每 2 分鐘的重新整理傳同一個
      // 值進來，不能把櫃台翻到一半的月份拉回去。
      const chosenChanged =
        next.selectedSlotId !== undefined &&
        next.selectedSlotId !== current.selectedSlotId;
      current = { ...current, ...next };
      m = model(current.slots);
      if (m === undefined) {
        view = {};
        render();
        return;
      }
      const fresh = opening(m, current.selectedSlotId, current.slots);
      const keepMonth =
        view.ym !== undefined && view.ym >= m.first && view.ym <= m.last;
      view = {
        ym: keepMonth && !chosenChanged ? view.ym : fresh.ym,
        focusDate:
          keepMonth && !chosenChanged ? view.focusDate : fresh.focusDate,
        selectedDay:
          m.days.has(view.selectedDay) && !chosenChanged
            ? view.selectedDay
            : fresh.selectedDay
      };
      render();
    }
  };
}
