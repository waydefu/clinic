// 工作臺的分頁切換。
//
// 為什麼是 hash 路由而不是 tabs widget：這六個區塊是**各自獨立的工作區**
// （預約、排班、帳號…），不是同一份資料的替代視圖，因此語意上是導覽
// 而非 tablist。保留 <a href="#id"> 的好處很實際：
//   - 深連結：把工作區網址貼給同事，開起來就在那一頁
//   - 上一頁／下一頁與重新整理都維持在同一區
//   - 沒有 JS 也還是可用的錨點連結（只是不會隱藏其他區）
// 因此這裡只做「一次只顯示一個區塊」，不攔截點擊、不自己管理歷史。
//
// 與權限的關係：管理者專屬區塊由 admin-bootstrap 標上 data-restricted，
// 本模組把「可見 = 是目前分頁 且 未被權限擋下」集中在一處判斷，避免兩套
// 邏輯搶同一個 hidden 屬性（櫃台帳號切過去會被導回營運首頁）。

import { resolveScopedWorkbenchPanel } from './workbench-scope-policy.js';
import { scrollBehavior, scrollToElement } from './scroll-motion.js';

const DEFAULT_PANEL = 'overview';
const ADMIN_PANEL_IDS = new Set([
  'schedule-section',
  'accounts-section',
  'communications-section',
  'audit-section',
  'business-section'
]);
let deniedHandler;

const panels = () => [...document.querySelectorAll('[data-workspace-panel]')];
const isRestricted = (panel) => panel.dataset.restricted === 'true';

/** 目前應顯示的分頁；被權限擋下時退回營運首頁。 */
function resolvePanelId() {
  const raw = window.location.hash.replace('#', '');
  const { panelId: requested, scopeRedirected } = resolveScopedWorkbenchPanel(
    raw,
    panels().map((panel) => panel.id)
  );
  if (scopeRedirected) {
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

export function applyWorkspacePanel({
  scroll = false,
  behavior = scrollBehavior()
} = {}) {
  const activeId = resolvePanelId();
  for (const panel of panels())
    panel.hidden = panel.id !== activeId || isRestricted(panel);
  for (const element of document.querySelectorAll('[data-overview-only]'))
    element.hidden = activeId !== DEFAULT_PANEL;
  for (const link of document.querySelectorAll('[data-workspace-nav]')) {
    const selected = link.getAttribute('href') === `#${activeId}`;
    link.classList.toggle('is-active', selected);
    // 導覽列的「目前位置」用 aria-current，不能只靠顏色。
    if (selected) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
    if (selected && scroll)
      link.scrollIntoView({ behavior, block: 'nearest', inline: 'center' });
  }
  // 換頁後把焦點帶到該區標題，鍵盤與報讀使用者才不會停在導覽列上。
  const activePanel = document.getElementById(activeId);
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

export function initWorkspaceTabs({ onDenied } = {}) {
  deniedHandler = onDenied;
  const trigger = document.querySelector('.workspace-nav-toggle');
  const nav = document.getElementById('workspace-navigation');
  const mobile = window.matchMedia('(max-width: 48rem)');
  const setExpanded = (expanded) => {
    const visible = !mobile.matches || expanded;
    trigger?.setAttribute('aria-expanded', String(visible));
    if (nav !== null) nav.dataset.collapsed = String(!visible);
  };
  if (trigger !== null && nav !== null) {
    trigger.hidden = false;
    let triggerFocused = false;
    trigger.addEventListener('focus', () => {
      triggerFocused = true;
    });
    trigger.addEventListener('blur', () => {
      // CSS may hide the trigger before the media-change callback runs.
      if (mobile.matches) triggerFocused = false;
    });
    trigger.addEventListener('click', () =>
      setExpanded(trigger.getAttribute('aria-expanded') !== 'true')
    );
    const closeOnEscape = (event) => {
      if (
        event.key === 'Escape' &&
        mobile.matches &&
        trigger.getAttribute('aria-expanded') === 'true'
      ) {
        setExpanded(false);
        trigger.focus();
      }
    };
    trigger.addEventListener('keydown', closeOnEscape);
    nav.addEventListener('keydown', closeOnEscape);
    mobile.addEventListener('change', () => {
      if (mobile.matches && nav.contains(document.activeElement))
        trigger.focus();
      else if (!mobile.matches && triggerFocused) {
        nav.querySelector('[aria-current="page"]')?.focus();
        triggerFocused = false;
      }
      setExpanded(false);
    });
    setExpanded(false);
  }
  window.addEventListener('hashchange', () => {
    setExpanded(false);
    applyWorkspacePanel({ scroll: true });
  });
  applyWorkspacePanel();
  if (window.location.hash !== '')
    window.requestAnimationFrame(() =>
      applyWorkspacePanel({ scroll: true, behavior: 'auto' })
    );
}

/**
 * 工作臺開機。伺服器身分邊界啟用時（有 C1 CSRF，或頁面已切到 server 模式），先載入
 * 伺服器權威並綁定，再讀 /state，並在渲染前用權威過濾 /state；/me 比 /state 晚完成時，
 * 綁定會再把結果補進 state。快取的 storage 只是提示，不是身分權威。
 *
 * 工作臺的狀態仍由 admin-bootstrap 持有，這裡透過 workbench 的存取函式讀寫：
 * getState()／setState(next)／setClient(client)／setServerAuthority(authority)，
 * 以及 loadStaffServerAuthority、resolveApiClient、isApi、
 * enforceRoleDomBoundary、render、initWorkspaceTabs、message、elements、
 * activateBusinessView。
 */
export async function bootStaffWorkbench(workbench) {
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
        workbench.elements.status.setAttribute('tabindex', '-1');
        workbench.elements.status.focus({ preventScroll: true });
      }
    });
    workbench.render();
    finishBoot();
    booted = true;
  } catch (error) {
    workbench.message(
      error instanceof Error ? error.message : '無法載入工作臺。',
      'error'
    );
  }
}
