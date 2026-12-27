import { BOOKING_KIND_LABELS, SLOT_DURATION_MINUTES } from './constants.js';
import {
  STATUS_ROW,
  headcount,
  itemText,
  periodOf,
  toneKey,
  noShowText,
  statusIcon,
  statusKey
} from './admin-view.js';
import { icon } from './icons.js';
import { styleWhenFree } from './press.js';
import { taipeiDate, taipeiMinutes } from './taipei-time.js';
import { escapeHtml, phraseBreaks, phraseHtml } from './ui-format.js';
import { SCHEDULE_CLOSURE_REASON_BY_LABEL } from '../vendor/domain/schedule.js';
import { addDays } from './week-view.js';

/**
 * 本週頁（工作臺「本週」）。第一次打開才載入，樣式在 workbench-week.css。
 *
 * 桌機：只列有門診的日子，每天分初診、回診兩欄，時間軸依已發布的營業時間；
 * 斜線＝不開放（休診、某天某段、固定不開放的時間）。手機與平板：一天一段的清單。
 * 按名字在原地展開 appointment-card.js 的卡片（接線在 admin-bootstrap.js）。
 *
 * 位置只用 data-* 記，hydrateWeek 再用 CSSOM 設成自訂屬性：CSP 的 style-src 'self'
 * 不允許標記裡的 style 屬性。
 */

/** 載入本頁樣式；失敗不快取，按「重試」要能重抓（同 settings-page.js）。 */
let styles;
export function loadWeekStyles(documentRef = globalThis.document) {
  styles ??= requestStyles(documentRef).catch((error) => {
    styles = undefined;
    throw error;
  });
  return styles;
}

function requestStyles(documentRef) {
  const stylesheet = documentRef.createElement('link');
  stylesheet.rel = 'stylesheet';
  stylesheet.href = '../workbench-week.css';
  styleWhenFree(stylesheet);
  return new Promise((resolve, reject) => {
    stylesheet.addEventListener('load', resolve, { once: true });
    stylesheet.addEventListener(
      'error',
      () => {
        stylesheet.remove();
        reject(new Error('本週頁的樣式目前無法載入'));
      },
      { once: true }
    );
    documentRef.head.append(stylesheet);
  });
}

const WEEKDAY_CHARS = ['一', '二', '三', '四', '五', '六', '日'];
const monthDay = (date) =>
  `${Number(date.slice(5, 7))}月${Number(date.slice(8))}日`;
const minutesOf = (hhmm) =>
  Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const clockOf = (minutes) =>
  `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
const REASON_LABEL = Object.fromEntries(
  Object.entries(SCHEDULE_CLOSURE_REASON_BY_LABEL).map(([label, code]) => [
    code,
    code === 'other' ? '不開放' : label
  ])
);
const weekdayOf = (date) => new Date(`${date}T12:00:00Z`).getUTCDay();
const weeklyIntervals = (schedule, date) =>
  schedule.weeklyAvailability.find((entry) => entry.weekday === weekdayOf(date))
    ?.intervals ?? [];

/** 某一天的營業時段。`extra_open` 例外自帶時段，併入每週排班；重疊或相接的合併。 */
export function openIntervals(schedule, date) {
  const exception = schedule.dateExceptions.find(
    (entry) => entry.date === date
  );
  if (exception?.kind === 'closed') return [];
  const combined = [
    ...weeklyIntervals(schedule, date),
    ...(exception?.kind === 'extra_open' ? (exception.intervals ?? []) : [])
  ].sort((left, right) =>
    left.startLocalTime.localeCompare(right.startLocalTime)
  );
  const merged = [];
  for (const interval of combined) {
    const last = merged.at(-1);
    if (last === undefined || interval.startLocalTime > last.endLocalTime)
      merged.push(interval);
    else if (interval.endLocalTime > last.endLocalTime)
      merged[merged.length - 1] = {
        ...last,
        endLocalTime: interval.endLocalTime
      };
  }
  return merged;
}

/**
 * 把同一組預約排成「需要時才分欄」的視覺軌道（只處理畫面空間）。相鄰事件在
 * 前一筆結束時就能重新用同一軌；連鎖交疊的群組欄數一致，寬度才不會忽寬忽窄。
 */
export function layoutCalendarEvents(appointments) {
  const ordered = appointments
    .map((appointment) => {
      const start = taipeiMinutes(appointment.startsAt);
      return { appointment, start, end: start + SLOT_DURATION_MINUTES };
    })
    .sort(
      (left, right) =>
        left.start - right.start ||
        String(left.appointment.id).localeCompare(
          String(right.appointment.id),
          'zh-Hant'
        )
    );
  const result = [];
  let group = [];
  let groupEnd = Number.NEGATIVE_INFINITY;
  const flushGroup = () => {
    if (group.length === 0) return;
    const laneEnds = [];
    const laidOut = group.map((entry) => {
      let lane = laneEnds.findIndex((end) => end <= entry.start);
      if (lane === -1) {
        lane = laneEnds.length;
        laneEnds.push(entry.end);
      } else laneEnds[lane] = entry.end;
      return { appointment: entry.appointment, lane };
    });
    const laneCount = Math.max(1, laneEnds.length);
    result.push(...laidOut.map((entry) => ({ ...entry, laneCount })));
    group = [];
    groupEnd = Number.NEGATIVE_INFINITY;
  };
  for (const entry of ordered) {
    if (group.length > 0 && entry.start >= groupEnd) flushGroup();
    group.push(entry);
    groupEnd = Math.max(groupEnd, entry.end);
  }
  flushGroup();
  return result;
}

// 已完成、爽約、要回診：已結束（灰）。其餘照常。已取消的不畫。
const ENDED = new Set(['completed', 'followup', 'no_show']);

function eventOf(state, appointment, now) {
  const start = taipeiMinutes(appointment.startsAt);
  const kind =
    appointment.bookingKind === 'follow_up' ? 'follow_up' : 'initial';
  const status = statusKey(state, appointment, now);
  const tone =
    status === 'overdue' ? 'late' : ENDED.has(status) ? 'ended' : 'live';
  const record = state.patients.find(
    (item) => item.id === appointment.patientId
  );
  const name = record?.name ?? '（未留姓名）';
  const [statusText] = STATUS_ROW[status];
  const [, tint, period] = periodOf(appointment.startsAt);
  const time = clockOf(start);
  const kindLabel = BOOKING_KIND_LABELS[kind];
  const item = itemText(appointment.itemLabel);
  return {
    id: appointment.id,
    startsAt: appointment.startsAt,
    name,
    phone: record?.phone ?? '',
    start,
    time,
    kind,
    kindLabel,
    item,
    tone,
    tint,
    period,
    status,
    label: [name, time, kindLabel, item, statusText].filter(Boolean).join('，')
  };
}

const freeSlots = (state, date, now) => {
  const open = state.slots.filter(
    (slot) =>
      slot.reservationId === undefined &&
      taipeiDate(slot.startsAt) === date &&
      Date.parse(slot.startsAt) > now
  );
  return {
    initial: open.filter((slot) => slot.kind === 'initial').length,
    follow_up: open.filter((slot) => slot.kind === 'follow_up').length,
    slots: open
  };
};

/** 營業時段以外（休診）、某天某段不開放（寫原因）、固定不開放的時間（每欄一格）。 */
function offOf(schedule, date, intervals, events, from, to) {
  const spans = intervals.map((interval) => [
    minutesOf(interval.startLocalTime),
    minutesOf(interval.endLocalTime)
  ]);
  const closed = [];
  let cursor = from;
  for (const [start, end] of spans) {
    if (start > cursor)
      closed.push({ start: cursor, end: start, label: '休診' });
    cursor = Math.max(cursor, end);
  }
  if (cursor < to) closed.push({ start: cursor, end: to, label: '休診' });
  const reasons = (schedule.closures ?? [])
    .filter((closure) => closure.date === date)
    .flatMap((closure) =>
      spans.flatMap(([start, end]) => {
        const from2 = Math.max(minutesOf(closure.startLocalTime), start);
        const to2 = Math.min(minutesOf(closure.endLocalTime), end);
        return from2 < to2
          ? [
              {
                start: from2,
                end: to2,
                label: REASON_LABEL[closure.reason] ?? '不開放'
              }
            ]
          : [];
      })
    );
  const fixed = ['initial', 'follow_up'].flatMap((kind) =>
    (schedule.blockedTimes?.[kind] ?? []).flatMap((time) => {
      const start = minutesOf(time);
      const inside = spans.some(([a, b]) => start >= a && start < b);
      const taken = events.some(
        (event) => event.kind === kind && event.start === start
      );
      return inside && !taken ? [{ kind, start }] : [];
    })
  );
  return { closed: [...closed, ...reasons], fixed };
}

const nowMinutesOf = (now) => taipeiMinutes(new Date(now).toISOString());

/**
 * 這一週要畫什麼（桌機與手機同一份事實）。哪些日子出現、哪些預約出現只在這裡決定：
 * 休診日不列，除非那天有預約（後來才改休診的，寫「休診」照列）；已取消的不列；其餘預約（含已結束的）都列，狀態用顏色與字說明。
 */
export function weekModel(state, weekStart, todayDate, now = Date.now()) {
  const { schedule } = state;
  const shown = state.appointments.filter(
    (item) => item.status !== 'cancelled'
  );
  const days = Array.from({ length: 7 }, (_, index) => {
    const date = addDays(weekStart, index);
    const intervals = openIntervals(schedule, date);
    const exception = schedule.dateExceptions.find(
      (entry) => entry.date === date
    );
    const open = intervals.length > 0;
    const events = shown
      .filter((item) => taipeiDate(item.startsAt) === date)
      .sort(
        (left, right) =>
          left.startsAt.localeCompare(right.startsAt) ||
          String(left.id).localeCompare(String(right.id), 'zh-Hant')
      )
      .map((item) => eventOf(state, item, now));
    return {
      date,
      weekday: WEEKDAY_CHARS[index],
      intervals,
      open,
      today: date === todayDate,
      extraOpen: exception?.kind === 'extra_open',
      events,
      off: { closed: [], fixed: [] },
      past: 0,
      free: open && date >= todayDate ? freeSlots(state, date, now) : undefined
    };
  });
  const shownDays = days.filter((day) => day.open || day.events.length > 0);
  const marks = shownDays.flatMap((day) => [
    ...day.intervals.flatMap((interval) => [
      minutesOf(interval.startLocalTime),
      minutesOf(interval.endLocalTime)
    ]),
    ...day.events.flatMap((event) => [
      event.start,
      event.start + SLOT_DURATION_MINUTES
    ])
  ]);
  const from =
    marks.length === 0 ? 0 : Math.floor(Math.min(...marks) / 60) * 60;
  const to = marks.length === 0 ? 0 : Math.ceil(Math.max(...marks) / 60) * 60;
  const nowAt = nowMinutesOf(now) - from;
  for (const day of shownDays) {
    day.off = offOf(schedule, day.date, day.intervals, day.events, from, to);
    // 已經過了多少分鐘：過去的日子整天，今天到現在為止。
    day.past =
      day.date < todayDate
        ? to - from
        : day.today
          ? Math.min(Math.max(nowAt, 0), to - from)
          : 0;
  }

  const rest = days.filter((day) => !shownDays.includes(day));
  const regular = rest.filter(
    (day) => weeklyIntervals(schedule, day.date).length === 0
  );
  const closedText = [
    regular.length === 0
      ? ''
      : `週${regular.map((day) => day.weekday).join('、')}休診。`,
    ...rest
      .filter((day) => !regular.includes(day))
      .map((day) => `${monthDay(day.date)}休診。`)
  ].join('');
  return {
    days,
    shownDays,
    from,
    to,
    closedText,
    nowAt:
      shownDays.some((day) => day.today) && nowAt >= 0 && nowAt <= to - from
        ? nowAt
        : undefined
  };
}

/** 重畫的依據：今天是哪天、哪些預約未到、現在線在不在時間軸內、今天有沒有「已經過了」。 */
export function weekSignature(state, weekStart, todayDate, now = Date.now()) {
  const model = weekModel(state, weekStart, todayDate, now);
  const late = model.days
    .flatMap((day) => day.events)
    .filter((event) => event.tone === 'late')
    .map((event) => event.id);
  // 開門前打開的頁面，今天那一欄還沒有淡化區塊；過了開門時間要重畫一次才會有，之後
  // 只移線。只看今天：前幾天的早就過了，週四以後看整週永遠是「有」。
  const past = model.shownDays.some((day) => day.today && day.past > 0);
  return `${todayDate}|${late.join(',')}|${model.nowAt !== undefined}|${past}`;
}

const VARS = ['at', 'len', 'span', 'lane', 'lanes'];
// 手機展開看時間的那幾天：重畫時照舊打開。
const freeOpen = new Set();
/** 把 data-at 等位置寫成 --wk-at 等自訂屬性（style 屬性會被 CSP 擋掉）。 */
export function hydrateWeek(root) {
  for (const box of root.querySelectorAll('[data-free-day]')) {
    const { freeDay } = box.dataset;
    box.open = freeOpen.has(freeDay);
    box.addEventListener('toggle', () =>
      box.open ? freeOpen.add(freeDay) : freeOpen.delete(freeDay)
    );
  }
  for (const element of root.querySelectorAll('[data-at], [data-span]'))
    for (const key of VARS)
      if (element.dataset[key] !== undefined)
        element.style.setProperty(`--wk-${key}`, element.dataset[key]);
  return root;
}

/** 每分鐘把現在線移到新位置；回傳 false＝線已不在時間軸內，要整個重畫。 */
export function moveNow(root, now = Date.now()) {
  const line = root.querySelector('[data-now]');
  const grid = root.querySelector('[data-origin]');
  if (line === null || grid === null) return true;
  const at = nowMinutesOf(now) - Number(grid.dataset.origin);
  if (at < 0 || at > Number(grid.dataset.span)) return false;
  line.dataset.at = String(at);
  line.style.setProperty('--wk-at', String(at));
  root
    .querySelector('.is-today > .wk-past')
    ?.style.setProperty('--wk-len', String(at));
  return true;
}

/** 一筆的狀態：圖示加字，和今天、找預約同一套。 */
const statusHtml = (event) =>
  `<span class="wk-status is-${event.tone}">${statusIcon(event.status)}${STATUS_ROW[event.status][0]}</span>`;

/** 時間表的格子只放得下圖示和名字；圖示、底色與斜線的意思寫在上面，只列這一週有的。 */
function keyHtml(model) {
  const tones = new Map(
    model.shownDays.flatMap((day) =>
      day.events.map((event) => [event.status, event.tone])
    )
  );
  const items = Object.keys(STATUS_ROW)
    .filter((key) => tones.has(key))
    .map(
      (key) =>
        `<li class="is-${tones.get(key)}">${statusIcon(key)}${STATUS_ROW[key][0]}</li>`
    );
  // 底色是上午、下午還是晚上；未到與已結束另有自己的底色。
  const periods = new Map(
    model.shownDays
      .flatMap((day) => day.events)
      .filter(({ tone }) => tone === 'live')
      .map((event) => [event.tint, event.period])
  );
  for (const tint of ['honey', 'leaf', 'mist'])
    if (periods.has(tint))
      items.push(
        `<li><span class="wk-tone tint-${tint}"></span>${periods.get(tint)}</li>`
      );
  if (
    model.noSlots ||
    model.shownDays.some(({ off }) => off.closed.length + off.fixed.length > 0)
  )
    items.push('<li><span class="wk-off"></span>不開放</li>');
  if (model.shownDays.some(({ past }) => past > 0))
    items.push('<li><span class="wk-past"></span>已經過了</li>');
  return items.length === 0
    ? ''
    : `<ul class="wk-key" aria-label="圖示與底色的意思">${items.join('')}</ul>`;
}

/** 日期旁的小標：加開，或已經改休診但還有預約的那一天。 */
const markOf = (day) => (!day.open ? '休診' : day.extraOpen ? '加開' : '');

const hoursHtml = (intervals) =>
  intervals
    .map(
      (interval) =>
        `<span class="nowrap">${escapeHtml(interval.startLocalTime)}–${escapeHtml(interval.endLocalTime)}</span>`
    )
    .join('、');

// 底色和今天頁同一個意思：上午蜜黃、下午葉綠、晚上霧藍；未到紅、已結束灰。初診、回診看欄名
// 與文字，回診另外有一條粗的左邊線，不靠顏色。
const eventClass = (event, open) =>
  `is-${event.tone} tint-${event.tint} is-${event.kind === 'follow_up' ? 'follow' : 'initial'}${open ? ' is-open' : ''}`;

const controls = (event, open) =>
  `data-week-event="${escapeHtml(event.id)}" aria-expanded="${open}"${open ? ` aria-controls="appt-detail-${escapeHtml(event.id)}"` : ''} aria-label="${escapeHtml(event.label)}"`;

/**
 * 展開的那一筆：與今天、找預約同一張卡片（appointment-card.js 把內容接在這一列裡）。
 * 帶 is-find，卡片才有到診、完成看診這些主要動作。cell：諮詢師那一格（線上才有）。
 */
function openHost(event, date, cell) {
  const id = escapeHtml(event.id);
  const consultant = cell?.(event.id) ?? '';
  return `<div class="appt-row is-find is-open wk-open wk-tone-${event.tone === 'live' ? event.tint : event.tone}" data-appointment-card="${id}" data-appointment-start="${Date.parse(event.startsAt)}" role="group" aria-label="${escapeHtml(`${event.name}的預約`)}"><div class="wk-open-head"><p class="wk-open-title"><span class="wk-open-time">${monthDay(date)}（${WEEKDAY_CHARS[(weekdayOf(date) + 6) % 7]}）${event.time}</span><strong>${escapeHtml(event.name)}</strong></p><p class="wk-open-what"><span class="appt-kind is-${event.kind === 'follow_up' ? 'follow' : 'initial'}">${event.kindLabel}</span>${event.item ? `<span>${escapeHtml(event.item)}</span>` : ''}${event.phone ? `<span class="nowrap">${escapeHtml(event.phone)}</span>` : ''}${statusHtml(event)}</p>${consultant === '' ? '' : `<span class="appt-consultant">${consultant}</span>`}<button class="button button-secondary wk-close" type="button" data-appointment-open="${id}" aria-expanded="true" aria-controls="appt-detail-${id}" aria-label="${escapeHtml(`收起 ${event.name} 的預約`)}">收起</button></div></div>`;
}

function notesHtml(notes) {
  const out = [];
  if (notes.early)
    out.push(
      `<p class="wk-note" role="status">一週前的預約只列還沒處理完的，這一週不是全部。${notes.gap ? phraseHtml(`${notes.gap}。`) : ''}</p>`
    );
  if (notes.truncated)
    out.push(
      '<p class="wk-note" role="status">預約太多，只載入了前面一部分，這一週可能還沒列完。</p>'
    );
  if (notes.slots === 'loading')
    out.push('<p class="wk-note" role="status">正在讀取這一週可約的時段…</p>');
  if (notes.slots === 'failed')
    out.push(
      '<p class="wk-note is-error" role="status">這一週可約的時段讀不到。 <button class="button button-tertiary inline-retry" type="button" data-week-retry>重試</button></p>'
    );
  return out.join('');
}

/** 和前一欄之間跳過了休診的日子：中間留一條寫「休診」，免得看成連著的兩天。 */
const afterRest = (days, index) =>
  index > 0 && addDays(days[index - 1].date, 1) !== days[index].date;

function gridHtml(model, openId, cell) {
  const { shownDays, from, to } = model;
  const span = to - from;
  const heads = shownDays
    .map((day, index) => {
      const sameMonth = day.date.slice(5, 7) === shownDays[0].date.slice(5, 7);
      return `<div class="wk-headcell${day.today ? ' is-today' : ''}${afterRest(shownDays, index) ? ' is-after-rest' : ''}"><h3 class="wk-head" id="wk-head-${day.date}" aria-label="${monthDay(day.date)}（${day.weekday}）${day.today ? '，今天' : ''}${markOf(day) && `，${markOf(day)}`}"><span class="wk-num">${index > 0 && sameMonth ? '' : `<small>${Number(day.date.slice(5, 7))}月</small>`}${Number(day.date.slice(8))}</span><span>週${day.weekday}</span>${day.today ? '<small class="wk-extra">今天</small>' : ''}${markOf(day) && `<small class="wk-extra">${markOf(day)}</small>`}</h3><p class="wk-lane-heads" aria-hidden="true"><span>初診</span><span>回診</span></p></div>`;
    })
    .join('');
  const hours = Array.from(
    { length: span / 60 + 1 },
    (_, index) =>
      `<span data-at="${index * 60}">${clockOf(from + index * 60)}</span>`
  ).join('');
  let host = '';
  const bodies = shownDays
    .map((day, column) => {
      const rest = afterRest(shownDays, column);
      // 整週都沒有時段：營業時間也畫斜線，不留白得像全空。
      const closed = [
        ...(model.noSlots ? day.intervals : []).map((interval) => ({
          start: minutesOf(interval.startLocalTime),
          end: minutesOf(interval.endLocalTime),
          label: '沒有時段'
        })),
        ...day.off.closed
      ];
      const off = closed
        .map(
          (block) =>
            `<div class="wk-off" data-at="${block.start - from}" data-len="${block.end - block.start}"><span>${escapeHtml(block.label)}</span></div>`
        )
        .join('');
      const lane = (kind, label) => {
        const fixed = day.off.fixed
          .filter((cell) => cell.kind === kind)
          .map(
            (cell) =>
              `<div class="wk-off wk-fixed" aria-hidden="true" data-at="${cell.start - from}" data-len="${SLOT_DURATION_MINUTES}"><span>不開放</span></div>`
          )
          .join('');
        const buttons = layoutCalendarEvents(
          day.events.filter((event) => event.kind === kind)
        )
          .map(({ appointment: event, lane: index, laneCount }) => {
            const open = event.id === openId;
            if (open) host = openHost(event, day.date, cell);
            // 前後半小時內還有別人：上下不多給可以按的範圍。
            const tight = day.events.some(
              (other) =>
                other !== event &&
                other.kind === kind &&
                Math.abs(other.start - event.start) <= SLOT_DURATION_MINUTES
            );
            return `<button type="button" class="wk-ev ${eventClass(event, open)}${tight ? ' is-tight' : ''}" ${controls(event, open)} title="${escapeHtml(event.label)}" data-at="${event.start - from}" data-len="${SLOT_DURATION_MINUTES}" data-lane="${index}" data-lanes="${laneCount}">${statusIcon(event.status)}<span class="wk-ev-name">${escapeHtml(event.name)}</span><span class="wk-ev-time">${event.time}</span></button>`;
          })
          .join('');
        return `<div class="wk-lane" role="group" aria-label="${label}">${fixed}${buttons}</div>`;
      };
      const line =
        day.today && model.nowAt !== undefined
          ? `<div class="wk-now" data-now aria-hidden="true" data-at="${model.nowAt}"></div>`
          : '';
      return `<section class="wk-body${day.today ? ' is-today' : ''}${rest ? ' is-after-rest' : ''}" aria-labelledby="wk-head-${day.date}">${rest ? '<div class="wk-rest" aria-hidden="true">休診</div>' : ''}${day.past > 0 ? `<div class="wk-past" aria-hidden="true" data-at="0" data-len="${day.past}"></div>` : ''}${off}${lane('initial', '初診')}${lane('follow_up', '回診')}${line}</section>`;
    })
    .join('');
  return `<div class="wk wk-grid"><div class="wk-heads"><div></div>${heads}</div><div class="wk-bodies" data-origin="${from}" data-span="${span}"><div class="wk-axis" aria-hidden="true">${hours}</div>${bodies}</div>${host === '' ? '' : `<div class="wk-sheet">${host}</div>`}</div>`;
}

/** 「3 位，另有爽約 1」：和今天頁同一個算法，爽約不算進位數。 */
const countText = (day) => {
  const { total, noShow } = headcount(day.events.map(({ status }) => status));
  return `${total} 位${noShowText(noShow)}`;
};

/** 初診、回診各一行時間：「可約初診：14:00、14:30」。 */
const timesHtml = (label, minutes) =>
  minutes.length === 0
    ? ''
    : `<p><span class="nowrap">${label}：</span>${minutes
        .sort((left, right) => left - right)
        .map((at) => `<span class="nowrap">${clockOf(at)}</span>`)
        .join('、')}</p>`;

/** 手機沒有時間表可以看：按了展開那天哪些時間可約、哪些固定不開放。 */
function freeHtml(day, sentence) {
  const text = phraseBreaks(sentence);
  const { slots } = day.free;
  const of = (kind) =>
    slots
      .filter((slot) => slot.kind === kind)
      .map((slot) => taipeiMinutes(slot.startsAt));
  const fixed = (kind) =>
    day.off.fixed
      .filter((block) => block.kind === kind)
      .map(({ start }) => start);
  const body = [
    timesHtml('可約初診', of('initial')),
    timesHtml('可約回診', of('follow_up')),
    timesHtml('初診不開放', fixed('initial')),
    timesHtml('回診不開放', fixed('follow_up'))
  ].join('');
  // 一格都不能約的那天不必展開。
  return slots.length === 0
    ? `<p class="wk-meta">${text}</p>`
    : `<details class="wk-free" data-free-day="${day.date}"><summary class="wk-meta" data-free-more="${day.date}"><span>${text}</span><span class="appt-caret" aria-hidden="true">${icon('chevronDown')}</span></summary>${body}</details>`;
}

function listHtml(model, openId, cell) {
  const days = model.shownDays
    .map((day) => {
      const rows = day.events
        .map((event) => {
          if (event.id === openId)
            return `<li class="wk-open-item">${openHost(event, day.date, cell)}</li>`;
          return `<li><button type="button" class="wk-row ${eventClass(event, false)}" ${controls(event, false)}><span class="wk-time">${event.time}</span><span class="wk-who"><strong>${escapeHtml(event.name)}</strong><span class="appt-caret" aria-hidden="true">${icon('chevronDown')}</span>${statusHtml(event)}</span><span class="wk-kind">${event.kindLabel}</span></button></li>`;
        })
        .join('');
      const free = day.free;
      const head = `<h3 id="wk-head-${day.date}"><span>${phraseBreaks(`${monthDay(day.date)}（${day.weekday}）`)}</span>${day.today ? '<span class="wk-today-mark">今天</span>' : ''}${markOf(day) && `<span class="wk-today-mark">${markOf(day)}</span>`}</h3>`;
      const closures = day.off.closed
        .filter((block) => block.label !== '休診')
        .map(
          (block) =>
            `，<span class="wk-chunk">${clockOf(block.start)}–${clockOf(block.end)} ${escapeHtml(block.label === '不開放' ? '' : block.label)}不開放</span>`
        )
        .join('');
      const left =
        free === undefined || model.slotsReady === false
          ? ''
          : model.noSlots
            ? closures &&
              `<p class="wk-meta">${phraseBreaks(closures.slice(1))}</p>`
            : freeHtml(
                day,
                `可約初診&nbsp;${free.initial}、回診&nbsp;${free.follow_up}${closures}`
              );
      // 沒有預約的日子縮成一行：日期、可約幾格；加開的那天才寫時間，平常的看營業時間。
      if (rows === '') {
        const line = model.noSlots
          ? ['沒有可約的時段']
          : [
              '沒有預約',
              left === ''
                ? ''
                : `可約初診&nbsp;${free.initial}、回診&nbsp;${free.follow_up}`
            ];
        if (day.extraOpen) line.splice(1, 0, hoursHtml(day.intervals));
        const text = `${line.filter(Boolean).join('，')}${closures}`;
        return `<section class="wk-daysec is-none${day.today ? ' is-today' : ''}" aria-labelledby="wk-head-${day.date}">${head}${left === '' || model.noSlots ? `<p class="wk-meta">${phraseBreaks(text)}</p>` : freeHtml(day, text)}</section>`;
      }
      return `<section class="wk-daysec${day.today ? ' is-today' : ''}" aria-labelledby="wk-head-${day.date}">${head}<p class="wk-meta">${phraseBreaks([hoursHtml(day.intervals), countText(day)].filter(Boolean).join('，'))}</p>${left}<ul class="wk-rows">${rows}</ul></section>`;
    })
    .join('');
  const tints = new Set(
    model.shownDays
      .flatMap((day) => day.events)
      .filter(({ tone }) => tone === 'live')
      .map(({ tint }) => tint)
  );
  return `<div class="wk wk-list">${days}</div>${toneKey(tints)}`;
}

/**
 * 整個本週畫面。options：today（台北日期）、now（毫秒）、compact（手機與平板用清單）、
 * openId（在原地展開的預約 id）、notes（{ early, truncated, slots }）、
 * cell（(預約 id) => 諮詢師那一格的 html）。
 */
export function renderWeek(state, weekStart, options) {
  const {
    today,
    now = Date.now(),
    compact,
    openId,
    notes = {},
    cell
  } = options;
  const model = weekModel(state, weekStart, today, now);
  model.slotsReady = notes.slots !== 'loading' && notes.slots !== 'failed';
  if (model.shownDays.length === 0)
    return `${notesHtml(notes)}<p class="wk-empty">這一週都休診，沒有門診。</p>`;
  // 整週沒有預約也沒有空格（多半是還沒開放）：說一次，不寫成像約滿的「0 格」，
  // 時間表也不會看起來整片都能約。
  model.noSlots =
    model.slotsReady &&
    model.shownDays.every(
      ({ free, events }) =>
        free !== undefined &&
        free.initial + free.follow_up + events.length === 0
    );
  const sub = `${model.closedText === '' ? '' : `<p class="wk-sub">${phraseBreaks(escapeHtml(model.closedText))}</p>`}${model.noSlots ? '<p class="wk-note" role="status">這一週還沒開放，沒有可約的時段。</p>' : ''}`;
  return `${sub}${notesHtml(notes)}${compact ? listHtml(model, openId, cell) : `${keyHtml(model)}${gridHtml(model, openId, cell)}`}`;
}
