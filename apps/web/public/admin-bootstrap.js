// Trusted Types default policy 必須先於其他模組註冊。
import { assertRenderable } from './modules/trusted-html.js';
import { activateFormPlaceholders } from './modules/form-placeholders.js';

import {
  appointmentPage,
  appointmentPageLabels,
  appointmentTarget,
  DEFAULT_APPOINTMENT_PAGE_SIZE,
  DEFAULT_APPOINTMENT_SORT,
  renderAccounts,
  renderAppointments,
  renderAudit,
  renderCaseAssignments,
  renderDelegations,
  renderFollowUps,
  nextUpAppointment,
  renderNextUp,
  renderOutbox,
  renderReleases,
  renderSchedule,
  renderTagPicker,
  renderTasks,
  roleLabel,
  sameClosure,
  summaryCounts
} from './modules/admin-view.js';
import { apiClient } from './modules/api-client.js';
import {
  loadStaffServerAuthority,
  isInternalTestBookingEnabled,
  resolveApiClient
} from './modules/api-client.js';
import { upsertPatient } from './modules/patient-registry.js';
import { runPendingAction } from './modules/async-action.js';
import { icon } from './modules/icons.js';
import {
  BOOKABLE_ITEMS,
  DELETE_APPOINTMENT_REASONS,
  MAX_BOOKING_ITEMS,
  PERMISSIONS,
  WEEKDAY_LABELS
} from './modules/constants.js';
import { hasPermission } from './modules/permissions.js';
import { disableWorkbenchCapability } from './modules/workbench-scope-policy.js';
import {
  overdueAppointments,
  patientCancelledAppointments
} from './modules/case-management.js';
import { renderTagOptions } from './modules/tag-picker.js';
import { taipeiDate, taipeiTodayDate } from './modules/taipei-time.js';
import {
  hydrateWeekView,
  currentWeekStart,
  initialWeekStart,
  renderAgendaView,
  renderWeekView
} from './modules/week-view.js';
import {
  applyWorkspacePanel,
  bootStaffWorkbench,
  initWorkspaceTabs
} from './modules/workspace-tabs.js';
import {
  clearCoverForFocus,
  scrollToElement
} from './modules/scroll-motion.js';
import { escapeHtml, formatFullDate, formatTime } from './modules/ui-format.js';

// 確認框只在按下動作之後才需要；延後載入，不佔工作臺首次傳輸量。
// 載入失敗（診所網路不穩）時給中文提示並當作取消，不讓按鈕看起來沒反應。
const importConfirmModule = async () =>
  await import('./modules/confirm-dialog.js');
async function loadConfirmModule() {
  try {
    // 網路卡住時 import 不會失敗，只會一直等。
    return await Promise.race([
      importConfirmModule(),
      new Promise((_, reject) => setTimeout(reject, 10_000))
    ]);
  } catch {
    message('確認視窗載入失敗，請檢查網路後再試一次。', 'error');
    return undefined;
  }
}
const confirmDialog = async (...args) =>
  (await loadConfirmModule())?.confirmDialog(...args) ?? false;
const confirmWithReason = async (...args) =>
  (await loadConfirmModule())?.confirmWithReason(...args);

// 工作臺的標記與樣式直接寫在 index.html 裡，不再於執行期 fetch 一份 shell
// 再抽換 document.body。那個做法多一次往返、會讓畫面從假骨架跳成真介面，
// 而且是先前 CSP 事故的成因（connect-src 少了 'self' 就整頁掛掉）。
const elements = Object.fromEntries(
  [...document.querySelectorAll('[id]')].map((element) => [element.id, element])
);
// index.html 裡的圖示位置（data-icon）在這裡補上 SVG；不把線稿寫進 HTML，守文件預算。
for (const el of document.querySelectorAll('[data-icon]'))
  el.innerHTML = assertRenderable(icon(el.dataset.icon));
const isOnline = !['127.0.0.1', 'localhost'].includes(window.location.hostname);
// D-007 延後：有後端的線上模式不提供個管指派（STAFF-CASE-DEFERRED-2026-11-28）。
if (isOnline) {
  disableWorkbenchCapability('CASE_MANAGEMENT');
  for (const el of document.querySelectorAll(
    '#case-section, a[href="#case-section"]'
  ))
    (el.closest('li') ?? el).hidden = true;
}
const mobileViewport = window.matchMedia('(max-width: 48rem)');
const appShell = document.querySelector('.app-shell');
// 商務區的操作回饋在區內；點擊時清掉頂端橫條殘留的舊訊息，避免兩處互相矛盾。
elements['business-section']?.addEventListener('click', () => {
  elements.status.textContent = '';
  elements.status.dataset.state = 'info';
});
const restrictedDom = [
  ...document.querySelectorAll('[data-admin-nav], [data-admin-only]')
];
let client = apiClient;
let serverAuthority;
let disposeBusinessView = () => {};
let businessViewGeneration = 0;
let activeBusinessViewGeneration = 0;

function isBusinessViewActivationCurrent(generation) {
  return (
    generation === businessViewGeneration &&
    window.location.hash === '#business-section' &&
    isAdminSession() &&
    elements['business-section']?.isConnected
  );
}

async function activateBusinessView() {
  const generation = ++businessViewGeneration;
  if (!isBusinessViewActivationCurrent(generation)) return;
  const root = elements['business-section'];
  const availability = root.querySelector('#business-availability');
  availability.textContent = '正在載入商務與驗收…';
  if (sessionStorage.getItem('calPilotCsrf')) {
    let prepareBusinessReauthentication;
    try {
      ({ prepareBusinessReauthentication } =
        await import('./modules/business-reauth.js'));
    } catch {
      if (isBusinessViewActivationCurrent(generation))
        availability.textContent =
          'Google + TOTP 重新登入目前無法載入，請稍後再試。';
      return;
    }
    if (!isBusinessViewActivationCurrent(generation)) return;
    try {
      await prepareBusinessReauthentication();
    } catch {
      if (isBusinessViewActivationCurrent(generation))
        availability.textContent =
          'Google + TOTP 重新登入目前無法載入，請稍後再試。';
      return;
    }
  }
  if (!isBusinessViewActivationCurrent(generation)) return;
  let initializeBusinessView;
  let createBusinessViewAccessInvalidationCleanup;
  try {
    ({ initializeBusinessView, createBusinessViewAccessInvalidationCleanup } =
      await import('./modules/business-view.js'));
  } catch {
    if (isBusinessViewActivationCurrent(generation))
      availability.textContent = '商務與驗收目前無法載入，請稍後再試。';
    return;
  }
  if (!isBusinessViewActivationCurrent(generation)) return;
  const navLink = document.querySelector(
    '[data-workspace-nav][href="#business-section"]'
  );
  disposeBusinessView();
  activeBusinessViewGeneration = generation;
  disposeBusinessView = initializeBusinessView({
    root,
    authorized: isAdminSession,
    onAccessInvalidated: createBusinessViewAccessInvalidationCleanup({
      isCurrent: () => generation === activeBusinessViewGeneration,
      resetDisposer: () => {
        activeBusinessViewGeneration = 0;
        businessViewGeneration += 1;
        disposeBusinessView = () => {};
      },
      elements,
      restrictedDom,
      root,
      navLink
    })
  });
  if (!sessionStorage.getItem('calPilotCsrf'))
    availability.textContent = '商務與驗收需連線診所測試伺服器才能使用。';
}

// 訊息列是常駐的：只有下一次 message() 才會換掉它。切換工作區或按「重新整理資料」
// 之後，上一個動作的結果（例如「預約已建立」）不再相關，這裡清掉；錯誤要留著。
// statusHash 記訊息是在哪個工作區出現的：登入成功是先設 hash 再顯示訊息，
// hashchange 較晚才觸發，不比對會把剛顯示的「已登入為…」清掉。宣告放在監聽之前，
// 避免開機的頂層 await 期間觸發 hashchange 時落入暫時性死區。
let inlineStatus;
let statusHash;
function clearStatus() {
  if (elements.status.dataset.state === 'error') return;
  message('');
  elements.status.replaceChildren(); // 讓 :empty 成立
}

window.addEventListener('hashchange', () => {
  if (statusHash !== window.location.hash) clearStatus();
  if (window.location.hash === '#business-section') {
    void activateBusinessView();
    return;
  }
  businessViewGeneration += 1;
  activeBusinessViewGeneration = 0;
  // 載入到一半就切走時，不能把「正在載入」留在畫面上（F-1201-15）。
  if (elements['business-availability'])
    elements['business-availability'].textContent = '';
  disposeBusinessView();
  disposeBusinessView = () => {};
});

// 維護者（system_admin）與主管開同一批管理區：營業時間、帳號、公告、稽核、商務
// （MAINTAINER-ROLE-2026-12-15）。確認正式上線與尾款只有主管，商務區自己擋。
function isAdminSession() {
  const role = state?.session?.account?.role;
  return (
    state?.session?.authenticated === true &&
    (role === 'manager' || role === 'system_admin')
  );
}

// 櫃台登入時直接把主管導覽與工作區移出 document，而不是只套 hidden。節點的
// event listener 會隨頁面 reload 重建；角色切換與登出都採 reload，避免前一個
// session 的治理表單、篩選或通知殘留在下一個 session。
function enforceRoleDomBoundary() {
  if (!state.session.authenticated || isAdminSession()) return;
  for (const element of restrictedDom) element.remove();
}

// 線上登出進行中（避免把還在跑的登出當成失敗）與登出未完成時的重試入口。
let logoutPending = false;
let logoutRecovery;

// 合成登入閘門：未登入時只顯示登入頁，登入後才顯示工作臺。這是 UX 原型、
// 不是安全邊界——權限仍由帳號角色決定，`state` 也已在瀏覽器內，登出不等於
// 伺服器端撤銷（AUTH-001／D-006）。
let skipPending = false;
function renderGate() {
  const credentialHint = document.querySelector('.login-hint');
  if (credentialHint !== null)
    credentialHint.hidden = serverAuthority !== undefined;
  const authenticated = state.session.authenticated === true;
  // 有後端（C1）時登入只走 CAL-PILOT 安全登入；合成帳密表單不可在登出後露出。
  const serverLogin = isOnline && isInternalTestBookingEnabled();
  elements['login-view'].hidden = authenticated || serverLogin;
  appShell.hidden = !authenticated;
  if (skipPending && authenticated) {
    skipPending = false;
    elements['main-content'].focus({ preventScroll: true });
  }
  // 線上登出沒完成時，分頁留著登出鎖，開機也不會掛上 Google 登入。這裡給一個
  // 重試入口，不讓畫面停在空白（web-workbench-3-8）。
  const locked =
    !authenticated &&
    serverLogin &&
    // 'calPilotOut' 即 pilot-google-totp-session.js 的 CALENDAR_PILOT_LOGOUT_GUARD_KEY；
    // 這裡不靜態 import 那個模組，以免它進入工作臺首次載入的閉包。
    sessionStorage.getItem('calPilotOut') === '1' &&
    // 說明卡已經請人重新登入（選錯帳號時自動登出）；失敗會重新載入再顯示重試。
    document.getElementById('session-ended').hidden;
  // 重試進行中保留入口；第一次登出進行中不提早宣稱「未完成」。
  if (locked && (!logoutPending || logoutRecovery?.hidden === false))
    logoutRecoveryView().hidden = false;
  else if (logoutRecovery) logoutRecovery.hidden = true;
}

// 登入中途收到 401：線上模式的登入頁與主畫面都藏著，不顯示說明卡就是整頁空白。
// 登出進行中與尚未登入（開機第一次讀取）不算。卡片模組收到 401 才載入；載入失敗就
// 重新載入頁面，同樣回到登入流程。
addEventListener('workbench:session-ended', () => {
  if (state?.session?.authenticated && !logoutPending)
    import('./modules/session-ended.js').then(
      (card) => card.showSessionEnded(),
      () => location.reload()
    );
});

function logoutRecoveryView() {
  if (logoutRecovery) return logoutRecovery;
  elements['login-view'].insertAdjacentHTML(
    'afterend',
    assertRenderable(
      '<main class="login-view" aria-labelledby="logout-recovery-heading"><div class="login-card"><h1 id="logout-recovery-heading">登出未完成</h1><p class="login-lead" id="logout-recovery-reason" role="alert">登出還沒完成，請按重試登出；完成前請不要離開這台電腦。</p><button class="button button-primary" type="button" aria-describedby="logout-recovery-reason">重試登出</button></div></main>'
    )
  );
  logoutRecovery = elements['login-view'].nextElementSibling;
  const retry = logoutRecovery.querySelector('button');
  retry.addEventListener('click', () => runCalendarPilotLogout(retry));
  return logoutRecovery;
}

function runCalendarPilotLogout(control) {
  logoutPending = true;
  return runUiAction({
    control,
    pendingLabel: '登出中…',
    action: async () => {
      const { runWorkbenchCalendarPilotLogout } =
        await import('./modules/pilot-google-totp-session.js');
      return runWorkbenchCalendarPilotLogout({
        post,
        render: () => {
          logoutPending = false;
          render();
        },
        importClient: () => import('./calendar-pilot-client.js')
      });
    },
    onSuccess: () => {
      window.location.hash = 'overview';
      window.location.reload();
    },
    failureMessage: (failure) => {
      logoutPending = false;
      // 給櫃台看的原因一律是中文：登出未完成就用它自己的說明，其他失敗不放
      // 瀏覽器的英文原文（例如模組載入失敗），改成固定的中文。
      const text =
        failure.code === 'CALENDAR_PILOT_LOGOUT_INCOMPLETE'
          ? failure.message
          : '登出功能目前無法載入，請稍後再試。';
      // 登出鎖住時工作臺（含 #status）整個隱藏：原因寫進看得到的重試入口
      // role=alert 才會顯示與播報，焦點也移過去（S-1）。文字可能與原本相同而
      // 不重唸，所以按鈕以 aria-describedby 指向它，聚焦時連同原因一起唸。
      if (logoutRecovery?.hidden === false) {
        logoutRecovery.querySelector('p').textContent = text;
        logoutRecovery.querySelector('button').focus();
      }
      return text;
    }
  });
}

function syncResponsiveDisclosures() {
  const topbarTools = document.querySelector('.topbar-tools');
  if (topbarTools !== null) topbarTools.open = !mobileViewport.matches;
  if (elements['week-calendar-disclosure'] !== undefined)
    elements['week-calendar-disclosure'].open = !mobileViewport.matches;
}

syncResponsiveDisclosures();
mobileViewport.addEventListener('change', syncResponsiveDisclosures);

// 預約工作區依現場頻率排列：先看週排程，再處理預約與回診；建立新預約收進
// 漸進揭露區塊。保留既有節點與事件綁定，只調整 DOM 順序。
const appointmentsHeading = document.querySelector(
  '#appointments-section > .section-heading'
);
const calendarDisclosure = elements['week-calendar-disclosure'];
const weekLegend = document.querySelector('.week-view-legend');
const appointmentListHeading = elements['appointment-list-heading'];
const appointmentFilters = elements['appointment-filters'];
const appointmentBatchBar = elements['appointment-batch-bar'];
const appointmentPagination = elements['appointment-pagination'];
const followUpWorkflow = elements['follow-up-workflow'];
if (
  appointmentsHeading !== null &&
  calendarDisclosure !== undefined &&
  appointmentListHeading !== undefined &&
  appointmentFilters !== undefined &&
  appointmentBatchBar !== undefined &&
  appointmentPagination !== undefined &&
  followUpWorkflow !== undefined
) {
  appointmentsHeading.after(
    calendarDisclosure,
    appointmentListHeading,
    appointmentFilters,
    appointmentBatchBar,
    elements.appointments,
    appointmentPagination,
    followUpWorkflow
  );
  const collisionHelp = weekLegend?.lastElementChild;
  if (collisionHelp !== null && collisionHelp !== undefined)
    collisionHelp.textContent =
      '沒有時間衝突時顯示整格；重疊時才並排。點事件查看完整預約。';
}

let state;
// 線上才有的諮詢師與注意標記畫面（modules/consultant-ui.js）。
let extras;
let filters = { status: 'today', kind: 'all', query: '' };
// 櫃台清單目前的排序。預設「時間遞增」＝原本寫死的行為。
let appointmentSort = { ...DEFAULT_APPOINTMENT_SORT };
// 目前頁碼與固定頁面大小只影響呈現，不進 state、不落地。
let appointmentPageNumber = 1;
// 批次操作勾選中的預約 id。只存在於目前顯示頁；換頁、篩選或排序後會清掉
// 不在新頁上的 id，避免畫面上五筆卻誤處理前一頁的預約。
const selectedAppointments = new Set();
// 每個批次處置允許的來源狀態，與 domain 的 planTransition 一致。批次不放寬
// 任何規則——它只是把同一個處置連續套用在多筆上。
const BATCH_ELIGIBLE_STATUS = {
  cancel: ['confirmed', 'cancellation_requested'],
  no_show: ['confirmed', 'cancellation_requested']
};
let slotKind = 'initial';
let selectedSlotId;
let bookingSuggestion;
// 「確認回診」帶入的伺服器患者 id：回診身分只認這個，不送 intake。
let followUpPatientId;
let prefilledBookingPhone;
// 已決定回診但被「調整回診」重新開啟編輯的預約 id；讓它暫時回到逐筆回診確認。
const editingFollowUps = new Set();
// 週檢視目前顯示的週一（YYYY-MM-DD）。undefined 時於首次 render 對齊到
// 最早一筆預約／時段所在的週，讓合成資料一進來就有內容可看。
let weekStart;
let nextUpId;

// 手機行程、桌機週曆；48rem 與 workbench.css 同步，media query 不能用 CSS 變數。
const compactCalendar = window.matchMedia('(max-width: 48rem)');

function renderWeek() {
  weekStart = initialWeekStart(state, weekStart);
  // 依 48rem 斷點只畫一份，避免重複預約按鈕、點擊處理與朗讀。
  elements['week-view'].innerHTML = assertRenderable(
    (compactCalendar.matches ? renderAgendaView : renderWeekView)(
      state,
      weekStart,
      taipeiTodayDate()
    )
  );
  hydrateWeekView(elements['week-view']);
  scrollWeekViewToNow();
  const end = new Date(`${weekStart}T04:00:00Z`);
  end.setUTCDate(end.getUTCDate() + 6);
  // 與清單同一個日期格式，只去掉年份（workbench-A11）。
  const day = (value) => formatFullDate(value).replace(/^\d+年/, '');
  elements['week-range'].textContent =
    `${day(`${weekStart}T04:00:00Z`)}～${day(end)}`;
}

/**
 * 桌機的時間網格在容器內部捲動（workbench.css 的 R-20 區塊），所以要把「現在」
 * 帶進視野——否則第一眼看到的是範圍最上緣，而平日 12:00 才開診，最上面那兩小時
 * 只有週六用得到。
 *
 * **只在容器仍停在頂端時才捲**：使用者自己捲過之後，每次 state 變動（新增預約、
 * 改狀態）都會重畫，這時把捲動位置搶回去等於把人踢回原點。
 */
function scrollWeekViewToNow() {
  const view = elements['week-view'];
  if (compactCalendar.matches || view.scrollTop !== 0) return;
  const now = view.querySelector('.wv-now');
  if (now === null) return;
  // 放在約三分之一處而不是正中央：往下看「接下來還有誰」比往上回顧更常用。
  const target = now.offsetTop - view.clientHeight / 3;
  view.scrollTop = Math.max(0, target);
}

// 轉向或拉動視窗會跨過斷點，此時要換成另一種檢視。只在 weekStart 已決定
// （日曆已渲染過）時才重畫，避免在初始化之前搶跑。
compactCalendar.addEventListener('change', () => {
  if (weekStart !== undefined) renderWeek();
});

// 頂端 #status 是唯一的 aria-live 播報點；anchorId 則把同一句話放到剛按下的
// 按鈕旁邊。長頁面上只寫頂端等於沒有回饋——操作者看不到成功或失敗的原因。
// 年、月日、星期、時間各自不斷行（#9、workbench-A1）：中文任兩字之間都能換行。
// 年與月日分成兩段：320 寬、文字 200% 時整個「2026年12月3日」比訊息還寬，會撐出
// 橫捲（E2b 第六輪）；兩段之間沒有空白，用 <wbr> 標出可換行處。
// 整句包成一個 span：#status 是 flex，直接放多段文字會讓每段各成一個 flex 項目，
// 前半句被擠成一兩字一行、片段之間的空格也不見（E2b 第三輪 #1）。
const DATE_PART = /(\d{4}年|\d{1,2}月\d{1,2}日|星期.|\d{1,2}:\d{2})/;
function setText(node, text) {
  const line = document.createElement('span');
  line.append(
    ...String(text ?? '')
      .split(DATE_PART)
      .map((part, index) =>
        index % 2 === 1
          ? Object.assign(document.createElement('span'), {
              className: 'nowrap',
              textContent: part
            })
          : part === '' && index > 0
            ? document.createElement('wbr')
            : part
      )
  );
  node.replaceChildren(line);
}

// 手機上成功、錯誤訊息黏在頂端；長句或放大文字時比預留的 8rem 高，捲動與焦點
// 定位要讓出它的實際高度，否則蓋住下方欄位（E2b 第三輪 #2，見 workbench.css）。
new ResizeObserver(() =>
  document.documentElement.style.setProperty(
    '--status-height',
    `${elements.status.offsetHeight}px`
  )
).observe(elements.status);

function message(text, tone = 'info', anchorId, retry) {
  statusHash = window.location.hash;
  setText(elements.status, text);
  elements.status.dataset.state = tone;
  const target = anchorId === undefined ? undefined : elements[anchorId];
  if (inlineStatus !== undefined && inlineStatus !== target) {
    inlineStatus.hidden = true;
    inlineStatus.textContent = '';
  }
  inlineStatus = target;
  if (target !== undefined) {
    setText(target, text);
    target.dataset.state = tone;
    target.hidden = false;
  }
  const retryTarget = target ?? elements.status;
  if (retry !== undefined) {
    const retryButton = document.createElement('button');
    retryButton.className = 'button button-tertiary inline-retry';
    retryButton.type = 'button';
    retryButton.textContent = '重試';
    retryButton.addEventListener('click', async () => {
      await retry();
    });
    retryTarget.append(' ', retryButton);
  }
}

async function runUiAction({
  control,
  pendingLabel,
  pendingMessage,
  anchorId,
  action,
  onSuccess,
  failureMessage = (error) => error.message
}) {
  if (pendingMessage !== undefined) message(pendingMessage, 'info', anchorId);
  const row = control?.closest(
    '[data-appointment-card], [data-appointment-forms]'
  );
  const id = row?.dataset.appointmentCard ?? row?.dataset.appointmentForms;
  const outcome = await runPendingAction({ control, pendingLabel, action });
  // 按鈕停用或整列重畫後焦點掉到 body（workbench-3、N1、WS-2）：還給原按鈕；它被重畫
  // 掉了就給同一筆那一列，該列被篩掉時給結果訊息。onSuccess 自己移過焦點就不動。
  const restoreFocus = (preferred) => {
    if (control === undefined || document.activeElement !== document.body)
      return;
    elements.status.tabIndex = -1;
    // 依序試，focus() 沒成功（隱藏、停用）就換下一個。
    for (const target of [
      preferred,
      control,
      id &&
        rowControl(
          document.querySelector(`[data-appointment-card="${CSS.escape(id)}"]`)
        ),
      elements.status
    ]) {
      target?.focus({ preventScroll: target === elements.status });
      if (document.activeElement === target) return;
    }
  };
  if (outcome.ok) {
    await onSuccess(outcome.value);
    restoreFocus();
    return true;
  }
  const retry =
    outcome.retry === undefined
      ? undefined
      : () =>
          runUiAction({
            control,
            pendingLabel,
            pendingMessage,
            anchorId,
            action,
            onSuccess,
            failureMessage
          });
  message(failureMessage(outcome.error), 'error', anchorId, retry);
  // 可以重試時焦點給「重試」：先前從 body 要按 33 次 Tab 才到（WS-2）。
  restoreFocus(
    retry &&
      (elements[anchorId] ?? elements.status).querySelector('.inline-retry')
  );
  // 409：別台已改過資料，立刻重讀，畫面才不會停在舊狀態。
  void sync?.afterFailure(outcome.error);
  return false;
}

// 那一列的主要動作，沒有就第一個控制項（workbench-3、6）。
const rowControl = (row) =>
  row?.querySelector('.appointment-primary-action') ??
  row?.querySelector('button, input');

async function post(path, body = {}) {
  const previousSession = {
    authenticated: state?.session?.authenticated === true,
    accountId: state?.session?.account?.id,
    role: state?.session?.account?.role
  };
  const requiredPermission = (() => {
    if (path === '/reset') return PERMISSIONS.MANAGE_SYSTEM;
    if (path.startsWith('/schedule/')) return PERMISSIONS.MANAGE_SCHEDULE;
    if (
      path === '/workspace/accounts' ||
      /\/workspace\/accounts\/.+\/toggle$/.test(path)
    )
      return PERMISSIONS.MANAGE_ACCOUNTS;
    if (
      [
        '/workspace/announcement',
        '/workspace/maintenance',
        '/workspace/releases',
        '/outbox/simulate',
        '/outbox/requeue'
      ].includes(path)
    )
      return PERMISSIONS.MANAGE_COMMUNICATIONS;
    if (path.startsWith('/follow-ups/')) return PERMISSIONS.MANAGE_FOLLOW_UP;
    if (path === '/case-assignments') {
      const assigned = state.caseAssignments.some(
        (item) =>
          item.appointmentId === body.appointmentId && item.status === 'active'
      );
      return assigned ? PERMISSIONS.REASSIGN_CASE : PERMISSIONS.ASSIGN_CASE;
    }
    if (path === '/bookings') return PERMISSIONS.CREATE_BOOKING;
    if (/\/bookings\/.+\/(reschedule|notes)$/.test(path))
      return PERMISSIONS.CREATE_BOOKING;
    if (/\/bookings\/.+\/delete$/.test(path))
      return PERMISSIONS.DELETE_APPOINTMENT;
    if (/\/bookings\/.+\/correct-no-show$/.test(path))
      return PERMISSIONS.CORRECT_NO_SHOW;
    if (
      /\/bookings\/.+\/(cancel|no-show|complete|complete-without-card)$/.test(
        path
      )
    )
      return path.endsWith('/cancel')
        ? PERMISSIONS.CANCEL_BOOKING
        : PERMISSIONS.COMPLETE_VISIT;
    return undefined;
  })();
  // 送出前的自我檢查（省一次註定失敗的往返）。**被委派的權限也算數**——否則
  // 這一層會在請求還沒離開畫面前就擋掉櫃台的刪除，授權碼永遠沒有機會被驗證。
  // 這裡放行不等於授權：store 仍會逐條 requirePermissionOrDelegation。
  if (
    requiredPermission !== undefined &&
    !state.session.permissions.includes(requiredPermission) &&
    !(state.session.delegatable ?? []).includes(requiredPermission)
  )
    throw new Error('目前合成帳號沒有執行此動作的權限。');

  let committed = false;
  try {
    if (isInternalTestBookingEnabled()) {
      const { applyEditWrite, commitInternalTestBookingWrite } =
        await import('./modules/internal-test-booking-transport.js');
      state = await commitInternalTestBookingWrite({
        path,
        body,
        state,
        request: (nextPath, nextOptions) =>
          client.request(nextPath, nextOptions),
        applyContractWrite: (writePath, writeBody, writeResult) => {
          if (
            !applyEditWrite(
              state,
              writePath,
              writeBody,
              writeResult,
              new Date().toISOString()
            )
          )
            applyContractWrite(writePath, writeBody, writeResult);
          committed = true;
        },
        onCommitted: (nextState) => {
          state = nextState;
          committed = true;
        }
      });
    } else {
      const result = await client.request(path, {
        method: 'POST',
        body: JSON.stringify(body)
      });
      if (Array.isArray(result?.appointments)) {
        state = result;
      } else if (path === '/schedule/publish') {
        state = await client.request('/state');
      } else {
        applyContractWrite(path, body, result);
      }
      committed = true;
    }
  } finally {
    if (committed) {
      const sessionChanged =
        previousSession.authenticated !==
          (state?.session?.authenticated === true) ||
        previousSession.accountId !== state?.session?.account?.id ||
        previousSession.role !== state?.session?.account?.role;
      if (
        path === '/workspace/login' ||
        path === '/workspace/logout' ||
        sessionChanged
      )
        clearBookingSuggestion();
      if (!['/workspace/logout', '/reset'].includes(path)) {
        enforceRoleDomBoundary();
        render();
        // 線上寫入只套用本機能推得出的欄位；背景重讀一次，與伺服器最終對齊。
        if (isInternalTestBookingEnabled() && !path.startsWith('/workspace/')) {
          sync?.discard();
          void sync?.refresh();
        }
      }
    }
  }
  return state;
}

function releaseOverlaySlot(slot, appointmentId) {
  if (
    slot?.reservationId === appointmentId ||
    slot?.reservationId === 'reserved'
  ) {
    delete slot.reservationId;
  }
}

const STEP_STATUS = {
  cancel: 'cancelled',
  'no-show': 'no_show',
  arrive: 'arrived',
  complete: 'completed'
};

function applyContractWrite(path, body, result) {
  if (typeof result?.appointmentId !== 'string') return;
  const now = new Date().toISOString();
  if (path === '/bookings') {
    const patientId =
      body.patient === undefined
        ? body.onBehalfPatientId
        : upsertPatient(state, body.patient).id;
    if (typeof patientId !== 'string')
      throw new Error('預約缺少可識別的患者。');
    const items = BOOKABLE_ITEMS.filter((item) =>
      (body.itemIds ?? []).includes(item.id)
    );
    state.appointments.push({
      id: result.appointmentId,
      slotId: body.slotId,
      startsAt: result.startsAt,
      patientId,
      bookingKind: body.bookingKind,
      itemIds: items.map((item) => item.id),
      itemLabel: items.map((item) => item.label).join('、'),
      status: result.status ?? 'confirmed',
      createdAt: now,
      updatedAt: now
    });
    const slot = state.slots.find((item) => item.id === body.slotId);
    if (slot !== undefined) slot.reservationId = result.appointmentId;
    return;
  }
  const step =
    /^\/bookings\/([^/]+)\/(cancel|no-show|arrive|complete|correct-no-show)$/.exec(
      path
    );
  if (step !== null) {
    const appointment = state.appointments.find((item) => item.id === step[1]);
    if (appointment === undefined) return;
    appointment.status = result.status ?? STEP_STATUS[step[2]];
    appointment.updatedAt = now;
    if (step[2] === 'cancel' || step[2] === 'no-show')
      releaseOverlaySlot(
        state.slots.find((item) => item.id === appointment.slotId),
        appointment.id
      );
    return;
  }
  const reschedule = /^\/bookings\/([^/]+)\/reschedule$/.exec(path);
  if (reschedule === null) return;
  const appointment = state.appointments.find(
    (item) => item.id === reschedule[1]
  );
  if (appointment === undefined) return;
  const targetSlotId =
    typeof body.targetSlotId === 'string' ? body.targetSlotId : body.slotId;
  const previous = state.slots.find((item) => item.id === appointment.slotId);
  releaseOverlaySlot(previous, appointment.id);
  appointment.slotId = targetSlotId;
  appointment.startsAt = result.startsAt;
  appointment.status = result.status ?? 'confirmed';
  appointment.updatedAt = now;
  const next = state.slots.find((item) => item.id === targetSlotId);
  if (next !== undefined) next.reservationId = appointment.id;
}

function renderSession() {
  if (state.session?.authenticated !== true || state.session.account == null) {
    elements['current-account-label'].textContent = '';
    elements['current-account-boundary'].textContent = '';
    applyWorkspacePanel();
    window.dispatchEvent(
      new CustomEvent('beauessence:workbench-access-change', {
        detail: { authorized: false }
      })
    );
    return;
  }
  elements['current-account-label'].textContent =
    `${state.session.account.label} · ${roleLabel(state.session.account.role)}`;
  elements['current-account-boundary'].textContent = isAdminSession()
    ? `可設定營業時間、${isOnline ? '' : '改派個管、'}帳號與系統治理。`
    : `可處理預約、到診、登錄回診指示${isOnline ? '' : '與首次個管指派'}。`;
  applyWorkspacePanel();
  window.dispatchEvent(
    new CustomEvent('beauessence:workbench-access-change', {
      detail: { authorized: isAdminSession() }
    })
  );
}

function renderFilters() {
  elements['appointment-status-filter'].value = filters.status;
  elements['appointment-kind-filter'].value = filters.kind;
  elements['appointment-search'].value = filters.query;
  elements['slot-kind-filter'].value = slotKind;
}

// 到診、未到的時間規則（VISIT-TRANSITION-TIMING-2026-12-02）由 domain 共用模組判斷；
// 登入後第一次畫清單才動態載入（未登入不下載）。工作臺沒有伺服器校正的時鐘，用
// Date.now()。按鈕先標成停用的樣子並說明原因，按下時再用當下時間判斷一次。
const VISIT_NOT_DUE = {
  arrive: '看診當天才能記到診。',
  no_show: '預約開始後才能記未到。'
};
let isVisitDue;
let visitTiming;
function loadVisitTiming() {
  visitTiming ??= import('./vendor/domain/appointment-visit-timing.js')
    .then((module) => {
      isVisitDue = (transition, id) =>
        module.isVisitTransitionDue(
          transition,
          state?.appointments.find((item) => item.id === id)?.startsAt,
          Date.now()
        );
      applyVisitTiming();
    })
    .catch(() => {});
  return visitTiming;
}
// 沒載入成功就不放行（fail closed），並講清楚是載入問題、不是時間未到。
async function visitNotDueReason(transition, ids) {
  await loadVisitTiming();
  if (isVisitDue === undefined)
    return '這項功能目前無法載入，請重新整理後再試。';
  return ids.every((id) => isVisitDue(transition, id))
    ? undefined
    : VISIT_NOT_DUE[transition];
}

function applyVisitTiming() {
  if (isVisitDue === undefined) {
    if (state?.session?.authenticated === true) void loadVisitTiming();
    return;
  }
  for (const button of elements.appointments.querySelectorAll(
    '[data-appointment-action="arrive"], [data-appointment-action="no_show"]'
  )) {
    const action = button.dataset.appointmentAction;
    const hintId = `visit-hint-${button.dataset.appointmentId}-${action}`;
    const hint = document.getElementById(hintId);
    if (isVisitDue(action, button.dataset.appointmentId)) {
      button.removeAttribute('aria-disabled');
      button.removeAttribute('title');
      button.removeAttribute('aria-describedby');
      hint?.remove();
    } else {
      button.setAttribute('aria-disabled', 'true');
      button.title = VISIT_NOT_DUE[action];
      // 手機沒有滑鼠停留的提示，原因要直接寫在按鈕旁（P3）。
      if (hint === null) {
        const note = document.createElement('span');
        note.className = 'visit-not-due-hint';
        note.id = hintId;
        note.textContent = VISIT_NOT_DUE[action];
        button.after(note);
      }
      button.setAttribute('aria-describedby', hintId);
    }
  }
  renderBatchBar();
}

function renderAppointmentList() {
  const page = appointmentPage(state, filters, appointmentSort, {
    page: appointmentPageNumber,
    pageSize: DEFAULT_APPOINTMENT_PAGE_SIZE
  });
  // 最後一頁因資料異動而消失時，純分頁模型會把頁碼夾回仍存在的最後一頁。
  appointmentPageNumber = page.page;

  // 只留下本頁畫得出來的選取：換頁、篩選、排序或處理完成後，殘留的 id 會讓
  // 「本頁已選 3 筆」與畫面上看得到的東西對不起來，也可能誤批次處理前一頁。
  const visible = new Set(page.ids);
  for (const id of [...selectedAppointments])
    if (!visible.has(id)) selectedAppointments.delete(id);

  const table = renderAppointments(
    state,
    filters,
    appointmentSort,
    selectedAppointments,
    { page: page.page, pageSize: page.pageSize }
  );
  elements.appointments.innerHTML = assertRenderable(
    extras?.list(table, state) ?? table
  );
  activateFormPlaceholders(elements.appointments);
  const labels = appointmentPageLabels(
    page,
    state.appointmentsTruncated === true
  );
  elements['appointment-result-summary'].textContent = labels.summary;
  elements['appointment-pagination'].hidden = page.totalCount === 0;
  elements['appointment-page-status'].textContent = labels.status;
  elements['appointment-page-prev'].disabled = page.page <= 1;
  elements['appointment-page-next'].disabled = page.page >= page.totalPages;
  renderBatchBar();
  applyVisitTiming();
}

function resetAppointmentPage() {
  appointmentPageNumber = 1;
}

/**
 * 把清單切到某筆預約所在頁並回傳它的列。
 *
 * 週檢視事件可能被目前的狀態／掛號別／搜尋條件濾掉；與原行為一致，這時先回到
 * 「全部」再找。差別是現在也會算出目標頁，不會只在第一頁找不到就放棄。
 */
function revealAppointmentCard(id, { resetFiltersIfMissing = false } = {}) {
  let page = appointmentPage(state, filters, appointmentSort, {
    page: appointmentPageNumber,
    pageSize: DEFAULT_APPOINTMENT_PAGE_SIZE
  });
  let index = page.allIds.indexOf(id);
  if (index === -1 && resetFiltersIfMissing) {
    filters = { status: 'all', kind: 'all', query: '' };
    renderFilters();
    page = appointmentPage(state, filters, appointmentSort, {
      page: 1,
      pageSize: DEFAULT_APPOINTMENT_PAGE_SIZE
    });
    index = page.allIds.indexOf(id);
  }
  if (index === -1) return null;

  appointmentPageNumber = Math.floor(index / DEFAULT_APPOINTMENT_PAGE_SIZE) + 1;
  renderAppointmentList();
  return elements.appointments.querySelector(
    `[data-appointment-card="${CSS.escape(id)}"]`
  );
}

/**
 * 批次操作列。
 *
 * 按鈕的啟用條件是「**每一筆**選取的預約都能執行這個處置」，而不是「有任何一筆
 * 可以」——後者會讓使用者以為十筆都處理了，實際上只動到三筆。狀態不符時直接
 * 停用並在摘要裡說明，不讓人按下去才發現失敗。
 */
function renderBatchBar() {
  const bar = elements['appointment-batch-bar'];
  const compact = elements['appointment-batch-compact'];
  const rows = [
    ...elements.appointments.querySelectorAll('[data-appointment-select]')
  ];
  // 沒有任何可選的列時整條收起來，畫面上不留一條空工具列。
  bar.hidden = compact.hidden = rows.length === 0;
  if (bar.hidden) return;

  const rowIds = new Set(rows.map((row) => row.dataset.appointmentSelect));
  const selected = [...selectedAppointments].filter((id) => rowIds.has(id));
  const permissions = state.session?.permissions ?? [];
  const statusOf = (id) =>
    state.appointments.find((item) => item.id === id)?.status;
  const eligible = (action) =>
    selected.length > 0 &&
    selected.every(
      (id) =>
        BATCH_ELIGIBLE_STATUS[action].includes(statusOf(id)) &&
        (action !== 'no_show' || isVisitDue?.('no_show', id) === true)
    );

  elements['appointment-selection-summary'].textContent =
    selected.length === 0
      ? '未選取本頁任何預約'
      : `本頁已選取 ${selected.length} 筆`;

  for (const [action, key] of [
    ['cancel', 'appointment-batch-cancel'],
    ['no_show', 'appointment-batch-no-show']
  ]) {
    const button = elements[key];
    // 沒有權限就整顆不出現，與單筆處置選單一致。
    button.hidden = !permissions.includes(PERMISSIONS.CANCEL_BOOKING);
    button.disabled = !eligible(action);
    // 精簡版的同一個動作跟著停用或隱藏。
    Object.assign(compact.querySelector(`[data-batch-action="${action}"]`), {
      hidden: button.hidden,
      disabled: button.disabled
    });
  }
  compact.hidden = selected.length === 0;
  compact.firstElementChild.textContent = `已選 ${selected.length} 筆`;

  // 全選方塊的三態：全選、全不選、部分選取（indeterminate＝無障礙 API 的
  // mixed）。indeterminate 只能用 JS 設，HTML 屬性沒有這個狀態。
  const selectAll = elements['appointment-select-all'];
  const allSelected = rows.length > 0 && selected.length === rows.length;
  selectAll.checked = allSelected;
  selectAll.indeterminate = selected.length > 0 && !allSelected;
}

/**
 * 把某個清單的筆數寫進它的 live region 摘要。
 *
 * 數的是**已經畫在 DOM 上的東西**而不是 state，因為公告的目的就是描述使用者
 * 眼前那份清單；兩者若因為篩選或權限而不一致，以畫面為準才不會誤導。
 */
function countSummary(summaryKey, listKey, selector, unit) {
  const count = elements[listKey].querySelectorAll(selector).length;
  elements[summaryKey].textContent = `${count} ${unit}`;
}

// 月曆與它的接線在 slot-pickers.js，櫃台用到才載入；載入失敗就地顯示重試。
const pickerContext = {
  confirm: confirmDialog,
  confirmWithText: async (...args) =>
    (await loadConfirmModule())?.confirmWithText(...args),
  elements,
  get state() {
    return state;
  },
  set state(next) {
    state = next;
    renderBookingForm();
  },
  request: (path, options) => client.request(path, options),
  editingFollowUps,
  message,
  post,
  render,
  runUiAction,
  selectSlot(id) {
    selectedSlotId = id;
    renderBookingForm();
    showFieldError(elements['booking-slot-group']);
  }
};
async function picker(name, host, ...args) {
  if (!host.hasChildNodes()) host.textContent = '載入月曆中…';
  let pickers;
  try {
    pickers = await import('./modules/slot-pickers.js');
    await pickers[name](pickerContext, ...args);
  } catch {
    // 模組沒抓到時瀏覽器會記住失敗，再 import 也不會重抓，只能重新整理。
    host.hidden = false;
    host.innerHTML = assertRenderable(
      `月曆目前無法載入。<button class="button" type="button">${pickers ? '重試' : '重新整理頁面'}</button>`
    );
    host.firstElementChild.onclick = () =>
      pickers ? picker(name, host, ...args) : location.reload();
  }
}

function pickFollowUpSlots(forms) {
  for (const form of forms) {
    const group = form.querySelector('[data-follow-up-slot]:empty');
    if (group && form.elements.status.value === 'required')
      picker('followUpPicker', group, form);
  }
}

function renderSlotList() {
  if (elements['booking-workflow'].open || elements.slots.hasChildNodes())
    picker('bookingPicker', elements.slots, slotKind, selectedSlotId);
}
elements['booking-workflow'].addEventListener('toggle', renderSlotList);

function renderSummary() {
  // T2-WB-02：三張卡是「今日工作」，與它們連結的清單（預設即當日）同一口徑，
  // 不是全量存量。口徑由 admin-view 的 summaryCounts 擁有，這裡只負責顯示。
  const counts = summaryCounts(state);
  elements['available-count'].textContent = String(counts.available);
  elements['confirmed-count'].textContent = String(counts.pending);
  elements['completed-count'].textContent = String(counts.completed);
  // 鈴鐺每分鐘用現在時間重算；這兩張卡跟著即時算，不用上次讀 /state 時存的值。
  elements['task-list'].innerHTML = assertRenderable(
    renderTasks({
      ...state,
      tasks: {
        ...state.tasks,
        overdueArrivals: overdueAppointments(state),
        patientCancellations: patientCancelledAppointments(state)
      }
    })
  );
  nextUpId = nextUpAppointment(state)?.id;
  elements['next-up'].innerHTML = assertRenderable(renderNextUp(state));
  // 待辦件數是「有幾種待辦還沒清掉」，不是總筆數——首頁要回答的是「還有幾件事
  // 要處理」。零筆的待辦本來就不會出現，所以直接數卡片。
  const openTasks = elements['task-list'].querySelectorAll('.task-card').length;
  elements['task-summary'].textContent =
    openTasks === 0 ? '目前沒有待辦事項' : `${openTasks} 類待辦需要處理`;
  elements['schedule-version-chip'].textContent =
    `已發布營業時間 v${state.scheduleMeta.publishedVersion}`;
}

function renderBookingForm() {
  if (elements['booking-items'].querySelector('label') === null)
    elements['booking-items'].insertAdjacentHTML(
      'beforeend',
      assertRenderable(
        renderTagOptions(BOOKABLE_ITEMS, [], {
          data: 'data-booking-item'
        })
      )
    );
  if (elements['booking-tags'].querySelector('label') === null)
    elements['booking-tags'].insertAdjacentHTML(
      'beforeend',
      assertRenderable(renderTagPicker())
    );
  const slot = state.slots.find((item) => item.id === selectedSlotId);
  elements['booking-slot-hint'].textContent =
    slot === undefined
      ? '請先在上方「可預約時段」選一個時間。'
      : // 走共用的格式化器：時區與格式只有 taipei-time／ui-format 一個來源，
        // 這裡先前自己拼 `toLocaleString('zh-TW', { timeZone: … })`，於是同一個
        // 時間在櫃台的兩處顯示成兩種樣子。
        `已選擇時段：${formatFullDate(slot.startsAt)} ${formatTime(slot.startsAt)}`;
}

function renderCommunicationForms() {
  const a = state.workspace.announcement;
  elements['operations-announcement'].hidden = a.status !== 'published';
  elements['operations-announcement'].innerHTML = assertRenderable(
    a.status === 'published'
      ? `<strong>${escapeHtml(a.title)}</strong><span>${escapeHtml(a.body)}</span>`
      : ''
  );
  if (!isAdminSession()) return;
  elements['announcement-status'].value = a.status;
  elements['announcement-title'].value = a.title;
  elements['announcement-body'].value = a.body;
  const m = state.workspace.maintenance;
  elements['maintenance-enabled'].checked = m.enabled;
  elements['maintenance-title'].value = m.title;
  elements['maintenance-body'].value = m.body;
  elements['maintenance-starts-at'].value = m.startsAt ?? '';
  elements['maintenance-resume-at'].value = m.resumeAt ?? '';
  elements['release-list'].innerHTML = assertRenderable(
    renderReleases(state.workspace)
  );
  countSummary(
    'release-list-summary',
    'release-list',
    '.release-row',
    '筆發布紀錄'
  );
}

function renderBlockedTimesForm() {
  const blocked = state.scheduleDraft.blockedTimes ?? {
    initial: [],
    follow_up: []
  };
  if (document.activeElement !== elements['blocked-initial'])
    elements['blocked-initial'].value = (blocked.initial ?? []).join('、');
  if (document.activeElement !== elements['blocked-follow-up'])
    elements['blocked-follow-up'].value = (blocked.follow_up ?? []).join('、');
}

function render() {
  if (serverAuthority !== undefined && state !== undefined)
    state = serverAuthority.applyCalendarPilotWorkbenchAuthority(state);
  renderGate();
  renderSession();
  renderFilters();
  renderSummary();
  renderBookingForm();
  renderSlotList();
  renderWeek();
  renderAppointmentList();
  elements['follow-up-list'].innerHTML = assertRenderable(
    renderFollowUps(state, editingFollowUps)
  );
  elements['case-assignment-list'].innerHTML = assertRenderable(
    renderCaseAssignments(state)
  );
  activateFormPlaceholders(elements['follow-up-list']);
  activateFormPlaceholders(elements['case-assignment-list']);
  pickFollowUpSlots(elements['follow-up-list'].querySelectorAll('form'));
  // 每個清單的內容都是整批置換，所以清單本身不是 live region；改由這些簡短的
  // 摘要負責公告「變了、現在有幾筆」。詳見 index.html 裡 #appointments 上方的
  // 說明。計數一律直接數 DOM，數字才不會和實際畫出來的東西分家。
  countSummary(
    'follow-up-summary',
    'follow-up-list',
    '[data-follow-up-form]',
    '筆待確認'
  );
  countSummary(
    'case-summary',
    'case-assignment-list',
    '[data-case-row]',
    '筆個案'
  );
  renderCommunicationForms();
  if (isAdminSession()) {
    elements['published-schedule'].innerHTML = assertRenderable(
      renderSchedule(state.schedule, false)
    );
    elements['draft-schedule'].innerHTML = assertRenderable(
      renderSchedule(state.scheduleDraft, true)
    );
    renderBlockedTimesForm();
    // 另一位主管發布了新版：草稿已改為新版，晶片顯示 transport 給的提示句，
    // 並用既有的琥珀提示色（N-3），不新增色碼。
    elements['schedule-draft-status'].textContent =
      state.scheduleMeta.draftConflict ??
      (state.scheduleMeta.draftDirty ? '有未發布變更' : '草稿與發布版本一致');
    elements['schedule-draft-status'].className =
      `status-chip ${state.scheduleMeta.draftConflict ? 'status-cancellation_requested' : state.scheduleMeta.draftDirty ? 'is-reserved' : 'is-available'}`;
    elements['publish-schedule'].disabled = !state.scheduleMeta.draftDirty;
    elements['discard-schedule'].disabled = !state.scheduleMeta.draftDirty;
    elements['account-list'].innerHTML = assertRenderable(
      renderAccounts(state.workspace)
    );
    countSummary(
      'account-summary',
      'account-list',
      '[data-account-row]',
      '個帳號'
    );
    elements['delegation-list'].innerHTML = assertRenderable(
      renderDelegations(state.workspace)
    );
    countSummary(
      'delegation-summary',
      'delegation-list',
      '[data-authorization-row]',
      '組授權碼'
    );
    elements['audit-events'].innerHTML = assertRenderable(
      renderAudit(state, elements['audit-filter'].value)
    );
    elements['outbox-jobs'].innerHTML = assertRenderable(renderOutbox(state));
  }
  syncBell();
  maybeShowDailyNotice();
  // 某些 render helper 會依資料狀態更新 hidden；最後重新套用工作區可見性，
  // 確保首頁專用的主視覺／公告不會在建立預約等重新渲染後跑到其他工作區。
  applyWorkspacePanel();
}

// F-W12-06：每個台北日第一次登入時顯示一次「今日提醒」。模組在需要時才載入，
// 每個帳號每次載入只判斷一次（同一次載入換帳號登入會再判斷；不佔工作臺的初始傳輸量）。
let dailyNoticeAccountId;
function maybeShowDailyNotice() {
  if (state?.session?.authenticated !== true) return;
  const accountId = state.session.account.id;
  if (dailyNoticeAccountId === accountId) return;
  dailyNoticeAccountId = accountId;
  // 提醒不是必要流程；模組載入失敗就略過，不留 unhandled rejection。
  import('./modules/daily-notice.js')
    .then((module) => module.showDailyNotice(state))
    .catch(() => {});
}

// 導覽鈴鐺：有「取消待確認」或「已過時未處理」時亮紅點，提醒櫃台別忽略。
// 清單是一般 popover，不掛 aria-live、不使用 modal dialog，也不改變 header 高度。
//
// D-f（業主 2026-07-27）：過時未到**併入現有鈴鐺**，不新增第二個彈窗——櫃台已經
// 有一個要看的地方，再加一個只會讓兩個都被忽略。
// C-07：患者自行取消。時段已空出來，只是讓櫃台知道，到期自動消失（見 case-management）。
// 順序即排序：過時的排前面（現場正在發生的事），患者自行取消只是知會，排最後。
// key 是首頁待辦卡的 data-task-key；status 是點進清單時套用的篩選。
const BELL_KINDS = [
  {
    key: 'overdueArrivals',
    reason: '已過時未處理',
    summary: '已過時未處理',
    status: 'active'
  },
  {
    key: 'cancellationRequests',
    reason: '取消待確認',
    summary: '取消要求待聯絡確認',
    status: 'cancellation_requested'
  },
  {
    key: 'patientCancellations',
    reason: '患者已自行取消',
    summary: '患者已自行取消',
    status: 'cancelled'
  }
];

function bellItems() {
  const overdue = new Set(overdueAppointments(state));
  const patientCancelled = new Set(patientCancelledAppointments(state));
  return state.appointments
    .map((appointment) => ({
      appointment,
      rank: overdue.has(appointment.id)
        ? 0
        : appointment.status === 'cancellation_requested'
          ? 1
          : patientCancelled.has(appointment.id)
            ? 2
            : -1
    }))
    .filter((entry) => entry.rank >= 0)
    .sort(
      (left, right) =>
        left.rank - right.rank ||
        String(left.appointment.startsAt).localeCompare(
          String(right.appointment.startsAt)
        )
    );
}

function setNotificationOpen(open, { returnFocus = false } = {}) {
  elements['notification-popover'].hidden = !open;
  elements['nav-bell'].setAttribute('aria-expanded', String(open));
  if (!open && returnFocus) elements['nav-bell'].focus();
}

function syncBell() {
  const pending = bellItems();
  elements['nav-bell-dot'].hidden = pending.length === 0;
  elements['nav-bell'].classList.toggle('has-alert', pending.length > 0);
  elements['nav-bell'].setAttribute(
    'aria-label',
    pending.length === 0 ? '通知，沒有未讀' : `通知，${pending.length} 筆未讀`
  );
  elements['notification-summary'].textContent =
    pending.length === 0
      ? '目前沒有待處理的通知。'
      : `${BELL_KINDS.map(({ summary }, rank) => {
          const count = pending.filter((entry) => entry.rank === rank).length;
          return count > 0 ? `${count} 筆${summary}` : '';
        })
          .filter((part) => part !== '')
          .join('；')}。`;
  elements['notification-list'].innerHTML = assertRenderable(
    pending
      .map(({ appointment: item, rank }) => {
        const reason = BELL_KINDS[rank].reason;
        const person = state.patients.find((p) => p.id === item.patientId);
        // 原因要寫出來。清單裡現在有兩種通知，而「排在前面」不是任何人讀得到的線索。
        return `<li class="bell-row"><strong>${escapeHtml(person?.name ?? '（未留姓名）')}</strong><span class="bell-reason">${escapeHtml(reason)}</span><a href="tel:${escapeHtml(person?.phone ?? '')}">${escapeHtml(person?.phone ?? '')}</a><span class="code">${escapeHtml(formatFullDate(item.startsAt))} ${escapeHtml(formatTime(item.startsAt))}</span></li>`;
      })
      .join('')
  );
  elements['notification-goto'].hidden = pending.length === 0;
  if (pending.length === 0) setNotificationOpen(false);
}

// 「已過時未處理」是**時間**造成的狀態改變：沒有任何使用者動作會觸發它，櫃台
// 開著同一個畫面，某一筆預約會在某一分鐘自己變成待處理。所以這裡需要一個計時器
// ——這是全站唯一一個。
//
// 每分鐘一次而不是每秒：門檻是十分鐘，一分鐘的解析度綽綽有餘，而每秒重畫會在
// 一台整天開著的櫃台機器上白白燒電。而且**只更新鈴鐺與首頁待辦**，不重畫整張
// 清單——重畫會把使用者正在展開的改期或備註表單收起來。
const OVERDUE_POLL_MS = 60_000;
window.setInterval(() => {
  if (state === undefined) return;
  syncBell();
  renderSummary();
  applyVisitTiming();
}, OVERDUE_POLL_MS);

// 線上模式：其他櫃台或患者自助的預約，這台要看得到（見 workbench-sync.js）。
let sync;
if (isInternalTestBookingEnabled()) {
  (await import('./modules/online-panels.js')).limitOnlinePanels();
  extras = await import('./modules/consultant-ui.js');
  extras.mount(pickerContext);
  const { startWorkbenchSync } = await import('./modules/workbench-sync.js');
  sync = startWorkbenchSync({
    elements,
    read: () => client.request('/state'),
    apply: (next) => {
      state = next;
      enforceRoleDomBoundary();
      render();
    },
    enabled: () => state?.session?.authenticated === true
  });
}

elements['sync-refresh'].addEventListener('click', clearStatus);

elements['nav-bell'].addEventListener('click', () => {
  const opening = elements['notification-popover'].hidden;
  setNotificationOpen(opening);
  if (opening) elements['notification-close'].focus();
});
elements['notification-close'].addEventListener('click', () =>
  setNotificationOpen(false, { returnFocus: true })
);
// 「前往處理」與首頁待辦卡共用：把清單篩選設成剛剛看到的那一類，找不到那一筆是最糟的結果。
function showAppointmentsWithStatus(status, id) {
  filters = { status, kind: 'all', query: '' };
  renderFilters();
  resetAppointmentPage();
  // 清單由舊到新分頁；直接跳到目標那一筆所在頁，不停在第 1 頁。
  if (id === undefined || revealAppointmentCard(id) === null)
    renderAppointmentList();
}

// 「前往處理」與首頁待辦卡共用：篩選預設「當日」，昨天以前逾時的與患者自行取消的
// 預約不會出現，所以先把篩選設成剛剛看到的那一類，並跳到那一筆所在頁。
elements['notification-goto'].addEventListener('click', () => {
  // 只有一種通知時縮到那一種，混合時看全部，不把其他幾筆藏起來。
  const items = bellItems();
  const ranks = new Set(items.map((entry) => entry.rank));
  showAppointmentsWithStatus(
    ranks.size === 1 ? BELL_KINDS[[...ranks][0]].status : 'all',
    items[0]?.appointment.id
  );
  setNotificationOpen(false);
});

elements['task-list'].addEventListener('click', (event) => {
  const key = event.target.closest?.('[data-task-key]')?.dataset.taskKey;
  const rank = BELL_KINDS.findIndex((kind) => kind.key === key);
  if (rank >= 0)
    showAppointmentsWithStatus(
      BELL_KINDS[rank].status,
      bellItems().find((entry) => entry.rank === rank)?.appointment.id
    );
});
document
  .querySelector('[data-status-shortcut]')
  .addEventListener('click', () => showAppointmentsWithStatus('today'));
// 下一位可能不在今天，清單要看得到他；點過別的待辦卡後篩選不會自己還原。
// 跳到卡片上寫的那一位：畫面一分鐘才更新一次，重算可能已經換人。
elements['next-up'].addEventListener('click', (event) => {
  if (event.target.closest?.('.summary-action'))
    showAppointmentsWithStatus('active', nextUpId);
});

function isEditableShortcutTarget(target) {
  return (
    target instanceof Element &&
    target.closest(
      'input, textarea, select, [contenteditable]:not([contenteditable="false"])'
    ) !== null
  );
}

function focusAppointmentSearch() {
  window.location.hash = 'appointments-section';
  window.setTimeout(() => elements['appointment-search'].focus(), 0);
}

// 「更多處置」與手機的「工作臺設定」是 <details> 選單：Esc、點外面、焦點離開或選完
// 一項就收起，焦點在選單裡時回到開關（workbench-4、workbench-A2）。桌機的設定列一直展開。
function closeMenus(keep) {
  let closed = false;
  for (const menu of document.querySelectorAll(
    '.action-menu[open], .topbar-tools[open]'
  )) {
    if (
      menu.contains(keep) ||
      (!mobileViewport.matches && menu.matches('.topbar-tools'))
    )
      continue;
    const hadFocus = menu.contains(document.activeElement);
    menu.open = false;
    closed = true;
    if (hadFocus) menu.querySelector('summary').focus();
  }
  return closed;
}
// capture：在處置開出確認框之前先收起並把焦點交回開關，確認框關閉後焦點才有地方回。
document.addEventListener(
  'click',
  (event) => {
    if (event.target.closest('.action-menu-list button') !== null) closeMenus();
  },
  true
);
elements['theme-picker'].addEventListener('change', () => closeMenus());

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !elements['notification-popover'].hidden) {
    event.preventDefault();
    setNotificationOpen(false, { returnFocus: true });
    return;
  }
  if (event.key === 'Escape' && closeMenus()) {
    event.preventDefault();
    return;
  }
  if (
    event.defaultPrevented ||
    event.repeat ||
    state?.session?.authenticated !== true ||
    isEditableShortcutTarget(event.target)
  )
    return;

  if (event.key === '/' && !event.altKey && !event.ctrlKey && !event.metaKey) {
    event.preventDefault();
    focusAppointmentSearch();
    return;
  }
  if (
    event.key.toLocaleLowerCase('en-US') === 'n' &&
    event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey
  ) {
    event.preventDefault();
    openOrdinaryBookingWorkflow({ focusFirstField: true });
  }
});
document.addEventListener('pointerdown', (event) => {
  closeMenus(event.target);
  if (
    !elements['notification-popover'].hidden &&
    event.target.closest('.notification-center') === null
  )
    setNotificationOpen(false);
});
document.addEventListener('focusin', (event) => {
  closeMenus(event.target);
  // 聚焦的控制項不落在黏住的結果訊息或精簡批次列底下（E2b 第五輪 B2，WebKit 的
  // focus()）。桌機的訊息一直黏在頂端，Shift+Tab 往上時同樣會被蓋住（workbench-7）；
  // 桌機只在鍵盤聚焦時讓開，滑鼠點下去不捲走按鈕。
  if (mobileViewport.matches || event.target.matches(':focus-visible')) {
    clearCoverForFocus(event.target, elements.status);
    // 精簡批次列是 fixed，scroll-motion 只認 sticky 的遮擋物，這裡自己讓開（同樣留 8px）。
    const compact = elements['appointment-batch-compact'];
    window.requestAnimationFrame(() => {
      const top = event.target.getBoundingClientRect().top;
      const overlap =
        getComputedStyle(compact).position === 'fixed' &&
        !compact.contains(event.target)
          ? compact.getBoundingClientRect().bottom + 8 - top
          : 0;
      if (overlap > 0 && top >= 0)
        window.scrollBy({ top: -overlap, behavior: 'instant' });
    });
  }
  if (
    !elements['notification-popover'].hidden &&
    !elements['notification-popover'].contains(event.target) &&
    event.target !== elements['nav-bell']
  )
    setNotificationOpen(false);
});

async function updateDraft(
  mutator,
  text,
  anchorId,
  control,
  failurePrefix = '未套用'
) {
  const draft = structuredClone(state.scheduleDraft);
  mutator(draft);
  return runUiAction({
    control,
    pendingLabel: '儲存中…',
    anchorId,
    // 一併送畫面草稿所根據的已發布版本：背景重讀看到的新版本可能還沒套用到
    // 畫面（N-d）。有未發布變更時沿用草稿原本的根據，否則就是畫面上的已發布版本。
    action: () =>
      post('/schedule/draft', {
        draft,
        baseVersion: state.scheduleMeta.draftDirty
          ? state.scheduleMeta.draftBaseVersion
          : state.scheduleMeta.publishedVersion
      }),
    onSuccess: () => message(text, 'success', anchorId),
    failureMessage: (error) => `${failurePrefix}：${error.message}`
  });
}

function parseTimeList(value) {
  return value
    .split(/[、,，\s]+/)
    .map((item) => item.trim())
    .filter((item) => item !== '');
}

elements['login-form'].addEventListener('submit', async (event) => {
  event.preventDefault();
  await runUiAction({
    control: event.submitter,
    pendingLabel: '登入中…',
    anchorId: 'login-error',
    action: () =>
      post('/workspace/login', {
        username: elements['login-account'].value,
        password: elements['login-password'].value
      }),
    onSuccess: () => {
      elements['login-password'].value = '';
      elements['login-error'].hidden = true;
      elements['login-error'].textContent = '';
      window.location.hash = 'overview';
      message(`已登入為 ${state.session.account.label}。`, 'success');
      elements['main-content'].focus({ preventScroll: true });
    },
    failureMessage: (error) => {
      // 登入失敗把訊息就地顯示在登入表單旁（工作臺的 #status 這時隱藏）。
      elements['login-error'].textContent = error.message;
      elements['login-error'].hidden = false;
      elements['login-password'].value = '';
      elements['login-password'].focus();
      return error.message;
    }
  });
});

elements['logout'].addEventListener('click', async () => {
  clearBookingSuggestion();
  await runCalendarPilotLogout(elements['logout']);
});

elements['reset-state'].addEventListener('click', async () => {
  if (
    !(await confirmDialog(
      '你即將清除這個瀏覽器內的全部合成測試資料，包含預約、患者、營業時間草稿與操作紀錄。此動作無法復原；確定繼續？',
      { danger: true, confirmLabel: '清除全部測試資料' }
    ))
  )
    return;
  await runUiAction({
    control: elements['reset-state'],
    pendingLabel: '清除中…',
    action: () => post('/reset'),
    onSuccess: () => window.location.reload(),
    failureMessage: (error) => `未能清除：${error.message}`
  });
});

function openBookingWorkflow({ focusFirstField = false } = {}) {
  window.location.hash = 'appointments-section';
  elements['booking-workflow'].open = true;
  // 只捲一次（workbench-15）。Alt+N 是鍵盤操作，瞬間到位，交給 focus() 確保欄位在
  // 畫面內；點擊時可平滑捲動，focus 就不能再捲，否則會打斷它。
  window.setTimeout(() => {
    scrollToElement(
      elements['booking-workflow'],
      'start',
      elements.status,
      focusFirstField ? 'instant' : undefined
    );
    const target = focusFirstField
      ? elements['booking-name']
      : elements['booking-workflow'].querySelector('summary');
    target?.focus({ preventScroll: !focusFirstField });
  }, 0);
}

function clearPrefilledBookingPhone() {
  prefilledBookingPhone = undefined;
  elements['booking-phone'].required = true;
  elements['booking-phone'].removeAttribute('placeholder');
}

for (const id of [
  'booking-name',
  'booking-phone',
  'booking-birth-month',
  'booking-birth-day',
  'booking-nationality'
]) {
  elements[id].addEventListener('input', clearPrefilledBookingPhone);
  elements[id].addEventListener('change', clearPrefilledBookingPhone);
}
elements['booking-form'].addEventListener('reset', clearPrefilledBookingPhone);

function openOrdinaryBookingWorkflow(options = {}) {
  clearPrefilledBookingPhone();
  followUpPatientId = undefined;
  if (bookingSuggestion !== undefined) clearBookingSuggestion();
  openBookingWorkflow(options);
}

async function setBookingSuggestion(detail) {
  if (
    state?.workspace?.authenticated !== true ||
    !hasPermission(state, PERMISSIONS.CREATE_BOOKING) ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(String(detail?.patientId ?? '')) ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(String(detail?.candidateId ?? '')) ||
    typeof detail?.patientName !== 'string' ||
    Number.isNaN(Date.parse(String(detail?.startsAt ?? '')))
  )
    return;

  clearPrefilledBookingPhone();
  bookingSuggestion = {
    patientId: detail.patientId,
    patientName: detail.patientName,
    candidateId: detail.candidateId
  };
  const patientFieldset =
    elements['booking-form'].querySelector('.field-group');
  patientFieldset.hidden = true;
  for (const control of patientFieldset.querySelectorAll('input, select'))
    control.disabled = true;
  elements['booking-suggestion-label'].textContent =
    `為 ${detail.patientName} 建立預約；病患資料已連結，不會建立另一份病患資料。`;
  elements['booking-suggestion'].hidden = false;
  openBookingWorkflow();

  // 事件可能在還沒讀到的月份；不先讀回來，會把空著的時段說成不可預約。
  const month = taipeiDate(detail.startsAt).slice(0, 7);
  if (
    state.slotMonths?.includes(month) === false &&
    month > state.slotMonths[0]
  ) {
    message(
      `已帶入 ${detail.patientName}，正在讀取 ${Number(month.slice(5))} 月的時段…`,
      'info',
      'booking-form-status'
    );
    try {
      const { readSlotMonth } = await import('./modules/slot-pickers.js');
      await readSlotMonth(pickerContext, month);
    } catch {
      message(
        `已帶入 ${detail.patientName}；${Number(month.slice(5))} 月的時段讀不到，請在月曆翻到那個月再試一次。`,
        'warning',
        'booking-form-status'
      );
      return renderSlotList();
    }
    if (bookingSuggestion?.candidateId !== detail.candidateId) return;
  }

  const slot = state.slots.find(
    (item) =>
      item.startsAt === detail.startsAt && item.reservationId === undefined
  );
  selectedSlotId = slot?.id;
  if (slot !== undefined) {
    slotKind = slot.kind;
    elements['booking-kind'].value = slot.kind;
    elements['slot-kind-filter'].value = slot.kind;
  }
  renderSlotList();
  renderBookingForm();
  message(
    slot === undefined
      ? `已帶入 ${detail.patientName}；事件時間 ${formatFullDate(detail.startsAt)} ${formatTime(detail.startsAt)} 目前不可預約，請另選時段。`
      : `已帶入 ${detail.patientName} 與事件時間，請確認療程後送出。`,
    slot === undefined ? 'warning' : 'info',
    'booking-form-status'
  );
}

function clearBookingSuggestion() {
  clearPrefilledBookingPhone();
  bookingSuggestion = undefined;
  followUpPatientId = undefined;
  const patientFieldset =
    elements['booking-form'].querySelector('.field-group');
  patientFieldset.hidden = false;
  for (const control of patientFieldset.querySelectorAll('input, select')) {
    control.disabled = false;
    control.value = '';
  }
  elements['booking-suggestion'].hidden = true;
  elements['booking-suggestion-label'].textContent = '';
  elements['booking-form-status'].hidden = true;
  elements['booking-form-status'].textContent = '';
  selectedSlotId = undefined;
  renderSlotList();
  renderBookingForm();
}

window.addEventListener('beauessence:calendar-booking-suggestion', (event) => {
  setBookingSuggestion(event.detail);
});

elements['booking-suggestion-clear'].addEventListener(
  'click',
  clearBookingSuggestion
);

for (const shortcut of document.querySelectorAll('[data-booking-shortcut]')) {
  shortcut.addEventListener('click', () => openOrdinaryBookingWorkflow());
}

elements['slot-kind-filter'].addEventListener('change', () => {
  slotKind = elements['slot-kind-filter'].value;
  elements['booking-kind'].value = slotKind;
  selectedSlotId = undefined;
  renderSlotList();
  renderBookingForm();
});

elements['booking-kind'].addEventListener('change', () => {
  slotKind = elements['booking-kind'].value;
  elements['slot-kind-filter'].value = slotKind;
  selectedSlotId = undefined;
  renderSlotList();
  renderBookingForm();
});

// 櫃台建檔的生日兩格拼成 `--MM-DD`；只填一半回空字串，讓 domain 報 required。
function staffMonthDay() {
  const month = elements['booking-birth-month'].value.trim();
  const day = elements['booking-birth-day'].value.trim();
  return month && day
    ? `--${month.padStart(2, '0')}-${day.padStart(2, '0')}`
    : '';
}

function shiftWeek(days) {
  const date = new Date(`${weekStart}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  weekStart = date.toISOString().slice(0, 10);
  renderWeek();
}
elements['week-prev'].addEventListener('click', () => shiftWeek(-7));
elements['week-next'].addEventListener('click', () => shiftWeek(7));
elements['week-today'].addEventListener('click', () => {
  weekStart = currentWeekStart(state, taipeiTodayDate());
  renderWeek();
});

// 點週檢視的事件 → 捲到下方預約清單的對應卡片並短暫highlight。
elements['week-view'].addEventListener('click', (event) => {
  const button = event.target.closest('[data-week-event]');
  if (button === null) return;
  const card = revealAppointmentCard(button.dataset.weekEvent, {
    resetFiltersIfMissing: true
  });
  if (card === null) return;
  scrollToElement(card, 'center', elements.status);
  // 焦點跟著到那一列，下一個 Tab 就在這一列上（workbench-6）。
  rowControl(card)?.focus({ preventScroll: true });
  card.classList.add('is-flash');
  // 停留時間跟著 --motion-attention（樣式表寫成 ms），不在 JS 寫死。
  window.setTimeout(
    () => card.classList.remove('is-flash'),
    parseFloat(getComputedStyle(card).getPropertyValue('--motion-attention'))
  );
});

elements['appointment-status-filter'].addEventListener('change', () => {
  filters.status = elements['appointment-status-filter'].value;
  resetAppointmentPage();
  renderAppointmentList();
});
elements['appointment-kind-filter'].addEventListener('change', () => {
  filters.kind = elements['appointment-kind-filter'].value;
  resetAppointmentPage();
  renderAppointmentList();
});
elements['appointment-search'].addEventListener('input', () => {
  filters.query = elements['appointment-search'].value;
  resetAppointmentPage();
  renderAppointmentList();
});
elements['appointment-filter-reset'].addEventListener('click', () => {
  filters = { status: 'today', kind: 'all', query: '' };
  renderFilters();
  resetAppointmentPage();
  renderAppointmentList();
  elements['appointment-search'].focus();
});
elements['appointment-page-prev'].addEventListener('click', () => {
  appointmentPageNumber -= 1;
  renderAppointmentList();
});
elements['appointment-page-next'].addEventListener('click', () => {
  appointmentPageNumber += 1;
  renderAppointmentList();
});

elements['booking-form'].addEventListener('submit', async (event) => {
  event.preventDefault();
  // 漏填、格式錯、沒勾療程、沒選時段一次列出：每一欄、每一組在自己下方寫出原因，
  // 焦點到第一個錯處，公告共幾處（workbench-10、R-8）。
  const issues = Object.keys(BOOKING_CHECKS).filter((id) =>
    showFieldError(elements[id], bookingIssue(elements[id]))
  );
  if (issues.length > 0) {
    const first = elements[issues[0]];
    (first.matches('fieldset')
      ? first.querySelector('[data-slot-day][tabindex="0"], input')
      : first
    )?.focus();
    return message(
      `尚未建立：有 ${issues.length} 處要補上或修正，請看欄位下方的說明。`,
      'error',
      'booking-form-status'
    );
  }
  const noteTags = [
    ...elements['booking-tags'].querySelectorAll('[data-booking-tag]:checked')
  ].map((item) => item.dataset.bookingTag);
  const itemIds = [
    ...elements['booking-items'].querySelectorAll('[data-booking-item]:checked')
  ].map((item) => item.dataset.bookingItem);
  // 回診用伺服器患者 id 預約；沒有就不送，免得被當成新患者資料而讓伺服器拒絕。
  const followUpPatient =
    bookingSuggestion?.patientId ??
    (elements['booking-kind'].value === 'follow_up'
      ? followUpPatientId
      : undefined);
  if (
    isInternalTestBookingEnabled() &&
    elements['booking-kind'].value === 'follow_up' &&
    followUpPatient === undefined
  )
    return message(
      '尚未建立：回診請從患者的看診紀錄按「確認回診」，系統才找得到這位患者。',
      'error',
      'booking-form-status'
    );
  const bookedSlotId = selectedSlotId;
  const patient = {
    name: elements['booking-name'].value,
    phone: prefilledBookingPhone ?? elements['booking-phone'].value,
    birthDate: staffMonthDay(),
    nationality: elements['booking-nationality'].value
  };
  const suggestedCandidateId = bookingSuggestion?.candidateId;
  await runUiAction({
    control: event.submitter,
    pendingLabel: '建立中…',
    pendingMessage: '正在建立預約，請稍候。',
    anchorId: 'booking-form-status',
    action: () => {
      const patientId = followUpPatient ?? upsertPatient(state, patient).id;
      return post('/bookings', {
        slotId: bookedSlotId,
        bookingKind: elements['booking-kind'].value,
        itemIds,
        noteTags,
        noteText: elements['booking-note'].value,
        ...(bookingSuggestion === undefined ? { patient } : {}),
        onBehalfPatientId: patientId,
        consultantId: extras?.picked(),
        noticeChannel: elements['booking-notice-channel'].value,
        origin: 'staff'
      });
    },
    onSuccess: async () => {
      // 成功訊息講清楚建立哪一筆，操作者不必捲到清單才能確認。
      const created = state.appointments.find(
        (item) => item.slotId === bookedSlotId && item.status === 'confirmed'
      );
      selectedSlotId = undefined;
      clearBookingSuggestion();
      elements['booking-form'].reset();
      render();
      const successMessage =
        created === undefined
          ? '預約已建立，可於「櫃台處理清單」查看。'
          : `預約已建立：${patient.name ? `${patient.name} · ` : ''}${formatFullDate(created.startsAt)} ${formatTime(created.startsAt)}。`;
      elements['booking-workflow'].open = false;
      const noteLost =
        isInternalTestBookingEnabled() &&
        (
          await import('./modules/internal-test-booking-transport.js')
        ).consumeNoteSaveFailure();
      // 備註沒存到是要櫃台補做的事，用 error 狀態才不會被切換工作區清掉。
      message(
        noteLost
          ? `${successMessage}備註未儲存，請在預約卡片上按「修改備註」補上。`
          : successMessage,
        noteLost ? 'error' : 'success'
      );
      // 表單已收起，焦點不能掉到 body：帶到結果訊息（workbench-A1）。
      elements.status.tabIndex = -1;
      elements.status.focus({ preventScroll: true });
      if (created !== undefined)
        window.setTimeout(() => {
          // 卡片頂端落在 sticky 結果訊息下方（#5）。
          scrollToElement(
            document.querySelector(`[data-appointment-card="${created.id}"]`),
            'start',
            elements.status
          );
        }, 0);
      if (suggestedCandidateId !== undefined)
        window.dispatchEvent(
          new CustomEvent('beauessence:calendar-booking-created', {
            detail: { candidateId: suggestedCandidateId }
          })
        );
    },
    failureMessage: (error) => `未建立預約：${error.message}`
  });
});

// 回診版卡片的「調整回診」：把該筆放回逐筆回診確認暫時顯示，捲過去可再改。
// 欄位排序。點同一欄切換遞增／遞減，點另一欄則從遞增開始——遞增是「從頭看起」，
// 換欄位時使用者要的幾乎都是這個。排序只影響呈現，不動任何資料。
elements.appointments.addEventListener('click', (event) => {
  const button = event.target.closest('[data-sort-column]');
  if (button === null) return;
  const column = button.dataset.sortColumn;
  appointmentSort =
    appointmentSort.column === column
      ? {
          column,
          direction:
            appointmentSort.direction === 'ascending'
              ? 'descending'
              : 'ascending'
        }
      : { column, direction: 'ascending' };
  resetAppointmentPage();
  renderAppointmentList();
  // 重畫會換掉整個表頭，焦點會掉回 body。把焦點放回剛按的那一欄，鍵盤與螢幕
  // 閱讀器使用者才能連續調整排序，而不是每按一次就要重新找位置。
  elements.appointments
    .querySelector(`[data-sort-column="${column}"]`)
    ?.focus();
});

// 逐列勾選。只更新選取狀態與工具列，不重畫整張表——重畫會把焦點從剛勾的
// 方塊上打掉，連續勾選就變得沒辦法用鍵盤完成。
elements.appointments.addEventListener('change', (event) => {
  const box = event.target.closest('[data-appointment-select]');
  if (box === null) return;
  const id = box.dataset.appointmentSelect;
  if (box.checked) selectedAppointments.add(id);
  else selectedAppointments.delete(id);
  renderBatchBar();
});

elements['appointment-select-all'].addEventListener('change', (event) => {
  const boxes = [
    ...elements.appointments.querySelectorAll('[data-appointment-select]')
  ];
  selectedAppointments.clear();
  for (const box of boxes) {
    box.checked = event.target.checked;
    if (event.target.checked)
      selectedAppointments.add(box.dataset.appointmentSelect);
  }
  renderBatchBar();
});

elements['appointment-selection-clear'].addEventListener('click', () => {
  selectedAppointments.clear();
  renderAppointmentList();
  message('已清除選取。', 'info');
});

// 批次處置。逐筆送出，而不是新增一條「批次」路徑：每一筆仍各自經過 domain
// 的狀態守衛、冪等與稽核，批次只是連續呼叫同一個處置。
const BATCH_LABELS = {
  cancel: { verb: '確認取消', done: '已取消並釋放時段' },
  no_show: { verb: '標記未到', done: '已標記未到並釋放時段' }
};
async function runBatch(event) {
  const button = event.target.closest('[data-batch-action]');
  if (button === null) return;
  const action = button.dataset.batchAction;
  const ids = [...selectedAppointments];
  if (ids.length === 0) return;
  const { verb, done } = BATCH_LABELS[action];
  const notDue =
    action === 'no_show' ? await visitNotDueReason('no_show', ids) : undefined;
  if (notDue !== undefined) return message(`未處理：${notDue}`, 'error');
  // 寫出是哪幾位、哪些時段：確認框的遮罩蓋住清單，無法對照（N7）。
  const confirmed = await confirmDialog(
    `${verb}以下 ${ids.length} 筆預約：${ids.map((id) => appointmentTarget(state, id)).join('、')}。時段會一併釋放，此動作會逐筆寫入稽核。`,
    {
      danger: true,
      title: `${verb} ${ids.length} 筆預約？`,
      confirmLabel: `${verb} ${ids.length} 筆`,
      cancelLabel: '返回'
    }
  );
  if (!confirmed) return;

  const paths = { cancel: 'cancel', no_show: 'no-show' };
  const failures = [];
  selectedAppointments.clear();
  await runUiAction({
    control: button,
    pendingLabel: '處理中…',
    pendingMessage: `正在${verb} ${ids.length} 筆預約，請稍候。`,
    action: async () => {
      for (const id of ids) {
        try {
          await post(`/bookings/${id}/${paths[action]}`);
        } catch (error) {
          // 一筆失敗不該讓其餘幾筆停下來，但也不能假裝全部成功——收集起來
          // 一次照實回報；沒處理的那幾筆留著勾選，可以直接重試（N8）。
          failures.push(`${appointmentTarget(state, id)}：${error.message}`);
          selectedAppointments.add(id);
        }
      }
    },
    onSuccess: () => {
      renderAppointmentList();
      if (failures.length === 0) {
        message(`${ids.length} 筆${done}。`, 'success');
        return;
      }
      // 伺服器模式：多半是別台先改過，重讀才看得到現在的狀態（N8）。
      void sync?.refresh();
      // 全數失敗不再以「0 筆已取消」開頭；還能再做時附「重試」（N8）。
      message(
        `${failures.length === ids.length ? `${ids.length} 筆都` : `${ids.length - failures.length} 筆${done}；${failures.length} 筆`}未處理，仍保持勾選（${failures.join('、')}）。`,
        'error',
        undefined,
        button.disabled ? undefined : () => button.click()
      );
    }
  });
}
// 完整批次列與手機往下捲時黏在頂端的精簡版，按鈕走同一條路徑（workbench-A9）。
for (const key of ['appointment-batch-bar', 'appointment-batch-compact'])
  elements[key].addEventListener('click', runBatch);
// 完整版捲到畫面上方之後才顯示精簡版，兩者不同時出現；還沒捲到清單時不出現。
new IntersectionObserver(([entry]) => {
  elements['appointment-batch-compact'].dataset.away = String(
    !entry.isIntersecting && entry.boundingClientRect.top < 0
  );
}).observe(elements['appointment-batch-bar']);

// 捲到回診表單並把焦點帶進去：只捲不移焦點，鍵盤使用者還停在已捲出畫面的列上（N5）。
function revealFollowUpForm(id) {
  const form = document.querySelector(
    `[data-follow-up-form="${CSS.escape(id)}"]`
  );
  scrollToElement(form, 'center', elements.status);
  form?.querySelector('select, input, button')?.focus({ preventScroll: true });
}

elements.appointments.addEventListener('click', (event) => {
  const edit = event.target.closest('[data-follow-up-edit]');
  if (edit === null) return;
  const id = edit.dataset.followUpEdit;
  editingFollowUps.add(id);
  render();
  revealFollowUpForm(id);
  message('已重新開啟回診指示，依醫師指示調整後儲存即可。', 'info');
});

/**
 * 「確認回診」＝現在就替這位患者約下一次。
 *
 * 不新增任何 domain 路徑：它只是把建立預約的表單**預先填好**（患者資料、掛號別
 * 選回診），送出後仍走既有的 `/bookings`。domain 會把新預約與來源回診連起來。
 *
 * **回診可以發生很多次**：那筆新預約完成到診後會再登錄一次回診指示，如此循環。
 */
elements.appointments.addEventListener('click', (event) => {
  const book = event.target.closest('[data-follow-up-book]');
  if (book === null) return;
  const sourceId = book.dataset.followUpBook;
  const decision = state.followUps.find(
    (item) => item.appointmentId === sourceId
  );
  const source = state.appointments.find((item) => item.id === sourceId);
  if (decision === undefined || source === undefined) return;
  const record = state.patients.find((item) => item.id === source.patientId);
  if (bookingSuggestion !== undefined) clearBookingSuggestion();
  followUpPatientId = source.patientId;

  elements['booking-workflow'].open = true;
  slotKind = 'follow_up';
  elements['booking-kind'].value = 'follow_up';
  // 時段類型的下拉也要跟著切，否則清單已經換成回診時段、選單卻還顯示「初診」，
  // 櫃台會以為自己在挑初診的格子。
  elements['slot-kind-filter'].value = 'follow_up';
  clearPrefilledBookingPhone();
  elements['booking-phone'].value = '';
  if (record !== undefined) {
    elements['booking-name'].value = record.name;
    if (typeof record.phone === 'string' && record.phone !== '') {
      prefilledBookingPhone = record.phone;
      elements['booking-phone'].placeholder = record.phone;
      elements['booking-phone'].required = false;
    }
    // 新紀錄是 `--MM-DD`，瀏覽器端舊紀錄可能是完整日期；兩者都只取末五碼的
    // 月日帶入，年份不再收集。
    const [month = '', day = ''] = String(record.birthDate ?? '')
      .slice(-5)
      .split('-');
    elements['booking-birth-month'].value = month;
    elements['booking-birth-day'].value = day;
    elements['booking-nationality'].value = record.nationality ?? '';
  }
  selectedSlotId = undefined;
  renderSlotList();
  renderBookingForm();
  scrollToElement(elements['booking-workflow'], 'start', elements.status);
  message(
    `已帶入 ${record?.name ?? sourceId} 的回診資料，請從目前開放的回診時段中選擇後送出。`,
    'info'
  );
});

/**
 * 「取消回診」＝這位患者不用回來了。
 *
 * 走的是既有的回診指示路徑、把狀態記成 `not_required`，因此**日曆上的回診提醒
 * 會一併移除**（domain 的 replaceFollowUpProjection）。到診紀錄本身留著。
 *
 * 這裡刻意不是「刪除紀錄」——刪除會把整筆已完成的看診事實清掉、只留稽核，用它
 * 來表達「不用回診」是錯的。
 */
elements.appointments.addEventListener('click', async (event) => {
  const button = event.target.closest('[data-follow-up-cancel]');
  if (button === null) return;
  const id = button.dataset.followUpCancel;
  const online = isInternalTestBookingEnabled();
  const panels = online
    ? await import('./modules/online-panels.js')
    : undefined;
  const confirmed = await confirmDialog(
    panels?.notRequiredPrompt(state, id) ??
      '確定取消這筆回診安排？日曆上的回診提醒會一併移除，已完成的到診紀錄仍會保留。',
    {
      danger: true,
      confirmLabel: online ? '改為不需回診' : '取消回診',
      cancelLabel: '返回'
    }
  );
  if (!confirmed) return;
  const decision = state.followUps.find((item) => item.appointmentId === id);
  await runUiAction({
    control: button,
    pendingLabel: online ? '更新中…' : '取消中…',
    pendingMessage: online
      ? '正在改為不需回診，請稍候。'
      : '正在取消回診安排，請稍候。',
    action: () =>
      post(`/follow-ups/${id}`, {
        status: 'not_required',
        // 保留原本的備註與診斷書份數，只改「需不需要回診」這一件事。
        tags: decision?.tags ?? [],
        noteText: decision?.noteText ?? '',
        certificateCopies: decision?.certificateCopies ?? 0
      }),
    onSuccess: () =>
      message(
        online ? '已改為不需回診。' : '回診已取消，日曆上的回診提醒已移除。',
        'success'
      ),
    failureMessage: (error) => `未取消：${error.message}`
  });
});

elements.appointments.addEventListener('click', async (event) => {
  const button = event.target.closest('[data-appointment-action]');
  if (button === null) return;
  const action = button.dataset.appointmentAction;
  const id = button.dataset.appointmentId;

  if (action === 'follow_up_confirm') {
    revealFollowUpForm(id);
    message('請於下方「登錄回診指示」依醫師指示設定回診。', 'info');
    return;
  }
  if (action === 'reschedule') {
    const form = document.querySelector(`[data-reschedule-form="${id}"]`);
    if (form !== null) {
      form.hidden = !form.hidden;
      const host = form.querySelector('[data-slot-host]');
      if (!form.hidden && !host.hasChildNodes())
        picker('reschedulePicker', host, form, id);
    }
    return;
  }

  // W7：列印初診基本資料。不改任何狀態、不寫稽核——它只是把已有的資料排版。
  // 患者資料用完就清掉，不讓列印容器留在 DOM 裡。
  if (action === 'print_intake') {
    const sheet = elements['intake-print'];
    // 雙面版面的模組與樣式只在列印時才載入，不佔初始載入預算。
    let intake;
    try {
      intake = await import('./modules/intake-sheet.js');
      await intake.loadIntakeStylesheet();
    } catch {
      message('列印版面目前無法載入，請稍後再試。', 'error');
      return;
    }
    sheet.innerHTML = assertRenderable(intake.renderIntakeSheet(state, id));
    sheet.hidden = false;
    sheet.removeAttribute('aria-hidden');
    // 線稿與 logo 要先解碼完，列印預覽才不會缺圖。
    await Promise.all(
      [...sheet.querySelectorAll('img')].map((image) =>
        image.decode().catch(() => undefined)
      )
    );
    window.print();
    sheet.hidden = true;
    sheet.setAttribute('aria-hidden', 'true');
    sheet.innerHTML = '';
    message('已送出列印。未填的欄位請於到診時手寫補齊。', 'success');
    return;
  }

  if (action === 'correct_no_show') {
    let correctNoShow;
    try {
      ({ correctNoShow } = await import('./modules/no-show-correction.js'));
    } catch {
      message('更正功能目前無法載入，請稍後再試。', 'error');
      return;
    }
    await correctNoShow({ id, button, post, runUiAction, message });
    return;
  }

  // 刪除是唯一需要理由的處置：紀錄消失後，稽核事件是它存在過的唯一證據。
  if (action === 'delete') {
    // 管理者天生就能刪，不必輸入授權碼；櫃台是被委派的，同一步要出示授權碼。
    const needsAuthorization = (state.session?.delegatable ?? []).includes(
      PERMISSIONS.DELETE_APPOINTMENT
    );
    const answer = await confirmWithReason(
      `刪除 ${appointmentTarget(state, id)} 的預約紀錄？時段會釋放、日曆事件會移除，紀錄不會再出現在清單上（稽核仍會留下這次刪除）。此動作無法復原。`,
      {
        reasons: DELETE_APPOINTMENT_REASONS,
        label: '刪除理由',
        placeholder: '請選擇刪除理由',
        title: '刪除預約紀錄？',
        confirmLabel: '刪除紀錄',
        cancelLabel: '返回',
        ...(needsAuthorization
          ? { secret: { label: '管理者提供的授權碼' } }
          : {})
      }
    );
    if (answer === undefined) return;
    await runUiAction({
      control: button,
      pendingLabel: '刪除中…',
      pendingMessage: '正在刪除預約紀錄，請稍候。',
      action: () =>
        post(`/bookings/${id}/delete`, {
          reasonCode: answer.reasonCode,
          authorizationSecret: answer.secret
        }),
      onSuccess: () =>
        message('預約紀錄已刪除，時段已釋放，稽核已留存。', 'success'),
      failureMessage: (error) => `未刪除：${error.message}`
    });
    return;
  }

  if (action === 'arrive' || action === 'no_show') {
    const notDue = await visitNotDueReason(action, [id]);
    if (notDue !== undefined) return message(notDue, 'error');
  }
  const completing =
    action === 'complete' || action === 'complete_without_card';
  // 確認句寫出是哪一位、哪個時段與後果；關閉鍵寫「返回」，不和「取消預約」混在一起
  // （workbench-5、booking-2、D9）。
  const who = appointmentTarget(state, id);
  const [title, question, confirmLabel] = {
    cancel: [
      '取消這筆預約？',
      `取消 ${who} 的預約，時段會釋放給其他患者。`,
      '確定取消這筆'
    ],
    no_show: [
      '標記未到？',
      `把 ${who} 的預約標記為未到，時段會釋放。`,
      '標記未到'
    ],
    arrive: ['記錄到診？', `確認 ${who} 已到診。`, '確認到診'],
    complete: ['完成看診？', `確認 ${who} 已完成本次看診。`, '完成看診'],
    complete_without_card: [
      '完成看診（未帶卡）？',
      `確認 ${who} 已完成看診，且本次未帶健保卡。`,
      '完成看診（未帶卡）'
    ]
  }[action];
  const confirmed = await confirmDialog(question, {
    danger: action === 'cancel' || action === 'no_show',
    title,
    confirmLabel,
    cancelLabel: '返回'
  });
  if (!confirmed) return;
  const paths = {
    cancel: 'cancel',
    no_show: 'no-show',
    arrive: 'arrive',
    complete: 'complete',
    complete_without_card: 'complete-without-card'
  };
  await runUiAction({
    control: button,
    pendingLabel: '處理中…',
    pendingMessage: '正在更新預約狀態，請稍候。',
    action: () => post(`/bookings/${id}/${paths[action]}`),
    onSuccess: () => {
      const done = {
        cancel: '預約已取消並釋放時段。',
        no_show: '已標記未到並釋放時段。',
        arrive: '已記錄到診。',
        complete: '看診已完成。',
        complete_without_card: '看診已完成，並註記本次未帶健保卡。'
      };
      message(done[action], 'success');
      if (completing && !elements['follow-up-workflow'].hidden)
        revealFollowUpForm(id);
    }
  });
});

// 修改備註：展開／收合卡片內的表單。備註不改狀態也不動時段，因此不放進
// 「處置」選單，直接一鍵可按。
elements.appointments.addEventListener('click', (event) => {
  const toggle = event.target.closest('[data-notes-toggle]');
  const cancel = event.target.closest('[data-notes-cancel]');
  const id = toggle?.dataset.notesToggle ?? cancel?.dataset.notesCancel;
  if (id === undefined) return;
  const form = document.querySelector(`[data-notes-form="${id}"]`);
  const button = document.querySelector(`[data-notes-toggle="${id}"]`);
  if (form === null || button === null) return;
  form.hidden = cancel !== null ? true : !form.hidden;
  button.setAttribute('aria-expanded', String(!form.hidden));
  if (!form.hidden) form.querySelector('input')?.focus();
  else button.focus();
});

elements.appointments.addEventListener('submit', async (event) => {
  const notesForm = event.target.closest('[data-notes-form]');
  if (notesForm !== null) {
    event.preventDefault();
    const data = new FormData(notesForm);
    await runUiAction({
      control: event.submitter,
      pendingLabel: '儲存中…',
      pendingMessage: '正在更新備註，請稍候。',
      action: () =>
        post(`/bookings/${notesForm.dataset.notesForm}/notes`, {
          noteTags: data.getAll('noteTags'),
          noteText: data.get('noteText')
        }),
      onSuccess: () => message('備註已更新。', 'success'),
      failureMessage: (error) => `未更新備註：${error.message}`
    });
    return;
  }

  const form = event.target.closest('[data-reschedule-form]');
  if (form === null) return;
  event.preventDefault();
  const slotId = new FormData(form).get('slotId');
  if (!slotId) return message('請先選好新的時段。', 'error');
  const id = form.dataset.rescheduleForm;
  await runUiAction({
    control: event.submitter,
    pendingLabel: '改期中…',
    pendingMessage: '正在改期，請稍候。',
    action: () => post(`/bookings/${id}/reschedule`, { slotId }),
    // 寫出是誰、改到哪個時段：這一列會因時間排序移位，員工要能核對（N2）。
    onSuccess: () =>
      message(`預約已改期：${appointmentTarget(state, id)}。`, 'success'),
    failureMessage: (error) => `未改期：${error.message}`
  });
});

elements['weekly-form'].addEventListener('submit', async (event) => {
  event.preventDefault();
  const weekdays = [
    ...document.querySelectorAll('.weekday-picker input:checked')
  ].map((item) => Number(item.value));
  if (weekdays.length === 0)
    return message(
      '未加入草稿：至少選擇一個星期。',
      'error',
      'weekly-form-status'
    );
  await updateDraft(
    (draft) => {
      for (const weekday of weekdays) {
        let entry = draft.weeklyAvailability.find(
          (item) => item.weekday === weekday
        );
        if (entry === undefined) {
          entry = { weekday, intervals: [] };
          draft.weeklyAvailability.push(entry);
        }
        entry.intervals.push({
          startLocalTime: elements['weekly-start'].value,
          endLocalTime: elements['weekly-end'].value
        });
        entry.intervals.sort((a, b) =>
          a.startLocalTime.localeCompare(b.startLocalTime)
        );
      }
      draft.weeklyAvailability.sort((a, b) => a.weekday - b.weekday);
    },
    `已為 ${weekdays.length} 個星期加入營業時間草稿。`,
    'weekly-form-status',
    event.submitter,
    '未加入草稿'
  );
});

// 休診是整天，沒有開始與結束可填。
const scheduleFields = /** @type {Record<string, HTMLInputElement>} */ (
  elements
);
const syncExceptionHours = () => {
  scheduleFields['exception-hours'].hidden =
    scheduleFields['exception-kind'].value !== 'extra_open';
};
elements['exception-kind'].addEventListener('change', syncExceptionHours);
syncExceptionHours();

elements['date-exception-form'].addEventListener('submit', async (event) => {
  event.preventDefault();
  await updateDraft(
    (draft) => {
      const kind = elements['exception-kind'].value;
      const entry = {
        date: elements['exception-date'].value,
        kind,
        intervals:
          kind === 'extra_open'
            ? [
                {
                  startLocalTime: elements['exception-start'].value,
                  endLocalTime: elements['exception-end'].value
                }
              ]
            : []
      };
      draft.dateExceptions = [
        ...draft.dateExceptions.filter((item) => item.date !== entry.date),
        entry
      ].sort((a, b) => a.date.localeCompare(b.date));
    },
    '日期例外已加入營業時間草稿。',
    'date-exception-form-status',
    event.submitter,
    '未加入草稿'
  );
});

elements['closure-form'].addEventListener('submit', async (event) => {
  event.preventDefault();
  const entry = {
    date: scheduleFields['closure-date'].value,
    startLocalTime: scheduleFields['closure-start'].value,
    endLocalTime: scheduleFields['closure-end'].value,
    reason: scheduleFields['closure-reason'].value
  };
  if (entry.startLocalTime >= entry.endLocalTime)
    return message(
      '未加入草稿：結束時間要晚於開始時間。',
      'error',
      'closure-form-status'
    );
  await updateDraft(
    (draft) => {
      // 同一天同起訖的舊筆以新的取代；已過去的順手清掉，才不會撞到 366 筆上限。
      const today = taipeiTodayDate();
      draft.closures = [
        ...(draft.closures ?? []).filter(
          (item) => item.date >= today && !sameClosure(item, entry)
        ),
        entry
      ].sort(
        (a, b) =>
          a.date.localeCompare(b.date) ||
          a.startLocalTime.localeCompare(b.startLocalTime)
      );
    },
    '已加入草稿，發布後才生效。',
    'closure-form-status',
    /** @type {SubmitEvent} */ (event).submitter,
    '未加入草稿'
  );
});

elements['blocked-times-form'].addEventListener('submit', async (event) => {
  event.preventDefault();
  await updateDraft(
    (draft) => {
      draft.blockedTimes = {
        initial: parseTimeList(elements['blocked-initial'].value),
        follow_up: parseTimeList(elements['blocked-follow-up'].value)
      };
    },
    '固定不開放時間已加入營業時間草稿。',
    'blocked-times-form-status',
    event.submitter,
    '未套用'
  );
});

elements['draft-schedule'].addEventListener('click', async (event) => {
  const weekly = event.target.closest('[data-remove-weekly]');
  const exception = event.target.closest('[data-remove-exception]');
  const closure = /** @type {HTMLElement | null} */ (
    /** @type {Element} */ (event.target).closest('[data-remove-closure]')
  );
  if (weekly === null && exception === null && closure === null) return;
  const closed =
    closure === null
      ? undefined
      : state.scheduleDraft.closures[Number(closure.dataset.removeClosure)];
  // 確認句寫出要刪的是哪一天（P3），不是籠統的「此設定」；日期自己一行，不會斷在詞中間。
  const [what, when] =
    closure !== null
      ? [
          '這段不開放時間',
          `${formatFullDate(`${closed.date}T00:00:00+08:00`)} ${closed.startLocalTime}–${closed.endLocalTime}`
        ]
      : weekly === null
        ? [
            '這天的日期例外',
            formatFullDate(
              `${exception.dataset.removeException}T00:00:00+08:00`
            )
          ]
        : [
            '這個每週時段',
            `${WEEKDAY_LABELS[Number(weekly.dataset.removeWeekly.split(':')[0])]} ${weekly.closest('tr').querySelector('.code').textContent}`
          ];
  if (
    !(await confirmDialog(`確定刪除${what}？\n${when}\n發布後才生效。`, {
      danger: true,
      confirmLabel: '刪除'
    }))
  )
    return;
  await updateDraft(
    (draft) => {
      if (weekly !== null) {
        const [weekdayText, indexText] = weekly.dataset.removeWeekly.split(':');
        const entry = draft.weeklyAvailability.find(
          (item) => item.weekday === Number(weekdayText)
        );
        entry.intervals.splice(Number(indexText), 1);
        draft.weeklyAvailability = draft.weeklyAvailability.filter(
          (item) => item.intervals.length > 0
        );
      } else if (closure !== null)
        // 用內容比對：確認框開著時背景可能換了草稿，舊的索引會刪到別筆。
        draft.closures = (draft.closures ?? []).filter(
          (item) => !sameClosure(item, closed)
        );
      else
        draft.dateExceptions = draft.dateExceptions.filter(
          (item) => item.date !== exception.dataset.removeException
        );
    },
    '營業時間草稿項目已刪除。',
    'schedule-toolbar-status',
    weekly ?? exception ?? closure,
    '未刪除'
  );
});

elements['publish-schedule'].addEventListener('click', async () => {
  if (
    !(await confirmDialog(
      '發布後將重新產生患者可預約時段。系統會阻擋影響既有預約的變更，是否繼續？',
      { confirmLabel: '發布營業時間' }
    ))
  )
    return;
  await runUiAction({
    control: elements['publish-schedule'],
    pendingLabel: '發布中…',
    pendingMessage: '正在發布營業時間，請稍候。',
    anchorId: 'schedule-toolbar-status',
    // 送出畫面所根據的版本；若另一分頁已發布，store 會擋下而不靜默覆蓋。
    action: () =>
      post('/schedule/publish', {
        expectedVersion: state.scheduleMeta.publishedVersion,
        schedule: state.scheduleDraft
      }),
    onSuccess: () =>
      message(
        '營業時間已發布，患者端可預約時段已同步更新。',
        'success',
        'schedule-toolbar-status'
      ),
    failureMessage: (error) => `未發布：${error.message}`
  });
});

elements['discard-schedule'].addEventListener('click', async () => {
  if (
    !(await confirmDialog('確定捨棄所有未發布的營業時間變更？', {
      danger: true,
      confirmLabel: '捨棄草稿'
    }))
  )
    return;
  await runUiAction({
    control: elements['discard-schedule'],
    pendingLabel: '捨棄中…',
    anchorId: 'schedule-toolbar-status',
    action: () => post('/schedule/discard'),
    onSuccess: () =>
      message(
        '未發布營業時間變更已捨棄。',
        'success',
        'schedule-toolbar-status'
      ),
    failureMessage: (error) => `未能捨棄：${error.message}`
  });
});

// 欄位下方的中文說明，不用瀏覽器的驗證氣泡——瀏覽器是英文時氣泡就是英文（#8、D10）。
// 說明放在欄位容器裡、label 後面（欄位正下方），用 aria-describedby 連到欄位：放在
// label 裡會被併進欄位的名稱（N-b）。⚠ 是 aria-hidden，描述只讀說明文字。一組勾選
// 或時段（fieldset）的說明放在 legend 下方、連到整組（workbench-10）。沒有 text 就收掉。
function showFieldError(field, text, id = `${field.id}-error`) {
  document.getElementById(field.getAttribute('aria-describedby'))?.remove();
  const label = field.closest('label');
  label?.classList.toggle('has-error', Boolean(text));
  if (!text) {
    field.removeAttribute('aria-invalid');
    field.removeAttribute('aria-describedby');
    return false;
  }
  const error = Object.assign(document.createElement('span'), {
    className: 'field-error field-error--icon',
    id
  });
  const icon = Object.assign(document.createElement('span'), {
    textContent: '⚠ '
  });
  icon.setAttribute('aria-hidden', 'true');
  error.append(icon, text);
  if (field.matches('fieldset')) field.querySelector('legend').after(error);
  else {
    (label ?? field).after(error);
    field.setAttribute('aria-invalid', 'true');
  }
  field.setAttribute('aria-describedby', id);
  return true;
}
elements['follow-up-list'].addEventListener(
  'invalid',
  (event) => {
    event.preventDefault();
    const field = event.target;
    showFieldError(
      field,
      field.name === 'status' ? '請選擇醫師指示。' : '請確認這一欄。',
      `follow-up-error-${field.form?.dataset.followUpForm}-${field.name}`
    );
    if (field.form?.querySelector(':invalid') === field) field.focus();
  },
  true
);
elements['follow-up-list'].addEventListener('change', (event) => {
  if (event.target.getAttribute('aria-invalid') === 'true')
    showFieldError(event.target);
  if (event.target.name === 'status') pickFollowUpSlots([event.target.form]);
});

// 建立預約的檢查，依畫面由上到下的順序；規則和 domain 的病患資料檢查一致
// （packages/domain/src/patient-identity.ts）。有 JS 時自己驗，沒有 JS 仍有原生驗證。
const daysInMonth = () => {
  const month = Number(elements['booking-birth-month'].value);
  return month >= 1 && month <= 12
    ? new Date(Date.UTC(2024, month, 0)).getUTCDate()
    : 31;
};
const BOOKING_CHECKS = {
  'booking-name': (value) => !value && '請填寫姓名。',
  'booking-phone': (value, field) =>
    value
      ? (!/^[0-9+\-() ]{8,20}$/.test(value) ||
          value.replace(/\D/g, '').length < 8) &&
        '電話請填 8–20 位數字，例如 0912345678。'
      : field.required && '請填寫電話。',
  'booking-birth-month': (value) =>
    !value
      ? '請填寫生日的月份。'
      : (!/^\d{1,2}$/.test(value) || value < 1 || value > 12) &&
        '月份請填 1–12 的數字。',
  'booking-birth-day': (value) =>
    !value
      ? '請填寫生日的日期。'
      : (!/^\d{1,2}$/.test(value) || value < 1 || value > daysInMonth()) &&
        `日期請填 1–${daysInMonth()} 的數字。`,
  'booking-nationality': (value) => !value && '請選擇國籍。',
  'booking-items': () => {
    const { length } = elements['booking-items'].querySelectorAll(':checked');
    if (length === 0) return '請至少勾選一個療程／看診項目。';
    return length > MAX_BOOKING_ITEMS && `最多勾選 ${MAX_BOOKING_ITEMS} 項。`;
  },
  'booking-slot-group': () =>
    !state.slots.some(({ id }) => id === selectedSlotId) &&
    '請在上方「可預約時段」選一個時間。',
  'booking-notice-channel': (value) => !value && '請選擇告知方式。'
};
const bookingIssue = (field) =>
  !field.disabled && BOOKING_CHECKS[field.id](field.value?.trim() ?? '', field);
elements['booking-form'].noValidate = true;
// 改過的欄位或勾選組修好了就收掉說明；還沒修好不搶先換字（R-8）。
for (const type of ['input', 'change'])
  elements['booking-form'].addEventListener(type, (event) => {
    const field =
      event.target.closest('fieldset[aria-describedby]') ?? event.target;
    if (field.id in BOOKING_CHECKS && !bookingIssue(field))
      showFieldError(field);
  });

elements['follow-up-list'].addEventListener('submit', async (event) => {
  const form = event.target.closest('[data-follow-up-form]');
  if (form === null) return;
  event.preventDefault();
  const appointmentId = form.dataset.followUpForm;
  const data = new FormData(form);
  // 決定存檔後即從逐筆回診確認消失（需要回診→清單回診版、不需要→移除）。
  editingFollowUps.delete(appointmentId);
  const managerId = data.get('managerId');
  await runUiAction({
    control: event.submitter,
    pendingLabel: '儲存中…',
    pendingMessage: '正在儲存回診指示，請稍候。',
    action: () =>
      post(
        `/follow-ups/${appointmentId}`,
        state.online
          ? { status: data.get('status') }
          : {
              status: data.get('status'),
              tags: data.getAll('tags'),
              noteText: data.get('noteText'),
              certificateCopies: Number(data.get('certificateCopies') ?? 0),
              medicalRecordNumber: data.get('medicalRecordNumber') ?? '',
              managerId
            }
      ),
    onSuccess: () => {
      message(
        managerId ? '回診指示與個管指派已登錄。' : '回診指示已登錄。',
        'success'
      );
    }
  });
});

elements['case-assignment-list'].addEventListener('submit', async (event) => {
  const form = event.target.closest('[data-case-form]');
  if (form === null) return;
  event.preventDefault();
  const data = new FormData(form);
  await runUiAction({
    control: event.submitter,
    pendingLabel: '更新中…',
    pendingMessage: '正在更新個管指派，請稍候。',
    action: () =>
      post('/case-assignments', {
        appointmentId: form.dataset.caseForm,
        managerId: data.get('managerId')
      }),
    onSuccess: () => message('個管指派已更新。', 'success')
  });
});

elements['account-form'].addEventListener('submit', async (event) => {
  event.preventDefault();
  const label = elements['account-label'].value;
  await runUiAction({
    control: event.submitter,
    pendingLabel: '建立中…',
    anchorId: 'account-form-status',
    action: () =>
      post('/workspace/accounts', {
        label,
        role: elements['account-role'].value
      }),
    onSuccess: () => {
      // 成功即清空輸入，避免殘留的標籤被再按一次送出。
      elements['account-form'].reset();
      message(
        `帳號「${label.trim()}」已建立。`,
        'success',
        'account-form-status'
      );
    },
    failureMessage: (error) => `未建立帳號：${error.message}`
  });
});

elements['account-list'].addEventListener('click', async (event) => {
  const button = event.target.closest('[data-account-toggle]');
  if (button === null) return;
  if (
    !(await confirmDialog('確定變更此帳號的啟用狀態？', {
      confirmLabel: '變更狀態'
    }))
  )
    return;
  await runUiAction({
    control: button,
    pendingLabel: '更新中…',
    action: () =>
      post(`/workspace/accounts/${button.dataset.accountToggle}/toggle`),
    onSuccess: () => message('帳號狀態已更新。', 'success')
  });
});

elements['delegation-form'].addEventListener('submit', async (event) => {
  event.preventDefault();
  const label = elements['delegation-label'].value;
  await runUiAction({
    control: event.submitter,
    pendingLabel: '新增中…',
    anchorId: 'delegation-form-status',
    action: () =>
      post('/workspace/delegations', {
        permission: PERMISSIONS.DELETE_APPOINTMENT,
        label,
        secret: elements['delegation-secret'].value
      }),
    onSuccess: () => {
      // 一定要清空：授權碼留在輸入框裡，下一個走過來的人就看得到（即使是
      // password 欄位，複製貼上與開發者工具都拿得到）。
      elements['delegation-form'].reset();
      message(
        `授權碼「${label.trim()}」已新增並啟用。`,
        'success',
        'delegation-form-status'
      );
    },
    failureMessage: (error) => `未新增授權碼：${error.message}`
  });
});

elements['delegation-list'].addEventListener('click', async (event) => {
  const delegationToggle = event.target.closest('[data-delegation-toggle]');
  if (delegationToggle !== null) {
    const permission = delegationToggle.dataset.delegationToggle;
    if (
      !(await confirmDialog(
        '確定變更這項委派的開關？關閉後櫃台將無法刪除預約，已設定的授權碼會保留。',
        { confirmLabel: '變更委派' }
      ))
    )
      return;
    await runUiAction({
      control: delegationToggle,
      pendingLabel: '更新中…',
      action: () => post(`/workspace/delegations/${permission}/toggle`),
      onSuccess: () => message('委派設定已更新。', 'success')
    });
    return;
  }

  const authorizationToggle = event.target.closest(
    '[data-authorization-toggle]'
  );
  if (authorizationToggle === null) return;
  if (
    !(await confirmDialog(
      '確定變更這組授權碼的啟用狀態？停用後，使用這組授權碼的人會立即無法刪除預約。',
      { confirmLabel: '變更狀態' }
    ))
  )
    return;
  await runUiAction({
    control: authorizationToggle,
    pendingLabel: '更新中…',
    action: () =>
      post(
        `/workspace/delegations/${authorizationToggle.dataset.delegation}/authorizations/${authorizationToggle.dataset.authorizationToggle}/toggle`
      ),
    onSuccess: () => message('授權碼狀態已更新。', 'success')
  });
});

elements['announcement-form'].addEventListener('submit', async (event) => {
  event.preventDefault();
  await runUiAction({
    control: event.submitter,
    pendingLabel: '儲存中…',
    anchorId: 'announcement-form-status',
    action: () =>
      post('/workspace/announcement', {
        status: elements['announcement-status'].value,
        title: elements['announcement-title'].value,
        body: elements['announcement-body'].value
      }),
    onSuccess: () =>
      message('患者公告已儲存。', 'success', 'announcement-form-status'),
    failureMessage: (error) => `未儲存：${error.message}`
  });
});

elements['maintenance-form'].addEventListener('submit', async (event) => {
  event.preventDefault();
  if (
    elements['maintenance-enabled'].checked &&
    !(await confirmDialog(
      '啟用後，生效時間內患者端將無法建立預約。確定套用？',
      { danger: true, confirmLabel: '套用維護模式' }
    ))
  )
    return;
  await runUiAction({
    control: event.submitter,
    pendingLabel: '套用中…',
    anchorId: 'maintenance-form-status',
    action: () =>
      post('/workspace/maintenance', {
        enabled: elements['maintenance-enabled'].checked,
        title: elements['maintenance-title'].value,
        body: elements['maintenance-body'].value,
        startsAt: elements['maintenance-starts-at'].value,
        resumeAt: elements['maintenance-resume-at'].value
      }),
    onSuccess: () =>
      message(
        state.maintenanceActive
          ? '患者端維護模式目前生效中。'
          : '維護排程已儲存，目前尚未生效或已自動恢復。',
        'success',
        'maintenance-form-status'
      ),
    failureMessage: (error) => `未套用：${error.message}`
  });
});

elements['release-form'].addEventListener('submit', async (event) => {
  event.preventDefault();
  await runUiAction({
    control: event.submitter,
    pendingLabel: '新增中…',
    anchorId: 'release-form-status',
    action: () =>
      post('/workspace/releases', {
        version: elements['release-version'].value,
        summary: elements['release-summary'].value
      }),
    onSuccess: () =>
      message(
        '發布紀錄已新增；未觸發真實部署。',
        'success',
        'release-form-status'
      ),
    failureMessage: (error) => `未新增：${error.message}`
  });
});

elements['audit-filter'].addEventListener('change', () => {
  elements['audit-events'].innerHTML = assertRenderable(
    renderAudit(state, elements['audit-filter'].value)
  );
});

// 日曆投影的合成示範：模擬一次同步（可設為失敗以產生死信）。
elements['outbox-simulate'].addEventListener('click', async () => {
  const fail = elements['outbox-fail-next'].checked;
  await runUiAction({
    control: elements['outbox-simulate'],
    pendingLabel: '模擬中…',
    anchorId: 'outbox-form-status',
    action: () => post('/outbox/simulate', { fail }),
    onSuccess: () => {
      elements['outbox-fail-next'].checked = false;
      message(
        fail
          ? '已模擬同步失敗，工作進入死信，可在下方重新排入。'
          : '已模擬同步成功。',
        'success',
        'outbox-form-status'
      );
    },
    failureMessage: (error) => `未能模擬同步：${error.message}`
  });
});

// 死信補回入口：對映 apps/worker 的 requeue，只作用於死信。
elements['outbox-jobs'].addEventListener('click', async (event) => {
  const button = event.target.closest('[data-outbox-requeue]');
  if (button === null) return;
  await runUiAction({
    control: button,
    pendingLabel: '排入中…',
    anchorId: 'outbox-form-status',
    action: () =>
      post('/outbox/requeue', { jobId: button.dataset.outboxRequeue }),
    onSuccess: () =>
      message(
        '死信已重新排入，狀態回到待同步。',
        'success',
        'outbox-form-status'
      ),
    failureMessage: (error) => `未能重新排入：${error.message}`
  });
});

document.querySelector('.skip-link').addEventListener('click', (event) => {
  event.preventDefault();
  // 不改網址 hash：#main-content 不是工作區，hashchange 會把畫面退回營運首頁。
  // 開機未完成、shell 還藏著時焦點落不下去，記下來，renderGate 顯示 shell 後再移。
  skipPending = appShell.hidden;
  if (!skipPending) elements['main-content'].focus({ preventScroll: true });
});

if (isInternalTestBookingEnabled()) {
  elements['environment-label'].textContent = '內部測試';
  document.querySelector('.app-footer span:last-child').hidden = isOnline;
} else if (!isOnline) {
  elements['environment-label'].textContent = '本機測試';
}

await bootStaffWorkbench({
  getState: () => state,
  setState: (next) => {
    state = next;
  },
  setClient: (next) => {
    client = next;
  },
  setServerAuthority: (next) => {
    serverAuthority = next;
  },
  loadStaffServerAuthority,
  resolveApiClient,
  isApi: isInternalTestBookingEnabled,
  enforceRoleDomBoundary,
  render,
  initWorkspaceTabs,
  message,
  elements,
  activateBusinessView
});
