import { readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import process from 'node:process';

import {
  containsNormalized,
  duplicateIds,
  reviewInjectedInputs,
  linkedStylesheets,
  reviewSafeArea,
  safeAreaPages,
  tagAttributes,
  usesSharedConfirmDialog
} from './web-ui-rules.mjs';
import {
  DECISION_REGISTER_TEXT,
  PUBLIC_PAGE_INVENTORY,
  publishDecisionsForInventory
} from './build-web.mjs';
import { sourceWithParts } from './web-merge.mjs';

// 工作臺的標記自 2026-07-21 起直接寫在 index.html，不再有獨立的 shell 檔。
const paths = {
  adminShell: 'apps/web/public/index.html',
  adminClient: 'apps/web/public/admin-bootstrap.js',
  patientHtml: 'apps/web/public/patient.html',
  patientClient: 'apps/web/public/patient-app.js',
  store: 'apps/web/public/store.js',
  domainRules: 'apps/web/public/modules/domain-rules.js',
  adminView: 'apps/web/public/modules/admin-view.js',
  appointmentCard: 'apps/web/public/modules/appointment-card.js',
  settingsView: 'apps/web/public/modules/settings-view.js',
  settingsPage: 'apps/web/public/modules/settings-page.js',
  schedule: 'apps/web/public/modules/schedule-engine.js',
  cases: 'apps/web/public/modules/case-management.js',
  workbenchScope: 'apps/web/public/modules/workbench-scope-policy.js',
  workspaceTabs: 'apps/web/public/modules/workspace-tabs.js',
  permissions: 'apps/web/public/modules/permissions.js',
  constants: 'apps/web/public/modules/constants.js',
  confirmDialog: 'apps/web/public/modules/confirm-dialog.js',
  apiClient: 'apps/web/public/modules/api-client.js',
  asyncAction: 'apps/web/public/modules/async-action.js',
  theme: 'apps/web/public/theme.js',
  stateSchema: 'apps/web/public/modules/state-schema.js',
  css: 'apps/web/public/workbench.css',
  // 患者頁與工作臺共用 styles.css。先前這份檔案完全不在守衛範圍內，於是
  // 2026-07-26 修掉工作臺「手機隱藏英文副標」之後，患者頁那一份原封不動地留著。
  patientCss: 'apps/web/public/styles.css',
  tagPicker: 'apps/web/public/modules/tag-picker.js',
  robots: 'apps/web/public/robots.txt',
  sitemap: 'apps/web/public/sitemap.xml',
  privacyHtml: 'apps/web/public/privacy.html',
  errorHtml: 'apps/web/public/404.html',
  workbenchSupport: 'tests/e2e/support/workbench.ts',
  ogMetadata: 'apps/web/brand-source/og-booking.metadata.json'
};
const entries = await Promise.all(
  Object.entries(paths).map(async ([key, path]) => [
    key,
    await readFile(path, 'utf8')
  ])
);
const files = Object.fromEntries(entries);
// 這三個檔分成小檔寫、發布時併回一個（PUBLISH-MERGE-2026-12-25），要連小檔一起看。
for (const key of ['adminClient', 'patientClient', 'adminView'])
  files[key] = sourceWithParts(
    paths[key].replace('apps/web/public/', ''),
    process.cwd()
  );
const failures = [];
// Compare with whitespace removed. These assertions describe which construct
// must exist, not how it is laid out; matching raw text would pin the sources
// to one exact formatting and make them impossible to run a formatter over.
function requireText(source, text, description) {
  if (!containsNormalized(source, text)) failures.push(description);
}

/** 反向守衛：某些寫法一旦回來就是退步，光要求正確寫法在場擋不住它。 */
function refuseText(source, text, description) {
  if (containsNormalized(source, text)) failures.push(description);
}

// 合成狀態換 schema 時，測試 helper 的跨角色切換也必須跟著換鍵；否則測試會直接
// 操作一個不存在的 localStorage 項目，而看起來只像「重新登入後資料不見了」。
const storageKey = files.stateSchema.match(
  /export const storageKey = '([^']+)'/
)?.[1];
if (storageKey === undefined) {
  failures.push('state-schema.js no longer exports a readable storageKey.');
} else if (
  !files.workbenchSupport.includes(`export const STORAGE_KEY = '${storageKey}'`)
) {
  failures.push(
    `The E2E workbench helper does not use the current synthetic storage key (${storageKey}).`
  );
}
refuseText(
  files.stateSchema,
  'policyVersion:',
  'The browser-local synthetic state again stores a formal policy version even though no formal acceptance evidence exists.'
);
requireText(
  files.stateSchema,
  "if ('policyVersion' in state) return false;",
  'Current-schema browser state no longer rejects a stale formal policy-version field.'
);
for (let version = 1; version <= 6; version += 1) {
  requireText(
    files.stateSchema,
    `'beauessence_synthetic_online_preview_v${version}'`,
    `The controlled legacy-state cleanup no longer includes synthetic schema v${version}.`
  );
}
if ((files.stateSchema.match(/removeLegacyState\(\);/g) ?? []).length < 3) {
  failures.push(
    'Legacy synthetic state is not cleaned on all load/save/reset paths.'
  );
}
refuseText(
  files.stateSchema,
  'localStorage.clear()',
  'Synthetic schema cleanup must not erase unrelated same-origin localStorage.'
);
requireText(
  files.adminShell,
  'id="weekly-end" type="time" value="20:00"',
  'The schedule editor no longer defaults to the approved 20:00 closing time.'
);
refuseText(
  files.adminShell,
  'id="weekly-end" type="time" value="20:30"',
  'The obsolete 20:30 closing-time default returned to the schedule editor.'
);
requireText(
  files.stateSchema,
  "version: 'preview-6.0'",
  'The seeded release record no longer describes the current synthetic preview generation.'
);
requireText(
  files.adminShell,
  'id="release-version" type="text" maxlength="24"',
  'The release form lost its version field.'
);
// 員工畫面不顯示內部代碼（F-1201-14）：版本欄不預填 preview-x.y，由主管自填。
if (/id="release-version"[^>]*\bvalue="/u.test(files.adminShell)) {
  failures.push('The release form pre-fills an internal version code again.');
}

requireText(
  files.adminShell,
  'id="environment-label"',
  'Workbench no longer states which environment it is running in.'
);
requireText(
  files.adminShell,
  '127.0.0.1',
  'Workbench is missing the loopback boundary notice.'
);
requireText(
  files.adminShell,
  'src="/admin-bootstrap.js"',
  'Root page does not load the modular admin bootstrap.'
);
requireText(
  files.adminShell,
  'href="#main-content"',
  'Admin shell is missing skip navigation.'
);
refuseText(
  files.adminShell,
  'href="/calendar-pilot.css"',
  'Root page must not eager-load calendar-pilot.css; that sheet exceeds the index stylesheet budget.'
);
requireText(
  files.css,
  'html:not(.calendar-pilot-active):not(.synthetic-workbench-ready) #login-view',
  'workbench.css no longer hides the synthetic login until CAL-PILOT or the loader is ready.'
);
requireText(
  files.adminShell,
  'id="cal-pilot-boot-status"',
  'Root page is missing the CAL-PILOT boot status while client-config is unresolved.'
);
requireText(
  files.adminShell,
  'id="login-account"',
  'Admin shell is missing the synthetic account+password login gate.'
);
requireText(
  files.adminShell,
  'id="logout"',
  'Admin shell is missing the logout control for the login gate.'
);
requireText(
  files.adminShell,
  '營業時間草稿與發布',
  'Admin shell is missing schedule draft/publish workflow.'
);
requireText(
  files.adminShell,
  '登錄回診指示',
  'Admin shell is missing per-appointment follow-up decisions.'
);
for (const selector of [
  'href="#case-section"',
  'id="case-section"',
  'id="case-assignment-list"'
])
  requireText(
    files.adminShell,
    selector,
    `Owner-approved Case selector is missing from the active admin shell: ${selector}`
  );
for (const selector of ['id="workload-count"', 'id="workload"'])
  refuseText(
    files.adminShell,
    selector,
    `Frozen Payroll selector remains discoverable in the active admin shell: ${selector}`
  );
requireText(
  files.workspaceTabs,
  "from './workbench-scope-policy.js'",
  'Workspace hash navigation no longer applies the Phase 1 scope policy.'
);
requireText(
  files.workspaceTabs,
  "window.addEventListener('hashchange'",
  'Workspace tabs no longer restore the panel from the URL hash on navigation.'
);
refuseText(
  files.workspaceTabs,
  'preventDefault',
  'Workspace tabs intercept clicks instead of letting hash history restore the panel.'
);
requireText(
  files.workbenchScope,
  'CASE_MANAGEMENT: true',
  'Owner-approved synthetic Case Management is not enabled in source.'
);
requireText(
  files.workbenchScope,
  'PAYROLL_WORKLOAD: false',
  'Payroll workload is not fail closed in the workbench scope policy.'
);
requireText(
  files.adminShell,
  'maintenance-starts-at',
  'Admin shell is missing scheduled maintenance start.'
);
requireText(
  files.adminClient,
  "import { apiClient } from './modules/api-client.js'",
  'Admin client bypasses the API client adapter.'
);
requireText(
  files.patientClient,
  "import { apiClient } from './modules/api-client.js'",
  'Patient client bypasses the API client adapter.'
);
requireText(
  files.apiClient,
  "import { stagingRequest } from '../store.js'",
  'Synthetic API client is no longer backed by the modular store.'
);
requireText(
  files.apiClient,
  "method === 'GET' && clientError.retryable",
  'API client no longer limits automatic retry to safe GET requests.'
);
// 忙碌狀態的正確表達方式。
//
// 這條規則原本要求按鈕上必須有 `aria-busy`，那是錯的：MDN 明載 `aria-busy` 是給
// live region、複合元件與 feed 用的——語意是「這一塊正在改，先別唸」，因此會把
// 該元素的子內容對輔助技術隱藏。設在按鈕上等於在忙碌期間讓按鈕失去名稱，而且
// 螢幕閱讀器不會立即播報，只有重新聚焦時才帶得到。
//
// 改成守住真正有效的兩件事：按鈕換成忙碌文字（視覺與可及名稱），以及重複送出的
// 程式閘門。公告責任在 `role="status"` 的狀態列。
requireText(
  files.asyncAction,
  'control.textContent = pendingLabel;',
  'Pending actions no longer swap the control label, which is what actually communicates the busy state.'
);
requireText(
  files.asyncAction,
  "control?.dataset.busy === 'true'",
  'Pending actions no longer guard against a second submission while one is in flight.'
);
refuseText(
  files.asyncAction,
  "setAttribute('aria-busy'",
  'aria-busy is back on a control. It is a live-region/composite-widget state and it hides the element’s own children from assistive technology — see the comment in async-action.js.'
);
requireText(
  files.adminClient,
  "elements['main-content'].focus({preventScroll:true});",
  'Skip navigation does not move keyboard focus.'
);
requireText(
  files.patientHtml,
  'src="/patient-app.js"',
  'Patient page does not load the modular client.'
);
requireText(
  files.patientClient,
  'latestFollowUp()',
  'Patient flow is not linked to a per-patient follow-up decision.'
);
requireText(
  files.store,
  "path==='/schedule/publish'",
  'Store is missing schedule publishing.'
);
requireText(
  files.store,
  "path==='/case-assignments'",
  'Store is missing the Case assignment mutation route.'
);
requireText(
  files.store,
  'PERMISSIONS.REASSIGN_CASE:PERMISSIONS.ASSIGN_CASE',
  'Case assignment no longer distinguishes initial assignment from reassignment.'
);
requireText(
  files.store,
  'assignCaseManager(state,appointmentId,managerId,caseActor.id)',
  'Follow-up Case assignment no longer uses the preserved canonical helper.'
);
requireText(
  files.schedule,
  'scheduleImpact',
  'Schedule engine is missing active-booking impact checks.'
);
requireText(
  files.cases,
  'uniquePatientCount',
  'Case module is missing distinct-patient workload.'
);
requireText(
  files.permissions,
  'requirePermission',
  'Permission module is missing action enforcement.'
);
requireText(
  files.constants,
  "{ id: 'service_snoring', label: '止鼾' }",
  'The stop-snoring service is missing, or shows a note again (PATIENT-COPY-2026-12-26).'
);
refuseText(
  files.constants,
  "{ id: 'service_snoring', label: '止鼾', note: '40–60 分鐘' }",
  'The superseded fixed 40–60 minute stop-snoring duration returned to the patient service list.'
);
// 2026-07-24 負責人方向（D-006）：刪除只給管理者。路由的權限檢查與選單的
// 權限過濾必須同時在位——只藏按鈕不是授權，只擋路由則會留下按了才失敗的入口。
requireText(
  files.store,
  'PERMISSIONS.DELETE_APPOINTMENT',
  'Store no longer enforces the administrator-only appointment deletion.'
);
// 2026-12-17：處置從「更多處置」選單搬到展開的預約卡片，權限過濾跟著搬（cardActions）。
requireText(
  files.appointmentCard,
  '[...own, ...delegated].includes(PERMISSIONS.DELETE_APPOINTMENT)',
  'Workbench appointment card no longer filters the delete action by permission.'
);
// 2026-07-27：權限有兩種來源——角色天生的，與憑授權碼委派的。**每一個依權限
// 過濾的地方都必須同時看兩種**，否則會出現「入口看得到、按下去卻在送出前就被
// 自己擋掉」。這正是委派刪除第一次實作時踩到的：送出前的自我檢查只讀
// session.permissions，請求根本沒離開畫面，授權碼永遠沒機會被驗證。
requireText(
  files.adminClient,
  '!(state.session.delegatable ?? []).includes(requiredPermission)',
  'The workbench pre-flight permission check ignores delegated permissions, so a delegated action is rejected before its authorization can be presented.'
);
requireText(
  files.adminView,
  '...(state.session?.delegatable ?? [])',
  'The workbench action list ignores delegated permissions, so the delegated entry point never appears.'
);
requireText(
  files.css,
  '.workspace-nav',
  'Admin navigation styling is missing.'
);
requireText(
  files.css,
  ':focus-visible',
  'Modular admin CSS must preserve visible focus.'
);
// 小手機仍要完整保留中英文品牌名稱。品牌區可縮排、英文副標可換行，但不能靠
// display:none 解決空間，否則使用者無法辨識診所或失去原有的英文品牌資訊。
requireText(
  files.css,
  '.topbar .brand small { overflow-wrap: anywhere; }',
  'Small-screen workbench CSS must allow the English brand subtitle to wrap.'
);
refuseText(
  files.css,
  '.topbar .brand > span { display: none; }',
  'Small-screen workbench CSS hides the clinic name together with the subtitle.'
);
refuseText(
  files.css,
  '.topbar .brand small { display: none; }',
  'Small-screen workbench CSS hides the English brand subtitle.'
);
// 患者頁是對外的那一面，同一條規則更嚴格地適用。兩份客戶端的品牌列各有一套
// 手機樣式，所以守衛也要各有一條——只釘工作臺那一份擋不住這一份。
requireText(
  files.patientCss,
  '.patient-header .brand small { overflow-wrap: anywhere; }',
  'Small-screen patient CSS must allow the English brand subtitle to wrap.'
);
refuseText(
  files.patientCss,
  '.patient-header .brand small { display: none; }',
  'Small-screen patient CSS hides the English brand subtitle.'
);
refuseText(
  files.patientCss,
  '.patient-header .brand > span { display: none; }',
  'Small-screen patient CSS hides the clinic name together with the subtitle.'
);
// 週檢視是可捲動區塊，必須能被鍵盤聚焦後捲動（WCAG 2.1.1，axe 會擋）。
// requireText 會先去掉所有空白再比對，所以這裡寫成單行即可。
requireText(
  files.adminShell,
  'id="week-view" class="week-view" role="group" tabindex="0"',
  'Week view must stay keyboard-focusable (role=group, tabindex=0).'
);

// 2026-07-21 首次取得合成測試授權，允許姓名、電話、生日與身分證；2026-07-27
// 再依業主要求擴充護照、年份選填、患者備註、健保卡攜帶意向、門診／來源標籤
// 與條件式介紹人。公開預覽一併更新。這不是 D-001～D-003 的正式核准；這裡只
// 維護合成測試允許清單，新增任何欄位都必須是刻意決定並回頭確認決策 gate。
const allowedControls = new Set([
  // 合成帳密登入閘門的欄位（browser-local、非安全邊界）。
  'login-account',
  'login-password',
  'booking-name',
  'booking-phone',
  // 2026-09-22（BOOKING-MINIMIZATION-2026-09-22）：生日只收月日，國籍本國／外國；
  // 不再收身分證與攜帶健保卡意向。
  'booking-birth-month',
  'booking-birth-day',
  // 2026-07-27（W5）：療程由 `<select id="booking-item">` 改為可複選的
  // `<fieldset id="booking-items">`；選項是注入的 checkbox，刻意不帶 id。
  'booking-note',
  'appointment-status-filter',
  'appointment-kind-filter',
  'appointment-patient-filter',
  // 2026-07-23：只在已載入的清單內篩選姓名、電話或預約編號，不新增保存欄位。
  'appointment-search',
  'blocked-initial',
  'blocked-follow-up',
  'weekday-0',
  'weekday-1',
  'weekday-2',
  'weekday-3',
  'weekday-4',
  'weekday-5',
  'weekday-6',
  'weekly-start',
  'weekly-end',
  'exception-date',
  'exception-kind',
  'exception-start',
  'exception-end',
  'closure-date',
  'closure-start',
  'closure-end',
  'closure-reason',
  'account-label',
  'account-role',
  'announcement-status',
  'announcement-title',
  'maintenance-enabled',
  'maintenance-title',
  'maintenance-starts-at',
  'maintenance-resume-at',
  'release-version',
  'audit-filter',
  // 2026-07-22：顯示主題切換（自動／淺色／護眼／深色），不觸碰任何資料。
  'theme-picker',
  // 2026-07-23：日曆投影死信補回的合成示範，不觸碰任何病患資料。
  'outbox-fail-next',
  // 2026-07-25：櫃台清單的批次選取。只決定「哪幾列被勾起來」，本身不改任何
  // 資料；真正的處置仍逐筆走既有的 /bookings/{id}/... 路徑，狀態守衛、權限與
  // 稽核都不因為批次而放寬。
  'appointment-select-all',
  // 2026-12-17：找預約的排序改成下拉；今天頁的「選日期」是隱藏的日期欄。兩者只改呈現，不改資料。
  'appointment-sort',
  'today-date',
  // 2026-07-27：把刪除預約委派給櫃台用的授權碼。管理者自訂名稱與授權碼，不觸碰
  // 任何患者資料；授權碼只寫進本機狀態，且**不會**回填到畫面或稽核紀錄上。
  'delegation-label',
  'delegation-secret'
]);
// Controls that are registered by `name` because they carry no id.
const allowedControlNames = new Set([
  // Radio pair in the batch cancel bar: who asked for the change. Not patient data.
  'batchChangeRequestedBy'
]);
// Every control matching `tags` needs a registered id, or, without an id, a
// registered name. A control with neither fails.
function checkControls(html, tags, ids, names, label) {
  for (const [tag] of html.matchAll(
    new RegExp(`<(?:${tags})\\b[^>]*>`, 'gi')
  )) {
    const attributes = tagAttributes(tag);
    const id = attributes.get('id');
    const registered =
      id === undefined ? names.has(attributes.get('name')) : ids.has(id);
    if (!registered)
      failures.push(
        `Unexpected ${label}: ${id ?? attributes.get('name') ?? tag}.`
      );
  }
}
checkControls(
  files.adminShell,
  'input|select',
  allowedControls,
  allowedControlNames,
  'modular admin input'
);
const allowedTextareas = new Set([
  'announcement-body',
  'maintenance-body',
  'release-summary'
]);
checkControls(
  files.adminShell,
  'textarea',
  allowedTextareas,
  new Set(),
  'modular admin textarea'
);
const allowedPatientControls = new Set([
  'patient-name',
  'patient-phone',
  // 2026-09-22（BOOKING-MINIMIZATION-2026-09-22）：生日只收月與日，不收年份。
  // 日期是 R-7「一個資料一個欄位」的具名例外——兩個獨立的數字，
  // <input type="date"> 無法表達「沒有年份」。
  'patient-birth-month',
  'patient-birth-day',
  // 同一決定：國籍只分本國／外國，一組兩個單選鈕。身分證、護照、健保卡意向、
  // 來源渠道與介紹人不再收集，所以它們的欄位也不得回到表單上。
  'patient-nationality-domestic',
  'patient-nationality-foreign',
  'synthetic-confirmation',
  // 2026-07-22：顯示主題切換（自動／淺色／護眼／深色），不觸碰任何資料。
  'theme-picker',
  // 2026-08-22：獨立查詢／取消流程。電話＋生日（月日）必須成對送入；查詢回應
  // 不指出哪一欄不符。2026-09-22 起不再有證件查詢模式。
  'booking-lookup-phone',
  'booking-lookup-birth-month',
  'booking-lookup-birth-day',
  // 2026-07-27（P7）：患者自己的備註，上限 120 字。存成 appointment.patientNote，
  // 與櫃台的 noteText 分開——否則櫃台一按「修改備註」就會把患者寫的話蓋掉。
  'patient-note'
]);
checkControls(
  files.patientHtml,
  'input|select|textarea',
  allowedPatientControls,
  new Set(),
  'patient data input'
);
// ---------------------------------------------------------------------------
// JS 注入的輸入欄位也要受管（2026-07-27，自動檢查缺口 F-3）。
//
// 上面那兩份允許清單是用正規式掃 HTML 的**字面標記**。由客戶端寫進 `innerHTML`
// 的輸入欄位，它們一個都看不到——而那正是這個專案畫清單的預設做法。於是
// 「新增任何欄位都必須是刻意的決定」這條規則只對寫在 HTML 裡的欄位成立，
// 一段 `innerHTML` 就能繞過整個把關。
//
// 兩條規則：
//   1. 注入的 `<input>` **不得帶 id**。id 是全域唯一的，而兩份客戶端都用
//      `Object.fromEntries(querySelectorAll('[id]'))` 建 elements 表——撞名會
//      靜默覆蓋掉控制項（2026-07-25 已經發生過一次）。
//   2. 每個注入的 `<input>` 必須有可辨識的繫結（`name` 或 `data-*`），否則它的
//      值沒有任何辦法被讀出來，那是一個看得到卻收不到的欄位。
const INJECTED_INPUT_SOURCES = {
  'patient-app.js': files.patientClient,
  'admin-bootstrap.js': files.adminClient,
  'modules/admin-view.js': files.adminView,
  'modules/appointment-card.js': files.appointmentCard,
  'modules/settings-view.js': files.settingsView,
  'modules/settings-page.js': files.settingsPage,
  'modules/tag-picker.js': files.tagPicker,
  'modules/confirm-dialog.js': files.confirmDialog
};
// 繫結由呼叫端插進來的（`${attributeFor(...)}`）不在這一條的範圍內——那個字串
// 在這裡還不存在。tag-picker 是唯一這樣做的地方，而它產生的繫結由下面的允許
// 清單逐一登記。判斷本身在 web-ui-rules.mjs，那裡才測得到。
for (const [name, source] of Object.entries(INJECTED_INPUT_SOURCES)) {
  failures.push(...reviewInjectedInputs(name, source));
}

// 患者頁注入的標籤繫結必須逐一登記，與 HTML 欄位同一個標準：新增一組患者端
// 可勾的東西是一個決定，不是一次 render 的副作用。
const allowedPatientBindings = new Set([
  // 2026-07-27（P9）：這次門診的需求，以及如何得知診所訊息。
  'data-request-tag',
  'data-source-tag'
]);
for (const match of files.patientClient.matchAll(/data:\s*'(data-[a-z-]+)'/g)) {
  if (!allowedPatientBindings.has(match[1]))
    failures.push(
      `Unregistered injected patient control binding: ${match[1]}. Register it here and say what it collects.`
    );
}

// The patient page must keep telling visitors where their data goes, and the
// list must never render an unmasked national ID.
// P9（2026-12-08 法律研究）：存放位置依模式不同，靜態 HTML 不能先宣稱「只存本機」；
// 兩種模式的告知句改由 patient-app.js 設定，這裡要求兩句都還在。
for (const text of [
  '只會保存在我這台裝置的瀏覽器',
  '填寫的資料會送到診所的測試伺服器'
])
  requireText(
    files.patientClient,
    text,
    'Patient form no longer states where the data is stored.'
  );
refuseText(
  files.patientHtml,
  '只會保存在我這台裝置的瀏覽器',
  'Patient page statically claims local-only storage before the mode is known.'
);
requireText(
  files.patientHtml,
  'LOCAL TEST ONLY',
  'Patient header no longer identifies the test-only real-data boundary.'
);
requireText(
  files.patientHtml,
  '勿填真實患者或健康資料',
  'Patient preview no longer warns against real patient or health data.'
);
requireText(
  files.patientClient,
  '勿填真實患者或健康資料；測試資料只存本機瀏覽器。',
  'Patient preview no longer states local-only storage in local mode.'
);
// 2026-10-19（業主「官網與預約頁風格要相同」，決策登錄同日條）：預約頁頁首改為官網
// 風格，標誌連到官網，並多一條「回官網」文字連結（2026-11-28 起連既有官網
// www.beauessence.com.tw）。先前這裡釘的是標誌回
// /booking（預約頁自成一體）；那條改成釘新的出口，而醫師頁與工作臺根路徑仍不得
// 出現在預約頁。官網入口只有頁首這兩處。
requireText(
  files.patientHtml,
  'class="brand booking-brand" href="https://www.beauessence.com.tw/"',
  'Patient logo no longer links to the existing official site.'
);
requireText(
  files.patientHtml,
  'class="patient-site-link" href="https://www.beauessence.com.tw/"',
  'Patient header lost its 回官網 link.'
);
{
  const clinicLinks =
    files.patientHtml.match(
      /<a\b[^>]*\bhref=["']https:\/\/www\.beauessence\.com\.tw\/["']/g
    ) ?? [];
  if (clinicLinks.length !== 2)
    failures.push(
      `Patient booking surface must link to the existing site exactly twice (header logo and 回官網), found ${clinicLinks.length}.`
    );
}
for (const href of ['/clinic/doctors', '/']) {
  const escaped = href.replaceAll('/', '\\/');
  if (
    new RegExp(`<a\\b[^>]*\\bhref=["']${escaped}["']`).test(files.patientHtml)
  )
    failures.push(
      `Patient booking surface must not advertise the frozen/internal route ${href}.`
    );
}
// 2026-07-27：改釘 `maskIdentityDocument`。外籍患者給的是護照，只遮身分證那一欄
// 會讓他們的識別碼要嘛整串裸露、要嘛顯示成破折號（看起來像資料缺漏）。
requireText(
  files.appointmentCard,
  'maskIdentityDocument',
  'Workbench screen/list rendering no longer uses the shared identity-document mask.'
);
const combinedClient = `${files.adminClient}\n${files.patientClient}\n${files.store}\n${files.domainRules}\n${files.schedule}\n${files.cases}\n${files.confirmDialog}\n${files.theme}\n${files.settingsView}\n${files.settingsPage}`;
const externalUrls = combinedClient.match(/https?:\/\/[^'"\s`]+/g) ?? [];
for (const url of externalUrls)
  failures.push(`Unexpected external client endpoint: ${url}`);
// 2026-07-22 基線：確認一律走自製 <dialog> 彈窗（焦點陷阱、主題一致），
// 不得退回無樣式且無法自訂的 window.confirm。
if (/window\.confirm/.test(combinedClient))
  failures.push('window.confirm is banned; use modules/confirm-dialog.js.');
for (const key of ['adminClient', 'patientClient'])
  if (!usesSharedConfirmDialog(files[key]))
    failures.push(`${key} must use the shared confirm dialog.`);

// 整批置換內容的清單容器**不得**是 live region。掛上去的話，螢幕閱讀器會在每次
// 重畫時把整份清單逐項重唸——搜尋框每打一個字就重唸一次結果集。正確做法是給一個
// 簡短的 .result-summary 並把 aria-live 掛在那上面（MDN 的 live region 指引也是
// 這樣建議）。2026-07-25 全站統一，這條擋它回來。
for (const id of [
  'appointments',
  'task-list',
  'slots',
  'follow-up-list',
  'case-assignment-list',
  'workload',
  'account-list',
  'release-list'
]) {
  const container = new RegExp(`id="${id}"[^>]*aria-live`, 'i');
  if (container.test(files.adminShell.replace(/\s+/g, ' ')))
    failures.push(
      `#${id} must not be a live region; announce changes with a short .result-summary instead.`
    );
}

// 重複的 id 在這個專案不是小瑕疵，是會壞掉的事：兩份客戶端都用
// `Object.fromEntries(document.querySelectorAll('[id]'))` 建 elements 表，後出現
// 的那個會直接蓋掉前一個，於是某個控制項被悄悄換成另一個元素——沒有錯誤訊息，
// 只有讀到 undefined 的值或寫錯地方。2026-07-25 就發生過一次：新增的清單摘要
// 用了 `release-summary`，撞到發布表單裡同名的 <textarea>。
for (const [key, path] of [
  ['adminShell', paths.adminShell],
  ['patientHtml', paths.patientHtml]
]) {
  for (const id of duplicateIds(files[key]))
    failures.push(`${path} has a duplicate id="${id}".`);
}

// ---------------------------------------------------------------------------
// 門診時間不得在 patient.html 與 defaultSchedule 之間漂移。
//
// 同一組時間在 patient.html 出現三次：JSON-LD 的 openingHoursSpecification、
// meta description，以及 <noscript> 後備與頁尾的靜態文字。這三份**無法消除**：
// 結構化資料要機器讀的形狀，後備要的是 JS 沒跑也看得到的字。真正的來源是
// state-schema.js 的 defaultSchedule。
//
// 所以不硬合併，改成讓漂移在 CI 就被抓到。先前這件事只靠註解裡的一句「修改時
// 請一併更新」，而那種約定遲早會有人漏掉——漏掉的後果是診所對外公告的門診時間
// 與系統實際開放的時段不一致。
const scheduleHours = [
  ...files.stateSchema.matchAll(
    /startLocalTime:\s*'(\d{2}:\d{2})',\s*endLocalTime:\s*'(\d{2}:\d{2})'/g
  )
].map((match) => `${match[1]}–${match[2]}`);
const ogMetadata = JSON.parse(files.ogMetadata);
const expectedOgAsset = 'apps/web/public/og-booking.jpg';
if (ogMetadata.asset !== expectedOgAsset) {
  failures.push(
    `The Open Graph source contract must point to ${expectedOgAsset}, not ${ogMetadata.asset}.`
  );
}
if (ogMetadata.width !== 1200 || ogMetadata.height !== 630) {
  failures.push(
    'The Open Graph source contract must retain the declared 1200×630 dimensions.'
  );
}
const expectedOgHours = '週三至週五 12:00–20:00 · 週六 10:00–18:00';
if (ogMetadata.clinicHours !== expectedOgHours) {
  failures.push(
    `The Open Graph source contract must declare the current clinic hours exactly: ${expectedOgHours}.`
  );
}
for (const [marker, description] of [
  [
    '<meta property="og:image" content="https://beauessence.com.tw/og-booking.jpg" />',
    'patient.html no longer publishes the reviewed Open Graph image (absolute URL)'
  ],
  [
    '<meta property="og:image:width" content="1200" />',
    'patient.html no longer declares the Open Graph image width'
  ],
  [
    '<meta property="og:image:height" content="630" />',
    'patient.html no longer declares the Open Graph image height'
  ],
  [
    '<meta name="twitter:image" content="https://beauessence.com.tw/og-booking.jpg" />',
    'patient.html Twitter metadata no longer uses the reviewed Open Graph image (absolute URL)'
  ]
])
  requireText(files.patientHtml, marker, description);

/**
 * 從 JPEG 的 SOF 段讀出尺寸。
 *
 * 不能像 PNG 那樣讀固定偏移：PNG 的 IHDR 永遠在第 16 個位元組，JPEG 的尺寸卻在
 * SOF 段裡，而它前面有幾個長度不一的段（APPn、DQT、註解…）要先跳過。
 */
function jpegDimensions(bytes) {
  let offset = 2;
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    const marker = bytes[offset + 1];
    // SOFn 全部帶尺寸，但 0xC4（DHT）、0xC8（JPG）、0xCC（DAC）夾在同一段編號
    // 裡卻不是 SOF，得排掉。
    if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc
    ) {
      return {
        height: bytes.readUInt16BE(offset + 5),
        width: bytes.readUInt16BE(offset + 7)
      };
    }
    offset += 2 + bytes.readUInt16BE(offset + 2);
  }
  return null;
}

const ogImage = await readFile(expectedOgAsset);
// JPEG 而不是 PNG：這張圖是平滑漸層加文字，PNG 對它毫無勝算——2026-08-02 實測用
// canvas 重編 PNG 是 981 KiB，比當時出貨的 806 KiB 還大。改 JPEG 後 53.7 KiB。
// 為什麼不是 WebP：分享圖的讀者是各家爬蟲，WebP 在那條路徑上支援不齊。
if (ogImage.subarray(0, 3).toString('hex') !== 'ffd8ff') {
  failures.push('og-booking.jpg is not a valid JPEG asset.');
} else {
  const dimensions = jpegDimensions(ogImage);
  if (dimensions === null) {
    failures.push('og-booking.jpg has no readable JPEG frame header.');
  } else if (
    dimensions.width !== ogMetadata.width ||
    dimensions.height !== ogMetadata.height ||
    dimensions.width !== 1200 ||
    dimensions.height !== 630
  ) {
    failures.push(
      `og-booking.jpg is ${dimensions.width}×${dimensions.height}, but its source contract and social metadata require 1200×630.`
    );
  }
}
// 體積上限。這張圖**不在**任何頁面的效能預算裡，理由寫在
// check-performance-budget.mjs 的 og:image 排除說明：訪客的瀏覽器從不請求它，
// 把它算進 /patient.html 的 image 桶只會逼人調高一個面向訪客的數字。
//
// 但「不算進頁面重量」不等於「沒人看著」。2026-07-28 的 ImageGen 修字把這個檔案
// 從約 100 KiB 變成 806 KiB，成為全專案最大的出貨檔，而且沒有任何閘門發現——
// 這道上限就是補上那個缺口，擺在本來就管著這個檔案合約的地方。
if (typeof ogMetadata.maxBytes !== 'number') {
  failures.push(
    'The Open Graph source contract must declare a maxBytes ceiling for the shipped asset.'
  );
} else if (ogImage.length > ogMetadata.maxBytes) {
  failures.push(
    `og-booking.jpg is ${(ogImage.length / 1024).toFixed(1)} KiB, over its ${(ogMetadata.maxBytes / 1024).toFixed(0)} KiB ceiling. Re-run \`corepack pnpm run build:brand\` rather than raising the ceiling.`
  );
}
if (ogImage.length !== ogMetadata.bytes) {
  failures.push(
    `og-booking.jpg is ${ogImage.length} bytes, but its source contract records ${ogMetadata.bytes}.`
  );
}
const actualOgHash = createHash('sha256').update(ogImage).digest('hex');
if (actualOgHash !== ogMetadata.sha256) {
  failures.push(
    'og-booking.jpg changed without updating its reviewed source metadata and SHA-256.'
  );
}

if (scheduleHours.length === 0) {
  failures.push(
    'Could not read any weeklyAvailability interval from state-schema.js; the opening-hours drift check cannot run.'
  );
} else {
  for (const hours of new Set(scheduleHours)) {
    if (!files.patientHtml.includes(hours)) {
      failures.push(
        `patient.html does not mention the ${hours} opening hours declared in state-schema.js defaultSchedule.`
      );
    }
    if (!ogMetadata.clinicHours.includes(hours)) {
      failures.push(
        `The Open Graph source contract does not include the ${hours} interval declared by state-schema.js.`
      );
    }
  }
  // 結構化資料是**第四份**同樣的時間，而且形狀不同：`"opens": "12:00"` 配
  // `"closes": "20:00"`，不是給人看的 `12:00–20:00`。上面那兩條字面比對因此
  // 完全掃不到它——JSON-LD 可以停在舊時間而檢查全綠。
  //
  // 這一份漂移的後果比其他三份嚴重：Google 直接把 openingHoursSpecification
  // 顯示在搜尋結果與地圖上，患者會照著一個沒有人在看診的時間到診所。
  const structuredHours = [
    ...files.patientHtml.matchAll(
      /"opens":\s*"(\d{2}:\d{2})",\s*"closes":\s*"(\d{2}:\d{2})"/g
    )
  ].map((match) => `${match[1]}–${match[2]}`);

  if (structuredHours.length === 0) {
    failures.push(
      'patient.html has no openingHoursSpecification with opens/closes; the structured-data drift check cannot run.'
    );
  }
  for (const hours of new Set(structuredHours)) {
    if (!scheduleHours.includes(hours)) {
      failures.push(
        `patient.html structured data publishes ${hours} to search engines, which no weeklyAvailability interval in state-schema.js provides.`
      );
    }
  }
  for (const hours of new Set(scheduleHours)) {
    if (!structuredHours.includes(hours)) {
      failures.push(
        `state-schema.js opens ${hours} but patient.html structured data never declares it, so search results will understate the clinic's hours.`
      );
    }
  }

  // 反向也要成立：patient.html 不得宣傳一個排班裡沒有的時段。
  const advertised = new Set(
    (files.patientHtml.match(/\d{2}:\d{2}–\d{2}:\d{2}/g) ?? []).map(String)
  );
  for (const hours of advertised) {
    if (!scheduleHours.includes(hours)) {
      failures.push(
        `patient.html advertises ${hours}, which no weeklyAvailability interval in state-schema.js provides.`
      );
    }
  }
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// R-7：個人資料欄位要用**標準的** autocomplete token。
//
// 為什麼是規則而不是偏好：token 正確時，瀏覽器與密碼管理器能自動填入，行動裝置
// 上少打十幾個字；token 自造（例如 `autocomplete="patient-name"`）時，瀏覽器只當
// 它是未知值而忽略，**畫面上完全看不出差別**——這正是會靜默退步的那種設定。
// WCAG 1.3.5 Identify Input Purpose 也要求用規範裡的名稱。
//
// 身分證欄位刻意是 `off`：那是共用機台上不該被自動填入的欄位（見政策頁）。這是
// 走過例外程序的具名決定，不是漏寫。
//
// 2026-07-27：生日拆成三格之後，token 也必須跟著拆——`bday` 是給單一日期欄位
// 的，套在三格上瀏覽器一格都填不了。`bday-year`／`bday-month`／`bday-day` 是
// 規範裡就有的名稱，GOV.UK 的 date input 也是這樣用。護照與身分證同樣是共用
// 機台上不該被自動填入的欄位，一樣走具名決定的 `off`。
const AUTOCOMPLETE_EXPECTED = {
  'patient-name': 'name',
  'patient-phone': 'tel',
  'patient-birth-month': 'bday-month',
  'patient-birth-day': 'bday-day'
};
for (const [id, token] of Object.entries(AUTOCOMPLETE_EXPECTED)) {
  const field = files.patientHtml.match(
    new RegExp(`<input[^>]*\\bid="${id}"[^>]*>`, 'i')
  );
  if (field === null) {
    failures.push(`patient.html no longer has the ${id} field.`);
    continue;
  }
  const declared = field[0].match(/\bautocomplete="([^"]*)"/i);
  if (declared === null) {
    failures.push(
      `${id} has no autocomplete token, so browsers and password managers cannot fill it and WCAG 1.3.5 is not met.`
    );
  } else if (declared[1] !== token) {
    failures.push(
      `${id} declares autocomplete="${declared[1]}" but must be "${token}"; a non-standard token is silently ignored by browsers.`
    );
  }
}

// 個資告知必須在「蒐集當下」看得到，而不是只有頁尾一個連結。
//
// OWNER-ANSWERS-2026-12-17：告知不是同意（LEGAL-BASIS-2026-12-08），不再要人勾選。
// 呈現可以低調，不能省略，所以釘住三件仍然必須成立的事：
//   1. 送出鈕之前有一行說明，講得出用途、保存多久與權利；
//   2. 入口就在那句話裡，而且是真的 `<a href="/privacy">`——沒有 JavaScript 時
//      仍走得到完整告知；
//   3. 有腳本時就地展開全文，讀完不必放棄填到一半的表單。
// 換回要人勾選、寫成同意，或只留頁尾連結，都會讓這裡紅。
refuseText(
  files.patientHtml,
  'id="privacy-consent"',
  'The booking form asks people to tick the privacy notice again; it informs, it does not collect consent.'
);
{
  const noticeEntry = files.patientHtml
    .replace(/\s+/g, ' ')
    .match(/<a[^>]*id="open-privacy-policy"[^>]*>/i);
  if (noticeEntry === null) {
    failures.push(
      'The draft-notice line has no #open-privacy-policy entry point, so the notice is only reachable from the footer.'
    );
  } else if (!/href="\/privacy"/i.test(noticeEntry[0])) {
    failures.push(
      'The draft-notice entry point is not a real link to /privacy, so with JavaScript unavailable there is no route to the notice at all.'
    );
  }
}
{
  const noticeLine = files.patientHtml.match(
    /<p class="privacy-line">[\s\S]*?<\/p>/i
  );
  if (noticeLine === null) {
    failures.push('The booking form has no privacy notice line.');
  } else {
    for (const marker of [
      '怎麼使用',
      '保存多久',
      '有哪些權利',
      '個人資料蒐集告知草稿'
    ])
      requireText(
        noticeLine[0],
        marker,
        `The privacy notice line no longer says: ${marker}`
      );
    refuseText(
      noticeLine[0],
      '同意',
      'The privacy notice line presents itself as consent.'
    );
    if (
      files.patientHtml.indexOf(noticeLine[0]) >
      files.patientHtml.indexOf('id="confirm-patient-booking"')
    )
      failures.push('The privacy notice line comes after the submit button.');
  }
}
requireText(
  files.patientClient,
  "import { openPolicyDialog } from './modules/policy-dialog.js'",
  'The booking form can no longer open the full policy in place, so reading it means abandoning a half-filled form.'
);
// 告知全文（OWNER-ANSWERS-2026-12-28）：十一節都要在，而且說的是系統真的在做的事。
// 只看讀者看到的字，標記與換行不算。換新的一版時，這些事實一件都不能漏。
const privacyText = files.privacyHtml
  .replace(new RegExp('<!--[\\s\\S]*?-->', 'g'), '')
  .replace(/<[^>]+>/g, '');
for (const [id, heading, facts] of [
  [
    's1',
    '一、誰在收您的資料',
    [
      '一森渼診所（登記全名：',
      '臺北市松山區光復北路 112 號 2 樓',
      '02-2577-1314',
      '0800-000-913',
      '門診時間看預約頁最下面'
    ]
  ],
  [
    's2',
    '二、為什麼要收',
    [
      '安排、更改和取消您的預約',
      '個人資料保護法第 19 條第 1 項第 2 款',
      '不會拿來發廣告',
      '〇六四',
      '〇六九',
      '〇九〇',
      '一三六'
    ]
  ],
  [
    's3',
    '三、我們會存哪些資料',
    [
      // 客人在預約頁填的（BOOKING-MINIMIZATION-2026-09-22）。
      '姓名、電話、出生月日（不收年份）',
      '國籍（本國或外國）',
      '選填，最多 120 字，請不要寫病情',
      // 系統與診所人員留下的。
      '初診或回診、看診項目，還有改期、取消、到診、沒來',
      '有沒有帶健保卡',
      '負責的諮詢師',
      '寫的備註和提醒',
      '打電話給您的結果：有接到、沒接到、要再打、不要再聯絡。不記談話內容',
      '誰在什麼時候改了哪一項',
      '適用哪一版告知、什麼時間、用什麼方式告知',
      '哪一位員工在什麼時候做了什麼，不寫您的姓名、電話、生日',
      '用電話和生日算出來的編號',
      '把電話和網路位址換成編號來數次數',
      '連線紀錄：時間、網路位址、瀏覽器種類',
      '我們不收身分證字號、居留證號、護照號碼、健保卡號、電子郵件和付款資料'
    ]
  ],
  [
    's4',
    '四、存多久',
    [
      '從最後一次預約的日期起 2 年',
      '封存的不會自動刪除',
      '從建立那天起 2 年，之後封存',
      '誰做了什麼的紀錄：3 年',
      '系統處理用的編號（不含姓名、電話）：大多 30 到 90 天就刪；少數只有代號的，跟著系統留著',
      '15 分鐘失效，再過 24 小時刪除',
      '擋掉亂試的次數：過期後刪除，通常在一天內',
      '連線紀錄：30 天',
      '7 天後從系統刪除',
      '每天的留 30 天，每週的留 14 週，每月的留 2 年',
      '您要求刪除時，除了法律上要保留的，我們會從系統和診所的預約日曆刪掉',
      '日曆的垃圾桶最多再留 30 天，備份照上面的時間慢慢消失',
      '會照刪除紀錄再刪一次'
    ]
  ],
  [
    's5',
    '五、放在哪裡',
    [
      '資料庫和備份放在臺灣',
      '由 Google 處理，可能經過或存放在臺灣以外的地方',
      '訊息留在那個平台'
    ]
  ],
  [
    's6',
    '六、誰看得到',
    [
      '診所的醫療和行政人員，依工作分權限',
      '診所委託、幫忙約診的人員',
      '診所委託、維護這套系統的人員',
      '只能照診所的指示處理',
      '除了法律規定，或您另外同意，不會給其他人',
      '標題有姓名、電話、出生月日、初診或回診、看診項目，和您寫的備註',
      '只有診所授權的人看得到',
      '標題會加上「已到診」「改期」「取消」或「爽約」',
      '需要回診但還沒約時，會另外放一格「待約」提醒'
    ]
  ],
  [
    's7',
    '七、您可以要求什麼',
    [
      '查詢或看自己的資料',
      '要一份副本',
      '補充或更正',
      '停止使用',
      '查詢和副本 1 週內回覆；更正、停止使用、刪除 30 天內回覆',
      '需要更久，會用書面告訴您原因，到時請您留下收信方式'
    ]
  ],
  [
    's8',
    '八、不提供會怎樣',
    [
      '姓名、電話、出生月日和國籍是預約一定要的，網路、電話、到櫃台都一樣',
      '不方便在網路上填，可以打電話或到櫃台，由診所人員代填',
      '想先告訴診所的話可以不填'
    ]
  ],
  [
    's9',
    '九、您的瀏覽器裡會留什麼',
    [
      '選到一半的看診項目和時段、避免重複送出的編號、查詢回診用的通行碼',
      '姓名、電話、生日和備註不會留在瀏覽器裡',
      '沒有廣告或追蹤用的 Cookie'
    ]
  ],
  [
    's10',
    '十、怎麼保護',
    ['刪除和匯出資料要再驗證一次', '萬一資料外洩，會依法通知您']
  ],
  ['s11', '十一、這一頁改了會怎樣', ['每一版都留著全文，上面寫版本和日期']]
]) {
  const section = files.privacyHtml.match(
    new RegExp(
      `<section\\b[^>]*aria-labelledby="${id}"[^>]*>([\\s\\S]*?)</section>`,
      'i'
    )
  )?.[1];
  if (section === undefined) {
    failures.push(`The privacy notice has no section ${id} (${heading}).`);
    continue;
  }
  requireText(
    section,
    `<h2 id="${id}">${heading}</h2>`,
    `The privacy notice section ${id} is no longer titled ${heading}.`
  );
  const text = section.replace(/<[^>]+>/g, '');
  for (const fact of facts)
    requireText(
      text,
      fact,
      `The privacy notice section ${id} (${heading}) no longer says: ${fact}.`
    );
}
// 負責人正式發布之前都是草稿：空格沒填、還沒公告，頁面要一直這樣說。
for (const marker of [
  '草稿，尚未生效',
  '本文為草稿',
  '不得作為診所的正式聲明引用'
])
  requireText(
    privacyText,
    marker,
    `The privacy page no longer says it is a draft: ${marker}.`
  );
// OWNER-ANSWERS-2026-12-27：線上預約不收需求標籤，告知不能再寫會收。
if (/需求標籤|本次門診需求/.test(files.privacyHtml))
  failures.push(
    'The privacy page lists a request tag that online booking never collects.'
  );
// 客人讀的字裡不放我們內部的代號。
for (const [code] of privacyText.matchAll(
  /\bD-\d{3}\b|asia-east1|\d-draft\b|privacy-v\d+/g
))
  failures.push(`The privacy page shows an internal code to readers: ${code}.`);
const patientInputPayload = files.patientClient.match(
  /function patientInput\(\)\s*\{([\s\S]*?)\n\}/
);
if (patientInputPayload === null) {
  failures.push('The patient identity/contact payload builder is missing.');
} else {
  for (const payloadField of ['name:', 'phone:', 'birthDate:', 'nationality:'])
    requireText(
      patientInputPayload[1],
      payloadField,
      `The patient identity/contact payload no longer carries: ${payloadField}`
    );
  // BOOKING-MINIMIZATION-2026-09-22：新預約不再收證件與健保卡意向。
  for (const removedField of ['nationalId', 'passportNumber', 'hasNhiCard'])
    refuseText(
      patientInputPayload[1],
      removedField,
      `The patient identity/contact payload collects ${removedField} again, which BOOKING-MINIMIZATION-2026-09-22 removed from new bookings.`
    );
}
const bookingPayload = files.patientClient.match(
  /body:\s*JSON\.stringify\(\{([\s\S]*?)origin:\s*'patient'[\s\S]*?\}\)/
);
if (bookingPayload === null) {
  failures.push('The patient booking payload is missing.');
} else {
  for (const payloadField of [
    'slotId:',
    'patient:',
    'bookingKind:',
    'itemIds:',
    'requestTags:',
    'patientNote:'
  ])
    requireText(
      bookingPayload[1],
      payloadField,
      `The patient booking payload no longer carries: ${payloadField}`
    );
  // 來源渠道與介紹人（第三人姓名）自 BOOKING-MINIMIZATION-2026-09-22 起不收。
  for (const removedField of ['sourceTags', 'referrerName'])
    refuseText(
      bookingPayload[1],
      removedField,
      `The patient booking payload collects ${removedField} again, which BOOKING-MINIMIZATION-2026-09-22 removed from new bookings.`
    );
}
requireText(
  files.errorHtml,
  'href="https://www.beauessence.com.tw/"',
  'The branded 404 home recovery no longer points at the existing clinic site.'
);
requireText(
  files.errorHtml,
  'href="/booking"',
  'The branded 404 no longer offers the public booking recovery path.'
);
requireText(
  files.errorHtml,
  '回到首頁',
  'The branded 404 is missing the home recovery control.'
);
requireText(
  files.errorHtml,
  '前往線上預約',
  'The branded 404 is missing the booking recovery control.'
);
refuseText(
  files.errorHtml,
  'href="/">',
  'The branded 404 home recovery again points at staff `/`.'
);
refuseText(
  files.errorHtml,
  'href="/staff"',
  'The branded 404 must not invent a staff-login recovery path.'
);
requireText(
  files.privacyHtml,
  'href="/booking"',
  'The policy page has no way back to the booking form.'
);
refuseText(
  files.privacyHtml,
  'notice-read',
  'The policy page sends a read state back again; the notice collects no acknowledgement.'
);
refuseText(
  files.patientClient,
  "url.searchParams.get('consent')",
  'The obsolete consent URL flag returned; the notice collects no acknowledgement.'
);
refuseText(
  files.privacyHtml,
  'href="/booking?consent=1"',
  'The policy page labels its return link as consent again.'
);
refuseText(
  files.patientClient,
  '已記錄您對個人資料蒐集告知的同意',
  'The UI again claims that formal consent was recorded even though no acceptance evidence is stored.'
);
requireText(
  files.apiClient,
  '需要先完成經核准的隱私告知流程才能繼續',
  'The shared API error no longer keeps the pending privacy flow neutral.'
);
refuseText(
  files.apiClient,
  '需要先同意最新的隱私政策才能繼續',
  'The shared API error again claims that a current policy consent exists.'
);
requireText(
  files.adminClient,
  "if (action === 'print_intake')",
  'The synthetic intake-print action is missing.'
);
requireText(
  files.adminClient,
  "sheet.innerHTML = '';",
  'The intake print leaves a complete identity document in the DOM after printing.'
);
// 儲存鍵只能有一份來源。抄成字面值時，SCHEMA_VERSION 一改就靜默失去跨分頁同步
// ——沒有錯誤、沒有紅字（v4→v5 當下就發生過）。
for (const [name, source] of [
  ['patient-app.js', files.patientClient],
  ['admin-bootstrap.js', files.adminClient]
]) {
  if (/'beauessence_synthetic_online_preview_v\d+'/.test(source)) {
    failures.push(
      `${name} hard-codes the storage key instead of importing it; it will silently stop matching when the schema version changes.`
    );
  }
}

// sitemap 的網址必須就是 patient.html 宣告的正規網址。
//
// 兩者不一致時不會有任何錯誤：搜尋引擎照樣收下 sitemap，然後發現它指的網址
// 自己宣告正規網址是別人，於是那一筆的權重被拆開或直接丟掉。這是那種「設定
// 看起來都有做」卻沒有效果的典型。
const canonicalOf = (source, label) => {
  const match = source.match(/<link\s+rel="canonical"\s+href="([^"]+)"/i);
  if (match === null) {
    failures.push(`${label} has no rel="canonical".`);
    return undefined;
  }
  return match[1];
};

// sitemap 與各頁 meta 用同一個正典發布判定：只有發布核准的頁面可以（且必須）
// 在列；未核准頁（例如 D-003 pending 的 privacy 草稿）出現即失敗。模板列的是
// 「開關打開時會發布」的集合，開關本身由建置控制。
const entrySources = {
  'patient.html': { source: files.patientHtml, label: '預約頁' },
  'privacy.html': { source: files.privacyHtml, label: '隱私權政策' }
};
const publishDecisions = publishDecisionsForInventory(
  PUBLIC_PAGE_INVENTORY,
  DECISION_REGISTER_TEXT,
  true
);
const publicPages = [];
for (const [entry, decision] of publishDecisions) {
  if (!decision.inSitemap) continue;
  const known = entrySources[entry];
  if (known === undefined) {
    failures.push(
      `${entry} 已發布核准，但 check-web-ui 沒有載入它的來源，無法驗證 sitemap；請先接線再放行。`
    );
    continue;
  }
  publicPages.push({
    canonical: canonicalOf(known.source, entry),
    label: known.label
  });
}
const sitemapLocations = [
  ...files.sitemap.matchAll(/<loc>([^<]+)<\/loc>/gi)
].map((match) => match[1]);

for (const { canonical, label } of publicPages) {
  if (canonical !== undefined && !sitemapLocations.includes(canonical)) {
    failures.push(
      `sitemap.xml does not list ${canonical} (${label}), so that page relies on being discovered by luck.`
    );
  }
}
// 反向一：sitemap 不得列出沒有任何頁面宣告為正規網址的位址。
const canonicals = publicPages
  .map((page) => page.canonical)
  .filter((value) => value !== undefined);
for (const location of sitemapLocations) {
  if (!canonicals.includes(location)) {
    failures.push(
      `sitemap.xml lists ${location}, which no page declares as its canonical; search engines will discard it.`
    );
  }
}
// 反向二：未核准頁不得出現在 sitemap。它沒有發布核准，列進去等於請搜尋引擎收錄草稿。
for (const [entry, decision] of publishDecisions) {
  if (decision.inSitemap) continue;
  const known = entrySources[entry];
  if (known === undefined) continue;
  const match = /<link\s+rel="canonical"\s+href="([^"]+)"/i.exec(known.source);
  if (match !== null && sitemapLocations.includes(match[1])) {
    failures.push(
      `sitemap.xml lists ${match[1]} (${known.label})，但 ${entry} 尚未發布核准；草稿不得請搜尋引擎收錄。`
    );
  }
}

// LAY-A1 安全區：每一頁連同它載入的樣式表一起看。日曆審核的樣式表不在 <link>
// 裡，而是 calendar-pilot-entry.js 在工作臺（index.html）上動態載入的。
const DYNAMIC_STYLESHEETS = { 'index.html': ['calendar-pilot.css'] };
const htmlPages = await Promise.all(
  (await readdir('apps/web/public'))
    .filter((file) => file.endsWith('.html'))
    .map(async (name) => ({
      name,
      html: await readFile(`apps/web/public/${name}`, 'utf8')
    }))
);
// 只讀頁面真的載入的樣式表；讀不到的留給 safeAreaPages 回報，不讓 gate 當掉。
const stylesheets = new Map();
for (const sheet of new Set([
  ...htmlPages.flatMap(({ html }) => linkedStylesheets(html)),
  ...Object.values(DYNAMIC_STYLESHEETS).flat()
]))
  try {
    stylesheets.set(sheet, await readFile(`apps/web/public/${sheet}`, 'utf8'));
  } catch {
    // 缺檔：由 safeAreaPages 回報為發現。
  }
const safeArea = safeAreaPages(htmlPages, stylesheets, DYNAMIC_STYLESHEETS);
failures.push(...safeArea.failures, ...reviewSafeArea(safeArea.pages));

// robots.txt 必須指向 sitemap，否則 sitemap 只有手動送交才會被發現。
if (!files.robots.includes('Sitemap:')) {
  failures.push('robots.txt does not point to a Sitemap.');
}

if (failures.length > 0) {
  console.error('Modular test-only UI guard failed:');
  for (const failure of failures) console.error(`- ${failure}`);
  process.exitCode = 1;
} else {
  console.log(
    'Modular test-only UI guard passed (permissions, published schedule, case flow, safety and accessibility).'
  );
}
