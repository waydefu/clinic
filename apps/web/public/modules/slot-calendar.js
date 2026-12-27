import { icon } from './icons.js';
import { styleWhenFree } from './press.js';
import { taipeiDate, taipeiTodayDate } from './taipei-time.js';
import { assertRenderable } from './trusted-html.js';
import { dayLabel, escapeHtml, formatTime, phraseBreaks } from './ui-format.js';

/**
 * 選時段的月曆：先選日期，再選當天的時段。
 *
 * 只在櫃台打開「建立預約」或「改期」時才以動態 import 載入，不進首頁的
 * 初始載入。日期一律是台北日期（YYYY-MM-DD），整個檔案只用字串與 UTC 運算，
 * 不碰本機時區。週日起始，照負責人選的樣稿。
 */

const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];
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

/** 週日為 0、週六為 6。 */
export const weekdayIndex = (date) => utc(date).getUTCDay();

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

/** 一個月的格子：前面補空白到週日，null 是空格。 */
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

/** 「12月18日（五）」；不是今年就加上年份，隔年的同一天才不會看錯。 */
export function dayText(date, today = taipeiTodayDate()) {
  const year = date.slice(0, 4) === today.slice(0, 4) ? '' : date.slice(0, 4);
  return `${year && `${year}年`}${dayLabel(`${date}T12:00:00+08:00`)}`;
}

/** 「12月18日（五）14:00」：底部條、結果、已選時段共用同一句。 */
export const slotWhen = (startsAt) =>
  `${dayText(taipeiDate(startsAt))}${formatTime(startsAt)}`;

/** 當天的時段分成上午、下午、晚上；沒有時段的那一段不列。 */
export function dayParts(slots) {
  const hour = (slot) => formatTime(slot.startsAt).slice(0, 2);
  return [
    ['上午', slots.filter((slot) => hour(slot) < '12')],
    ['下午', slots.filter((slot) => hour(slot) >= '12' && hour(slot) < '18')],
    ['晚上', slots.filter((slot) => hour(slot) >= '18')]
  ].filter(([, list]) => list.length > 0);
}

// 伺服器只收 20xx 年的月份；沒有預約上限的人可以翻到這裡。
const LAST_MONTH = '2099-12';

/**
 * 畫面需要的月份範圍與每天的時段。帶 `months`（已讀到的月份）代表可以一直往後
 * 翻、翻到才讀；沒帶就只看手上的時段，一個都沒有時回傳 undefined。
 */
export function model(slots, months) {
  const days = groupByDay(slots);
  const keys = [...days.keys()].sort();
  if (months !== undefined)
    return {
      days,
      keys,
      first: [...months].sort()[0],
      last: LAST_MONTH,
      read: new Set(months)
    };
  if (keys.length === 0) return undefined;
  return {
    days,
    keys,
    first: keys[0].slice(0, 7),
    last: keys[keys.length - 1].slice(0, 7)
  };
}

/**
 * 打開時停在哪個月、哪一天：已選的時段優先，其次醫師希望的那一天（`from`）起第一個
 * 有時段的日子，再其次第一個有時段的日子。
 */
export function opening(m, selectedSlotId, slots, from) {
  const chosen = slots.find((slot) => slot.id === selectedSlotId);
  const day = chosen === undefined ? undefined : taipeiDate(chosen.startsAt);
  const wanted =
    from !== undefined &&
    from.slice(0, 7) >= m.first &&
    from.slice(0, 7) <= m.last
      ? (m.keys.find(
          (key) => key >= from && key.startsWith(from.slice(0, 7))
        ) ?? from)
      : undefined;
  const focusDate = day ?? wanted ?? m.keys[0] ?? `${m.first}-01`;
  return {
    ym: focusDate.slice(0, 7),
    focusDate,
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
  styleWhenFree(stylesheet);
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
  {
    slots,
    months,
    loadMonth,
    latest,
    selectedSlotId,
    from,
    original = '',
    onSelect,
    optional = false
  }
) {
  let current = { slots, months, loadMonth, latest, selectedSlotId, from };
  let m = model(slots, months);
  let view = m === undefined ? {} : opening(m, selectedSlotId, slots, from);
  // 正在讀的月份，以及讀不到、等使用者按重試的月份。
  const loading = new Set();
  const failed = new Set();
  const unread = (ym) => m.read !== undefined && !m.read.has(ym);
  const unreadText = () =>
    failed.has(view.ym)
      ? `${Number(view.ym.slice(5))}月的時段讀不到，請再試一次。`
      : `正在讀取 ${Number(view.ym.slice(5))} 月的時段…`;

  const monthOptions = () => {
    const options = [];
    // 沒有上限時，選單一次列到眼前這個月的一年後；選了更遠的就再往後長。
    const ahead = shiftMonth(view.ym, 12);
    const last = ahead < m.last ? ahead : m.last;
    for (let ym = m.first; ym <= last; ym = shiftMonth(ym, 1)) {
      const has = unread(ym) || m.keys.some((key) => key.startsWith(ym));
      options.push(
        `<option value="${ym}"${ym === view.ym ? ' selected' : ''}>${Number(ym.slice(0, 4))}年${Number(ym.slice(5))}月${has ? '' : '（沒有時段）'}</option>`
      );
    }
    return options.join('');
  };

  // 每次重畫才算：頁面開過夜，「今天」要跟著換。
  let today;
  const dayCell = (date) => {
    if (date === null) return '<span class="sc-blank"></span>';
    const count = m.days.get(date)?.length ?? 0;
    const name = dayText(date, today);
    const marks = [
      date === today ? '今天' : '',
      date === original ? '原本' : ''
    ].filter(Boolean);
    const label = `${[name, ...marks].join('，')}${
      count > 0 ? `，${count} 個時段` : unread(view.ym) ? '' : '，沒有時段'
    }`;
    const state = `${count === 0 ? ' is-empty' : ''}${date === view.selectedDay ? ' is-selected' : ''}`;
    return `<button class="sc-day${state}" type="button" data-sc-key="d${date}" data-slot-day="${date}" aria-label="${escapeHtml(label)}" aria-pressed="${date === view.selectedDay}"${count === 0 ? ' aria-disabled="true"' : ''} tabindex="${date === view.focusDate ? 0 : -1}"><span aria-hidden="true">${Number(date.slice(8))}<span class="sc-listed">（${WEEKDAYS[weekdayIndex(date)]}）</span>${marks.map((mark) => `<small>${mark}</small>`).join('')}</span></button>`;
  };

  // 翻到別的月份就收起原本那天的時段：留著會讓人以為點的是眼前這個月。
  const openSlots = () =>
    view.selectedDay?.startsWith(view.ym)
      ? m.days.get(view.selectedDay)
      : undefined;

  // 正在讀、讀不到：蓋在調淡的日期上面，橫放的手機也看得到，下面的東西也不會跳動。
  const statusHtml = () =>
    unread(view.ym)
      ? `<div class="sc-status"><p class="sc-note">${unreadText()}</p>${
          failed.has(view.ym)
            ? '<button class="button button-secondary" type="button" data-sc-key="retry" data-sc-retry>重試</button>'
            : ''
        }</div>`
      : '';

  const chip = (slot) => {
    const selected = slot.id === current.selectedSlotId;
    return `<button class="slot-chip${selected ? ' is-selected' : ''}" type="button" data-sc-key="s${escapeHtml(slot.id)}" data-select-slot="${escapeHtml(slot.id)}" aria-pressed="${selected}">${escapeHtml(formatTime(slot.startsAt))}</button>`;
  };
  const timesHtml = () => {
    if (unread(view.ym)) return '';
    const list = openSlots();
    if (list === undefined)
      return `<p class="sc-note">${phraseBreaks(
        m.keys.some((key) => key.startsWith(view.ym))
          ? `${optional ? '不約可以<wbr>直接儲存；要約，先選日期。' : '先選日期。'}有底色的日期<wbr>才能約，其他是休診、約滿，或還沒開放。`
          : `${Number(view.ym.slice(5))}月沒有可約的時段，請看別的月份。`
      )}</p>`;
    return `<h4 class="sc-times-title">${phraseBreaks(escapeHtml(dayText(view.selectedDay, today)))}</h4>${dayParts(
      list
    )
      .map(
        ([name, part]) =>
          `<div class="sc-part" role="group" aria-label="${name}"><p aria-hidden="true">${name}</p><div class="slot-chip-row">${part.map(chip).join('')}</div></div>`
      )
      .join('')}`;
  };

  const pickedText = () => {
    const slot = current.slots.find((s) => s.id === current.selectedSlotId);
    return slot === undefined ? '' : `已選：${slotWhen(slot.startsAt)}`;
  };

  // 「已選：…」是固定不重畫的 live region，選時段時才會被報讀。
  const body = document.createElement('div');
  body.className = 'sc';
  const picked = document.createElement('p');
  picked.className = 'sc-picked';
  picked.setAttribute('role', 'status');
  // 讀取中、讀不到也一樣：畫面上的字每次重畫都換掉，報讀要靠這個固定的節點。
  const reading = document.createElement('p');
  reading.className = 'visually-hidden';
  reading.setAttribute('role', 'status');
  const clear = document.createElement('button');
  clear.className = 'button button-tertiary sc-clear';
  clear.type = 'button';
  clear.textContent = '不約時段';
  clear.hidden = true;
  // 監聽都掛在自己的節點上：同一個容器重新掛載時，舊的那份跟著離開。
  container.replaceChildren(body, picked, reading);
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
    today = taipeiTodayDate();
    const active = container.contains(document.activeElement)
      ? document.activeElement.dataset.scKey
      : undefined;
    if (m === undefined) {
      body.innerHTML = assertRenderable(
        '<p class="sc-note">目前沒有可約的時段。</p>'
      );
      picked.textContent = '';
      return;
    }
    const nav = (step, name, text) =>
      `<button class="sc-nav-button" type="button" data-sc-key="${name}" data-sc-step="${step}" aria-label="${text}"${shiftMonth(view.ym, step) < m.first || shiftMonth(view.ym, step) > m.last ? ' aria-disabled="true"' : ''}>${icon(step < 0 ? 'chevronLeft' : 'chevronRight')}</button>`;
    body.innerHTML = assertRenderable(
      `<div class="sc-nav">${nav(-1, 'prev', '上一個月')}<select class="sc-month" data-sc-key="month" data-sc-month aria-label="年份與月份">${monthOptions()}</select>${nav(1, 'next', '下一個月')}</div><div class="sc-month-body"><div class="sc-grid${unread(view.ym) ? ' is-unread' : ''}" role="group" aria-label="${view.ym.slice(0, 4)}年${Number(view.ym.slice(5))}月，選日期">${WEEKDAYS.map((name) => `<span class="sc-weekday" aria-hidden="true">${name}</span>`).join('')}${monthCells(view.ym).map(dayCell).join('')}</div>${statusHtml()}</div><div class="sc-times">${timesHtml()}</div>`
    );
    picked.innerHTML = assertRenderable(phraseBreaks(pickedText()));
    reading.textContent = unread(view.ym) ? unreadText() : '';
    clear.hidden = current.selectedSlotId === undefined;
    // 重畫只是換掉同一顆按鈕，不捲動：否則換月時按鈕會離開手指的位置。
    // 按了「重試」那顆就不見了，焦點改放在月份選單，不掉到頁首。
    if (active !== undefined)
      (
        container.querySelector(`[data-sc-key="${CSS.escape(active)}"]`) ??
        body.querySelector('[data-sc-month]')
      ).focus({ preventScroll: true });
  };

  // 眼前的月份還沒讀就去讀；讀到之後用最新的狀態重畫（期間可能換了掛號別）。
  const readMonth = async () => {
    const { ym } = view;
    if (!unread(ym) || loading.has(ym) || failed.has(ym)) return;
    loading.add(ym);
    const chosen = current.slots.find((s) => s.id === current.selectedSlotId);
    try {
      await current.loadMonth(
        ym,
        chosen && taipeiDate(chosen.startsAt).slice(0, 7)
      );
      loading.delete(ym);
      update(current.latest());
    } catch {
      loading.delete(ym);
      failed.add(ym);
      render();
    }
  };

  const goTo = (ym, focusDate) => {
    view = { ...view, ym, focusDate };
    failed.delete(ym);
    render();
    void readMonth();
  };

  body.addEventListener('click', (event) => {
    if (m === undefined) return;
    const target = /** @type {Element} */ (event.target);
    /** @param {string} selector @returns {HTMLElement | null} */
    const hit = (selector) => target.closest(selector);
    if (hit('[data-sc-retry]') !== null) {
      goTo(view.ym, view.focusDate);
      return;
    }
    const step = hit('[data-sc-step]');
    if (step !== null) {
      const ym = shiftMonth(view.ym, Number(step.dataset.scStep));
      if (ym >= m.first && ym <= m.last) goTo(ym, firstDayIn(m, ym));
      return;
    }
    const day = hit('[data-slot-day]');
    if (day !== null) {
      if (!m.days.has(day.dataset.slotDay)) return;
      view = {
        ...view,
        selectedDay: day.dataset.slotDay,
        focusDate: day.dataset.slotDay
      };
      render();
      // 當天的時段常在畫面外或被底部的條蓋住：剛好帶進來，已經看得到就不動。
      body
        .querySelector('.sc-times')
        .scrollIntoView({ block: 'nearest', behavior: 'auto' });
      return;
    }
    const time = hit('[data-select-slot]');
    if (time === null) return;
    const slotId = time.dataset.selectSlot;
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

  function update(next) {
    // 只有呼叫端指定了不同的已選時段才跳過去；每 2 分鐘的重新整理傳同一個
    // 值進來，不能把櫃台翻到一半的月份拉回去。
    const chosenChanged =
      (next.selectedSlotId !== undefined &&
        next.selectedSlotId !== current.selectedSlotId) ||
      (next.from !== undefined && next.from !== current.from);
    current = { ...current, ...next };
    m = model(current.slots, current.months);
    if (m === undefined) {
      view = {};
      render();
      return;
    }
    const fresh = opening(
      m,
      current.selectedSlotId,
      current.slots,
      current.from
    );
    const keepMonth =
      view.ym !== undefined && view.ym >= m.first && view.ym <= m.last;
    // 焦點那一天沒有時段：清單樣式會把它收起來，鍵盤就進不了日期，所以換到有時段
    // 的日子，焦點跟著走。七欄樣式可以走到空日子，使用者正停在那裡就不搬動。
    const onDay = document.activeElement === focusedDay();
    // 還沒讀到的月份先別判定「那天沒有時段」：讀回來之前，打開的日子照樣留著。
    const open = (date) =>
      m.days.has(date) || (date !== undefined && unread(date.slice(0, 7)));
    const stay = open(view.focusDate) || (onDay && !listed());
    const focusDate = stay ? view.focusDate : firstDayIn(m, view.ym);
    view = {
      ym: keepMonth && !chosenChanged ? view.ym : fresh.ym,
      focusDate: keepMonth && !chosenChanged ? focusDate : fresh.focusDate,
      selectedDay:
        open(view.selectedDay) && !chosenChanged
          ? view.selectedDay
          : fresh.selectedDay
    };
    render();
    if (onDay && !stay) focusedDay()?.focus({ preventScroll: true });
    // 背景更新後眼前的月份可能不在手上（翻得比保留的月份多），再讀一次。
    void readMonth();
  }

  render();
  // 醫師希望的那個月可能還沒讀過。
  if (m !== undefined) void readMonth();
  return { update };
}
