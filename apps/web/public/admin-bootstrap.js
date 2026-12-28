// 小檔排在最前面，發布時併回這個檔。它們用到的第一個外部檔也是 trusted-html.js
// （web-merge.test.mjs 檢查）。
import {
  elements,
  state,
  activePanel,
  cardModule,
  setState,
  rowLists,
  setFlashing,
  paintFlash,
  flashing,
  extras,
  setActivePanel,
  setExtras,
  setCardModule
} from './modules/admin-bootstrap/shared.js';
import {
  compactWeek,
  weekStart,
  renderWeek,
  connectWeek,
  tickWeek,
  setWeekAuto,
  setWeekStart,
  setWeekSlotFailed,
  weekOpenId,
  setWeekOpenId
} from './modules/admin-bootstrap/week.js';
import {
  overdueUnread,
  syncBell,
  setNotificationOpen,
  BELL_ROWS,
  bellGroups,
  TASK_KIND
} from './modules/admin-bootstrap/bell.js';
import { keepBusy } from './modules/admin-bootstrap/keep-busy.js';
// Trusted Types default policy 必須先於其他模組註冊。
import { assertRenderable } from './modules/trusted-html.js';
import { activateFormPlaceholders } from './modules/form-placeholders.js';

import {
  appointmentPage,
  appointmentPageLabels,
  searchLimit,
  appointmentTarget,
  datedLabel,
  dayLabel,
  DEFAULT_APPOINTMENT_PAGE_SIZE,
  DEFAULT_APPOINTMENT_SORT,
  renderAppointments,
  renderCaseAssignments,
  followUpCount,
  nextUpAppointment,
  renderNextUp,
  renderTasks,
  renderToday,
  renderTodaySummary,
  backlogGap,
  roleLabel,
  updateNowLine
} from './modules/admin-view.js';
import { apiClient } from './modules/api-client.js';
import {
  loadStaffServerAuthority,
  isInternalTestBookingEnabled,
  isSlotTaken,
  resolveApiClient
} from './modules/api-client.js';
import { upsertPatient } from './modules/patient-registry.js';
import { latestTurn, runPendingAction } from './modules/async-action.js';
import { icon } from './modules/icons.js';
import {
  BOOKABLE_ITEMS,
  DELETE_APPOINTMENT_REASONS,
  PERMISSIONS
} from './modules/constants.js';
import { hasPermission } from './modules/permissions.js';
import {
  EXPIRED_WRITE,
  calendarPilotAuthenticationGeneration,
  calendarPilotVerifiedActor,
  setSessionHeld
} from './modules/calendar-pilot-authority.js';
import { disableWorkbenchCapability } from './modules/workbench-scope-policy.js';
import {
  overdueAppointments,
  patientCancelledAppointments,
  patientRescheduledAppointments
} from './modules/case-management.js';
import { taipeiTodayDate } from './modules/taipei-time.js';
import { addDays, currentWeekStart } from './modules/week-view.js';
import {
  applyWorkspacePanel,
  bootStaffWorkbench,
  initWorkspaceTabs,
  placeMoreItems
} from './modules/workspace-tabs.js';
import {
  clearCoverForFocus,
  clearDockForFocus,
  createScrollKeeper,
  holdHeight,
  keepPlace,
  motionMs,
  moveTo,
  scrollToElement
} from './modules/scroll-motion.js';
import {
  afterPress,
  released,
  styleWhenFree,
  whenFree
} from './modules/press.js';
import {
  escapeHtml,
  formatTime,
  phraseBreaks,
  phraseHtml
} from './modules/ui-format.js';
import { isPatientBirthMonthDay } from './vendor/domain/patient-identity.js';

// 走到這裡就是要用的程式都下載到了（calendar-pilot-entry.js 等太久時看這個）。
document.documentElement.toggleAttribute('data-workbench-running', true);

// 確認框只在按下動作之後才需要；延後載入，不佔工作臺首次傳輸量。
// 載入失敗（診所網路不穩）時給中文提示並當作取消，不讓按鈕看起來沒反應。
const importConfirmModule = async () =>
  await import('./modules/confirm-dialog.js');
async function loadConfirmModule() {
  try {
    // 網路卡住時 import 不會失敗，只會一直等。
    return await whenFree(
      Promise.race([
        importConfirmModule(),
        new Promise((_, reject) => setTimeout(reject, 10_000, 'slow'))
      ])
    );
  } catch (error) {
    if (error === 'slow')
      message('確認視窗載入失敗，請檢查網路後再試一次。', 'error');
    else moduleFailed('確認視窗');
    return undefined;
  }
}
// 沒下載到的程式，瀏覽器在這一頁不會再抓，再按幾次都一樣，只能重新載入。不自動
// 重新載入：填到一半的內容會不見。
function moduleFailed(what) {
  message(`${what}沒有載入，請重新載入頁面。`, 'error', undefined, () =>
    location.reload()
  );
  // 最窄又放大文字時一行放不下：只從「頁面」前面換行。
  elements.status.querySelector('.inline-retry').textContent =
    '重新載入\u200b頁面';
}
const confirmDialog = async (...args) =>
  (await loadConfirmModule())?.confirmDialog(...args) ?? false;
const confirmWithReason = async (...args) =>
  (await loadConfirmModule())?.confirmWithReason(...args);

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
/**
 * 登入過期、等同一個人在 10 分鐘內重新登入（modules/session-hold.js）。這期間外框只在這個
 * 分頁的記憶體裡：不重畫、不同步、不換頁，還在路上的請求回來也只記下要說的話。
 * `top` 是眼前這一頁的上緣離畫面多遠；沒有就從頂端看起。
 * @type {{ id: string, role: string, at: number, ran: number, hash: string, top?: number,
 *   focus: Element | null, said?: Parameters<typeof message> } | undefined}
 */
let held;
// 商務區的操作回饋在區內；點擊時清掉頂端橫條殘留的舊訊息，避免兩處互相矛盾。
elements['business-section']?.addEventListener('click', () => {
  elements.status.textContent = '';
  elements.status.dataset.state = 'info';
});
const restrictedDom = [
  ...document.querySelectorAll('[data-admin-nav], [data-admin-only]')
];
let client = apiClient;
/** 各頁讀寫伺服器用這一個：結果等手放開才交出去，拿到就能直接改畫面（press.js）。 */
const requestWhenFree = (path, options) =>
  whenFree(client.request(path, options));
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
  if (held) return;
  const generation = ++businessViewGeneration;
  if (!isBusinessViewActivationCurrent(generation)) return;
  const root = elements['business-section'];
  const availability = root.querySelector('#business-availability');
  availability.textContent = '正在載入用量與匯出…';
  if (sessionStorage.getItem('calPilotCsrf')) {
    let prepareBusinessReauthentication;
    try {
      ({ prepareBusinessReauthentication } = await whenFree(
        import('./modules/business-reauth.js')
      ));
    } catch {
      if (isBusinessViewActivationCurrent(generation))
        availability.textContent = '現在開不了重新登入的畫面，請稍後再試。';
      return;
    }
    if (!isBusinessViewActivationCurrent(generation)) return;
    try {
      await whenFree(prepareBusinessReauthentication());
    } catch {
      if (isBusinessViewActivationCurrent(generation))
        availability.textContent = '現在開不了重新登入的畫面，請稍後再試。';
      return;
    }
  }
  if (!isBusinessViewActivationCurrent(generation)) return;
  let initializeBusinessView;
  let createBusinessViewAccessInvalidationCleanup;
  try {
    ({ initializeBusinessView, createBusinessViewAccessInvalidationCleanup } =
      await whenFree(import('./modules/business-view.js')));
  } catch {
    if (isBusinessViewActivationCurrent(generation))
      availability.textContent = '用量與匯出目前無法載入，請稍後再試。';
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
    }),
    // 員工驗證碼：伺服器說是新模式，或網址是負責人給的設定連結，才載入模組；
    // 舊模式（含查不到）不載入。載入後與刪除預約共用同一份狀態。
    loadStepUp: async () => {
      const response = await fetch('/v1/staff-step-up', {
        credentials: 'same-origin'
      });
      const current = response.ok ? await response.json() : undefined;
      if (
        current?.mode !== 'server' &&
        !location.search.includes('stepUpSetup=1')
      )
        return undefined;
      const stepUpModule = await import('./modules/staff-step-up.js');
      // 剛查到的模式直接交給模組：按得到按鈕時就知道要問驗證碼，不必再查一次。
      stepUpModule.sharedStaffStepUp().seed(current);
      return stepUpModule;
    }
  });
  if (!sessionStorage.getItem('calPilotCsrf'))
    availability.textContent = '用量與匯出需連線診所測試伺服器才能使用。';
}

// 訊息列是常駐的：只有下一次 message() 才會換掉它。切換工作區或按「重新整理資料」
// 之後，上一個動作的結果（例如「預約已建立」）不再相關，這裡清掉；錯誤要留著。
// statusHash 記訊息是在哪個工作區出現的：登入成功是先設 hash 再顯示訊息，
// hashchange 較晚才觸發，不比對會把剛寫上的「已登入為…」清掉。宣告放在監聽之前，
// 避免開機的頂層 await 期間觸發 hashchange 時落入暫時性死區。
let inlineStatus;
let statusHash;
// 頂端多一句或少一句，整頁會往下或往上移：往下捲過的人，正在看的地方留在原來的位置。
const keepScroll = createScrollKeeper();
const panelTop = () => elements[activePanel]?.getBoundingClientRect().top ?? 0;
function clearStatus() {
  if (elements.status.dataset.state !== 'error') wipeStatus();
}

// 營業時間、員工權限、公告與稽核四頁的程式與樣式，打開其中一頁才載入。
const SETTINGS_PANELS = [
  'schedule-section',
  'accounts-section',
  'communications-section',
  'audit-section'
];
let settings;
let settingsLoading = false;
const settingsContext = {
  confirm: confirmDialog,
  countSummary,
  elements,
  get state() {
    return state;
  },
  isAdminSession,
  message,
  post,
  runUiAction
};

// 載入前面板只顯示這一行（內容由 CSS 收起來）；失敗時多一顆「重試」。
function settingsNote(text, retry) {
  for (const id of SETTINGS_PANELS) {
    const panel = elements[id];
    panel.querySelector('.settings-note')?.remove();
    if (text === undefined) {
      delete panel.dataset.settingsPending;
      panel.dataset.settingsReady = ''; // 測試等這個再讀內容
      continue;
    }
    panel.dataset.settingsPending = '';
    const note = Object.assign(document.createElement('p'), {
      className: 'form-status settings-note',
      textContent: text
    });
    note.setAttribute('role', 'status');
    note.dataset.state = retry === undefined ? 'info' : 'error';
    if (retry !== undefined) {
      const button = Object.assign(document.createElement('button'), {
        className: 'button button-tertiary inline-retry',
        type: 'button',
        textContent: '重試'
      });
      button.addEventListener('click', retry);
      note.append(' ', button);
    }
    panel.querySelector('.section-heading').after(note);
  }
}

async function loadSettings() {
  settingsLoading = true;
  settingsNote('正在載入設定頁…');
  let page;
  try {
    page = await whenFree(import('./modules/settings-page.js'));
    await whenFree(page.loadSettingsStyles());
  } catch {
    // 模組沒抓到時瀏覽器會記住失敗，再 import 也不會重抓，只能重新載入頁面；
    // 樣式沒抓到則可以就地重試。
    settingsNote(
      '設定頁目前無法載入，請檢查網路後再試一次。',
      page === undefined ? () => location.reload() : loadSettings
    );
    return;
  }
  page.bindSettingsPages(settingsContext);
  settings = page;
  settingsNote();
  render();
}

function syncSettings() {
  if (settings !== undefined) settings.renderSettingsPages(settingsContext);
  else if (
    !settingsLoading &&
    isAdminSession() &&
    SETTINGS_PANELS.includes(window.location.hash.slice(1))
  )
    void loadSettings();
}

// 回診頁的程式與樣式，打開回診頁才載入；線上登入後只先載入程式，為了算側欄件數與讀清單。
let followupPage;
let followupReady = false;
let followupLoading;
let followupWarm;
const followUpContext = {
  confirm: confirmDialog,
  elements,
  get state() {
    return state;
  },
  get editingFollowUps() {
    return editingFollowUps;
  },
  // 「現在更新不了」：畫面上是舊資料，不能說都追完了。
  get stale() {
    return elements['sync-line'].classList.contains('is-failed');
  },
  goToAppointment: (id) => showAppointment(id),
  message,
  render,
  renderNav: () => renderNavCounts(),
  request: requestWhenFree,
  runUiAction
};

/** 這一頁打開的時候還沒登入。 */
const openedSignedOut = sessionStorage.getItem('calPilotCsrf') === null;
function warmFollowUp() {
  if (state?.online !== true || followupWarm !== undefined) return;
  // 在線上的登入畫面上不先抓：登入成立後整頁會重新載入，下載到一半就白費了。
  if (
    openedSignedOut &&
    !state.session.authenticated &&
    document.documentElement.dataset.calendarSessionMode === 'server'
  )
    return;
  followupWarm = whenFree(import('./modules/followup-page.js')).then(
    (page) => {
      followupPage = page;
      render();
    },
    () => {
      followupWarm = undefined;
    }
  );
}

function loadFollowUp() {
  followupLoading ??= (async () => {
    elements['follow-up-summary'].textContent = '正在載入回診頁…';
    elements['follow-up-summary'].removeAttribute('data-ready');
    try {
      followupPage = await whenFree(import('./modules/followup-page.js'));
      // 橫幅和今天頁共用一份樣式。
      await whenFree(loadDailyStyles());
      await whenFree(followupPage.loadFollowUpStyles());
    } catch {
      // 模組沒抓到時瀏覽器會記住失敗，只能重新載入頁面；樣式沒抓到可以就地重試。
      elements['follow-up-summary'].textContent =
        '回診頁目前無法載入，請檢查網路後再試一次。';
      const retry = Object.assign(document.createElement('button'), {
        className: 'button button-tertiary inline-retry',
        type: 'button',
        textContent: '重試'
      });
      retry.addEventListener('click', () =>
        followupPage === undefined ? location.reload() : loadFollowUp()
      );
      elements['follow-up-summary'].append(' ', retry);
      return;
    } finally {
      followupLoading = undefined;
    }
    followupPage.bindFollowUpPage(followUpContext);
    followupReady = true;
    render();
  })();
  return followupLoading;
}

function leaveBusinessView() {
  businessViewGeneration += 1;
  activeBusinessViewGeneration = 0;
  // 載入到一半就切走時，不能把「正在載入」留在畫面上（F-1201-15）。
  if (elements['business-availability'])
    elements['business-availability'].textContent = '';
  disposeBusinessView();
  disposeBusinessView = () => {};
}

// 換頁（網址井號變了，或程式用 openPanel 換）時的收尾；面板的內容由 drawPanel 畫。
function panelChanged() {
  if (held) return;
  if (statusHash !== window.location.hash) {
    if (elements.status.matches('[data-page-only]')) wipeStatus();
    else clearStatus();
  }
  if (window.location.hash === '#business-section') {
    void activateBusinessView();
    return;
  }
  leaveBusinessView();
}
window.addEventListener('hashchange', panelChanged);

/**
 * 程式內換頁：先換到那一頁、畫好內容，之後才捲動、移焦點與顯示訊息（訊息要在換頁
 * 之後，不然會被換頁清掉）。pushState 不觸發 hashchange，所以這裡自己收尾；
 * 已經在那一頁就只重畫。
 */
function openPanel(id) {
  // 送出的那一筆在保留期間才存好：接回來時就在它要去的那一頁。
  if (held) {
    Object.assign(held, { hash: `#${id}`, top: undefined, focus: null });
    return;
  }
  if (window.location.hash !== `#${id}`) {
    window.history.pushState(null, '', `#${id}`);
    panelChanged();
    moveTo(0);
  }
  drawPanel(applyWorkspacePanel());
}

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

// 登入頁的標誌與登入後的展開動畫：看得到登入頁、或剛登入重新載入後才載入。
// 'signinMotion' 由 calendar-pilot-boot.js 在真的登入後寫入，讀到就清掉，重新整理不重播。
let signin;
const loadSignin = () =>
  (signin ??= { ready: import('./modules/signin-motion.js') }).ready.then(
    (module) => (signin.module = module),
    () => {}
  );
// 開機畫面的標誌不描：登入畫面接手時會再描一次。借沒掛上畫面的圖取得檔名，就停在靜態圖。
if (document.querySelector('.cp-boot-status').clientHeight)
  void loadSignin().then((module) => {
    const still = new Image();
    module?.showLockup(still);
    document
      .querySelector('.cp-boot-status img')
      .setAttribute('src', still.src);
  });
let opening;
let openingFrom =
  sessionStorage.getItem('signinMotion') === 'play' ? {} : undefined;
if (openingFrom) {
  sessionStorage.removeItem('signinMotion');
  void loadSignin();
  // 重新載入前標誌就在畫面上：不等「很快就開好」的那 0.28 秒，也不淡入。
  document
    .querySelector('.cp-boot-status')
    .toggleAttribute('data-reopened', true);
}

function renderGate() {
  const credentialHint = document.querySelector('.login-hint');
  if (credentialHint !== null)
    credentialHint.hidden = serverAuthority !== undefined;
  const authenticated = state.session.authenticated === true;
  // 有後端（C1）時登入只走 CAL-PILOT 安全登入；合成帳密表單不可在登出後露出。
  const serverLogin = isOnline && isInternalTestBookingEnabled();
  const localLogin = !authenticated && !serverLogin;
  elements['login-view'].hidden = !localLogin;
  if (localLogin)
    void loadSignin().then((module) =>
      module?.showLockup(elements['login-view'].querySelector('.login-mark'))
    );
  // 模組還沒載好就不播：工作臺不等動畫。登入成功的第一次重畫就用掉，之後不再播。
  if (authenticated && openingFrom) {
    opening = signin?.module?.playSigninMotion(openingFrom);
    openingFrom = undefined;
  }
  appShell.hidden = !authenticated;
  if (authenticated)
    document.documentElement.classList.remove('workbench-opening');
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

const importSignInClient = () => import('./calendar-pilot-client.js');

// 登入中途收到 401：線上模式的登入頁與主畫面都藏著，不顯示說明卡就是整頁空白。
// 登出進行中與尚未登入（開機第一次讀取）不算。卡片模組收到 401 才載入；載入失敗就
// 重新載入頁面，同樣回到登入流程。
const showEnded = () =>
  whenFree(import('./modules/session-ended.js')).then(
    (card) => card.showSessionEnded(),
    () => location.reload()
  );
addEventListener('workbench:session-ended', (event) => {
  if (held || !state?.session?.authenticated || logoutPending) return;
  // 帳號停用、日曆審核蓋著、或不是伺服器登入：不保留，照原本的請人重新登入。
  if (
    /** @type {CustomEvent} */ (event).detail === 'ACCOUNT_DISABLED' ||
    serverAuthority === undefined ||
    document.documentElement.classList.contains('calendar-pilot-active')
  ) {
    void showEnded();
    return;
  }
  holdWorkbench();
});

/**
 * 登入過期的當下，把整個工作臺拿出文件。要在同一個同步工作裡做完：緊接著清掉登入資料會
 * 觸發未登入的重畫，那時 held 已經設好，畫面與網址才不會被退回今天頁。
 */
function holdWorkbench() {
  const { id, role } = state.session.account;
  const { hash } = window.location;
  held = {
    id,
    role,
    at: Date.now(),
    ran: performance.now(),
    hash,
    top: panelTop(),
    focus: appShell.contains(document.activeElement)
      ? document.activeElement
      : null
  };
  setSessionHeld(true);
  if (hash === '#business-section') leaveBusinessView();
  appShell.remove();
  // 外框以外也可能有客人的資料：列印區，和掛在 body 的確認框（關著的也算）。
  elements['intake-print'].toggleAttribute('hidden', true);
  elements['intake-print'].replaceChildren();
  for (const dialog of document.querySelectorAll('dialog')) {
    dialog.close();
    dialog.remove();
  }
  const forget = () => {
    try {
      forgetDrafts();
    } finally {
      appShell.replaceChildren();
    }
  };
  whenFree(import('./modules/session-hold.js')).then(
    (module) =>
      module.holdSession({
        id,
        role,
        at: held.at,
        ran: held.ran,
        // 用量與匯出整頁重新載入，填的不留。
        kept: hash !== '#business-section',
        loadClient: importSignInClient,
        putBack: putWorkbenchBack,
        forget
      }),
    () => {
      forget();
      location.reload();
    }
  );
}

/**
 * 同一個人回來了：讀最新的資料、再核對一次是誰，才把外框放回去。`open()` 是「還在期限內、
 * 沒有登出」；讀的途中變了就不放。讀不到會丟出去，內容照樣留著，可以再試。
 */
async function putWorkbenchBack(open, uncover) {
  const next = serverAuthority.applyCalendarPilotWorkbenchAuthority(
    await whenFree(client.request('/state', { fresh: () => true }))
  );
  if (!open()) return;
  const { account, authenticated } = next.session;
  if (!authenticated || account.id !== held.id || account.role !== held.role)
    throw Object.assign(new Error('session changed'), {
      code: 'SESSION_CHANGED'
    });
  // 從這裡到畫好是同一口氣，中間不等任何東西。
  const { hash, top, focus, said } = held;
  held = undefined;
  setSessionHeld(false);
  setState(next);
  sync?.discard();
  window.history.replaceState(
    window.history.state,
    '',
    hash || window.location.pathname + window.location.search
  );
  uncover();
  elements['intake-print'].after(appShell);
  // 保留期間手機轉過向：選單換到現在這個寬度的位置。
  placeMoreItems();
  // 聯絡清單下面重畫時就重讀，不用過期前的那一份。
  window.dispatchEvent(new Event('contacts:changed'));
  render();
  sync?.markFresh();
  if (hash === '#business-section') void activateBusinessView();
  if (said) message(...said);
  else
    message(
      hash === '#business-section'
        ? '已重新登入。這一頁剛才填的沒有保留，請重新填。'
        : '已重新登入，可以接著填。',
      'success'
    );
  // 頂端多了上面那句話：照眼前那一頁的位置捲，剛才看著的東西才在原位。
  moveTo(top === undefined ? 0 : window.scrollY + panelTop() - top);
  const target = focus?.isConnected === true ? focus : elements['main-content'];
  /** @type {HTMLElement} */ (target).focus({ preventScroll: true });
}

function logoutRecoveryView() {
  if (logoutRecovery) return logoutRecovery;
  elements['login-view'].insertAdjacentHTML(
    'afterend',
    assertRenderable(
      '<main class="login-view" aria-labelledby="logout-recovery-heading"><div class="login-card"><h1 id="logout-recovery-heading">登出未完成</h1><p class="login-lead" id="logout-recovery-reason" role="alert">登出還沒完成，請按重試登出；完成前請留在這台電腦。手機遺失或離職，請通知主管，主管會請維護者停用帳號。</p><button class="button button-primary" type="button" aria-describedby="logout-recovery-reason">重試登出</button></div></main>'
    )
  );
  logoutRecovery = elements['login-view'].nextElementSibling;
  const retry = logoutRecovery.querySelector('button');
  retry.addEventListener('click', () => runCalendarPilotLogout(retry));
  return logoutRecovery;
}

// 開機沒完成（第一次讀資料失敗，或有檔案下載不到）：外框還藏著，不說明就是整頁
// 空白。卡片與 #login-view 同一層，登入畫面或日曆審核蓋著時由樣式一起藏起來。
// 已經看得到工作臺、登入頁或「請重新登入」時不顯示；登出鎖著時改給重試登出。
// 開機狀態那一行一起收掉，只留一則說明。
function showBootFailure(error) {
  if (
    !appShell.hidden ||
    !elements['login-view'].hidden ||
    !document.getElementById('session-ended').hidden
  )
    return;
  const status = document.getElementById('cal-pilot-boot-status');
  if (sessionStorage.getItem('calPilotOut') === '1') {
    status.hidden = true;
    logoutRecoveryView().hidden = false;
    return;
  }
  // 沒登入或登入過期：登入畫面會接手。已經交接給工作臺才由「請重新登入」說明；這次讀取
  // 是登入之前送的、現在已經登入好了，也不說，登入那一邊會重新載入。
  if (error?.code === 'AUTHENTICATION_REQUIRED') {
    if (
      calendarPilotVerifiedActor() === undefined &&
      document.documentElement.classList.contains('synthetic-workbench-ready')
    )
      showEnded();
    return;
  }
  const reason =
    error?.name === 'ApiClientError'
      ? '讀不到資料，可能是網路或系統不穩。'
      : '沒有載入完成，可能是網路不穩。';
  status.hidden = true;
  elements['login-view'].insertAdjacentHTML(
    'afterend',
    assertRenderable(
      `<main class="login-view" aria-labelledby="boot-failed-heading"><div class="login-card"><h1 id="boot-failed-heading">工作臺打不開</h1><p class="login-lead" role="alert">${escapeHtml(reason)}<br />請按「重新載入」；一直不行請找主管。</p><button class="button button-primary" type="button">重新載入</button></div></main>`
    )
  );
  elements['login-view'].nextElementSibling.querySelector('button').onclick =
    () => location.reload();
}

function runCalendarPilotLogout(control) {
  logoutPending = true;
  return runUiAction({
    control,
    pendingLabel: '登出中…',
    action: async () => {
      const { runWorkbenchCalendarPilotLogout } = await whenFree(
        import('./modules/pilot-google-totp-session.js')
      );
      return runWorkbenchCalendarPilotLogout({
        post,
        render: () => {
          logoutPending = false;
          if (state !== undefined) render();
        },
        importClient: importSignInClient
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

// 找預約預設「全部狀態、從今天往後」；選了狀態或打了搜尋字就不限日期。
const DEFAULT_FILTERS = {
  status: 'all',
  kind: 'all',
  query: '',
  upcoming: true
};
let filters = { ...DEFAULT_FILTERS };
// 今天頁看的那一天（YYYY-MM-DD）；undefined＝今天，會跟著午夜換日。
let viewDay;
const shownDay = () => viewDay ?? taipeiTodayDate();
// 卡片還沒載入時自己約好的，載入後交給它。
/** @type {string[]} */
const ownBookings = [];
// 剛由自己送出的寫入重畫清單時為 true：卡片不把它當成「別人改的」。
let ownWrite = false;
// 櫃台清單目前的排序。預設「時間遞增」＝原本寫死的行為。
let appointmentSort = { ...DEFAULT_APPOINTMENT_SORT };
// 目前頁碼與固定頁面大小只影響呈現，不進 state、不落地。
let appointmentPageNumber = 1;
// 批次操作勾選中的預約 id。只存在於目前顯示頁；換頁、篩選或排序後會清掉
// 不在新頁上的 id，避免畫面上五筆卻誤處理前一頁的預約。
const selectedAppointments = new Set();
// 批次處置（取消、爽約）允許的來源狀態，與 domain 的 planTransition 一致。批次不放寬
// 任何規則——它只是把同一個處置連續套用在多筆上。
const BATCH_ELIGIBLE_STATUS = ['confirmed', 'cancellation_requested'];
// 已決定回診但被「調整回診」重新開啟編輯的預約 id；讓它暫時回到逐筆回診確認。
const editingFollowUps = new Set();

// 轉向或拉動視窗會跨過斷點，此時要換成另一種畫法。
compactWeek.addEventListener('change', () => {
  if (weekStart !== undefined && activePanel === 'week-section') renderWeek();
});

// 頂端 #status 是唯一的 aria-live 播報點；anchorId 則把同一句話放到剛按下的
// 按鈕旁邊。長頁面上只寫頂端等於沒有回饋——操作者看不到成功或失敗的原因。
// 日期、時間、數字和單位、引號裡的按鈕名各自不斷行（#9、workbench-A1）：中文任兩字之間都能換行。
// 整句包成一個 span：#status 是 flex，直接放多段文字會讓每段各成一個 flex 項目，
// 前半句被擠成一兩字一行、片段之間的空格也不見（E2b 第三輪 #1）。
function setText(node, text) {
  const line = document.createElement('span');
  line.innerHTML = assertRenderable(phraseHtml(text));
  node.replaceChildren(line);
}

// 手機上成功、錯誤訊息黏在頂端；長句或放大文字時比預留的 8rem 高，捲動與焦點
// 定位要讓出它的實際高度，否則蓋住下方欄位（E2b 第三輪 #2，見 workbench.css）。
function fitStatus() {
  const { status } = elements;
  document.documentElement.style.setProperty(
    '--status-height',
    `${status.offsetHeight}px`
  );
  const { overflowY, paddingBottom } = getComputedStyle(status);
  const more = status.scrollHeight - status.clientHeight;
  // 長到要在裡面捲、又沒有按鈕可以停：Tab 停得到，用鍵盤也捲得到底。只給報讀的（縮成 1px、
  // overflow: hidden）不算，不然會停在看不見的地方。
  const long = more > 0 && overflowY === 'auto';
  status.tabIndex = long && !status.querySelector('button') ? 0 : -1;
  // 下面還有字（只剩底部的空白不算）：最後一行淡掉，才看得出沒有講完（workbench.css）。
  status.toggleAttribute(
    'data-more',
    long && more - status.scrollTop > Number.parseFloat(paddingBottom)
  );
}
new ResizeObserver(fitStatus).observe(elements.status);
elements.status.addEventListener('scroll', fitStatus, { passive: true });

// 手機底部選單也一樣：只放大文字時它會變高，頁尾的留白跟著實際高度走。鍵盤叫出來、選單
// 收起時（高度 0）維持原本的留白，頁面不會跳。電腦的側欄不算。
const tabs = /** @type {HTMLElement} */ (
  document.querySelector('#workspace-navigation')
);
new ResizeObserver(() => {
  if (tabs.offsetHeight && getComputedStyle(tabs).position === 'fixed')
    document.documentElement.style.setProperty(
      '--tabs-space',
      `${tabs.offsetHeight}px`
    );
}).observe(tabs);

let statusSettle;
let statusSeen = false; // 訊息黏夠久了；等放開的時候又來了新的一句，新的照樣黏滿六秒
const settleStatus = () => {
  if (statusSeen) elements.status.dataset.settled = '';
};
function message(...said) {
  keepScroll(panelTop, () => writeMessage(...said));
}
function wipeStatus() {
  keepScroll(panelTop, () => {
    writeMessage('');
    elements.status.replaceChildren(); // 讓 :empty 成立
  });
}
/** `aside`：同一句已經寫在別處看得到了，頂端這一份只留給報讀；下一句一寫進來就照常看得到。 */
function writeMessage(text, tone = 'info', anchorId, retry, aside = false) {
  if (held) held.said = [text, tone, anchorId, retry, aside];
  statusHash = window.location.hash;
  setText(elements.status, text);
  elements.status.dataset.state = tone;
  elements.status.toggleAttribute('data-aside', aside);
  elements.status.removeAttribute('data-page-only');
  // 成功的訊息黏在頂端幾秒就夠了；之後回到原來的位置，不一直蓋住下面的內容。
  window.clearTimeout(statusSettle);
  statusSeen = false;
  delete elements.status.dataset.settled;
  if (tone === 'success')
    statusSettle = window.setTimeout(() => {
      statusSeen = true;
      afterPress(settleStatus);
    }, 6000);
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
  elements.status.scrollTop = 0; // 新的一句從頭看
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
  // 框一樣高、只有字換了，量高度的那個不會通知。
  fitStatus();
}

/**
 * 送出一個動作：按鈕停用、寫結果、沒做成時附「重試」。`about` 是對誰做的（「林淑芬
 * 12月28日（一）10:00」，或只有名字）：沒做成的那一句前面加上它，同時在做兩位時才分得出來。
 * 按下去的時候就要算好；等的時候可能改了時間或被刪掉。`shownElsewhere(error)`：沒做成的原因
 * 已經寫在別處，按鈕旁邊不再寫，頂端只留給報讀。`besideOnly(line)`：只寫在按鈕旁邊，頂端只留
 * 給報讀，所以要給它「把那一句捲進畫面」的做法。
 */
async function runUiAction({
  control,
  about,
  pendingLabel,
  pendingMessage,
  anchorId,
  action,
  onSuccess,
  failureMessage,
  shownElsewhere,
  besideOnly
}) {
  // 底部的條和頂端的訊息會因為多一句、少一句變高變矮：眼前的內容不動，按鈕留在手指底下。
  const steady = (change) =>
    control?.closest('.st-dock')
      ? keepPlace(
          () => control.getBoundingClientRect().top,
          () => keepPlace(panelTop, change)
        )
      : change();
  if (pendingMessage !== undefined)
    steady(() => message(named(about, pendingMessage, '：'), 'info', anchorId));
  const id = control?.closest('[data-appointment-card]')?.dataset
    .appointmentCard;
  const settleBusy = keepBusy(control, pendingLabel);
  const outcome = await runPendingAction({
    control,
    pendingLabel,
    // 結果回來時正按著別的按鈕：放開再換畫面，那一下才不會落空。
    action: async () => {
      try {
        return await action();
      } finally {
        await released();
      }
    }
  });
  const redrawn = settleBusy();
  // 按鈕停用或整列重畫後焦點掉到 body（workbench-3、N1、WS-2）：還給原按鈕；它被重畫
  // 掉了就給同一筆那一列，該列被篩掉時給結果訊息。onSuccess 自己移過焦點就不動。
  const restoreFocus = (preferred) => {
    if (control === undefined || document.activeElement !== document.body)
      return;
    // 依序試，focus() 沒成功（隱藏、停用）就換下一個。
    for (const target of [
      preferred,
      control,
      ...redrawn,
      id &&
        rowControl(
          document.querySelector(`[data-appointment-card="${CSS.escape(id)}"]`)
        ),
      elements.status
    ]) {
      // 黏在底部的條一直看得到：還它焦點不用捲，瀏覽器會為了讓開那個條而多捲一段。
      target?.focus({
        preventScroll:
          target === elements.status || target.closest('.st-dock') !== null
      });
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
            about,
            pendingLabel,
            pendingMessage,
            anchorId,
            action,
            onSuccess,
            failureMessage,
            shownElsewhere,
            besideOnly
          });
  const { error } = outcome;
  let aside;
  steady(() => {
    const said =
      failureMessage === undefined
        ? named(about, error.message, '：')
        : named(about, failureMessage(error));
    const elsewhere = shownElsewhere?.(error) === true;
    // 等的時候換到別頁：寫著原因的地方看不到，頂端照常寫。
    aside =
      (elsewhere || besideOnly) && elements[activePanel]?.contains(control);
    message(said, 'error', elsewhere ? undefined : anchorId, retry, aside);
  });
  // 可以重試時焦點給「重試」：先前從 body 要按 33 次 Tab 才到（WS-2）。
  restoreFocus(
    retry &&
      (elements[anchorId] ?? elements.status).querySelector('.inline-retry')
  );
  // 還完焦點才捲：還焦點也會捲。
  if (aside) besideOnly?.(elements[anchorId]);
  // 409：別台已改過資料，立刻重讀，畫面才不會停在舊狀態。
  void sync?.afterFailure(error);
  return false;
}

/** 前面加上對誰做的。`text` 自己有開頭（「未改期：…」）就空一格，只有原因的用冒號。 */
const named = (about, text, joint = ' ') =>
  about === undefined ? text : `${about}${joint}${text}`;

// 那一列的主要動作，沒有就第一個控制項（workbench-3、6）。
const rowControl = (row) =>
  [
    '[data-card-primary] button',
    '.appointment-primary-action',
    'button[data-appointment-open]',
    'button, input'
  ]
    .flatMap((selector) => [...(row?.querySelectorAll(selector) ?? [])])
    .find((control) => !control.disabled);

/** 送出過、但沒收到回答的備註：每一筆預約一份清單，用來認出「別人改的」其實是自己。 */
const unsureNotes = new Map();

/** 登出、換帳號：各頁填到一半的內容都不留給下一個人。 */
function forgetDrafts() {
  carried = undefined;
  unsureNotes.clear();
  bookingModule?.forgetContact();
  booking?.resetBooking(bookingContext);
  cardModule?.forgetCards();
  keptCards.clear();
  editingFollowUps.clear();
  elements['follow-up-list'].replaceChildren();
}

let transport; // 第一次線上寫入時載入
/**
 * 寫入。`accepted`：伺服器一收下就叫，只能記「這份已經送出去了」，不能動畫面——畫面要等
 * 放開，那一下的 click 會先跑，不能把已經存好的說成還沒存。`reauthToken`：剛重新登入的憑證。
 */
async function post(
  path,
  body = {},
  accepted = undefined,
  reauthToken = undefined
) {
  // 登入過期、等人回來：不送，說的和剛才過期的那一筆一樣，不說成沒有權限。
  if (held)
    throw Object.assign(new Error(EXPIRED_WRITE), { sessionExpired: true });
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
    if (/\/bookings\/.+\/(reschedule|notes|identity-review)$/.test(path))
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

  // 收到回應之後：先等手放開，再把「換資料＋重畫」連著做（onCommitted），中間不等任何東西。
  // 寫入開始到畫好，背景讀到的先不換上：它可能已經含這一次。
  const onCommitted = (next) => {
    // 登入過期、等人回來的這段時間才存好：接回時會重讀，這裡不換資料、不清填到一半的。
    if (held) return;
    setState(next);
    const account = state?.session?.account;
    const sessionChanged =
      previousSession.authenticated !==
        (state?.session?.authenticated === true) ||
      previousSession.accountId !== account?.id ||
      previousSession.role !== account?.role;
    if (
      path === '/workspace/login' ||
      path === '/workspace/logout' ||
      sessionChanged
    )
      forgetDrafts();
    if (['/workspace/logout', '/reset'].includes(path)) return;
    enforceRoleDomBoundary();
    // 自己剛送出的寫入：展開中的卡片不把這次更新當成「別人改的」。
    ownWrite = true;
    try {
      render();
      drawSavedCard(path);
      cardModule?.noteOwnWrite();
    } finally {
      ownWrite = false;
    }
    // 線上寫入只套用本機能推得出的欄位；背景重讀一次，與伺服器最終對齊。
    if (isInternalTestBookingEnabled() && !path.startsWith('/workspace/')) {
      sync?.discard();
      void sync?.refresh();
    }
  };
  const onAccepted = (result) => {
    // 寫入前就開始讀的背景更新要重讀。
    sync?.discard();
    accepted?.(result);
  };
  const resume = sync?.hold();
  try {
    if (isInternalTestBookingEnabled()) {
      transport = await import('./modules/internal-test-booking-transport.js');
      await transport.commitInternalTestBookingWrite({
        path,
        body,
        state,
        request: (nextPath, nextOptions) =>
          client.request(nextPath, { ...nextOptions, reauthToken }),
        currentState: () => state,
        applyContractWrite: (writePath, writeBody, writeResult) => {
          if (writePath.endsWith('/arrival-correction'))
            contactReopened = writeResult?.contactReopened;
          if (
            !transport.applyEditWrite(
              state,
              writePath,
              writeBody,
              writeResult,
              new Date().toISOString()
            )
          )
            applyContractWrite(writePath, writeBody, writeResult);
          return state;
        },
        onAccepted,
        released,
        onCommitted
      });
    } else {
      const result = await client.request(path, {
        method: 'POST',
        body: JSON.stringify(body)
      });
      const next =
        path === '/schedule/publish' && !Array.isArray(result?.appointments)
          ? await client.request('/state')
          : result;
      onAccepted();
      await released();
      if (Array.isArray(next?.appointments)) onCommitted(next);
      else {
        applyContractWrite(path, body, next);
        onCommitted(state);
      }
    }
  } catch (error) {
    // 沒存成也一樣：呼叫的人接著會收起表單或寫原因，正按著就等放開。
    await released();
    throw error;
  } finally {
    resume?.();
  }
  return state;
}

/**
 * 剛存的就是開著的那張卡片，而它在沒顯示的那一頁（存的時候換了頁）：render 只畫顯示中的，
 * 這裡把那一頁也畫好；等切回去才畫，就分不出是自己剛存的。存的是別筆就不畫：那張卡片上
 * 若有別人的修改，切回去要照樣提醒。
 */
function drawSavedCard(path) {
  const panel = cardModule?.openCardPanel();
  if (panel === undefined || panel === activePanel) return;
  if (path.startsWith(`/bookings/${cardModule.openCardId()}/`))
    PANEL_DRAW[panel]?.(false);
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
    if (cardModule === undefined) ownBookings.push(result.appointmentId);
    else cardModule.noteOwnBooking(result.appointmentId);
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
    applyWorkspacePanel();
    window.dispatchEvent(
      new CustomEvent('beauessence:workbench-access-change', {
        detail: { authorized: false }
      })
    );
    return;
  }
  // 姓名、職稱各一行，不從字中間拆開。
  elements['current-account-label'].replaceChildren(
    ...[state.session.account.label, roleLabel(state.session.account.role)].map(
      (text) => {
        const part = document.createElement('span');
        part.textContent = text;
        return part;
      }
    )
  );
  applyWorkspacePanel();
  window.dispatchEvent(
    new CustomEvent('beauessence:workbench-access-change', {
      detail: { authorized: isAdminSession() }
    })
  );
}

// 依時間排的寫早晚；依客人、狀態排的沒有早晚。
const SORT_DIRECTION_LABELS = {
  time: { ascending: '由早到晚', descending: '由晚到早' },
  other: { ascending: '由前到後', descending: '由後到前' }
};
function renderFilters() {
  elements['appointment-status-filter'].value = filters.status;
  elements['appointment-kind-filter'].value = filters.kind;
  elements['appointment-search'].value = filters.query;
  elements['appointment-sort'].value = appointmentSort.column;
  holdHeight(elements['appointments-section'], () => {
    elements['appointment-sort-direction'].textContent =
      SORT_DIRECTION_LABELS[
        appointmentSort.column === 'time' ? 'time' : 'other'
      ][appointmentSort.direction];
    elements['appointment-filter-reset'].hidden =
      filters.status === DEFAULT_FILTERS.status &&
      filters.kind === DEFAULT_FILTERS.kind &&
      filters.query === '' &&
      filters.upcoming === DEFAULT_FILTERS.upcoming;
  });
}

// 今天與找預約的樣式（workbench-daily.css）不放在 index.html 的靜態連結裡，
// 登入後才載入；載入完成才畫清單，失敗時說明並可重試（同設定頁的做法）。
let dailyStyles;
let dailyReady = false;
function loadDailyStyles() {
  dailyStyles ??= new Promise((resolve, reject) => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = './workbench-daily.css';
    styleWhenFree(link);
    link.addEventListener('load', resolve, { once: true });
    link.addEventListener(
      'error',
      () => {
        link.remove();
        dailyStyles = undefined;
        reject(new Error('樣式目前無法載入'));
      },
      { once: true }
    );
    document.head.append(link);
    // 沒有事情要處理的畫面：不等它，沒下載到只是少了裝飾。從日曆審核登入的已經載過了。
    if (document.querySelector('link[href*="clear-banner"]')) return;
    const banner = document.createElement('link');
    banner.rel = 'stylesheet';
    banner.href = './clear-banner.css';
    styleWhenFree(banner);
    document.head.append(banner);
  });
  return dailyStyles;
}
/** 樣式還沒好就先去載，好了再畫；回傳 true＝現在就能畫。 */
function dailyStylesReady(draw) {
  if (dailyReady) return true;
  whenFree(loadDailyStyles()).then(
    () => {
      dailyReady = true;
      draw();
    },
    () =>
      message(
        '今天與預約清單的樣式目前無法載入，請檢查網路後重新整理。',
        'error'
      )
  );
  return false;
}

// 到診、爽約的時間規則（VISIT-TRANSITION-TIMING-2026-12-02）由 domain 共用模組判斷；
// 登入後第一次畫清單才動態載入（未登入不下載）。工作臺沒有伺服器校正的時鐘，用
// Date.now()。按鈕先標成停用的樣子並說明原因，按下時再用當下時間判斷一次。
const VISIT_NOT_DUE = {
  arrive: '看診當天才能記到診。',
  no_show: '預約開始後才能標記爽約。'
};
let isVisitDue;
let visitTiming;
function loadVisitTiming() {
  visitTiming ??= whenFree(
    import('./vendor/domain/appointment-visit-timing.js')
  )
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
  for (const button of document.querySelectorAll(
    ['#today-list', '#appointments', '#week-view']
      .flatMap((root) => [
        `${root} [data-appointment-action="arrive"]`,
        `${root} [data-appointment-action="no_show"]`
      ])
      .join(', ')
  )) {
    const action = button.dataset.appointmentAction;
    const due = isVisitDue(action, button.dataset.appointmentId);
    const hintId = `visit-hint-${button.dataset.appointmentId}-${action}`;
    const hint = document.getElementById(hintId);
    // 已到診的：預約開始前不出現，到了時間自己出現，不用重開卡片。
    if (button.hasAttribute('data-when-due')) {
      button.toggleAttribute('hidden', !due);
      continue;
    }
    if (due) {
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

const onRows = (type, handler) => {
  for (const list of rowLists) list.addEventListener(type, handler);
};

function flashRows(ids) {
  setFlashing(ids);
  paintFlash();
  // 停留時間跟著 --motion-attention，不在 JS 寫死。
  window.setTimeout(() => {
    // 這段時間內又處理了別筆：由後面那次收。
    if (flashing !== ids) return;
    setFlashing([]);
    for (const list of rowLists)
      for (const row of list.querySelectorAll('.is-flash'))
        row.classList.remove('is-flash');
  }, motionMs('--motion-attention'));
}

/** 換掉清單內容；有展開的卡片就把它（連同打到一半的字與焦點）搬進新的那一列。 */
function setRows(container, html) {
  const redraw = () => {
    container.innerHTML = assertRenderable(html);
    activateFormPlaceholders(container);
    // 寫入後會背景重讀一次：重畫時接著亮，不會只閃半下。
    paintFlash();
  };
  if (cardModule === undefined) redraw();
  else cardModule.keepCardAcross(container, redraw);
}

function renderAppointmentList() {
  if (!dailyStylesReady(renderAppointmentList)) return;
  holdHeight(elements['appointments-section'], drawAppointmentList);
}
function drawAppointmentList() {
  const page = appointmentPage(state, filters, appointmentSort, {
    page: appointmentPageNumber,
    pageSize: DEFAULT_APPOINTMENT_PAGE_SIZE
  });
  // 最後一頁因資料異動而消失時，純分頁模型會把頁碼夾回仍存在的最後一頁。
  appointmentPageNumber = page.page;

  // 只留下本頁畫得出來的選取：換頁、篩選、排序或處理完成後，殘留的 id 會讓
  // 「本頁已選 3 筆」與畫面上看得到的東西對不起來，也可能誤批次處理前一頁。
  for (const id of selectedAppointments)
    if (!page.ids.includes(id)) selectedAppointments.delete(id);

  const list = renderAppointments(
    state,
    filters,
    appointmentSort,
    selectedAppointments,
    { page: page.page, pageSize: page.pageSize },
    { cell: extras?.cellFor(state) }
  );
  // 同一筆預約只在畫面上出現一次：另一張清單先清空。
  elements['today-list'].replaceChildren();
  setRows(elements.appointments, list);
  const { status, summary } = appointmentPageLabels(
    page,
    state.appointmentsTruncated
  );
  const none = page.totalCount === 0;
  const limit = searchLimit(state, filters);
  elements['appointment-result-summary'].innerHTML = assertRenderable(
    phraseHtml(none || !limit ? summary : `${summary}。${limit}`)
  );
  elements['appointment-pagination'].hidden = none;
  elements['appointment-page-status'].textContent = status;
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
    filters = { ...DEFAULT_FILTERS, upcoming: false };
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
  const rows = [
    ...elements.appointments.querySelectorAll('[data-appointment-select]')
  ];
  // 沒有任何可選的列時整條收起來，畫面上不留一條空工具列。
  if ((bar.hidden = rows.length === 0)) return;

  const rowIds = new Set(rows.map((row) => row.dataset.appointmentSelect));
  const selected = [...selectedAppointments].filter((id) => rowIds.has(id));
  // 勾選時才浮出來：沒勾任何一筆，就只剩「全選這一頁」。
  bar.hidden = selected.length === 0;
  const permissions = state.session?.permissions ?? [];
  const picked = state.appointments.filter(({ id }) => selected.includes(id));
  // 擋住兩顆的（狀態不符）與只擋爽約的（還沒開始；時間規則沒載到是 undefined）。
  const closed = picked.filter(
    ({ status }) => !BATCH_ELIGIBLE_STATUS.includes(status)
  );
  const early =
    isVisitDue &&
    picked.filter(
      (item) => !closed.includes(item) && !isVisitDue('no_show', item.id)
    );

  elements['appointment-selection-summary'].textContent =
    selected.length === 0 ? '' : `本頁已選取 ${selected.length} 筆`;

  for (const [action, key] of [
    ['cancel', 'appointment-batch-cancel'],
    ['no_show', 'appointment-batch-no-show']
  ]) {
    const button = elements[key];
    // 沒有權限就整顆不出現，與單筆處置一致。
    button.hidden = !permissions.includes(PERMISSIONS.CANCEL_BOOKING);
    button.disabled =
      closed.length > 0 || (action === 'no_show' && early?.length !== 0);
  }
  if (selected.length === 0) {
    elements['appointment-batch-who'].hidden = true;
    for (const radio of elements['appointment-batch-who'].querySelectorAll(
      'input'
    ))
      radio.checked = false;
  } else if (cardModule)
    cardModule.drawBatchWhy(elements, closed, early, selected.length);
  else void loadCard().then((module) => module && renderBatchBar());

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
  confirmWithReason: async (...args) =>
    (await loadConfirmModule())?.confirmWithReason(...args),
  elements,
  get state() {
    return state;
  },
  set state(next) {
    setState(next);
    if (activePanel === 'booking-section') drawBooking();
  },
  request: requestWhenFree,
  editingFollowUps,
  message,
  post,
  render,
  runUiAction,
  selectSlot: (id) => booking.selectSlot(bookingContext, id)
};
const pickerTurn = latestTurn();
async function picker(name, host, ...args) {
  // 進來時已經佔好月曆的位子（slot-hold.js）；讀不到就收回，按「重試」再佔一次。
  const waiting = host.innerHTML;
  // 「約回診」會先後要求畫初診、回診兩次；後面那次的程式可能先載好。
  const isLatest = pickerTurn(host);
  let pickers;
  try {
    pickers = await whenFree(import('./modules/slot-pickers.js'));
    if (!isLatest()) return;
    await pickers[name](pickerContext, ...args);
  } catch {
    if (!isLatest()) return;
    // 模組沒抓到時瀏覽器會記住失敗，再 import 也不會重抓，只能重新整理。
    host.hidden = false;
    host.innerHTML = assertRenderable(
      `<span role="alert">月曆目前無法載入。</span><button class="button" type="button">${pickers ? '重試' : '重新整理頁面'}</button>`
    );
    host.lastElementChild.onclick = () => {
      if (!pickers) return location.reload();
      host.innerHTML = assertRenderable(waiting);
      return picker(name, host, ...args);
    };
  }
}

function pickFollowUpSlots(forms) {
  for (const form of forms) {
    const group = form.querySelector('[data-follow-up-slot]:empty');
    if (group && form.elements.status.value === 'required') {
      if (followupPage.holdFollowUpSlot(state, form, group))
        picker('followUpPicker', group, form);
    }
  }
}

// 今天頁的版面：每分鐘只在「誰逾時、誰是下一位」變了才重畫清單，否則只移動「現在」線，
// 不動展開中的卡片與輸入。
let todaySignature = '';
let endedOpen;
function todayState(now = Date.now()) {
  const overdue = overdueAppointments(state);
  return {
    now,
    overdue,
    next: nextUpAppointment(state, now)?.id
  };
}

// 提醒膠囊每分鐘用現在時間重算，不用上次讀 /state 時存的值；要打電話的名單讀到後也會再算。
function renderTaskPills(overdue = overdueAppointments(state)) {
  holdHeight(elements.overview, () => {
    elements['task-list'].innerHTML = assertRenderable(
      renderTasks({
        ...state,
        tasks: {
          ...state.tasks,
          overdueArrivals: overdue,
          patientCancellations: patientCancelledAppointments(state),
          patientReschedules: patientRescheduledAppointments(state),
          pendingFollowUps:
            followupPage?.badge(state) ?? state.tasks.pendingFollowUps
        }
      })
    );
    const openTasks =
      elements['task-list'].querySelectorAll('.task-card').length;
    elements['task-summary'].textContent =
      overdueUnread() ||
      (openTasks === 0 ? '目前沒有待辦事項' : `${openTasks} 類待辦需要處理`);
  });
}

function renderSummary() {
  if (!dailyStylesReady(renderSummary)) return;
  holdHeight(elements.overview, drawSummary);
}
function drawSummary() {
  const day = shownDay();
  const isToday = viewDay === undefined;
  const now = Date.now();
  const { overdue, next } = todayState(now);
  renderTaskPills(overdue);
  elements['today-summary'].innerHTML = assertRenderable(
    renderTodaySummary(state, day, now)
  );
  elements['overview-title'].textContent = isToday ? '今天' : '那一天';
  // 「12月17日（四）」：台北日期，跨日時一分鐘內跟著換。
  elements['overview-date'].innerHTML = assertRenderable(
    phraseBreaks(dayLabel(`${day}T12:00:00+08:00`))
  );
  elements['today-back'].hidden = isToday;
  elements['next-up'].hidden = !isToday;
  elements['next-up'].innerHTML = assertRenderable(
    isToday ? renderNextUp(state, now) : ''
  );
  todaySignature = `${day}|${overdue.join(',')}|${next}`;
  // 同一筆預約只在畫面上出現一次：找預約那張清單先清空。
  elements.appointments.replaceChildren();
  setRows(
    elements['today-list'],
    renderToday(state, {
      day,
      now,
      nextId: next,
      cell: extras?.cellFor(state),
      endedOpen,
      openId: cardModule?.openCardId()
    })
  );
  // 因為卡片打開而展開的，收起卡片後也照樣開著：那一列不會不見。
  if (elements['today-list'].querySelector('[data-ended] .is-open') !== null)
    endedOpen = true;
  applyVisitTiming();
}

/** 每分鐘：只有逾時或下一位變了才重畫今天；否則只移動「現在」那一條線。 */
function tickToday() {
  if (activePanel !== 'overview' || !dailyReady) return;
  const now = Date.now();
  const { overdue, next } = todayState(now);
  const signature = `${shownDay()}|${overdue.join(',')}|${next}`;
  if (signature !== todaySignature) renderSummary();
  else if (viewDay === undefined) {
    const list = elements['today-list'].querySelector('.appt-list');
    if (list !== null) updateNowLine(list, now);
  }
}

// 建立預約頁：程式與樣式打開那一頁才載入（同回診頁、設定頁）。
let booking;
let bookingModule; // 樣式還沒好也有；booking 要兩樣都好才有。
let bookingLoading;
/**
 * 要在建立預約頁打開的那一件：用哪一個函式、帶什麼。樣式沒抓到時留著，按「重試」載好再接；
 * 離開那一頁、登出、又按了別的就不要了。`signIn` 是按下的那一次登入，換人就不接。
 */
let carried;
const bookingContext = {
  back: () => {
    const id = previousPanel ?? 'overview';
    openPanel(id);
    const heading = document.querySelector(`#${CSS.escape(id)} h2`);
    heading?.setAttribute('tabindex', '-1');
    heading?.focus({ preventScroll: true });
  },
  // 錯誤已經處理掉了，連同頂端那句一起收起來（clearStatus 會留著錯誤）。
  clearStatus: wipeStatus,
  confirm: confirmDialog,
  consultantPicked: () => extras?.picked(),
  elements,
  goToAppointment: (id) => showAppointment(id),
  isActive: () => activePanel === 'booking-section',
  message,
  noteSaveFailed: () => transport?.consumeNoteSaveFailure() === true,
  open: openBookingWorkflow,
  picker,
  post,
  readSlotMonth: async (month) =>
    (await whenFree(import('./modules/slot-pickers.js'))).readSlotMonth(
      pickerContext,
      month
    ),
  runUiAction,
  showFieldError,
  get state() {
    return state;
  }
};
connectWeek(bookingContext, applyVisitTiming, dailyStylesReady);

/** 載入好就回傳模組；載入失敗就地說明並可重試。 */
function loadBooking() {
  bookingLoading ??= (async () => {
    const note = elements['booking-loading'];
    note.textContent = '正在載入…';
    let page;
    try {
      page = await whenFree(import('./modules/booking-page.js'));
      bookingModule = page;
      await whenFree(loadDailyStyles());
      await whenFree(page.loadBookingStyles());
    } catch {
      // 模組沒抓到時瀏覽器會記住失敗，只能重新載入頁面；樣式沒抓到可以就地重試。
      note.textContent = '建立預約目前無法載入，請檢查網路後再試一次。';
      const retry = Object.assign(document.createElement('button'), {
        className: 'button button-tertiary inline-retry',
        type: 'button',
        textContent: '重試'
      });
      retry.addEventListener('click', () =>
        page === undefined
          ? location.reload()
          : carried === undefined
            ? drawBooking(true)
            : openCarried()
      );
      note.append(' ', retry);
      bookingLoading = undefined;
      return undefined;
    }
    note.textContent = '';
    page.bindBookingPage(bookingContext);
    booking = page;
    return page;
  })();
  return bookingLoading;
}

function drawBooking(entered = false) {
  if (booking === undefined) {
    void loadBooking().then((page) => {
      if (page === undefined || activePanel !== 'booking-section') return;
      page.renderBookingPage(bookingContext, true);
      extras?.sync(state);
      // 帶過來的那一筆還沒有人接（樣式第一次沒抓到，這次是背景更新載好的）：接著帶進來。
      if (carried !== undefined) void openCarried();
    });
    return;
  }
  booking.renderBookingPage(bookingContext, entered);
  extras?.sync(state);
}

function renderCommunicationForms() {
  const a = state.workspace.announcement;
  elements['operations-announcement'].hidden = a.status !== 'published';
  elements['operations-announcement'].innerHTML = assertRenderable(
    a.status === 'published'
      ? `<strong>${escapeHtml(a.title)}</strong><span>${escapeHtml(a.body)}</span>`
      : ''
  );
}

const PANEL_DRAW = {
  overview: renderSummary,
  'week-section': renderWeek,
  'follow-up-section': renderFollowUpPanel,
  'appointments-section': () => {
    renderFilters();
    renderAppointmentList();
  },
  'booking-section': drawBooking,
  'case-section': renderCasePanel,
  'schedule-section': syncSettings,
  'accounts-section': () => {
    syncSettings();
    extras?.sync(state);
  },
  'communications-section': syncSettings,
  'audit-section': syncSettings
};
// 建立預約頁的「先不要」要回到原本那一頁。
let previousPanel;
function drawPanel(id) {
  if (held) return;
  const entered = activePanel !== id;
  if (entered) {
    previousPanel = activePanel;
    if (previousPanel === 'booking-section') {
      bookingModule?.forgetContact();
      booking?.dropTakeover(bookingContext);
      carried = undefined;
    }
  }
  setActivePanel(id);
  if (state?.session?.authenticated !== true) return;
  // 背景更新與「重新整理」都從這裡重畫：整頁先撐住，捲在下面的人留在原來的位置。
  holdHeight(elements[id], () => PANEL_DRAW[id]?.(entered));
}

function renderFollowUpPanel() {
  if (!followupReady) {
    void loadFollowUp();
    return;
  }
  followupPage.renderFollowUpPage(followUpContext);
  activateFormPlaceholders(elements['follow-up-list']);
  pickFollowUpSlots(elements['follow-up-list'].querySelectorAll('form'));
}

function renderCasePanel() {
  elements['case-assignment-list'].innerHTML = assertRenderable(
    renderCaseAssignments(state)
  );
  activateFormPlaceholders(elements['case-assignment-list']);
  const list = elements['case-assignment-list'];
  const total = list.querySelectorAll('[data-case-row]').length;
  const waiting = list.querySelectorAll('option[value=""]').length;
  elements['case-summary'].textContent =
    total === 0
      ? ''
      : `${total} 位看完診${waiting === 0 ? '，都指派了' : `，${waiting} 位還沒指派`}`;
}

// 選單旁的件數：回診＝還沒登錄、還沒約、要打電話的總和。日曆沒有現成數字，不放（不新增請求）。
function renderNavCounts() {
  warmFollowUp();
  void followupPage?.refreshContacts(followUpContext);
  // 件數的算法只有一份：followUpBadge（還沒登錄＋還沒約＋要打電話）。
  const count = followupPage?.badge(state) ?? followUpCount(state);
  elements['nav-follow-up-count'].textContent = String(count);
  elements['nav-follow-up-count'].hidden = count === 0;
  // 樣式還沒好就先不畫：沒有樣式的一疊字之後縮成一行，會把下面整頁往上拉。
  if (activePanel === 'overview' && dailyReady) renderTaskPills();
}

function render() {
  if (held) return;
  if (serverAuthority !== undefined && state !== undefined)
    setState(serverAuthority.applyCalendarPilotWorkbenchAuthority(state));
  renderGate();
  renderSession();
  drawPanel(applyWorkspacePanel());
  renderCommunicationForms();
  renderNavCounts();
  syncBell();
  maybeShowDailyNotice();
  // 某些 render helper 會依資料狀態更新 hidden；最後重新套用工作區可見性，
  // 確保公告這類只屬於「今天」的元素不會在重新渲染後跑到其他工作區。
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
    .then(async (module) => {
      // 等展開動畫收掉再跳，視窗才不會疊在蓋板上。
      await whenFree(opening);
      await module.showDailyNotice(state);
    })
    .catch(() => {});
}

// 「未到」是**時間**造成的狀態改變：沒有任何使用者動作會觸發它，櫃台
// 開著同一個畫面，某一筆預約會在某一分鐘自己變成待處理。所以這裡需要一個計時器
// ——這是全站唯一一個。
//
// 每分鐘一次而不是每秒：門檻是三十分鐘，一分鐘的解析度綽綽有餘，而每秒重畫會在
// 一台整天開著的櫃台機器上白白燒電。而且**只更新鈴鐺與首頁待辦**，不重畫整張
// 清單——重畫會把使用者正在展開的改期或備註表單收起來。
const OVERDUE_POLL_MS = 60_000;
window.setInterval(async () => {
  // 重畫後焦點放回原本那一顆；這個檔延後載入，載不到也照樣更新。
  const tools = await import('./modules/workbench-sync.js').catch(() => {});
  if (state === undefined) return;
  const redraw = () => {
    if (held) return;
    syncBell();
    tickToday();
    // 開著的卡片：到了預約時間，「爽約」自己出現。
    if (cardModule?.openCardId() !== undefined) applyVisitTiming();
    tickWeek();
    applyVisitTiming();
  };
  afterPress(() => {
    if (tools) tools.keepFocus(redraw);
    else redraw();
  });
}, OVERDUE_POLL_MS);

// 線上模式：其他櫃台或患者自助的預約，這台要看得到（見 workbench-sync.js）。
let sync;
async function startOnline() {
  (await import('./modules/online-panels.js')).limitOnlinePanels();
  setExtras(await import('./modules/consultant-ui.js'));
  extras.mount(pickerContext);
  const { startWorkbenchSync } = await import('./modules/workbench-sync.js');
  // 自己按的更新全部重讀；背景更新讀到一半時按，由那一次補讀。不能丟掉那一次重來：別的
  // 主管發布了新版只會說一次，會跟著不見。要比 sync 先聽到。
  let fresh = false;
  const takeFresh = () => {
    const asked = fresh;
    fresh = false;
    return asked;
  };
  elements['sync-refresh'].addEventListener('click', () => {
    fresh = true;
  });
  sync = startWorkbenchSync({
    elements,
    read: () => client.request('/state', { fresh: takeFresh }),
    apply: (next) => {
      if (held) return;
      setState(next);
      enforceRoleDomBoundary();
      render();
    },
    enabled: () => !held && state?.session?.authenticated === true,
    onStatus: () => {
      if (followupReady && activePanel === 'follow-up-section')
        followupPage.drawSummary(followUpContext);
    }
  });
}
// 從日曆審核帶過來的那一筆：要排在下面等下載的那一行之前開始聽。審核頁可能先畫好，人已經按了，
// 晚一步聽就漏掉，畫面上什麼都沒有。
window.addEventListener('beauessence:calendar-booking-suggestion', (event) => {
  setBookingSuggestion(event.detail);
});
window.addEventListener('beauessence:calendar-booking-takeover', (event) => {
  setBookingTakeover(event.detail);
});

// 下載失敗的模組在同一頁不能再載一次，只能重新載入；不接著開機，免得少了
// 更新與諮詢師還像正常的樣子。
let onlineFailure;
if (isInternalTestBookingEnabled())
  await startOnline().catch((error) => {
    onlineFailure = error ?? new Error('online modules failed');
  });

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
  // 不限日期：昨天以前逾時的、客人自己取消的也要看得到（「全部狀態」也一樣）。
  filters = { ...DEFAULT_FILTERS, status, upcoming: false };
  resetAppointmentPage();
  setNotificationOpen(false);
  // 先換到「找預約」頁（會用上面的篩選畫清單）；清單由舊到新分頁，直接跳到目標
  // 那一筆所在頁，不停在第 1 頁。
  openPanel('appointments-section');
  // 清單的樣式還沒載好時清單不會畫；載好後人還在這一頁才跳。
  const land = () => {
    if (activePanel !== 'appointments-section') return;
    if (id !== undefined) revealAppointmentCard(id);
    focusRow(id, 'appointments-heading');
  };
  if (dailyStylesReady(land)) land();
}

const showBellKind = (kind) =>
  showAppointmentsWithStatus(
    BELL_ROWS.find((row) => row.kind === kind).status,
    bellGroups()[kind][0]?.id
  );

// 「前往處理」與首頁待辦卡共用：篩選預設「當日」，昨天以前逾時的與患者自行取消的
// 預約不會出現，所以先把篩選設成剛剛看到的那一類，並跳到那一筆所在頁。
elements['notification-goto'].addEventListener('click', () => {
  // 只有一種通知時縮到那一種，混合時看全部，不把其他幾筆藏起來。
  const groups = bellGroups();
  const rows = BELL_ROWS.filter(({ kind }) => groups[kind].length > 0);
  showAppointmentsWithStatus(
    rows.length === 1 ? rows[0].status : 'all',
    groups[rows[0]?.kind]?.[0]?.id
  );
});
// 每種提醒一列，按下去直接看那一類。
elements['notification-list'].addEventListener('click', (event) => {
  const kind = event.target.closest('[data-bell-kind]')?.dataset.bellKind;
  if (kind === undefined) return;
  showBellKind(kind);
});

elements['task-list'].addEventListener('click', (event) => {
  const key = event.target.closest?.('[data-task-key]')?.dataset.taskKey;
  const kind = TASK_KIND[key];
  if (kind !== undefined) showBellKind(kind);
});
// 「下一位」那一塊：在今天的清單裡展開他那一列（畫面一分鐘才更新一次，
// 開的是塊上寫的那一位，不是重算後可能已經換人的那一位）。
elements['next-up'].addEventListener('click', (event) => {
  const id = event.target.closest?.('[data-next-up-open]')?.dataset.nextUpOpen;
  if (id !== undefined) void openCardFor(id);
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
  openPanel('appointments-section');
  elements['appointment-search'].focus();
}

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !elements['notification-popover'].hidden) {
    event.preventDefault();
    setNotificationOpen(false, { returnFocus: true });
    return;
  }
  if (
    event.defaultPrevented ||
    event.repeat ||
    state?.session?.authenticated !== true ||
    // 確認框或提醒框開著時，不在背後換頁。
    document.querySelector('dialog[open]') !== null ||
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
  if (
    !elements['notification-popover'].hidden &&
    event.target.closest('.notification-center') === null
  )
    setNotificationOpen(false);
});
document.addEventListener('focusin', (event) => {
  // 聚焦的控制項不落在黏住的結果訊息或精簡批次列底下（E2b 第五輪 B2，WebKit 的
  // focus()）。桌機的訊息一直黏在頂端，Shift+Tab 往上時同樣會被蓋住（workbench-7）；
  // 桌機只在鍵盤聚焦時讓開，滑鼠點下去不捲走按鈕。
  if (mobileViewport.matches || event.target.matches(':focus-visible'))
    clearCoverForFocus(event.target, elements.status);
  // 只在鍵盤聚焦與文字欄：滑鼠點膠囊時捲動，放開時就點不到了。
  if (event.target.matches(':focus-visible'))
    clearDockForFocus(
      event.target,
      event.target
        .closest('[data-workspace-panel]')
        ?.querySelector('.booking-dock, .st-dock, .batch-bar:not([hidden])')
    );
  if (
    !elements['notification-popover'].hidden &&
    !elements['notification-popover'].contains(event.target) &&
    event.target !== elements['nav-bell']
  )
    setNotificationOpen(false);
});

elements['login-form'].addEventListener('submit', async (event) => {
  event.preventDefault();
  openingFrom = elements['login-view']
    .querySelector('.login-mark')
    .getBoundingClientRect();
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
      // 直接改 location.hash 會讓瀏覽器捲到那一區，手機上頁首被捲掉一截。
      openPanel('overview');
      // 帳號名稱側欄一直都在：這句只給報讀，不占畫面（workbench.css 的 quiet）。
      message(`已登入為 ${state.session.account.label}。`, 'quiet');
      elements['main-content'].focus({ preventScroll: true });
    },
    failureMessage: (error) => {
      openingFrom = undefined;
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
  forgetDrafts();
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
  // 焦點原本就在表單裡（例如在送出鈕或月曆上按 Alt+N）：照舊移過去。月曆重畫會把焦點
  // 交給新的同一顆按鈕，所以看的是「在不在表單裡」，不是「是不是同一個元素」。
  const wasInside = elements['booking-workflow'].contains(
    document.activeElement
  );
  openPanel('booking-section');
  // 只捲一次（workbench-15）。Alt+N 是鍵盤操作，瞬間到位，交給 focus() 確保欄位在
  // 畫面內；點擊時可平滑捲動，focus 就不能再捲，否則會打斷它。
  window.setTimeout(() => {
    // 叫這一次打開之後才點進表單的人（第一次打開時表單要等那一頁的程式載好才出現）：
    // 焦點不搶回標題、也不再捲動，否則正在打的字會打到標題上（12/18 CI：WebKit 偶發姓名
    // 沒打進去）。
    const active = document.activeElement;
    if (
      !wasInside &&
      active !== elements['booking-heading'] &&
      elements['booking-workflow'].contains(active)
    )
      return;
    scrollToElement(
      elements['booking-section'],
      'start',
      elements.status,
      focusFirstField ? 'instant' : undefined
    );
    // 選項膠囊跟著那一頁的程式一起載入；還沒載好時先停在標題。
    const first = focusFirstField
      ? elements['booking-kind'].querySelector(':checked')
      : null;
    if (first === null) elements['booking-heading'].tabIndex = -1;
    (first ?? elements['booking-heading']).focus({
      preventScroll: first === null
    });
  }, 0);
}

/** `valid`：接的時候還能不能開，沒有就是一直能。 */
function carry(open, detail, valid = () => true) {
  carried = {
    open,
    detail,
    valid,
    signIn: calendarPilotAuthenticationGeneration()
  };
  return carried;
}
function sameSignIn({ signIn }) {
  return signIn === calendarPilotAuthenticationGeneration();
}
async function openCarried() {
  const mine = carried;
  if (booking === undefined) openBookingWorkflow();
  const page = await loadBooking();
  if (page === undefined || carried !== mine) return;
  carried = undefined;
  // 載入期間登出了：不把客人帶給下一個人。
  if (
    sameSignIn(mine) &&
    state?.workspace?.authenticated === true &&
    mine.valid()
  )
    await page[mine.open](bookingContext, mine.detail);
}

function openOrdinaryBookingWorkflow(options) {
  carry('openBooking', options);
  return openCarried();
}

/**
 * 日曆審核帶過來的那一筆。審核頁開著的時候工作臺還在後面讀資料，按得比它快就等它讀完再打開，
 * 不管要多久；登出、換人、又按了另一筆，或按了上一頁換去別頁就不接。
 */
async function openFromReview(open, detail, valid) {
  const mine = carry(open, detail, valid);
  // 讀好以前還沒有人在看換頁（initWorkspaceTabs）。
  const left = () => {
    if (carried === mine) carried = undefined;
  };
  window.addEventListener('hashchange', left, { once: true });
  while (state?.workspace?.authenticated !== true) {
    await whenFree(new Promise((resolve) => setTimeout(resolve, 50)));
    if (carried !== mine) return;
    if (!sameSignIn(mine)) break;
  }
  window.removeEventListener('hashchange', left);
  if (sameSignIn(mine) && valid()) await openCarried();
  else carried = undefined;
}

function setBookingSuggestion(detail) {
  return openFromReview(
    'openSuggestion',
    detail,
    () =>
      hasPermission(state, PERMISSIONS.CREATE_BOOKING) &&
      // 看不懂的事件沒有客人；時段不能約時也沒有時間，都由人填。
      OPAQUE_ID.test(String(detail?.patientId ?? 0)) &&
      OPAQUE_ID.test(String(detail?.candidateId ?? '')) &&
      typeof (detail?.patientName ?? '') === 'string' &&
      !Number.isNaN(Date.parse(String(detail?.startsAt ?? 0)))
  );
}

// 日曆審核按「新增這筆預約」：候選編號、事件的時間與伺服器讀出來的標題資料。
// 只經過這個事件（記憶體）；不放進網址、瀏覽器儲存或 console。
const OPAQUE_ID = /^[A-Za-z0-9_-]{1,128}$/;
function setBookingTakeover(detail) {
  const prefill = detail?.prefill;
  return openFromReview(
    'openTakeover',
    detail,
    () =>
      isInternalTestBookingEnabled() &&
      hasPermission(state, PERMISSIONS.CREATE_BOOKING) &&
      OPAQUE_ID.test(String(detail?.candidateId ?? '')) &&
      !Number.isNaN(Date.parse(String(detail?.startsAt ?? ''))) &&
      (prefill === undefined ||
        (['initial', 'follow_up'].includes(prefill.bookingKind) &&
          typeof prefill.name === 'string' &&
          /^\d{8,20}$/.test(String(prefill.phoneDigits)) &&
          isPatientBirthMonthDay(String(prefill.birthMonthDay))))
  );
}

for (const shortcut of document.querySelectorAll('[data-booking-shortcut]')) {
  shortcut.addEventListener('click', () => openOrdinaryBookingWorkflow());
}

/**
 * 收起開著的卡片，有沒存的內容會先問。問的時候可能按了瀏覽器的上一頁、又按了別的：
 * 收起了，而且還在剛才那一頁、還是最後那一次按的，才回 true 接著做。
 */
async function closedHere(press = cardPress) {
  const from = activePanel;
  return (
    (cardModule === undefined || (await cardModule.closeAppointmentCard())) &&
    activePanel === from &&
    press === cardPress
  );
}
async function shiftWeek(days) {
  // 展開的卡片有沒存的內容時先問；不收起就不換週。
  if (!(await closedHere())) return;
  setWeekAuto(false);
  setWeekStart(addDays(weekStart, days));
  renderWeek();
}
elements['week-prev'].addEventListener('click', () => shiftWeek(-7));
elements['week-next'].addEventListener('click', () => shiftWeek(7));
elements['week-today'].addEventListener('click', async () => {
  if (!(await closedHere())) return;
  setWeekAuto(true);
  setWeekStart(currentWeekStart(state, taipeiTodayDate()));
  renderWeek();
  elements['week-prev'].focus();
});

/** 換到「找預約」，捲到那一筆、打開它，焦點跟過去。 */
function showAppointment(id) {
  // 清單樣式還沒載好時清單不會畫；載好後再跳一次。
  if (!dailyStylesReady(() => showAppointment(id))) return;
  openPanel('appointments-section');
  const card = revealAppointmentCard(id, { resetFiltersIfMissing: true });
  if (card === null) {
    // 一週前的沒讀到或沒列完，就不能說它可能處理完了。
    message(
      `這一筆打不開：${backlogGap(state, true) || `${state.online === true ? '可能是一週前已經處理完的，或' : ''}可能已經刪除了`}。`,
      'error'
    );
    return;
  }
  scrollToElement(card, 'center', elements.status);
  focusRow(id);
  flashRows([id]);
  void openCardFor(id);
}

/**
 * 焦點跟著到那一列，下一個 Tab 就在這一列上（workbench-6）；那一列不在就到標題。
 * 工作區剛切換，要等下一個畫面才排得出來，現在聚焦會落空。
 */
function focusRow(id, headingId) {
  requestAnimationFrame(() => {
    const control =
      id &&
      rowControl(
        elements.appointments.querySelector(
          `[data-appointment-card="${CSS.escape(id)}"]`
        )
      );
    if (control) {
      control.focus({ preventScroll: true });
      return;
    }
    const heading = elements[headingId];
    heading?.setAttribute('tabindex', '-1');
    heading?.focus({ preventScroll: true });
  });
}

/** 第幾次按名字要打開卡片：第一次要等下載，等的時候又按了一次，只有最後那一次算數。 */
let cardPress = 0;
// 按週格上的名字：在原地展開那一筆（再按一次收起）；週格上沒有的才去找預約頁。
elements['week-view'].addEventListener('click', async (event) => {
  if (event.target.closest('[data-week-retry]') !== null) {
    setWeekSlotFailed(undefined);
    renderWeek();
    return;
  }
  const button = event.target.closest('[data-week-event]');
  if (button === null) return;
  const id = button.dataset.weekEvent;
  const press = ++cardPress;
  const module = await loadCard();
  // 等下載的時候換到別頁或別週、又按了別的：不打開，也不留一個空的框。
  if (
    module === undefined ||
    press !== cardPress ||
    activePanel !== 'week-section' ||
    elements['week-view'].querySelector(
      `[data-week-event="${CSS.escape(id)}"]`
    ) === null
  )
    return;
  // 同一筆可能開在別頁（例如剛按過「看這一筆」）：在這一頁開著才是要收起。
  if (weekOpenId === id && module.openCardId() === id) {
    await module.closeAppointmentCard();
    return;
  }
  if (!(await closedHere(press))) return;
  setWeekOpenId(id);
  renderWeek();
  // 展開的過程中週格若被別處重畫，卡片會接到已經換掉的那一列：再接一次。
  let opened = await openCardFor(id, press);
  if (press !== cardPress) return;
  if (opened && module.openCardId() !== id)
    opened = await openCardFor(id, press);
  if (opened) {
    // 載得慢時，人可能已經按到別處：焦點還在剛按的那一格才移過去。
    const now = document.activeElement;
    if (
      now === document.body ||
      now?.matches(`[data-week-event="${CSS.escape(id)}"]`)
    )
      elements['week-view']
        .querySelector('.wk-close')
        ?.focus({ preventScroll: true });
  } else {
    setWeekOpenId(undefined);
    renderWeek();
  }
});

// ---- 預約卡片（今天與找預約共用，appointment-card.js） ----
async function loadCard() {
  try {
    setCardModule(
      cardModule ?? (await whenFree(import('./modules/appointment-card.js')))
    );
    ownBookings.splice(0).forEach(cardModule.noteOwnBooking);
    return cardModule;
  } catch {
    moduleFailed('預約卡片');
    return undefined;
  }
}

// 卡片裡取消、加上注意、改回還沒到診的送出：路徑與內文各自一條，結果訊息寫明是哪一位。
const CARD_ACTIONS = {
  cancel: {
    path: 'cancel',
    pending: '取消中…',
    working: '正在取消預約，請稍候。',
    done: (who) => `${who} 的預約已取消並釋放時段。`,
    failed: '未取消',
    body: ({ changeRequestedBy }) => ({ changeRequestedBy })
  },
  flag: {
    path: 'patient-flag',
    pending: '處理中…',
    working: '正在加上注意標記，請稍候。',
    done: (who) => `已在${who} 加上注意標記，櫃台會看到提醒。`,
    failed: '未加上注意標記',
    body: ({ reason }) => ({ flagged: true, reason })
  },
  revert: {
    path: 'arrival-correction',
    pending: '處理中…',
    working: '正在改回還沒到診，請稍候。',
    // 到診會把「要打電話」那一件結掉；舊版伺服器不回這一欄，也不會放回，照舊提醒。
    done: (who) =>
      `${who} 已改回還沒到診。` +
      (contactReopened === true
        ? '要打電話通知客人的那一件已回到「要聯絡的客人」。'
        : contactReopened === false
          ? ''
          : '如果還沒通知客人新時間，請記得打電話。'),
    failed: '沒有改回還沒到診',
    body: ({ reasonCode }) => {
      contactReopened = undefined;
      return { reasonCode };
    }
  }
};
// 改回還沒到診的回應：那一件有沒有回到「要聯絡的客人」。
let contactReopened;
function runCardAction(kind, id, payload, control) {
  const plan = CARD_ACTIONS[kind] ?? cardModule.CARD_PLANS[kind];
  const who = appointmentTarget(state, id);
  return runUiAction({
    control,
    about: who,
    pendingLabel: plan.pending,
    pendingMessage: plan.working,
    action: async () => {
      try {
        return await post(
          `/bookings/${id}/${plan.path}`,
          plan.body(payload),
          () => cardModule.markSent(control)
        );
      } catch (error) {
        // 收起原因那一格，最新的資料才會換上來。
        const panel = control.closest('.appt-panel');
        if (plan.conflict && error.code === 'CONFLICT' && panel !== null)
          cardModule.closePanel(panel);
        throw error;
      }
    },
    onSuccess: () => {
      message(plan.done(who), 'success');
      flashRows([id]);
    },
    // 伺服器說得出原因就照它寫；沒有原因的才用這裡的說明。
    failureMessage: (error) =>
      `${plan.failed}：${(error.code === 'CONFLICT' && !error.reason && plan.conflict) || error.message}`
  });
}
const keptMessage = (id) =>
  `${appointmentTarget(state, id)} 還有沒存的內容，先幫你留著；再打開這一筆就會接回來。`;
const cardDeps = {
  getState: () => state,
  confirm: (text, options) => confirmDialog(text, options),
  own: () => ownWrite,
  cover: elements.status,
  mountReschedule: (form, id) =>
    picker(
      'reschedulePicker',
      form.querySelector('[data-slot-host]'),
      form,
      id
    ),
  // 換頁、換篩選讓那一列不見：換頁清掉舊訊息之後、捲動之前就說，捲完才說會蓋住標題。
  parked: (id) => {
    keptCards.add(id);
    message(keptMessage(id), 'info');
  },
  // 問「收起來嗎？」時換了頁，先收著了，才選「不存」：那一句收掉，離開時也不再問。
  dropped: (id) => {
    keptCards.delete(id);
    if (elements.status.textContent === keptMessage(id)) clearStatus();
  },
  run: runCardAction
};
// 先收著的卡片（還沒存）：打開那一筆就接回去了。
const keptCards = new Set();

/** 現在畫面上那一筆的列；被篩掉、在別頁就是 undefined。 */
function cardRow(id) {
  // 在本週頁按的，找本週頁上的那一列（同一筆在別的清單也可能有一列）。
  const lists =
    activePanel === 'week-section'
      ? [elements['week-view'], ...rowLists]
      : rowLists;
  return lists
    .map((list) =>
      list.querySelector(`[data-appointment-card="${CSS.escape(id)}"]`)
    )
    .find((item) => item != null);
}

/** 把那一筆預約的列展開成卡片；那一列不在畫面上（被篩掉、在別頁）就回 false。 */
async function openCardFor(id, press = ++cardPress) {
  // 每次等完才找那一列：等的時候清單可能重畫，先找到的那一列就不在畫面上了。
  const from = activePanel;
  const module = await loadCard();
  // 下載時換到別頁、又按了別的：不打開。
  if (module === undefined || press !== cardPress || activePanel !== from)
    return false;
  const shown = cardRow(id);
  if (shown === undefined) return false;
  // 開著別張、有沒存的內容會先問。
  if (!shown.classList.contains('is-open') && !(await closedHere(press)))
    return false;
  const row = cardRow(id);
  const appointment = state.appointments.find((item) => item.id === id);
  if (row === undefined || appointment === undefined) return false;
  row.closest('details')?.setAttribute('open', '');
  if (row.closest('[data-ended]') !== null) endedOpen = true;
  const opened = await module.openAppointmentCard(row, appointment, cardDeps);
  if (opened) {
    keptCards.delete(id);
    applyVisitTiming();
  }
  return opened;
}

// 按名字、時間、「打開」：展開；再按一次或 Esc：收起（有沒存的內容會先問）。
onRows('click', async (event) => {
  const trigger = event.target.closest('[data-appointment-open]');
  if (trigger === null) return;
  const id = trigger.dataset.appointmentOpen;
  const from = activePanel;
  const press = ++cardPress;
  const module = await loadCard();
  // 下載時換到別頁、又按了別的：不打開。
  if (module === undefined || press !== cardPress || activePanel !== from)
    return;
  if (trigger.closest('.is-open') !== null) await module.closeAppointmentCard();
  else await openCardFor(id, press);
});
onRows('click', async (event) => {
  const button = event.target.closest('[data-card-reschedule]');
  if (button !== null) await cardModule?.showCardPanel('reschedule', button);
});

// ---- 今天頁：前一天、後一天、選日期 ----
async function showDay(day) {
  const next = day === taipeiTodayDate() ? undefined : day;
  if (next === viewDay || !(await closedHere())) return;
  viewDay = next;
  endedOpen = undefined;
  renderSummary();
}
// 「已結束 N 位」員工自己按過就照他的；換一天重新開始。
elements['today-list'].addEventListener('click', (event) => {
  const target = /** @type {Element} */ (event.target);
  const fold = target.closest('summary')?.parentElement;
  if (fold?.matches('[data-ended]')) endedOpen = !fold.hasAttribute('open');
});
function shiftDay(delta) {
  const date = new Date(`${shownDay()}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + delta);
  return showDay(date.toISOString().slice(0, 10));
}
elements['today-prev'].addEventListener('click', () => shiftDay(-1));
elements['today-next'].addEventListener('click', () => shiftDay(1));
elements['today-back'].addEventListener('click', () => {
  void showDay(taipeiTodayDate());
  elements['today-pick'].focus();
});
elements['today-pick'].addEventListener('click', () => {
  const input = elements['today-date'];
  input.value = shownDay();
  try {
    input.showPicker();
  } catch {
    // 不支援跳出日曆的瀏覽器：直接顯示日期欄讓人輸入。
    input.classList.remove('visually-hidden');
    input.focus();
  }
});
elements['today-date'].addEventListener('change', () => {
  const value = elements['today-date'].value;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) void showDay(value);
});

elements['appointment-status-filter'].addEventListener('change', () => {
  filters.status = elements['appointment-status-filter'].value;
  resetAppointmentPage();
  renderFilters();
  renderAppointmentList();
});
elements['appointment-kind-filter'].addEventListener('change', () => {
  filters.kind = elements['appointment-kind-filter'].value;
  resetAppointmentPage();
  renderFilters();
  renderAppointmentList();
});
elements['appointment-search'].addEventListener('input', () => {
  filters.query = elements['appointment-search'].value;
  resetAppointmentPage();
  elements['appointment-filter-reset'].hidden = false;
  renderAppointmentList();
  renderFilters();
});
elements['appointment-filter-reset'].addEventListener('click', () => {
  filters = { ...DEFAULT_FILTERS };
  renderFilters();
  resetAppointmentPage();
  renderAppointmentList();
  elements['appointment-search'].focus();
});
for (const [id, step] of [
  ['appointment-page-prev', -1],
  ['appointment-page-next', 1]
])
  elements[id].addEventListener('click', () => {
    appointmentPageNumber += step;
    renderAppointmentList();
    // 到頭了，按鈕停用後焦點會掉：放到旁邊的頁數上。
    const status = elements['appointment-page-status'];
    status.tabIndex = -1;
    if (elements[id].disabled) status.focus({ preventScroll: true });
  });

// 排序：下拉選欄位、按鈕切換方向。排序只影響呈現，不動任何資料；換欄位時從「由前到後」開始。
elements['appointment-sort'].addEventListener('change', () => {
  appointmentSort = {
    column: elements['appointment-sort'].value,
    direction: 'ascending'
  };
  resetAppointmentPage();
  renderFilters();
  renderAppointmentList();
});
elements['appointment-sort-direction'].addEventListener('click', () => {
  appointmentSort = {
    ...appointmentSort,
    direction:
      appointmentSort.direction === 'ascending' ? 'descending' : 'ascending'
  };
  resetAppointmentPage();
  renderFilters();
  renderAppointmentList();
});

// 逐列勾選。只更新選取狀態與工具列，不重畫整張表——重畫會把焦點從剛勾的
// 方塊上打掉，連續勾選就變得沒辦法用鍵盤完成。
onRows('change', (event) => {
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
  cancel: { verb: '取消', done: '已取消並釋放時段' },
  no_show: { verb: '標記爽約', done: '已標記爽約並釋放時段' }
};
async function runBatch(event) {
  const button = event.target.closest('[data-batch-action]');
  if (button === null) return;
  const action = button.dataset.batchAction;
  const ids = [...selectedAppointments];
  if (ids.length === 0) return;
  const { verb, done } = BATCH_LABELS[action];
  // 取消要寫明是誰要取消的：第一次按先把兩個選項亮出來，選了再按才往下。
  const whoBox = elements['appointment-batch-who'];
  const requestedBy =
    action === 'cancel'
      ? whoBox.querySelector('input:checked')?.value
      : undefined;
  if (action === 'cancel' && requestedBy === undefined) {
    whoBox.hidden = false;
    elements['appointment-batch-error'].textContent =
      '請先選是客人要取消，還是診所要取消。';
    whoBox.querySelector('input').focus();
    return;
  }
  elements['appointment-batch-error'].textContent = '';
  const notDue =
    action === 'no_show' ? await visitNotDueReason('no_show', ids) : undefined;
  if (notDue !== undefined) return message(`未處理：${notDue}`, 'error');
  // 寫出是哪幾位、哪些時段：確認框的遮罩蓋住清單，無法對照（N7）。
  const confirmed = await confirmDialog(
    `${verb}以下 ${ids.length} 筆預約：${ids.map((id) => appointmentTarget(state, id)).join('、')}。時段會一併釋放，每一筆都會留下操作紀錄。`,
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
  // 他是用這一次的登入按下確認的；中途過期又接回來，剩下的不自己送。
  const signIn = calendarPilotAuthenticationGeneration();
  selectedAppointments.clear();
  await runUiAction({
    control: button,
    pendingLabel: '處理中…',
    pendingMessage: `正在${verb} ${ids.length} 筆預約，請稍候。`,
    action: async () => {
      for (const id of ids) {
        try {
          if (signIn !== calendarPilotAuthenticationGeneration())
            throw new Error(EXPIRED_WRITE);
          await post(
            `/bookings/${id}/${paths[action]}`,
            action === 'cancel' ? { changeRequestedBy: requestedBy } : {}
          );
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
        flashRows(ids);
        return;
      }
      // 剛剛選的「誰要取消」留著，按「重試」不用再選一次。
      const who = whoBox.querySelector(`input[value="${requestedBy}"]`);
      if (who !== null) {
        who.checked = true;
        whoBox.hidden = false;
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
// 批次列固定在畫面底部（手機在底部導覽列上方），不再另有一條黏在頂端的精簡版。
elements['appointment-batch-bar'].addEventListener('click', runBatch);

// 捲到回診表單並把焦點帶進去：只捲不移焦點，鍵盤使用者還停在已捲出畫面的列上（N5）。
async function revealFollowUpForm(id) {
  // 表單在回診頁的程式裡畫：先等它載好，並把這一位展開。
  await loadFollowUp();
  editingFollowUps.add(id);
  render();
  const form = await whenFree(followupPage?.settledForm(id));
  // 捲到這一列的最上面：剛出現的結果訊息下面就是客人的名字，看得出在替誰登錄。
  scrollToElement(
    form?.closest('[data-followup-row]'),
    'start',
    elements.status
  );
  // 等版面停下來的時候，人可能已經在表單裡操作：不把焦點搶走。
  if (!form?.contains(document.activeElement))
    form
      ?.querySelector('select, input, button')
      ?.focus({ preventScroll: true });
}

// 回診頁「還沒約」那份清單的按鈕沿用今天與找預約同一組處理。
const onFollowUpClick = (handler) => {
  onRows('click', handler);
  elements['follow-up-pending-list'].addEventListener('click', handler);
};
onFollowUpClick(async (event) => {
  const edit = event.target.closest('[data-follow-up-edit]');
  if (edit === null) return;
  const id = edit.dataset.followUpEdit;
  openPanel('follow-up-section');
  message('已重新開啟回診指示，依醫師指示調整後儲存即可。', 'info');
  await revealFollowUpForm(id);
});

/**
 * 「約回診」＝現在就替這位客人約下一次：打開建立預約頁，客人與看什麼先帶好。
 * 送出仍走既有的 `/bookings`，domain 會把新預約與來源回診連起來。回診可以發生很多次。
 */
onFollowUpClick(async (event) => {
  const book = event.target.closest('[data-follow-up-book]');
  if (book === null) return;
  carry('openFollowUp', book.dataset.followUpBook);
  await openCarried();
});

/**
 * 「不用回診」＝這位患者不用回來了（卡片按鈕、確認框與訊息都用這四個字）。
 *
 * 走的是既有的回診指示路徑、把狀態記成 `not_required`，因此**日曆上的回診提醒
 * 會一併移除**（domain 的 replaceFollowUpProjection）。到診紀錄本身留著。
 *
 * 這裡刻意不是「刪除紀錄」——刪除會把整筆已完成的看診事實清掉、只留稽核，用它
 * 來表達「不用回診」是錯的。
 */
onFollowUpClick(async (event) => {
  const button = event.target.closest('[data-follow-up-cancel]');
  if (button === null) return;
  const id = button.dataset.followUpCancel;
  const online = isInternalTestBookingEnabled();
  const panels = online
    ? await whenFree(import('./modules/online-panels.js'))
    : undefined;
  // 標題已經問「改為不用回診？」，內文不再問一次（與線上版一致）；用「也會」不用
  // 「會一併」，窄畫面才不會拆成「會一／併移除」（畫面驗收 12/18）。
  const confirmed = await confirmDialog(
    panels?.notRequiredPrompt(state, id, datedLabel) ??
      '日曆上的回診提醒也會移除，已完成的到診紀錄仍會保留。',
    {
      // 標題說清楚要確認什麼（盲測 12/18）。工作臺上改不回要回診、日曆提醒也不會回來，
      // 所以確定鈕維持紅色。
      danger: true,
      title: '改為不用回診？',
      confirmLabel: '改為不用回診',
      cancelLabel: '返回'
    }
  );
  if (!confirmed) return;
  const decision = state.followUps.find((item) => item.appointmentId === id);
  const who = appointmentTarget(state, id);
  await runUiAction({
    control: button,
    about: who,
    pendingLabel: '更新中…',
    pendingMessage: '正在改為不用回診，請稍候。',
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
        named(
          who,
          online ? '已改為不用回診。' : '已改為不用回診，日曆提醒已移除。'
        ),
        'success'
      ),
    failureMessage: (error) => `沒有改成：${error.message}`
  });
});

onRows('click', async (event) => {
  const button = event.target.closest('[data-appointment-action]');
  if (button === null) return;
  const action = button.dataset.appointmentAction;
  const id = button.dataset.appointmentId;

  if (action === 'follow_up_confirm') {
    openPanel('follow-up-section');
    // 先寫訊息再捲：訊息會把內容往下推，捲完才出現就會蓋住客人的名字。
    message('請在「回診」頁依醫師指示登錄回診指示。', 'info');
    await revealFollowUpForm(id);
    return;
  }
  // 隨時可以改回來，不跳確認框。
  if (action === 'nhi_card_set' || action === 'nhi_card_clear') {
    await runCardAction(action, id, {}, button);
    return;
  }
  // 改期、取消、加上注意、改回還沒到診、「待櫃台確認」：都在展開的卡片裡開一個面板，寫明原因再送出。
  if (action === 'reschedule') {
    // 選「繼續填」時開著的仍是別人的卡片，改期面板不能開在那裡。
    if (await openCardFor(id))
      await cardModule?.showCardPanel('reschedule', button);
    return;
  }
  if (
    action === 'cancel' ||
    action === 'flag_set' ||
    action === 'revert_arrival' ||
    action.startsWith('identity_')
  ) {
    await cardModule?.showCardPanel(
      { flag_set: 'flag', revert_arrival: 'revert' }[action] ?? action,
      button
    );
    return;
  }

  // W7：列印初診基本資料。不改任何狀態、不寫稽核——它只是把已有的資料排版。
  // 患者資料用完就清掉，不讓列印容器留在 DOM 裡。
  if (action === 'print_intake') {
    const sheet = elements['intake-print'];
    // 雙面版面的模組與樣式只在列印時才載入，不佔初始載入預算。
    let intake;
    try {
      intake = await whenFree(import('./modules/intake-sheet.js'));
      await whenFree(intake.loadIntakeStylesheet());
    } catch {
      // 樣式沒抓到可以再按一次；程式沒抓到只能重新載入。
      if (intake === undefined) moduleFailed('列印版面');
      else message('列印版面目前無法載入，請稍後再試。', 'error');
      return;
    }
    if (held) return;
    sheet.innerHTML = assertRenderable(intake.renderIntakeSheet(state, id));
    sheet.hidden = false;
    sheet.removeAttribute('aria-hidden');
    // 線稿與 logo 要先解碼完，列印預覽才不會缺圖。
    await whenFree(
      Promise.all(
        [...sheet.querySelectorAll('img')].map((image) =>
          image.decode().catch(() => undefined)
        )
      )
    );
    if (held) return;
    window.print();
    sheet.hidden = true;
    sheet.setAttribute('aria-hidden', 'true');
    sheet.innerHTML = '';
    // 瀏覽器不會說有沒有真的印出來，不寫「已送出」。
    message(
      '沒印出來請再按一次「列印到診單」。未填的欄位到診時手寫補齊。',
      'info'
    );
    return;
  }

  if (action === 'correct_no_show') {
    let correctNoShow;
    try {
      ({ correctNoShow } = await whenFree(
        import('./modules/no-show-correction.js')
      ));
    } catch {
      moduleFailed('更正功能');
      return;
    }
    await correctNoShow({
      id,
      button,
      who: appointmentTarget(state, id),
      post,
      runUiAction,
      message
    });
    return;
  }

  // 刪除是唯一需要理由的處置：紀錄消失後，稽核事件是它存在過的唯一證據。
  if (action === 'delete') {
    // 管理者天生就能刪，不必輸入授權碼；櫃台是被委派的，同一步要出示授權碼。
    const needsAuthorization = (state.session?.delegatable ?? []).includes(
      PERMISSIONS.DELETE_APPOINTMENT
    );
    // 這筆記著「要回診」時，回診資格跟著結束（FOLLOW-UP-ENDS-WITH-VISIT-2026-12-23）。
    const round = state.followUps.find(
      (entry) =>
        entry.appointmentId === id &&
        entry.status === 'required' &&
        (!state.online || entry.current)
    );
    // 線上刪除要確認是本人。確認框打開時就先查好、準備好，按下確認才來得及開 Google 視窗。
    /** @type {(remove: any, say: any) => Promise<any>} */
    let proveIdentity = (remove) => remove();
    if (isInternalTestBookingEnabled()) {
      const loading = whenFree(import('./modules/deletion-identity.js')).then(
        ({ prepareDeletion }) =>
          (proveIdentity = prepareDeletion(() =>
            client.request('/staff-step-up')
          )),
        () => {
          throw new Error('重新登入的畫面沒有載入，請重新載入頁面再試一次。');
        }
      );
      loading.catch(() => {});
      proveIdentity = async (remove, say) => (await loading)(remove, say);
    }
    const who = appointmentTarget(state, id);
    const answer = await confirmWithReason(
      `刪了就不能復原。要刪除的是 ${who} 的預約紀錄：時段會釋放、日曆事件會移除，紀錄不會再出現在清單上（操作紀錄仍會留下這次刪除）。${round ? `\n這筆記著「要回診」，刪除後回診資格會一起取消${round.scheduledAppointmentId ? '，已約好的回診會保留' : ''}。還要回診的話，請在留下的那筆重新登錄。` : ''}`,
      {
        reasons: DELETE_APPOINTMENT_REASONS,
        label: '刪除理由',
        placeholder: '請選擇刪除理由',
        title: '刪除預約紀錄？',
        confirmLabel: '刪除紀錄',
        cancelLabel: '返回',
        ...(needsAuthorization ? { secret: { label: '主管給的授權碼' } } : {})
      }
    );
    if (answer === undefined) return;
    const pendingMessage = '正在刪除預約紀錄，請稍候。';
    await runUiAction({
      control: button,
      about: who,
      pendingLabel: '刪除中…',
      pendingMessage,
      action: () => {
        const remove = (reauthToken) =>
          post(
            `/bookings/${id}/delete`,
            {
              reasonCode: answer.reasonCode,
              authorizationSecret: answer.secret
            },
            undefined,
            reauthToken
          );
        // 新模式（STAFF-STEP-UP-2026-12-17）伺服器會回「要先輸入驗證碼」：問一次再送。
        // 舊模式不會收到這個代碼；驗證碼模組用到才載入。
        return proveIdentity(remove, (text = pendingMessage) =>
          message(text, 'info')
        ).catch(async (error) => {
          if (!String(error?.code).startsWith('STEP_UP_')) throw error;
          const { sharedStaffStepUp, stepUpErrorMessage } = await whenFree(
            import('./modules/staff-step-up.js')
          );
          try {
            return await sharedStaffStepUp().recover(error, remove);
          } catch (failure) {
            // 伺服器的驗證碼訊息是英文固定句；換成白話中文。
            const text = stepUpErrorMessage(failure);
            throw text === undefined
              ? failure
              : new Error(text, { cause: failure });
          }
        });
      },
      onSuccess: () =>
        message(
          `已刪除${who} 的預約紀錄，時段空出來了${round ? '，回診資格也一起取消了' : ''}。`,
          'success'
        ),
      failureMessage: (error) => `未刪除：${error.message}`
    });
    return;
  }

  if (action === 'arrive' || action === 'no_show') {
    const notDue = await visitNotDueReason(action, [id]);
    if (notDue !== undefined)
      return message(
        notDue === VISIT_NOT_DUE[action]
          ? named(appointmentTarget(state, id), notDue, '：')
          : notDue,
        'error'
      );
  }
  const completing =
    action === 'complete' || action === 'complete_without_card';
  // 確認句寫出是哪一位、哪個時段與後果；關閉鍵寫「返回」，不和「取消預約」混在一起
  // （workbench-5、booking-2、D9）。
  const who = appointmentTarget(state, id);
  const [title, question, confirmLabel] = {
    no_show: [
      '標記爽約？',
      `把 ${who} 的預約標記為爽約，時段會釋放。`,
      '標記爽約'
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
    danger: action === 'no_show',
    title,
    confirmLabel,
    cancelLabel: action === 'no_show' ? '不要標爽約' : '返回'
  });
  if (!confirmed) return;
  const paths = {
    no_show: 'no-show',
    arrive: 'arrive',
    complete: 'complete',
    complete_without_card: 'complete-without-card'
  };
  const from = activePanel;
  await runUiAction({
    control: button,
    about: who,
    pendingLabel: '處理中…',
    pendingMessage: '正在更新預約狀態，請稍候。',
    action: () => post(`/bookings/${id}/${paths[action]}`),
    onSuccess: async () => {
      const done = {
        no_show: '已標記爽約並釋放時段。',
        arrive: '已記錄到診。',
        complete: '看診已完成。',
        complete_without_card: '看診已完成，並註記本次未帶健保卡。'
      };
      // 等回應時已經去做別的事（換了頁、正在打字），就不把人拉去回診頁。
      const follow =
        completing &&
        activePanel === from &&
        !isEditableShortcutTarget(document.activeElement);
      if (follow) openPanel('follow-up-section');
      message(
        named(
          who,
          completing && !follow
            ? `${done[action]}回診還沒登錄，請到「回診」頁登錄。`
            : done[action]
        ),
        'success'
      );
      if (follow) await revealFollowUpForm(id);
      else flashRows([id]);
    }
  });
});

onRows('submit', async (event) => {
  const notesForm = event.target.closest('[data-notes-form]');
  if (notesForm !== null) {
    event.preventDefault();
    const appointmentId = notesForm.dataset.notesForm;
    const data = new FormData(notesForm);
    const note = {
      noteTags: data.getAll('noteTags'),
      noteText: data.get('noteText')
    };
    const seenNotes = cardModule.notesSeen(notesForm);
    const who = appointmentTarget(state, appointmentId);
    let said;
    const save = async (basis, again = false) => {
      try {
        const saved = await post(
          `/bookings/${appointmentId}/notes`,
          { ...note, seenNotes: basis },
          () => cardModule.markSent(notesForm, note)
        );
        unsureNotes.delete(appointmentId);
        return saved;
      } catch (error) {
        const unsure = unsureNotes.get(appointmentId) ?? [];
        if (error.retryable) unsureNotes.set(appointmentId, [...unsure, note]);
        if (error.reason !== 'APPOINTMENT_NOTES_CHANGED') throw error;
        // 打字時先讀好、還沒套用的那一份已經過時。
        sync?.discard();
        const fresh = await requestWhenFree('/state').then(
          (next) => next.appointments.find(({ id }) => id === appointmentId),
          () => undefined
        );
        // 上一次其實存進去了，只是沒收到回答：那是自己寫的，不用問。
        if (
          !again &&
          fresh !== undefined &&
          unsure.some((sent) => cardModule.sameNote(sent, fresh))
        )
          return save(
            {
              noteTags: fresh.noteTags ?? [],
              noteText: fresh.noteText ?? ''
            },
            true
          );
        // 別人先改了：卡片換上他的備註、留著打的字，讓員工選。
        said = cardModule.notesTaken(appointmentId, fresh);
        keepNoteFocus();
        throw error;
      }
    };
    // 「照我打的存」按完就收掉了：焦點給「儲存」，不要掉到「到診」上。
    const keepNoteFocus = () => {
      if (
        !event.submitter.isConnected &&
        document.activeElement === document.body
      )
        notesForm
          .querySelector('button[type="submit"]')
          ?.focus({ preventScroll: true });
    };
    await runUiAction({
      control: event.submitter,
      pendingLabel: '儲存中…',
      pendingMessage: '正在更新備註，請稍候。',
      action: () => {
        said = undefined;
        return save(seenNotes);
      },
      onSuccess: () => {
        message(named(who, '備註已更新。'), 'success');
        flashRows([appointmentId]);
        keepNoteFocus();
      },
      // `said` 是整句說明，沒有「未更新備註」這種開頭。
      failureMessage: (error) =>
        said === undefined
          ? named(who, `未更新備註：${error.message}`)
          : named(who, said, '：')
    });
    return;
  }

  const form = event.target.closest('[data-reschedule-form]');
  if (form === null) return;
  event.preventDefault();
  // 漏了哪一欄由卡片自己攔（appointment-card.js 的 rescheduleReady）。
  const data = new FormData(form);
  const slotId = data.get('slotId');
  const changeRequestedBy = data.get('changeRequestedBy');
  const id = form.dataset.rescheduleForm;
  // 沒約成會重讀時段，選的那一格可能就不在了：先記下是幾點。
  const wanted = state.slots.find((slot) => slot.id === slotId)?.startsAt;
  const done = await runUiAction({
    control: event.submitter,
    about: appointmentTarget(state, id),
    pendingLabel: '改期中…',
    pendingMessage: '正在改期，請稍候。',
    action: async () => {
      try {
        return await post(
          `/bookings/${id}/reschedule`,
          { slotId, changeRequestedBy },
          () => cardModule.markSent(form)
        );
      } catch (error) {
        if (error.code === 'CONFLICT' && form.isConnected)
          await (
            await whenFree(import('./modules/slot-pickers.js'))
          ).rescheduleTaken(pickerContext, form, id, slotId, error.code);
        throw error;
      }
    },
    // 寫出是誰、改到哪個時段：這一列會因時間排序移位，員工要能核對（N2）。
    onSuccess: () =>
      message(`預約已改期：${appointmentTarget(state, id)}。`, 'success'),
    // 前面寫的是原本的時段：被約走的是新選的那一個，要寫出來。
    failureMessage: (error) =>
      `未改期：${wanted && isSlotTaken(error) ? `${datedLabel(wanted)}${formatTime(wanted)} 剛被約走了，請改選別的時段。` : error.message}`
  });
  if (!done) return;
  await cardModule?.closeAppointmentCard({ force: true, only: id });
  flashRows([id]);
});

// 欄位下方的中文說明，不用瀏覽器的驗證氣泡——瀏覽器是英文時氣泡就是英文（#8、D10）。
// 說明放在欄位容器裡、label 後面（欄位正下方），用 aria-describedby 連到欄位：放在
// label 裡會被併進欄位的名稱（N-b）。圖示是 CSS 畫的，描述只讀說明文字。一組勾選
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
  // 驚嘆號圖示是 .field-error::before（CSS 畫，不進無障礙描述）。
  const error = Object.assign(document.createElement('span'), {
    className: 'field-error',
    id,
    innerHTML: assertRenderable(phraseHtml(text))
  });
  const group = field.matches('fieldset');
  if (group) field.querySelector('legend').after(error);
  else (label ?? field).after(error);
  // 勾選組沒有 aria-invalid 可用；單選組（radiogroup）有。
  if (!group || field.getAttribute('role') === 'radiogroup')
    field.setAttribute('aria-invalid', 'true');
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

elements['follow-up-list'].addEventListener('submit', async (event) => {
  const form = event.target.closest('[data-follow-up-form]');
  if (form === null) return;
  event.preventDefault();
  const appointmentId = form.dataset.followUpForm;
  const data = new FormData(form);
  const managerId = data.get('managerId');
  // 大概多久以後換成的目標日期；有問題時已在畫面上說明，不送出。
  const extras = followupPage.decisionExtras(followUpContext, form);
  if (extras === undefined) return;
  const who = appointmentTarget(state, appointmentId);
  await runUiAction({
    control: event.submitter,
    about: who,
    pendingLabel: '儲存中…',
    pendingMessage: '正在儲存回診指示，請稍候。',
    action: () =>
      post(
        `/follow-ups/${appointmentId}`,
        state.online
          ? { status: data.get('status'), ...extras }
          : {
              ...extras,
              status: data.get('status'),
              tags: data.getAll('tags'),
              noteText: data.get('noteText'),
              certificateCopies: Number(data.get('certificateCopies') ?? 0),
              medicalRecordNumber: data.get('medicalRecordNumber') ?? '',
              managerId
            },
        // 伺服器收下、重畫之前才收起表單；沒收下就一直留著，等的時候重畫也不會丟掉填好的。
        () => editingFollowUps.delete(appointmentId)
      ),
    onSuccess: () => {
      message(
        named(
          who,
          managerId ? '回診指示與個管指派已登錄。' : '回診指示已登錄。'
        ),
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
  const who = appointmentTarget(state, form.dataset.caseForm);
  await runUiAction({
    control: event.submitter,
    about: who,
    pendingLabel: '更新中…',
    pendingMessage: '正在更新個管指派，請稍候。',
    action: () =>
      post('/case-assignments', {
        appointmentId: form.dataset.caseForm,
        managerId: data.get('managerId')
      }),
    onSuccess: () => message(named(who, '個管指派已更新。'), 'success')
  });
});

// 去日曆審核、或從蓋在上面的日曆審核回來，都會重新載入，填到一半的內容就不見了：
// 有沒存的先問。
document.addEventListener('click', async (event) => {
  const href = event.target.closest?.('a[href^="/staff"]')?.href;
  if (
    href === undefined ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    event.altKey
  )
    return;
  const card =
    cardModule?.isCardDirty() === true ||
    state?.appointments.some(({ id }) => keptCards.has(id)) === true;
  const draft = booking?.isBookingTouched() === true;
  if (!card && !draft) return;
  event.preventDefault();
  const what = [card && '預約卡片', draft && '建立預約']
    .filter(Boolean)
    .join('和');
  const covered = document.querySelector('.cp-shell') !== null;
  if (
    await confirmDialog(`${what}有還沒存的內容，離開就會不見。`, {
      title: covered ? '離開這一頁？' : '離開去看日曆？',
      confirmLabel: '離開',
      cancelLabel: covered ? '返回' : '繼續填',
      danger: true
    })
  )
    location.assign(href);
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
} else if (!isOnline) {
  elements['environment-label'].textContent = '本機測試';
}

const workbench = {
  getState: () => state,
  setState: (next) => {
    setState(next);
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
  initWorkspaceTabs: (options) =>
    initWorkspaceTabs({ ...options, onPanel: drawPanel }),
  message,
  elements,
  activateBusinessView,
  onBootFailed: showBootFailure
};
if (onlineFailure === undefined) await bootStaffWorkbench(workbench);
else showBootFailure(onlineFailure);
