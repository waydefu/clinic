// 工作臺的分頁切換。
//
// 為什麼是 hash 路由而不是 tabs widget：這幾個區塊是**各自獨立的工作區**
// （預約、排班、帳號…），不是同一份資料的替代視圖，因此語意上是導覽
// 而非 tablist。保留 <a href="#id"> 的好處很實際：
//   - 深連結：把工作區網址貼給同事，開起來就在那一頁
//   - 上一頁／下一頁與重新整理都維持在同一區
//   - 沒有 JS 也還是可用的錨點連結（只是不會隱藏其他區）
// 因此這裡只做「一次只顯示一個區塊」，不攔截點擊、不自己管理歷史。
//
// 與權限的關係：管理者專屬區塊由 admin-bootstrap 標上 data-restricted，
// 本模組把「可見 = 是目前分頁 且 未被權限擋下」集中在一處判斷，避免兩套
// 邏輯搶同一個 hidden 屬性（櫃台帳號切過去會被導回今天）。

import {
  calendarPilotVerifiedActor,
  isSessionHeld,
  subscribeCalendarPilotClientAuthority
} from './calendar-pilot-authority.js';
import { resolveScopedWorkbenchPanel } from './workbench-scope-policy.js';
import { scrollBehavior, scrollToElement } from './scroll-motion.js';

const DEFAULT_PANEL = 'overview';
const MORE_PANEL = 'more-section';
// 手機底部導覽直接放得下的面板；其他面板都算在「更多」底下。
const PRIMARY_PANELS = new Set([
  DEFAULT_PANEL,
  'week-section',
  'follow-up-section'
]);
const ADMIN_PANEL_IDS = new Set([
  'schedule-section',
  'accounts-section',
  'communications-section',
  'audit-section',
  'business-section'
]);
// 48rem 與 workbench.css 同步，media query 不能用 CSS 變數。
const isMobile = () => window.matchMedia('(max-width: 48rem)').matches;
let deniedHandler;

const panels = () => [...document.querySelectorAll('[data-workspace-panel]')];
const isRestricted = (panel) => panel.dataset.restricted === 'true';

/**
 * 日曆審核和工作臺是同一份網頁，手機上也用這一條底部選單：標在「日曆」，其他項目回
 * 工作臺對應的頁。看現在蓋在上面的是不是審核頁：帶事件去工作臺建立預約時不是，
 * 建好回來又是，所以不能只看「有沒有交給過工作臺」。
 */
const onCalendar = () => {
  const { classList } = document.documentElement;
  return (
    new URLSearchParams(window.location.search).get('calendarPilot') === '1' &&
    (classList.contains('calendar-pilot-active') ||
      !classList.contains('synthetic-workbench-ready'))
  );
};
function linkTabs(calendar) {
  /** @type {NodeListOf<HTMLAnchorElement>} */
  const links = document.querySelectorAll('#workspace-navigation a');
  for (const link of links) {
    if (link.hash !== '') link.href = (calendar ? '/staff' : '') + link.hash;
    else if (calendar) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
    link.classList.toggle('is-active', calendar && link.hash === '');
  }
}
// 不等工作臺讀完資料：日曆審核先畫好，選單就要能按。
if (typeof document !== 'undefined' && onCalendar()) linkTabs(true);

/** 目前應顯示的分頁；被權限擋下時退回今天。 */
function resolvePanelId() {
  const raw = window.location.hash.replace('#', '');
  const { panelId: requested, scopeRedirected } = resolveScopedWorkbenchPanel(
    raw,
    panels().map((panel) => panel.id)
  );
  if (scopeRedirected || (requested === MORE_PANEL && !isMobile())) {
    window.history.replaceState(null, '', `#${DEFAULT_PANEL}`);
    return DEFAULT_PANEL;
  }
  if (raw !== '' && requested === DEFAULT_PANEL && ADMIN_PANEL_IDS.has(raw)) {
    window.history.replaceState(null, '', `#${DEFAULT_PANEL}`);
    deniedHandler?.();
  }
  const panel = document.getElementById(requested);
  if (panel !== null && isRestricted(panel)) {
    window.history.replaceState(null, '', `#${DEFAULT_PANEL}`);
    deniedHandler?.();
    return DEFAULT_PANEL;
  }
  return requested;
}

/**
 * draw(id)：面板顯示之後、移焦點與捲動之前，畫那一面板的內容（只畫看得到的）。
 *
 * @param {{ scroll?: boolean, behavior?: ScrollBehavior, draw?: (id: string) => void }} [options]
 */
export function applyWorkspacePanel({
  scroll = false,
  behavior = scrollBehavior(),
  draw
} = {}) {
  // 登入過期、外框收在記憶體裡：沒有面板可以換，網址等接回來時還原。
  if (isSessionHeld()) return undefined;
  const activeId = resolvePanelId();
  for (const panel of panels())
    /** @type {HTMLElement} */ (panel).hidden =
      panel.id !== activeId || isRestricted(panel);
  for (const element of document.querySelectorAll('[data-overview-only]'))
    element.hidden = activeId !== DEFAULT_PANEL;
  const calendar = onCalendar();
  linkTabs(calendar);
  for (const link of document.querySelectorAll('[data-workspace-nav]')) {
    const selected =
      !calendar &&
      (link.dataset.navMore === undefined
        ? link.getAttribute('href') === `#${activeId}`
        : isMobile() && !PRIMARY_PANELS.has(activeId));
    link.classList.toggle('is-active', selected);
    // 導覽列的「目前位置」用 aria-current，不能只靠顏色。
    if (selected) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  const activePanel = document.getElementById(activeId);
  // 同步列只有一份，跟著目前面板走：每一頁都緊接在標題後面。
  const syncLine = document.getElementById('sync-line');
  const title = activePanel?.querySelector('.section-heading h2');
  // 已經在位置上就不搬：搬動會讓按著的「重新整理資料」失去焦點。
  if (title != null && title.nextElementSibling !== syncLine)
    title.after(syncLine);
  draw?.(activeId);
  // 換頁後把焦點帶到該區標題，鍵盤與報讀使用者才不會停在導覽列上。
  const heading = document.getElementById(
    activePanel?.getAttribute('aria-labelledby') ?? ''
  );
  if (scroll && heading !== null) {
    heading.setAttribute('tabindex', '-1');
    heading.focus({ preventScroll: true });
    scrollToElement(
      activePanel,
      'start',
      document.getElementById('status'),
      behavior
    );
  }
  return activeId;
}

/**
 * 手機把「其他工作區」與帳號區搬進「更多」面板、桌機搬回側欄：節點只有一份，
 * 也就沒有兩份 id 或兩組按鈕要同步。
 */
export function placeMoreItems() {
  const items = ['workspace-more-nav', 'topbar-tools']
    .map((id) => document.getElementById(id))
    .filter((item) => item !== null);
  const focused = document.activeElement;
  (isMobile()
    ? document.getElementById(MORE_PANEL)
    : document.querySelector('.topbar')
  )?.append(...items);
  if (items.some((item) => item.contains(focused)))
    /** @type {HTMLElement} */ (focused).focus();
}

/** @param {{ onDenied?: () => void, onPanel?: (id: string) => void }} [options] */
export function initWorkspaceTabs({ onDenied, onPanel } = {}) {
  deniedHandler = onDenied;
  placeMoreItems();
  window.matchMedia('(max-width: 48rem)').addEventListener('change', () => {
    placeMoreItems();
    // 手機轉向也會跨過 48rem：還在同一頁就不重畫，填到一半的表單才不會被清掉。
    const shown = panels().find((panel) => !panel.hasAttribute('hidden'))?.id;
    applyWorkspacePanel({
      draw: (id) => {
        if (id !== shown) onPanel?.(id);
      }
    });
  });
  // 鍵盤叫出來（可視區變矮、焦點在輸入框）時收起底部導覽，不蓋住輸入框。
  const viewport = window.visualViewport;
  viewport?.addEventListener('resize', () =>
    document
      .querySelector('.app-shell')
      ?.toggleAttribute(
        'data-typing',
        viewport.height < window.innerHeight * 0.8 &&
          document.activeElement?.matches('input, textarea, select') === true
      )
  );
  window.addEventListener('hashchange', () =>
    applyWorkspacePanel({ scroll: true, draw: onPanel })
  );
  // 審核頁交給工作臺、或又蓋回來時網址不會變：看外框的 class，選單才跟得上。
  let calendar = onCalendar();
  new MutationObserver(() => {
    if (calendar === onCalendar()) return;
    calendar = !calendar;
    applyWorkspacePanel();
  }).observe(document.documentElement, { attributeFilter: ['class'] });
  applyWorkspacePanel({ draw: onPanel });
  if (window.location.hash !== '')
    window.requestAnimationFrame(() =>
      applyWorkspacePanel({ scroll: true, behavior: 'auto' })
    );
}

/** 登入成立、而且不是 `actor` 那一次時叫 `next`，只叫一次；現在就已經是了也算。 */
function onceSignedIn(actor, next) {
  const signedIn = () => {
    const now = calendarPilotVerifiedActor();
    if (now === undefined || now === actor) return;
    stop();
    next();
  };
  const stop = subscribeCalendarPilotClientAuthority(signedIn);
  signedIn();
}

/**
 * 工作臺開機。伺服器身分邊界啟用時（有 C1 CSRF，或頁面已切到 server 模式），先載入
 * 伺服器權威並綁定，再讀 /state，並在渲染前用權威過濾 /state；/me 比 /state 晚完成時，
 * 綁定會再把結果補進 state。快取的 storage 只是提示，不是身分權威。
 *
 * 第一次讀取可能比登入早送：在日曆審核頁當場登入不會重新載入，所以因為還沒登入被拒的，
 * 登入成立後在這裡再讀一次，一次登入只重讀一次。去工作臺的登入會重新載入，不公布登入，
 * 不會走到這裡。
 *
 * 工作臺的狀態仍由 admin-bootstrap 持有，這裡透過 workbench 的存取函式讀寫：
 * getState()／setState(next)／setClient(client)／setServerAuthority(authority)，
 * 以及 loadStaffServerAuthority、resolveApiClient、isApi、
 * enforceRoleDomBoundary、render、initWorkspaceTabs、message、elements、
 * activateBusinessView、onBootFailed。
 */
export async function bootStaffWorkbench(workbench) {
  const failed = (error) => {
    workbench.message(
      error instanceof Error ? error.message : '無法載入工作臺。',
      'error'
    );
    // 工作臺還沒打開時，上面那則訊息跟著外框一起藏著，看不到。
    workbench.onBootFailed?.(error);
  };
  try {
    // Local prototype transport opt-in is not a Firebase identity mode.
    let authorityBoundaryActive =
      Boolean(sessionStorage.getItem('calPilotCsrf')) ||
      document.documentElement.dataset.calendarSessionMode === 'server';
    let serverAuthority;
    let enablingAuthority;
    let booted = false;
    let accessDenied = false;
    const finishBoot = () => {
      if (window.location.hash === '#business-section')
        void workbench.activateBusinessView();
      if (workbench.getState().session.authenticated === true && !accessDenied)
        workbench.message(
          workbench.isApi?.() === true
            ? '已載入診所測試伺服器的預約資料。'
            : '資料只存此瀏覽器。',
          'success'
        );
      else if (!workbench.elements['login-view'].hidden)
        workbench.elements['login-account'].focus();
    };
    const enableServerAuthority = () =>
      (enablingAuthority ??= (async () => {
        serverAuthority = await workbench.loadStaffServerAuthority();
        workbench.setServerAuthority(serverAuthority);
        authorityBoundaryActive = true;
        serverAuthority.bindCalendarPilotWorkbenchAuthority(
          () => workbench.getState(),
          (next) => {
            const wasSignedIn =
              workbench.getState()?.session?.authenticated === true;
            workbench.setState(next);
            // 登入過期、等同一個人回來：重新登入那一刻不是開機，由接回的那一步畫。
            if (isSessionHeld()) return;
            workbench.enforceRoleDomBoundary();
            workbench.render();
            // /me 比 /state 晚到時，開機收尾已在未登入下跑過；登入成立時補跑一次。
            if (booted && !wasSignedIn && next.session.authenticated === true)
              finishBoot();
          }
        );
        if (workbench.getState() !== undefined) {
          workbench.setState(
            serverAuthority.applyCalendarPilotWorkbenchAuthority(
              workbench.getState()
            )
          );
          workbench.render();
        }
      })());
    window.addEventListener(
      'beauessence:calendar-session-enabled',
      () => {
        void enableServerAuthority();
      },
      { once: true }
    );
    if (authorityBoundaryActive) await enableServerAuthority();
    const client = await workbench.resolveApiClient();
    workbench.setClient(client);
    const open = async () => {
      let state = await client.request('/state');
      if (authorityBoundaryActive)
        state = serverAuthority.applyCalendarPilotWorkbenchAuthority(state);
      workbench.setState(state);
      workbench.enforceRoleDomBoundary();
      workbench.initWorkspaceTabs({
        onDenied: () => {
          accessDenied = true;
          workbench.message(
            '你目前沒有權限開啟這個主管工作區，已返回營運首頁。',
            'error'
          );
          workbench.elements.status.focus({ preventScroll: true });
        }
      });
      workbench.render();
      finishBoot();
      booted = true;
    };
    const start = async () => {
      const actor = calendarPilotVerifiedActor();
      try {
        await open();
      } catch (error) {
        failed(error);
        if (error?.code === 'AUTHENTICATION_REQUIRED')
          onceSignedIn(actor, start);
      }
    };
    await start();
  } catch (error) {
    failed(error);
  }
}
