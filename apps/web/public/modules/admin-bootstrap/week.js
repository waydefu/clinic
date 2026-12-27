// 工作臺的「本週」：讀資料、畫面、補讀空檔。
import {
  elements,
  activePanel,
  state,
  extras,
  paintFlash,
  cardModule
} from './shared.js';
import { assertRenderable } from '../trusted-html.js';
import { activateFormPlaceholders } from '../form-placeholders.js';
import { whenFree } from '../press.js';
import { holdHeight } from '../scroll-motion.js';
import { backlogGap } from '../admin-view.js';
import { taipeiDate, taipeiTodayDate } from '../taipei-time.js';
import {
  COMPACT_WEEK_QUERY,
  addDays,
  currentWeekStart,
  initialWeekStart,
  weekRangeText
} from '../week-view.js';
import { escapeHtml } from '../ui-format.js';

// 這幾個還在原檔（和事件、其他畫面綁在一起），小檔不能匯入原檔，由它傳進來。
let bookingContext, applyVisitTiming, dailyStylesReady;
function connectWeek(...deps) {
  [bookingContext, applyVisitTiming, dailyStylesReady] = deps;
}

// 本週頁目前顯示的週一（YYYY-MM-DD）。undefined 時於首次 render 對齊到最早一筆
// 預約／時段所在的週，讓合成資料一進來就有內容可看。
let weekStart;
// 沒按過上一週、下一週：線上模式跟著午夜換週（同今天頁的 viewDay）。
let weekAuto = true;
// 本週頁的程式與樣式，第一次打開才載入（同設定頁）。
let weekPage;
let weekLoading = false;
// 在原地展開的預約 id；那一筆的卡片接在 #week-view 裡（appointment-card.js）。
let weekOpenId;
let weekObserver;
let weekSignature = '';
// 這一週要讀的可約時段月份讀不到時，記下是哪一週，畫面上寫明並可重試。
let weekSlotFailed;
let weekSlotLoading;

// 手機與平板用清單、桌機用時間軸；64rem 與 workbench-week.css 的規劃一致，
// media query 不能用 CSS 變數。
const compactWeek = /* @__PURE__ */ window.matchMedia(COMPACT_WEEK_QUERY);

async function loadWeekPage() {
  if (weekLoading) return;
  weekLoading = true;
  const view = elements['week-view'];
  const note = (text, retry) => {
    view.replaceChildren(
      Object.assign(document.createElement('p'), {
        className: 'form-status',
        textContent: text
      })
    );
    // 讀取中與讀不到都要唸出來；畫好的整週不是報讀區，不會整張重唸。
    view.firstElementChild.setAttribute(
      'role',
      retry === undefined ? 'status' : 'alert'
    );
    if (retry === undefined) return;
    view.firstElementChild.append(
      ' ',
      Object.assign(document.createElement('button'), {
        className: 'button button-tertiary inline-retry',
        type: 'button',
        textContent: '重試',
        onclick: retry
      })
    );
  };
  note('正在載入本週頁…');
  let page;
  try {
    page = await whenFree(import('../week-page.js'));
    await whenFree(page.loadWeekStyles());
  } catch {
    // 模組沒抓到時瀏覽器會記住失敗，只能重新載入頁面；樣式沒抓到可以就地重試。
    weekLoading = false;
    note(
      '本週頁目前無法載入，請檢查網路後再試一次。',
      page === undefined ? () => location.reload() : loadWeekPage
    );
    return;
  }
  weekPage = page;
  weekLoading = false;
  if (activePanel === 'week-section') renderWeek();
}

function weekNotes(today) {
  const cutoff = taipeiDate(
    new Date(Date.now() - 7 * 86_400_000).toISOString()
  );
  return {
    // 線上載入「一週前到之後」的預約，更早的只有還沒處理完的。
    early: state.online === true && weekStart < cutoff,
    gap: backlogGap(state),
    truncated:
      state.appointmentsTruncated === true && addDays(weekStart, 6) >= today,
    slots:
      weekSlotFailed === weekStart
        ? 'failed'
        : weekSlotLoading === weekStart
          ? 'loading'
          : undefined
  };
}

/** 線上只先讀近兩個月的可約時段；翻到沒讀的月份才去讀，失敗寫明並可重試。 */
async function loadWeekSlots() {
  const have = state.slotMonths;
  if (have === undefined || weekSlotLoading !== undefined) return;
  const months = [
    ...new Set(
      Array.from({ length: 7 }, (_, index) =>
        addDays(weekStart, index).slice(0, 7)
      )
    )
  ].filter(
    (month) => month >= taipeiTodayDate().slice(0, 7) && !have.includes(month)
  );
  if (months.length === 0 || weekSlotFailed === weekStart) return;
  const shown = weekStart;
  weekSlotLoading = shown;
  renderWeek();
  try {
    for (const month of months) await bookingContext.readSlotMonth(month);
    weekSlotFailed = undefined;
  } catch {
    weekSlotFailed = shown;
  }
  weekSlotLoading = undefined;
  if (activePanel === 'week-section') renderWeek();
}

function renderWeek() {
  const today = taipeiTodayDate();
  // 檔案還沒載好就按上一週、下一週，也要知道現在是哪一週。
  weekStart =
    weekAuto && state.online === true
      ? currentWeekStart(state, today)
      : initialWeekStart(state, weekStart);
  if (!dailyStylesReady(renderWeek)) return;
  if (weekPage === undefined) {
    void loadWeekPage();
    return;
  }
  const current = weekStart === currentWeekStart(state, today);
  const now = Date.now();
  holdHeight(elements['week-section'], () => {
    elements['week-title'].textContent = current ? '本週' : '一週';
    // 日期只在「到」的後面換行，不拆開月日。標題是整組換行，中間要補一個換行點。
    elements['week-range'].innerHTML = assertRenderable(
      weekRangeText(weekStart, today)
        .match(/.+到|.+/g)
        .map((text) => `<span class="nowrap">${escapeHtml(text)}</span>`)
        .join('<span class="cut"></span>')
    );
    elements['week-today'].hidden = current;
    elements['week-today'].style.display = current ? 'none' : '';
    const view = elements['week-view'];
    const consultantOf = extras?.cellFor(state);
    const html = weekPage.renderWeek(state, weekStart, {
      today,
      now,
      cell:
        consultantOf &&
        ((id) =>
          consultantOf(state.appointments.find((item) => item.id === id))),
      compact: compactWeek.matches,
      openId: weekOpenId,
      notes: weekNotes(today)
    });
    const redraw = () => {
      view.innerHTML = assertRenderable(html);
      activateFormPlaceholders(view);
      weekPage.hydrateWeek(view);
      paintFlash();
    };
    if (cardModule === undefined) redraw();
    else cardModule.keepCardAcross(view, redraw);
  });
  weekSignature = weekPage.weekSignature(state, weekStart, today, now);
  watchWeekCard();
  applyVisitTiming();
  void loadWeekSlots();
}

/** 展開的卡片被收起（按收起、Esc、改期或取消完成）：週格換回原樣，焦點回到那一塊。 */
function watchWeekCard() {
  weekObserver?.disconnect();
  const view = elements['week-view'];
  const host = view.querySelector('[data-appointment-card]');
  if (host === null) {
    weekOpenId = undefined;
    return;
  }
  weekObserver = new MutationObserver(() => {
    // 重畫時卡片被搬到新的那一列：舊的那一列已不在畫面上，不算收起。
    if (!host.isConnected || host.querySelector('.appt-detail') !== null)
      return;
    weekObserver.disconnect();
    const id = weekOpenId;
    const hadFocus =
      host.contains(document.activeElement) ||
      document.activeElement === document.body;
    weekOpenId = undefined;
    renderWeek();
    if (hadFocus)
      view
        .querySelector(`[data-week-event="${CSS.escape(id)}"]`)
        ?.focus({ preventScroll: true });
  });
  weekObserver.observe(host, { childList: true });
}

/** 一分鐘一次：未到的有變、換日或現在線出了時間軸才重畫，否則只移線。 */
function tickWeek() {
  if (activePanel !== 'week-section' || weekPage === undefined) return;
  const now = Date.now();
  const today = taipeiTodayDate();
  if (
    weekPage.weekSignature(state, weekStart, today, now) !== weekSignature ||
    !weekPage.moveNow(elements['week-view'], now)
  )
    renderWeek();
}

// 匯入的值不能直接改，別的檔要改就呼叫這些。
const setWeekAuto = (value) => {
  weekAuto = value;
};
const setWeekStart = (value) => {
  weekStart = value;
};
const setWeekSlotFailed = (value) => {
  weekSlotFailed = value;
};
const setWeekOpenId = (value) => {
  weekOpenId = value;
};

export {
  compactWeek,
  weekStart,
  renderWeek,
  connectWeek,
  tickWeek,
  weekOpenId,
  setWeekAuto,
  setWeekStart,
  setWeekSlotFailed,
  setWeekOpenId
};
