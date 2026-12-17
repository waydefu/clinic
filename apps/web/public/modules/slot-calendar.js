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

/** 某個月第一個有時段的日子；整個月都沒有就停在 1 日。 */
export const firstDayIn = (m, ym) =>
  m.keys.find((key) => key.startsWith(ym)) ?? `${ym}-01`;

/** 清單樣式只看得到有時段的日子，方向鍵就在這些日子之間移動。 */
export function moveListed(date, key, m) {
  const back = key === 'ArrowLeft' || key === 'ArrowUp';
  if (!back && key !== 'ArrowRight' && key !== 'ArrowDown') return date;
  return m.keys[m.keys.indexOf(date) + (back ? -1 : 1)] ?? date;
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

/**
 * 由呼叫端在掛月曆前等它，不放在模組頂層：模組執行失敗會被瀏覽器永久記住，
 * 按「重試」就永遠拿到同一個錯誤。載入中的要求共用同一個結果，失敗就清掉讓下次重抓。
 */
let styles;
export function loadSlotCalendarStyles(documentRef = globalThis.document) {
  styles ??= requestStyles(documentRef).catch((error) => {
    styles = undefined;
    throw error;
  });
  return styles;
}

function requestStyles(documentRef) {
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

export function mountSlotCalendar(
  container,
  { slots, selectedSlotId, onSelect, optional = false }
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
    if (date === null) return '<span class="sc-blank"></span>';
    const count = m.days.get(date)?.length ?? 0;
    const label =
      count === 0
        ? `${dayLabel(date)}，沒有時段`
        : `${dayLabel(date)}，${count} 個時段`;
    const state = `${count === 0 ? ' is-empty' : ''}${date === view.selectedDay ? ' is-selected' : ''}`;
    return `<button class="sc-day${state}" type="button" data-sc-key="d${date}" data-slot-day="${date}" aria-label="${escapeHtml(label)}" aria-pressed="${date === view.selectedDay}"${count === 0 ? ' aria-disabled="true"' : ''} tabindex="${date === view.focusDate ? 0 : -1}"><span aria-hidden="true">${Number(date.slice(8))}<span class="sc-listed">（${WEEKDAYS[weekdayIndex(date)]}）</span></span><span class="sc-count" aria-hidden="true">${count === 0 ? '' : count}</span></button>`;
  };

  const timesHtml = () => {
    // 翻到別的月份就收起原本那天的時段：留著會讓人以為點的是眼前這個月。
    const list = view.selectedDay?.startsWith(view.ym)
      ? m.days.get(view.selectedDay)
      : undefined;
    if (list === undefined) {
      const month = `${Number(view.ym.slice(5))} 月`;
      return `<p class="sc-note">${
        !m.keys.some((key) => key.startsWith(view.ym))
          ? `${month}沒有可預約時段，請看其他月份。`
          : optional
            ? `不約可以直接儲存；要約，請先選 ${month}的日子。`
            : `請先選 ${month}的日子。`
      }</p>`;
    }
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
    if (slot === undefined) return '';
    const date = taipeiDate(slot.startsAt);
    return `已選：${Number(date.slice(0, 4))} 年 ${fullDayLabel(date)}${formatTime(slot.startsAt)}`;
  };

  // 「已選：…」是固定不重畫的 live region，選時段時才會被報讀。
  const body = document.createElement('div');
  body.className = 'sc';
  const picked = document.createElement('p');
  picked.className = 'sc-picked';
  picked.setAttribute('role', 'status');
  const clear = document.createElement('button');
  clear.className = 'button button-tertiary sc-clear';
  clear.type = 'button';
  clear.textContent = '不約時段';
  clear.hidden = true;
  // 監聽都掛在自己的節點上：同一個容器重新掛載時，舊的那份跟著離開。
  container.replaceChildren(body, picked);
  if (optional) container.append(clear);

  const focusedDay = () => body.querySelector('[data-slot-day][tabindex="0"]');
  // 清單樣式（slot-calendar.css 的窄版）只列可約日期，星期列也收起來。
  const listed = () =>
    getComputedStyle(body.querySelector('.sc-weekday')).display === 'none';
  const choose = (slotId) => {
    current = { ...current, selectedSlotId: slotId };
    render();
    onSelect(slotId ?? '');
  };
  clear.addEventListener('click', () => {
    choose(undefined);
    // 按鈕收起來了，焦點還給月曆，不掉到頁首。
    container
      .querySelector('[data-slot-day][tabindex="0"]')
      ?.focus({ preventScroll: true });
  });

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
    clear.hidden = current.selectedSlotId === undefined;
    // 重畫只是換掉同一顆按鈕，不捲動：否則換月時按鈕會離開手指的位置。
    if (active !== undefined)
      container
        .querySelector(`[data-sc-key="${CSS.escape(active)}"]`)
        ?.focus({ preventScroll: true });
  };

  const goTo = (ym, focusDate) => {
    view = { ...view, ym, focusDate };
    render();
  };

  body.addEventListener('click', (event) => {
    if (m === undefined) return;
    const step = event.target.closest('[data-sc-step]');
    if (step !== null) {
      const ym = shiftMonth(view.ym, Number(step.dataset.scStep));
      if (ym >= m.first && ym <= m.last) goTo(ym, firstDayIn(m, ym));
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
    const slotId = chip.dataset.selectSlot;
    // 可以不選的地方，再點一次已選的時段就取消。
    choose(optional && slotId === current.selectedSlotId ? undefined : slotId);
  });

  body.addEventListener('change', (event) => {
    if (m === undefined || !event.target.matches('[data-sc-month]')) return;
    goTo(event.target.value, firstDayIn(m, event.target.value));
  });
  body.addEventListener('keydown', (event) => {
    const day = event.target.closest?.('[data-slot-day]');
    if (m === undefined || day === null || day === undefined) return;
    const next = listed()
      ? moveListed(day.dataset.slotDay, event.key, m)
      : moveFocus(day.dataset.slotDay, event.key, m);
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
      // 焦點那一天沒有時段：清單樣式會把它收起來，鍵盤就進不了日期，所以換到有時段
      // 的日子，焦點跟著走。七欄樣式可以走到空日子，使用者正停在那裡就不搬動。
      const onDay = document.activeElement === focusedDay();
      const stay = m.days.has(view.focusDate) || (onDay && !listed());
      const focusDate = stay ? view.focusDate : firstDayIn(m, view.ym);
      view = {
        ym: keepMonth && !chosenChanged ? view.ym : fresh.ym,
        focusDate: keepMonth && !chosenChanged ? focusDate : fresh.focusDate,
        selectedDay:
          m.days.has(view.selectedDay) && !chosenChanged
            ? view.selectedDay
            : fresh.selectedDay
      };
      render();
      if (onDay && !stay) focusedDay()?.focus({ preventScroll: true });
    }
  };
}
