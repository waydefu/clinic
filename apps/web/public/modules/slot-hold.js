import { bookableSlots } from './admin-view.js';
import { PERMISSIONS } from './constants.js';
import { taipeiDate, taipeiTodayDate } from './taipei-time.js';
import { assertRenderable } from './trusted-html.js';
import { phraseBreaks } from './ui-format.js';

/**
 * 月曆載好之前先佔的位子：和真的月曆（slot-calendar.js）同一份版面，只是看不見。按「改期」
 * 「約回診」時高度就留好了，載好後換上真的，下面的按鈕不會移動。版面的樣式在 workbench.css。
 */

export const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];
export const pad = (n) => String(n).padStart(2, '0');
export const utc = (date) => new Date(`${date}T00:00:00Z`);

export const daysInMonth = (ym) => {
  const [year, month] = ym.split('-').map(Number);
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
};

/** 週日為 0、週六為 6。 */
export const weekdayIndex = (date) => utc(date).getUTCDay();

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

/** 還沒選日期時的說明。窄的時候只列出能約的日期（.sc-listed），沒有別的日期可以比。 */
export const pickNote = (optional) =>
  `${phraseBreaks(optional ? '不約可以<wbr>直接儲存；要約，先選日期。' : '先選日期。')}<span class="sc-tinted">${phraseBreaks('有底色的日期<wbr>才能約，其他是休診、約滿，或還沒開放。')}</span><span class="sc-listed">${phraseBreaks('沒列出來的是休診、約滿，或還沒開放。')}</span>`;

const FOLLOW_UP_LABEL =
  '<p class="field-label"><span>直接約<span class="nowrap">回診時段</span><span class="nowrap">（可以不選）</span></span></p>';

/** 「約回診」那一格：標題、月曆的位置、說明。 */
const followUpSlotHtml = (calendar) =>
  `${FOLLOW_UP_LABEL}<div class="slot-host" data-slot-host role="group" aria-label="回診時段">${calendar}</div><input type="hidden" name="followUpSlotId"><p class="field-hint" data-follow-up-slot-note role="status"></p>`;

/** `from` 是月曆會從哪一天打開；不給就是第一個有時段的月份。 */
export function slotHoldHtml(
  state,
  kind,
  { original = '', optional = false, from = '' } = {}
) {
  const open = new Set(
    bookableSlots(state, kind).map(({ startsAt }) => taipeiDate(startsAt))
  );
  const months = state.slotMonths ?? [...open].map((date) => date.slice(0, 7));
  const ym = months.includes(from.slice(0, 7))
    ? from.slice(0, 7)
    : ([...open].sort()[0]?.slice(0, 7) ?? months.toSorted()[0]);
  if (ym === undefined) return '<span role="status">載入月曆中…</span>';
  const today = taipeiTodayDate();
  const cell = (date) => {
    if (date === null) return '<span class="sc-blank"></span>';
    const marks = [
      date === today ? '今天' : '',
      date === original ? '原本' : ''
    ].filter(Boolean);
    return `<span class="sc-day${open.has(date) ? '' : ' is-empty'}"><span>${Number(date.slice(8))}<span class="sc-listed">（${WEEKDAYS[weekdayIndex(date)]}）</span>${marks.map((mark) => `<small>${mark}</small>`).join('')}</span></span>`;
  };
  const note =
    open.size > 0
      ? pickNote(optional)
      : phraseBreaks(`${Number(ym.slice(5))}月沒有可約的時段，請看別的月份。`);
  return `<div class="sc is-hold"><div class="sc-nav" aria-hidden="true"><span class="sc-nav-button"></span><span class="sc-month"></span><span class="sc-nav-button"></span></div><div class="sc-month-body"><div class="sc-grid" aria-hidden="true">${WEEKDAYS.map((name) => `<span class="sc-weekday">${name}</span>`).join('')}${monthCells(ym).map(cell).join('')}</div><div class="sc-status"><p role="status">載入月曆中…</p></div></div><div class="sc-times" aria-hidden="true"><p class="sc-note">${note}</p></div></div>`;
}

/**
 * 直接約回診時段只在還沒約過、有可帶的看診項目、且角色同時能登錄回診與建立
 * 預約時提供。
 */
export function followUpAllowed(state, appointmentId) {
  const permissions = state.session?.permissions ?? [];
  return (
    state.appointments.find((item) => item.id === appointmentId)?.itemIds
      ?.length > 0 &&
    state.followUps.find((item) => item.appointmentId === appointmentId)
      ?.scheduledAppointmentId === undefined &&
    permissions.includes(PERMISSIONS.MANAGE_FOLLOW_UP) &&
    permissions.includes(PERMISSIONS.CREATE_BOOKING)
  );
}

/**
 * 選了「需要回診」：先佔好月曆的位子。不能用的（沒權限、已約過）把空位拿掉，回傳 false。
 * 改選別項時收起來，月曆本身留著。
 */
export function holdFollowUpSlot(state, form, group) {
  if (!followUpAllowed(state, form.dataset.followUpForm)) {
    group.remove();
    return false;
  }
  group.className = 'follow-up-field follow-up-slot';
  group.innerHTML = assertRenderable(
    followUpSlotHtml(slotHoldHtml(state, 'follow_up', { optional: true }))
  );
  group.hidden = false;
  form.addEventListener('change', (event) => {
    if (event.target.name === 'status')
      group.hidden = event.target.value !== 'required';
  });
  return true;
}
