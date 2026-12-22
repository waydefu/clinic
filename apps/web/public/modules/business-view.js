import { taipeiTodayDate } from './taipei-time.js';
import { formatDateTime } from './ui-format.js';

const REAUTH_TIMEOUT_MS = 120_000;
const RETENTION_REASONS = Object.freeze([
  ['patient_request', '患者要求'],
  ['retention_expired', '保存期限已到'],
  ['duplicate_record', '重複紀錄'],
  ['other', '其他']
]);

const COMPLETENESS_LABELS = Object.freeze({
  complete: '完整',
  partial: '部分完整',
  unknown: '未知'
});
const USAGE_LABELS = Object.freeze({
  used: '這個月有使用',
  unused: '這個月沒有使用',
  insufficient_evidence: '資料不足，需人工確認'
});
const EXPORT_STATUS_LABELS = Object.freeze({
  ready: '可下載',
  exhausted: '下載次數已用完',
  expired: '已到期',
  revoked: '已撤銷',
  purge_pending: '檔案已到清除期限，尚未確認清除',
  purged: '檔案已清除'
});
const MILESTONE_STATUS_LABELS = Object.freeze({
  not_started: '尚未開始',
  in_progress: '進行中',
  ended: '已結束',
  awaiting_acknowledgement: '等待主管確認',
  acknowledged: '已確認',
  blocked: '條件未完成',
  scheduled: '已排定',
  active: '進行中',
  reached: '已達成'
});
const NO_PATIENT = '尚未選擇患者，請先用上面的「找患者」。';
const TARGET_CHANGED = '對象已變更，沒有送出，請重新選擇並確認。';
const CONTENT_CHANGED = '欄位內容已變更，沒有送出，請核對後再按一次。';
const REAUTH_PENDING =
  '正在重新登入…如果打開了 Google 視窗，完成後請回到「預約營運工作臺」這個分頁，輸入驗證碼。';
const TERMINATION_STATE_LABELS = Object.freeze({
  termination_pending: '合作終止通知進行中',
  controlled_retention: '受控保留期',
  manual_close_review: '已提交人工結案審查'
});
const TERMINATION_RECEIPT_LABELS = Object.freeze({
  data_return: '資料返還',
  controlled_copy_retention: '受控副本保存',
  backup_disposition: '備份處置',
  audit_disposition: '稽核紀錄處置',
  access_revocation: '帳號權限撤銷'
});

// Keep write keys while this module remains loaded so disposing and mounting
// the workbench again after a lost response retries the same operation. The
// map contains only transient payload fingerprints and opaque keys; it never
// stores reauthentication tokens.
const pendingWriteKeys = new Map();
let pendingWriteKeysCsrf;
const accessChangeTargets = new WeakMap();

function synchronizePendingWriteKeyScope(csrf) {
  const scope = typeof csrf === 'string' && csrf !== '' ? csrf : null;
  if (pendingWriteKeysCsrf === scope) return;
  pendingWriteKeys.clear();
  pendingWriteKeysCsrf = scope;
}

/** 這筆寫入動到誰：患者代碼，或合作終止個案（個案代碼在 action 裡）。 */
function writeTargets(fingerprint) {
  const [action, payload] = fingerprint.split('\u0000');
  // 個案代碼可以含「-」，回執種類不會；所以從兩端的固定字樣往中間取。
  const [, receipt, close] =
    /^termination-(?:receipt-(.+)-\w+|close-(.+))$/.exec(action) ?? [];
  const termination = receipt ?? close;
  return Object.entries(JSON.parse(payload))
    .filter(([name]) => /patientId$/i.test(name))
    .map(([, id]) => id)
    .concat(termination ?? []);
}

/**
 * 內容相同的重試沿用原鍵。換成同一對象的另一個操作時，先丟掉該對象其他待重試的
 * 鍵：對象狀態可能已經變了，之後再做那些操作是新的操作；沿用舊鍵只會讓伺服器回放
 * 舊結果，畫面說成功、實際上沒有執行。
 */
export function getBusinessWriteIdempotencyKey(action, payload, csrf) {
  synchronizePendingWriteKeyScope(csrf);
  const fingerprint = `${action}\u0000${JSON.stringify(payload)}`;
  const existing = pendingWriteKeys.get(fingerprint);
  if (existing) return existing;
  const targets = writeTargets(fingerprint);
  for (const pending of pendingWriteKeys.keys())
    if (writeTargets(pending).some((id) => targets.includes(id)))
      pendingWriteKeys.delete(pending);
  const key = globalThis.crypto.randomUUID().replaceAll('-', '');
  pendingWriteKeys.set(fingerprint, key);
  return key;
}

export function clearBusinessWriteIdempotencyKey(action, payload, csrf) {
  synchronizePendingWriteKeyScope(csrf);
  pendingWriteKeys.delete(`${action}\u0000${JSON.stringify(payload)}`);
}

export function clearBusinessWriteIdempotencyKeys() {
  pendingWriteKeys.clear();
  pendingWriteKeysCsrf = undefined;
}

/** Creates a one-shot parent cleanup for a permanently discarded workbench. */
export function createBusinessViewAccessInvalidationCleanup({
  isCurrent,
  resetDisposer,
  elements,
  restrictedDom,
  root,
  navLink
}) {
  let invalidated = false;
  return () => {
    if (invalidated || !isCurrent()) return false;
    invalidated = true;
    resetDisposer();
    for (const [id, element] of Object.entries(elements))
      if (element === root || root.contains(element)) delete elements[id];
    for (let index = restrictedDom.length - 1; index >= 0; index -= 1) {
      const element = restrictedDom[index];
      if (element === navLink || element === root || root.contains(element))
        restrictedDom.splice(index, 1);
    }
    return true;
  };
}

export function observeBusinessAccessChanges(target, storage) {
  const existing = accessChangeTargets.get(target);
  if (existing !== undefined) {
    existing.storage = storage;
    return;
  }
  const subscription = { storage };
  accessChangeTargets.set(target, subscription);
  target.addEventListener('beauessence:workbench-access-change', (event) => {
    const csrf = subscription.storage?.getItem('calPilotCsrf');
    if (
      event.detail?.authorized !== true ||
      typeof csrf !== 'string' ||
      csrf === ''
    ) {
      clearBusinessWriteIdempotencyKeys();
      return;
    }
    synchronizePendingWriteKeyScope(csrf);
  });
}

function customEvent(type, detail) {
  return new CustomEvent(type, { detail });
}

/** Requests a fresh token without persisting it. The popup request is dispatched
 * before this function returns, preserving the user's click activation.
 * @param {{ timeoutMs?: number, signal?: AbortSignal,
 *   target?: Window & typeof globalThis }} [options] */
export function requestFreshIdToken({
  timeoutMs = REAUTH_TIMEOUT_MS,
  signal,
  target = globalThis.window
} = {}) {
  if (target === undefined)
    return Promise.reject(new Error('重新登入功能目前無法使用'));
  const requestId = globalThis.crypto.randomUUID();
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      globalThis.clearTimeout(timer);
      target.removeEventListener('beauessence:reauth-result', onResult);
      signal?.removeEventListener('abort', onAbort);
    };
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      callback(value);
    };
    const cancelProviderRequest = () =>
      target.dispatchEvent(
        customEvent('beauessence:reauth-cancel', { requestId })
      );
    const onResult = (event) => {
      if (event.detail?.requestId !== requestId) return;
      if (
        typeof event.detail.idToken === 'string' &&
        event.detail.idToken !== ''
      )
        finish(resolve, event.detail.idToken);
      else finish(reject, new Error(event.detail.error ?? '重新登入未完成'));
    };
    const onAbort = () => {
      cancelProviderRequest();
      finish(reject, new Error('重新登入已取消'));
    };
    const timer = globalThis.setTimeout(() => {
      cancelProviderRequest();
      finish(reject, new Error('重新登入逾時'));
    }, timeoutMs);

    target.addEventListener('beauessence:reauth-result', onResult);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted === true) {
      onAbort();
      return;
    }
    target.dispatchEvent(
      customEvent('beauessence:reauth-request', { requestId })
    );
  });
}

/** Shared same-origin API boundary for this tab. No token is persisted. */
export async function requestBusinessApi(
  path,
  {
    method = 'GET',
    body,
    reauthToken,
    signal,
    fetchImpl = globalThis.fetch,
    storage = globalThis.sessionStorage,
    target = globalThis.window,
    responseType = 'json',
    onResponse
  } = {}
) {
  const csrf = storage?.getItem('calPilotCsrf');
  if (typeof csrf !== 'string' || csrf === '')
    throw new Error('商務與驗收需連線診所測試伺服器才能使用。');

  const verb = method.toUpperCase();
  const headers = {
    Accept: responseType === 'text' ? 'text/csv' : 'application/json'
  };
  if (verb !== 'GET') {
    headers['Content-Type'] = 'application/json';
    headers['X-CSRF-Token'] = csrf;
  }
  if (typeof reauthToken === 'string' && reauthToken !== '')
    headers['x-reauth-id-token'] = reauthToken;

  const response = await fetchImpl(path, {
    method: verb,
    credentials: 'same-origin',
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ...(signal === undefined ? {} : { signal })
  });
  const raw =
    responseType === 'text'
      ? await response.text()
      : await response.json().catch(() => ({}));
  if (!response.ok) {
    let errorBody = raw;
    if (typeof raw === 'string') {
      try {
        errorBody = JSON.parse(raw || '{}');
      } catch {
        errorBody = {};
      }
    }
    const error = new Error(errorBody?.error?.message ?? '目前無法完成操作。');
    Object.assign(error, {
      status: response.status,
      code: errorBody?.error?.code
    });
    // 伺服器不收這個再驗證 token：通知日曆端橋接丟掉沿用中的那一份。
    if (errorBody?.error?.code === 'AUTHENTICATION_REQUIRED')
      target?.dispatchEvent(customEvent('beauessence:reauth-discard', {}));
    throw error;
  }
  onResponse?.(response);
  return responseType === 'text' ? { response, content: raw } : raw;
}

/**
 * One page of the manual-review list. The server's body stays `{ patients }`;
 * the next page's cursor is the `x-next-cursor` response header, absent on the
 * last page.
 */
export async function requestPendingDeletionPage(api, cursor) {
  let next;
  const data = await api(
    '/v1/business-delivery/retention/pending-deletion' +
      (cursor === undefined ? '' : `?cursor=${encodeURIComponent(cursor)}`),
    {
      onResponse: (response) => {
        next = response?.headers?.get?.('x-next-cursor') || undefined;
      }
    }
  );
  return { patients: data.patients, next };
}

function element(tag, className, label) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (label !== undefined) node.textContent = label;
  return node;
}

function button(label, className = 'button button-secondary', type = 'button') {
  const node = element('button', className, label);
  node.type = type;
  return node;
}

function makeField(labelText, control, hint) {
  const label = element('label');
  label.append(document.createTextNode(labelText), control);
  if (hint) {
    const note = element('span', 'section-description', hint);
    label.append(note);
  }
  return label;
}

function input(type, name, options = {}) {
  const node = document.createElement('input');
  node.type = type;
  node.name = name;
  node.required = options.required ?? true;
  if (options.value) node.value = options.value;
  if (options.autocomplete) node.autocomplete = options.autocomplete;
  if (name === 'evidenceRef')
    Object.assign(node, {
      placeholder: '例：ACC-20261214',
      pattern: '([0-9A-Za-z_]|-)+',
      title: '只限英數字、- 與 _'
    });
  return node;
}

// 證據編號是使用者自己的文件編號，不是系統代碼。
const EVIDENCE_LABEL = '證據編號（收據或簽收單上的編號）';
const NO_CASE = '請先從清單選一個合作個案。';

const holdLabel = (p) =>
  p.legalHold ? '法律保全：已設定' : '法律保全：未設定';

// 標題只用伺服器給的顯示文字；沒有就用 title（ADR-0010：封存清單不顯示姓名或代碼）。
function patientCard(patient, lines, label, onPick, title = '患者') {
  const item = element('article', 'event-panel');
  item.append(
    element('strong', '', patient.label ?? title),
    ...lines.map((line) => element('p', '', line))
  );
  const pick = button(label);
  pick.addEventListener('click', onPick);
  item.append(pick);
  return item;
}

function reasonSelect(name, omit = []) {
  const select = document.createElement('select');
  select.name = name;
  select.required = true;
  for (const [value, label] of RETENTION_REASONS) {
    if (omit.includes(value)) continue;
    const option = element('option', '', label);
    option.value = value;
    select.append(option);
  }
  return select;
}

function dateLabel(value) {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? '日期無法判讀' : formatDateTime(parsed);
}

// 封存時間到秒：清單改為「第 N 位」後，這是辨識同一分鐘封存兩人的唯一線索。
function dateLabelSeconds(value) {
  // 台北與 UTC 只差整數小時，秒數相同，不必另立一個格式化。
  const parsed = Date.parse(value);
  return Number.isNaN(parsed)
    ? dateLabel(value)
    : `${dateLabel(value)}:${new Date(parsed).toISOString().slice(17, 19)}`;
}

/** 同一份資料重疊讀取時只認最後一次：讀取前呼叫，回傳「這次仍是最新的嗎」。 */
export function createLatestGuard() {
  let latest = 0;
  return () => {
    const turn = ++latest;
    return () => turn === latest;
  };
}

// 與伺服器列表的上限一致；達到時畫面註明只顯示最近這幾筆。
const TERMINATION_LIST_LIMIT = 20;

// 月用量：兩個大數字（預約建立數、員工人數），其餘一兩句話。不顯示任何金額。
function monthStatus(data) {
  const box = element('div', 'st-month');
  const figures = element('div', 'st-figures');
  for (const [value, caption] of [
    [data.bookingCreatedCount, '筆新建的預約'],
    [data.uniqueStaffUsers, '個員工帳號']
  ]) {
    const item = element('div');
    item.append(
      element('span', 'st-figure', String(value)),
      element('span', '', caption)
    );
    figures.append(item);
  }
  box.append(
    figures,
    element(
      'p',
      '',
      `${String(data.month).replace('-', ' 年 ')} 月，${USAGE_LABELS[data.usageClassification] ?? '需人工確認'}。資料${COMPLETENESS_LABELS[data.completeness] ?? '未知'}。`
    ),
    element(
      'p',
      'st-mute',
      `${data.scope === 'internal_synthetic' ? '測試資料' : '正式資料'}，${dateLabel(data.lockedAt)} 定案`
    )
  );
  return box;
}

function milestoneText(value) {
  const status = MILESTONE_STATUS_LABELS[value.status] ?? '狀態需人工確認';
  if (value.startDate && value.endExclusiveDate)
    return `${status} · ${value.startDate} 至 ${value.endExclusiveDate}（不含）`;
  const date =
    value.startDate ??
    value.endExclusiveDate ??
    value.launchDate ??
    value.checkpointDate ??
    value.acknowledgedDate;
  return date ? `${status} · ${date}` : status;
}

// 伺服器的安全訊息（含中文）原樣顯示；瀏覽器英文原文（Failed to fetch）換成
// 一句白話中文。不 import api-client.js：它會把整串依賴拉進延後載入的商務分頁。
function reportError(error) {
  const message = typeof error?.message === 'string' ? error.message : '';
  if (/[一-鿿]/.test(message)) return message;
  return error?.name === 'TypeError' || error?.name === 'TimeoutError'
    ? '連線失敗，請稍後再試。'
    : '操作未完成，請稍後再試。';
}

/** 等待重新登入時欄位仍可編輯：送出前內容要與按下時相同，否則不送。 */
const unchangedSince = (readPayload, payload) => ({
  stillValid: () => JSON.stringify(readPayload()) === JSON.stringify(payload),
  changedMessage: CONTENT_CHANGED
});

/**
 * 商務寫入流程。writeLock 由整個分頁共用，同一時間只會有一筆寫入；失敗時保留
 * 冪等鍵並放開按鈕，重試沿用同一份 payload 與鍵，但每次都重新要求新的再驗證 token。
 *
 * 等待重新登入時畫面仍可操作。stillValid 在拿到驗證後、呼叫 API 前檢查畫面上的
 * 對象仍是按下時那一個；不是就不送出。這時鍵也保留：鍵綁定含對象的 payload，別人
 * 用不到；若同一對象先前有一次送出沒收到回應，清掉反而會讓重試變成第二次操作。
 */
export function createBusinessWriteRunner({
  writeLock,
  isViewActive,
  nextKey,
  clearKey,
  setStatus,
  api,
  target,
  loadPendingDeletion,
  requestToken = requestFreshIdToken,
  describeError = reportError,
  getStepUp = () => undefined
}) {
  return async (
    control,
    action,
    path,
    payload,
    {
      reauthenticate = false,
      refresh = false,
      stillValid = () => true,
      changedMessage = TARGET_CHANGED,
      responseLabel = () => '操作已完成。'
    } = {}
  ) => {
    if (!isViewActive() || writeLock.controller) return;
    if (Object.entries(payload).some(([k, v]) => /Id$/.test(k) && v === ''))
      return setStatus('請先選好對象（用「找患者」或清單選取）。', 'error');
    const controller = new AbortController();
    writeLock.controller = controller;
    control.disabled = true;
    // 新模式（伺服器確定是 server）：敏感操作問 6 位數驗證碼，不開 Google 視窗。
    // 還沒查到模式或舊模式：照舊。
    // 驗證碼模組只在新模式載入；還沒載入（舊模式、還沒查到）就照舊。
    const stepUp = getStepUp();
    const askCode = reauthenticate && stepUp?.serverMode;
    const googleReauth = reauthenticate && !askCode;
    setStatus(googleReauth ? REAUTH_PENDING : '正在送出…');
    let settled = false;
    try {
      // This is deliberately the first asynchronous operation. The request
      // event reaches Firebase synchronously from the user's submit gesture.
      const reauthToken = googleReauth
        ? await requestToken({ target, signal: controller.signal })
        : undefined;
      if (!isViewActive() || controller.signal.aborted) return false;
      if (!stillValid()) {
        setStatus(changedMessage, 'error');
        settled = true;
        return false;
      }
      // 真的要送出才取鍵：取消重新登入時，不丟掉前一次待重試的鍵。
      const body = { idempotencyKey: nextKey(action, payload), ...payload };
      const send = () =>
        api(path, {
          method: 'POST',
          body,
          signal: controller.signal,
          ...(reauthToken === undefined ? {} : { reauthToken })
        });
      // 新模式：先問驗證碼（對話框蓋住整頁，問的時候改不了表單），再送出；伺服器說
      // 還沒驗證（剛好到期等）就再問一次，用同一個鍵再送一次。
      const result = await (stepUp?.guard(send, {
        signal: controller.signal,
        ask: askCode,
        say: setStatus
      }) ?? send());
      if (!isViewActive() || controller.signal.aborted) return false;
      clearKey(action, payload);
      setStatus(responseLabel(result), 'success');
      settled = true;
      if (refresh) await loadPendingDeletion();
      return result;
    } catch (error) {
      if (!controller.signal.aborted) {
        setStatus(describeError(error), 'error');
        settled = true;
      }
      return false;
    } finally {
      if (writeLock.controller === controller) writeLock.controller = undefined;
      control.disabled = false;
      // 按鈕停用、驗證碼框關閉都會讓焦點掉到頁面最前面；使用者沒有自己移走才還回去。
      const doc = control.ownerDocument;
      if (
        isViewActive() &&
        control.isConnected &&
        doc?.activeElement === doc?.body
      )
        control.focus({ preventScroll: true });
      // 中途取消（例如關掉重新登入）時，「正在送出…」不可一直留著（F-1201-15）。
      if (!settled) setStatus('');
    }
  };
}

export const MILESTONE_NOT_FOR_MAINTAINER = '這一步由診所主管確認。';

/** 確認正式上線與尾款只有主管；維護者（system_admin）只看進度
 * （MAINTAINER-ROLE-2026-12-15，伺服器同樣拒絕）。 */
export function canAcknowledgeMilestones(role) {
  return role !== 'system_admin';
}

/** Mounts the business workbench. A missing C1 CSRF token is a strict
 * no-network mode and leaves only the unavailable message visible. */
export function initializeBusinessView({
  root = document.querySelector('#business-section'),
  authorized = () => true,
  storage = globalThis.sessionStorage,
  target = globalThis.window,
  fetchImpl = globalThis.fetch,
  onAccessInvalidated = () => {},
  // 驗證碼模組由工作臺判斷模式後交過來：它是整個工作臺共用的（刪除預約也用），
  // 不算在商務分頁自己的延後載入裡。交來 undefined 就照舊（舊模式）。
  loadStepUp = async () => undefined
} = {}) {
  if (!root || !root.isConnected || !authorized()) return () => {};
  // 分頁膠囊與大數字的樣式放在設定頁那份樣式表；打開用量與匯出時才載入。
  const head = root.ownerDocument?.head;
  if (head && !head.querySelector('link[data-business-styles]')) {
    const sheet = root.ownerDocument.createElement('link');
    sheet.rel = 'stylesheet';
    sheet.href = '../workbench-settings.css';
    sheet.dataset.businessStyles = '';
    head.append(sheet);
  }
  observeBusinessAccessChanges(target, storage);
  const availability = root.querySelector('#business-availability');
  const content = root.querySelector('#business-content');
  const csrf = storage?.getItem('calPilotCsrf');
  synchronizePendingWriteKeyScope(csrf);
  const navLink = target.document.querySelector(
    '[data-workspace-nav][href="#business-section"]'
  );
  if (typeof csrf !== 'string' || csrf === '') {
    let invalidated = false;
    let listenerRemoved = false;
    const removeAccessChangeListener = () => {
      if (listenerRemoved) return;
      listenerRemoved = true;
      target.removeEventListener(
        'beauessence:workbench-access-change',
        onAccessChange
      );
    };
    const onAccessChange = (event) => {
      if (event.detail?.authorized === true) return;
      if (invalidated) return;
      invalidated = true;
      removeAccessChangeListener();
      root.remove();
      navLink?.remove();
      target.history.replaceState(null, '', '#overview');
      onAccessInvalidated();
    };
    target.addEventListener(
      'beauessence:workbench-access-change',
      onAccessChange
    );
    return removeAccessChangeListener;
  }

  if (!availability || !content) return () => {};

  const heading = root.querySelector('#business-heading');
  heading.classList.remove('visually-hidden');
  // 載入完成：清掉 admin-bootstrap 寫的「正在載入…」，不只是隱藏（F-1201-15）。
  availability.textContent = '';
  availability.hidden = true;
  content.hidden = false;
  let disposed = false;
  let accessInvalidationNotified = false;
  // 所有寫入（含建立匯出）共用這一把鎖：同一時間只會有一筆進行中。
  const writeLock = { controller: undefined };
  const activeDownloadControllers = new Set();
  const viewController = new AbortController();
  const status = element('p', 'form-status');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');

  const stopPending = () => {
    writeLock.controller?.abort();
    writeLock.controller = undefined;
    for (const controller of activeDownloadControllers) controller.abort();
    activeDownloadControllers.clear();
    viewController.abort();
  };
  const isCurrentSession = () =>
    storage?.getItem('calPilotCsrf') === csrf &&
    typeof csrf === 'string' &&
    csrf !== '';
  const isViewActive = () =>
    !disposed &&
    !viewController.signal.aborted &&
    authorized() &&
    isCurrentSession();
  const setStatus = (message, state = 'info') => {
    status.textContent = message;
    status.dataset.state = state;
  };
  const api = (path, options = {}) =>
    requestBusinessApi(path, {
      ...options,
      signal: options.signal ?? viewController.signal,
      storage,
      target,
      fetchImpl
    });
  const nextKey = (action, payload) =>
    getBusinessWriteIdempotencyKey(action, payload, csrf);
  const clearKey = (action, payload) =>
    clearBusinessWriteIdempotencyKey(action, payload, csrf);
  // 員工驗證碼（STAFF-STEP-UP-2026-12-17）：工作臺只在新模式（或負責人給的設定連結）
  // 交來驗證碼模組；舊模式什麼都不載入，畫面與流程照舊。
  let stepUpView;
  loadStepUp()
    .then((module) => {
      if (module && isViewActive())
        stepUpView = module.attachStaffStepUp({
          content,
          target,
          signal: viewController.signal,
          isActive: isViewActive,
          say: setStatus,
          requestToken: requestFreshIdToken
        });
    })
    .catch(() => {});
  const runWrite = createBusinessWriteRunner({
    writeLock,
    isViewActive,
    nextKey,
    clearKey,
    setStatus,
    api,
    target,
    loadPendingDeletion,
    getStepUp: () => stepUpView?.stepUp
  });

  const headingRow = element('div', 'section-heading');
  headingRow.append(heading);
  const monthPanel = element('article', 'event-panel');
  monthPanel.append(element('h3', '', '月用量'));
  const monthForm = document.createElement('form');
  monthForm.className = 'filter-bar';
  const monthInput = input('month', 'month', {
    value: taipeiTodayDate().slice(0, 7)
  });
  const monthSubmit = button('查看月報', 'button button-primary', 'submit');
  monthForm.append(makeField('月份', monthInput), monthSubmit);
  const monthOutput = element('div', 'st-month', '選擇月份以查看月用量。');
  monthPanel.append(monthForm, monthOutput);

  const milestonePanel = element('article', 'event-panel');
  milestonePanel.append(element('h3', '', '里程碑與驗收'));
  const milestoneOutput = element('div', 'card-list');
  const milestoneForms = element('div', 'card-list');
  milestonePanel.append(milestoneOutput, milestoneForms);

  const exportPanel = element('article', 'event-panel');
  exportPanel.append(element('h3', '', '預約 CSV 匯出'));
  exportPanel.append(
    element(
      'p',
      'section-description',
      '只匯出預約欄位，不含操作紀錄。下載有次數和期限。'
    )
  );
  const exportForm = document.createElement('form');
  exportForm.className = 'filter-bar';
  const exportFrom = input('date', 'from');
  const exportTo = input('date', 'to');
  const exportSubmit = button(
    '重新登入並建立匯出',
    'button button-primary',
    'submit'
  );
  exportForm.append(
    makeField('起始日期（台北）', exportFrom),
    makeField('結束日期（台北）', exportTo),
    exportSubmit
  );
  const exportList = element('div', 'card-list');
  const earlierExports = element('div', 'card-list');
  exportPanel.append(exportForm, exportList, earlierExports);

  const retentionPanel = element('article', 'event-panel');
  retentionPanel.append(element('h3', '', '封存與保存管理'));
  retentionPanel.append(
    element(
      'p',
      'section-description',
      '封存後清單上看不到，隨時可以復原；系統不會自動刪除。永久刪除不能復原，設了法律保全的不能刪。封存與永久刪除要重新登入。'
    )
  );
  const retentionForms = element('div', 'card-list');
  const pendingHeader = element('div', 'list-section-heading');
  pendingHeader.append(element('h4', '', '待永久刪除清單'));
  const refreshPending = button('重新整理清單');
  pendingHeader.append(refreshPending);
  const pendingSummary = element('p', 'result-summary', '尚未載入清單。');
  const pendingList = element('div', 'card-list');
  const pendingMore = button('載入更多');
  pendingMore.hidden = true;
  retentionPanel.append(
    retentionForms,
    pendingHeader,
    pendingSummary,
    pendingList,
    pendingMore
  );

  const terminationPanel = element('article', 'event-panel');
  terminationPanel.append(element('h3', '', '合作終止與資料返還'));
  terminationPanel.append(
    element(
      'p',
      'section-description',
      '送交結案只會進入人工審查，不會停止服務或刪資料。帳號撤權仍須由人員實際操作並核對。'
    )
  );
  const noticeForm = document.createElement('form');
  noticeForm.className = 'filter-bar';
  const noticeDate = input('date', 'noticeDate', { value: taipeiTodayDate() });
  noticeDate.readOnly = true;
  const noticeSubmit = button(
    '重新登入並開啟終止通知',
    'button button-primary',
    'submit'
  );
  noticeForm.append(makeField('通知日期（台北）', noticeDate), noticeSubmit);
  const terminationListHeader = element('div', 'list-section-heading');
  terminationListHeader.append(element('h4', '', '進行中的合作個案'));
  const refreshTerminations = button('重新整理清單');
  terminationListHeader.append(refreshTerminations);
  const terminationListSummary = element(
    'p',
    'result-summary',
    '尚未載入清單。'
  );
  const terminationList = element('div', 'card-list');
  const terminationOutput = element('div', 'card-list');
  const acknowledgmentForm = document.createElement('form');
  acknowledgmentForm.className = 'filter-bar';
  const receiptKind = document.createElement('select');
  receiptKind.name = 'receiptKind';
  for (const [kind, label] of [
    ['data_return', '資料返還'],
    ['backup_disposition', '備份處置'],
    ['audit_disposition', '稽核紀錄處置'],
    ['access_revocation', '帳號權限撤銷']
  ]) {
    const option = element('option', '', label);
    option.value = kind;
    receiptKind.append(option);
  }
  const evidenceRef = input('text', 'evidenceRef', { autocomplete: 'off' });
  const recentExports = document.createElement('select');
  recentExports.name = 'recentExport';
  const exportField = element('div', 'field-group');
  exportField.append(
    makeField('已簽收的匯出（只列最近 10 筆）', recentExports)
  );
  const evidenceField = makeField(`人工核對${EVIDENCE_LABEL}`, evidenceRef);
  const acknowledgmentSubmit = button(
    '重新登入並記錄確認',
    'button button-primary',
    'submit'
  );
  // 兩個表單都寫明對象，多案並列時才不會送錯。
  const caseLines = [1, 2].map(() => element('p', 'result-summary', NO_CASE));
  acknowledgmentForm.append(
    caseLines[0],
    makeField('確認項目', receiptKind),
    exportField,
    evidenceField,
    acknowledgmentSubmit
  );
  const closeForm = document.createElement('form');
  closeForm.className = 'filter-bar';
  const closeSubmit = button(
    '重新登入並送交結案審查',
    'button button-danger-outline',
    'submit'
  );
  closeForm.append(caseLines[1], closeSubmit);
  terminationPanel.append(
    noticeForm,
    terminationListHeader,
    terminationListSummary,
    terminationList,
    terminationOutput,
    acknowledgmentForm,
    closeForm
  );

  // 一次只顯示一塊：分頁膠囊切換，網址的 biz 參數記住停在哪一頁（重新整理後還在）。
  const layout = element('div', 'st-biz');
  const TABS = [
    ['use', '月用量', monthPanel],
    ['ms', '驗收', milestonePanel],
    ['ex', '匯出預約', exportPanel],
    ['arc', '封存與刪除', retentionPanel],
    ['ter', '合作終止', terminationPanel]
  ];
  const tabRow = element('div', 'st-chips');
  tabRow.setAttribute('role', 'group');
  tabRow.setAttribute('aria-label', '分頁');
  const tabButtons = TABS.map(([key, label, panel]) => {
    const tab = button(label, 'st-chip');
    tab.dataset.businessTab = key;
    tab.addEventListener('click', () => showTab(key));
    panel.dataset.businessPanel = key;
    return tab;
  });
  function showTab(key) {
    TABS.forEach(([name, , panel], index) => {
      panel.hidden = name !== key;
      tabButtons[index].setAttribute('aria-pressed', String(name === key));
    });
    try {
      const url = new URL(target.location.href);
      if (url.searchParams.get('biz') !== key) {
        url.searchParams.set('biz', key);
        target.history.replaceState(
          target.history.state,
          '',
          `${url.pathname}${url.search}${url.hash}`
        );
      }
    } catch {
      // 沒有網址可寫（測試用的假視窗）就只切換畫面。
    }
  }
  tabRow.append(...tabButtons);
  layout.append(...TABS.map(([, , panel]) => panel));
  content.replaceChildren(headingRow, tabRow, status, layout);
  let firstTab = 'use';
  try {
    const asked = new URL(target.location.href).searchParams.get('biz');
    if (TABS.some(([name]) => name === asked)) firstTab = asked;
  } catch {
    // 同上：用預設的月用量。
  }
  showTab(firstTab);

  const loadMonth = async () => {
    monthSubmit.disabled = true;
    monthOutput.textContent = '正在載入月報…';
    try {
      const data = await api(
        `/v1/business-delivery/monthly-usage?month=${encodeURIComponent(monthInput.value)}`
      );
      if (!disposed) monthOutput.replaceChildren(monthStatus(data));
    } catch (error) {
      if (!disposed) monthOutput.textContent = reportError(error);
    } finally {
      monthSubmit.disabled = false;
    }
  };

  const loadMilestones = async () => {
    milestoneOutput.replaceChildren(element('li', '', '正在載入里程碑…'));
    try {
      const data = await api('/v1/business-delivery/milestones');
      if (disposed) return;
      const rows = [
        ['試營運', data.trial],
        ['正式上線', data.formalLaunch],
        ['正式營運', data.formalOperation],
        ['尾款', data.finalPayment],
        ['維護期', data.maintenance]
      ];
      milestoneOutput.replaceChildren(
        ...rows.map(([label, value]) => {
          const item = element('article', 'event-panel');
          item.append(
            element('h4', '', label),
            element('p', '', milestoneText(value))
          );
          return item;
        })
      );
      milestoneForms.replaceChildren();
      const mayAcknowledge = canAcknowledgeMilestones(
        storage?.getItem('calPilotRole')
      );
      if (
        !mayAcknowledge &&
        (data.formalLaunch.status === 'awaiting_acknowledgement' ||
          data.finalPayment.status === 'awaiting_acknowledgement')
      )
        milestoneForms.append(element('p', '', MILESTONE_NOT_FOR_MAINTAINER));
      if (
        mayAcknowledge &&
        data.formalLaunch.status === 'awaiting_acknowledgement'
      ) {
        const form = document.createElement('form');
        form.className = 'filter-bar';
        const launchDate = input('date', 'launchDate');
        const evidenceRef = input('text', 'evidenceRef', {
          autocomplete: 'off'
        });
        const submit = button(
          '重新登入並確認正式上線日',
          'button button-primary',
          'submit'
        );
        form.append(
          makeField('正式上線日', launchDate),
          makeField(EVIDENCE_LABEL, evidenceRef),
          submit
        );
        form.addEventListener('submit', async (event) => {
          event.preventDefault();
          const readPayload = () => ({
            expectedVersion: data.revision,
            evidenceRef: evidenceRef.value,
            launchDate: launchDate.value
          });
          const payload = readPayload();
          if (
            await runWrite(
              submit,
              'formal_launch',
              '/v1/business-delivery/milestones/formal_launch/acknowledgements',
              payload,
              {
                reauthenticate: true,
                ...unchangedSince(readPayload, payload),
                responseLabel: () =>
                  `正式上線日已確認：${payload.launchDate}（證據 ${payload.evidenceRef}）。`
              }
            )
          )
            await loadMilestones();
        });
        milestoneForms.append(form);
      }
      if (
        mayAcknowledge &&
        data.finalPayment.status === 'awaiting_acknowledgement'
      ) {
        const form = document.createElement('form');
        form.className = 'filter-bar';
        const evidenceRef = input('text', 'evidenceRef', {
          autocomplete: 'off'
        });
        const submit = button(
          '重新登入並確認尾款',
          'button button-primary',
          'submit'
        );
        form.append(makeField(`尾款${EVIDENCE_LABEL}`, evidenceRef), submit);
        form.addEventListener('submit', async (event) => {
          event.preventDefault();
          const readPayload = () => ({
            expectedVersion: data.revision,
            evidenceRef: evidenceRef.value
          });
          const payload = readPayload();
          if (
            await runWrite(
              submit,
              'final_payment',
              '/v1/business-delivery/milestones/final_payment/acknowledgements',
              payload,
              {
                reauthenticate: true,
                ...unchangedSince(readPayload, payload),
                responseLabel: () =>
                  `尾款已確認（證據 ${payload.evidenceRef}）。`
              }
            )
          )
            await loadMilestones();
        });
        milestoneForms.append(form);
      }
    } catch (error) {
      milestoneOutput.replaceChildren(
        element('p', 'form-status', reportError(error))
      );
    }
  };

  const updateExportCard = (card, job) => {
    card.querySelector('[data-export-status]').textContent =
      EXPORT_STATUS_LABELS[job.status] ?? '狀態需人工確認';
    card.querySelector('[data-export-summary]').textContent =
      `${job.from} 至 ${job.to} · ${job.rowCount} 列 · 剩餘 ${job.downloadsRemaining} 次下載 · 約 ${Math.max(1, Math.round(job.byteLength / 1024))} KB · 下載期限 ${dateLabel(job.downloadExpiresAt)} · 清除期限 ${dateLabel(job.purgeAt)}`;
    card.querySelector('[data-export-hash]').textContent = job.sha256;
    const download = card.querySelector('[data-export-download]');
    download.hidden = job.status !== 'ready' || job.downloadsRemaining === 0;
    const revoke = card.querySelector('[data-export-revoke]');
    revoke.hidden = !['ready', 'exhausted'].includes(job.status);
  };

  // 之前建立的匯出只列名稱與狀態，按「開啟」才讀那一筆；已經有卡片的不再列。
  const openedExports = new Set();
  const exportRows = new Map();
  const exportRow = (job) => {
    const row = element('div', 'actions');
    const label = element('span', '', job.label);
    const open = button('開啟');
    row.append(label, open);
    open.addEventListener('click', async () => {
      open.disabled = true;
      label.textContent = job.label;
      try {
        const found = await api(
          `/v1/business-delivery/exports/${encodeURIComponent(job.exportId)}`
        );
        if (disposed || openedExports.has(job.exportId)) return;
        const card = makeExportCard(found);
        exportList.append(card);
        // 這一列連同按鈕已經移除，焦點接到新卡片。
        card.tabIndex = -1;
        card.focus();
      } catch {
        const failed = `${job.label}：讀取失敗，請再按一次「開啟」。`;
        label.textContent = failed;
        if (!disposed) setStatus(failed, 'error');
      } finally {
        open.disabled = false;
      }
    });
    const relabel = (next) => {
      job.label = next;
      label.textContent = next;
    };
    return { row, relabel };
  };
  const showExportRows = (jobs) => {
    const rows = jobs
      .filter((job) => !openedExports.has(job.exportId))
      .map((job) => {
        const known = exportRows.get(job.exportId) ?? exportRow(job);
        exportRows.set(job.exportId, known);
        known.relabel(job.label);
        return known.row;
      });
    earlierExports.replaceChildren(...rows);
  };

  const makeExportCard = (job) => {
    openedExports.add(job.exportId);
    exportRows.get(job.exportId)?.row.remove();
    const card = element('article', 'event-panel');
    const heading = element('h4', '', '匯出工作');
    const state = element(
      'p',
      'status-chip',
      EXPORT_STATUS_LABELS[job.status] ?? '狀態需人工確認'
    );
    state.dataset.exportStatus = '';
    const summary = element('p', '', '');
    summary.dataset.exportSummary = '';
    // 64 碼雜湊只有技術人員核對檔案時用得到，預設收合（F-1201-14）。
    const hash = element('p', 'code', '');
    hash.dataset.exportHash = '';
    const verify = element('details', 'export-verify');
    verify.append(element('summary', '', '檔案驗證碼（技術人員用）'), hash);
    const actions = element('div', 'actions');
    const refresh = button('查詢狀態');
    const download = button('下載 CSV', 'button button-primary');
    download.dataset.exportDownload = '';
    const revoke = button('撤銷匯出', 'button button-danger-outline');
    revoke.dataset.exportRevoke = '';
    actions.append(refresh, download, revoke);
    card.append(heading, state, summary, verify, actions);
    updateExportCard(card, job);
    refresh.addEventListener('click', async () => {
      refresh.disabled = true;
      try {
        const next = await api(
          `/v1/business-delivery/exports/${encodeURIComponent(job.exportId)}`
        );
        Object.assign(job, next);
        updateExportCard(card, job);
        setStatus('匯出狀態已更新。', 'success');
      } catch (error) {
        setStatus(reportError(error), 'error');
      } finally {
        refresh.disabled = false;
      }
    });
    download.addEventListener('click', async () => {
      if (!isViewActive()) return;
      const controller = new AbortController();
      activeDownloadControllers.add(controller);
      download.disabled = true;
      try {
        // 新模式下載也要驗證碼；舊模式照舊直接下載。
        const fetchCsv = () =>
          api(
            `/v1/business-delivery/exports/${encodeURIComponent(job.exportId)}/download`,
            { responseType: 'text', signal: controller.signal }
          );
        const result = await (stepUpView?.stepUp.guard(fetchCsv, {
          signal: controller.signal,
          say: setStatus
        }) ?? fetchCsv());
        if (!isViewActive() || controller.signal.aborted || !isCurrentSession())
          return;
        const objectUrl = URL.createObjectURL(
          // response.text() strips the server's UTF-8 BOM; restore it for Excel.
          new Blob(
            [
              result.content.startsWith('\uFEFF')
                ? result.content
                : `\uFEFF${result.content}`
            ],
            { type: 'text/csv;charset=utf-8' }
          )
        );
        const anchor = element('a');
        anchor.href = objectUrl;
        anchor.download = `export-${job.from}-${job.to}.csv`;
        document.body.append(anchor);
        anchor.click();
        anchor.remove();
        globalThis.setTimeout(() => URL.revokeObjectURL(objectUrl), 0);
        const remaining = Math.max(0, job.downloadsRemaining - 1);
        Object.assign(job, { downloadsRemaining: remaining });
        updateExportCard(card, job);
        setStatus('CSV 已下載。', 'success');
      } catch (error) {
        if (!controller.signal.aborted && isViewActive())
          setStatus(reportError(error), 'error');
      } finally {
        activeDownloadControllers.delete(controller);
        download.disabled = false;
      }
    });
    revoke.addEventListener('click', async () => {
      const revokeBody = {};
      const revoked = await runWrite(
        revoke,
        `export-revoke-${job.exportId}`,
        `/v1/business-delivery/exports/${encodeURIComponent(job.exportId)}/revoke`,
        revokeBody
      );
      if (revoked) {
        Object.assign(job, { status: 'revoked', downloadsRemaining: 0 });
        updateExportCard(card, job);
      }
    });
    return card;
  };

  exportForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!isViewActive()) return;
    if (exportTo.value < exportFrom.value) {
      setStatus('結束日期不可早於起始日期。', 'error');
      exportTo.focus();
      return;
    }
    const readPayload = () => ({
      format: 'csv',
      from: exportFrom.value,
      to: exportTo.value
    });
    const payload = readPayload();
    const job = await runWrite(
      exportSubmit,
      'export-create',
      '/v1/business-delivery/exports',
      payload,
      {
        reauthenticate: true,
        ...unchangedSince(readPayload, payload),
        responseLabel: () =>
          `匯出工作已建立（${payload.from} 至 ${payload.to}）。`
      }
    );
    if (!job) return;
    exportList.prepend(makeExportCard(job));
    void loadRecentExports();
  });

  // 目前選取的患者（找患者或清單選取）；沒有手動輸入代碼的欄位。
  let selected;
  // 選取來自「待永久刪除清單」時為 true：清單重讀後順位會變，這種選取一律作廢。
  let selectedFromList = false;
  let confirmation;
  const targets = [];
  const targetLine = () => {
    const line = element('p', 'result-summary', NO_PATIENT);
    targets.push(line);
    return line;
  };
  const selectPatient = (patient, label = patient?.label, fromList = false) => {
    selected = patient && { patientId: patient.patientId, label };
    selectedFromList = Boolean(patient) && fromList;
    // 永久刪除的確認只對一個人有效：換人或清空就取消勾選。
    if (confirmation) confirmation.checked = false;
    for (const line of targets)
      line.textContent = patient ? `已選：${label}` : NO_PATIENT;
  };
  // 四種患者寫入的唯一入口：對象在按下時固定，送出前再核對，成功訊息寫明是誰。
  const writePatient = (
    control,
    action,
    fields,
    responseLabel,
    { reauthenticate = false, stillConfirmed = () => true } = {}
  ) => {
    const { patientId = '', label } = selected ?? {};
    // 成功後清單會重讀並重新編號，訊息裡的順位要寫明是原本那份清單的。
    const who = selectedFromList
      ? label.replace('待永久刪除清單', '原清單')
      : label;
    return runWrite(
      control,
      `retention-${action}`,
      `/v1/business-delivery/retention/${action}`,
      { patientId, ...fields },
      {
        reauthenticate,
        refresh: true,
        stillValid: () => selected?.patientId === patientId && stillConfirmed(),
        responseLabel: (result) => responseLabel(result, who)
      }
    );
  };
  const searchForm = document.createElement('form');
  searchForm.className = 'filter-bar';
  const searchQuery = input('search', 'patientSearch', {
    autocomplete: 'off'
  });
  searchQuery.placeholder = '例：王小明 或 0912345678';
  searchQuery.maxLength = 30;
  const searchSubmit = button('找患者', 'button button-primary', 'submit');
  searchForm.append(makeField('姓名或電話', searchQuery), searchSubmit);
  const searchOutput = element('div', 'card-list');
  searchForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const q = searchQuery.value.trim();
    searchOutput.replaceChildren();
    searchSubmit.disabled = true;
    try {
      const data = await api('/v1/business-delivery/retention/patient-search', {
        method: 'POST',
        body: { q }
      });
      if (disposed) return;
      searchOutput.append(
        element(
          'p',
          'result-summary',
          data.patients.length === 0
            ? '找不到符合的患者。請輸入姓名開頭的字，或電話開頭的數字（至少 3 碼）。'
            : ''
        )
      );
      for (const p of data.patients)
        searchOutput.append(
          patientCard(p, [p.detail], '選這位', () => selectPatient(p))
        );
    } catch (error) {
      if (!disposed) setStatus(reportError(error), 'error');
    } finally {
      searchSubmit.disabled = false;
    }
  });

  const archiveForm = document.createElement('form');
  archiveForm.className = 'filter-bar';
  const archiveSubmit = button(
    '重新登入並封存',
    'button button-secondary',
    'submit'
  );
  archiveForm.append(element('h4', '', '封存'), targetLine(), archiveSubmit);
  archiveForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    // 封存成功後保留選取，方便立刻復原。
    await writePatient(
      archiveSubmit,
      'archive',
      {},
      (result, who) =>
        `已封存：${who}。資料不會自動刪除，管理者可復原；${dateLabel(result.restorableUntil)} 起列入人工審理清單。`,
      { reauthenticate: true }
    );
  });

  const restoreForm = document.createElement('form');
  restoreForm.className = 'filter-bar';
  const restoreSubmit = button(
    '復原封存患者',
    'button button-secondary',
    'submit'
  );
  restoreForm.append(element('h4', '', '復原'), targetLine(), restoreSubmit);
  restoreForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    await writePatient(
      restoreSubmit,
      'restore',
      {},
      (_, who) => `封存資料已復原：${who}。`
    );
  });

  const holdForm = document.createElement('form');
  holdForm.className = 'filter-bar';
  const hold = document.createElement('select');
  hold.name = 'hold';
  hold.append(
    Object.assign(element('option', '', '設定法律保全'), { value: 'true' }),
    Object.assign(element('option', '', '解除法律保全'), { value: 'false' })
  );
  const holdReason = reasonSelect('reasonCode');
  const holdSubmit = button(
    '更新法律保全',
    'button button-secondary',
    'submit'
  );
  holdForm.append(
    element('h4', '', '法律保全'),
    targetLine(),
    makeField('要做的事', hold),
    makeField('原因', holdReason),
    holdSubmit
  );
  holdForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    await writePatient(
      holdSubmit,
      'legal-hold',
      { hold: hold.value === 'true', reasonCode: holdReason.value },
      (result, who) =>
        `${result.legalHold ? '法律保全已設定' : '法律保全已解除'}：${who}。`,
      // 新模式要驗證碼（負責人 2026-12-16 答覆 2）；舊模式照舊不重新登入。
      { reauthenticate: stepUpView?.stepUp.serverMode }
    );
  });

  const deleteForm = document.createElement('form');
  deleteForm.className = 'filter-bar';
  const deleteReason = reasonSelect('reasonCode');
  const confirmationLabel = element('label');
  confirmation = input('checkbox', 'confirmed');
  confirmation.required = false;
  confirmationLabel.append(
    confirmation,
    document.createTextNode('我確認永久刪除此患者資料')
  );
  const deleteSubmit = button(
    '重新登入並永久刪除',
    'button button-danger-outline',
    'submit'
  );
  deleteForm.append(
    element('h4', '', '永久刪除（無法復原）'),
    targetLine(),
    makeField('原因', deleteReason),
    confirmationLabel,
    deleteSubmit
  );
  deleteForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!confirmation.checked) {
      setStatus('請先確認永久刪除。', 'error');
      confirmation.focus();
      return;
    }
    const reasonCode = deleteReason.value;
    if (
      await writePatient(
        deleteSubmit,
        'permanent-delete',
        { reasonCode },
        (result, who) =>
          `永久刪除已完成：${who}；伺服器回報 ${Object.keys(result.layers).length} 個資料層。`,
        {
          reauthenticate: true,
          stillConfirmed: () =>
            confirmation.checked && deleteReason.value === reasonCode
        }
      )
    )
      selectPatient(undefined);
  });

  const identityForm = document.createElement('form');
  identityForm.className = 'filter-bar';
  // 新紀錄由「待確認的新紀錄」清單選取，候選由查詢結果選取；沒有手動輸入欄。
  let provisional;
  let archivedCandidate;
  const NO_PROVISIONAL = '請先從「待確認的新紀錄」清單按「查詢候選」。';
  const identityTarget = element('p', 'result-summary', NO_PROVISIONAL);
  const identityCandidate = element('p', 'result-summary', '');
  const identityReason = reasonSelect('reasonCode', ['retention_expired']);
  const identitySubmit = button(
    '確認為同一人並復原',
    'button button-secondary',
    'submit'
  );
  const identityOutput = element('div', 'card-list');
  const reviewsSummary = element('p', 'result-summary');
  const reviewsOutput = element('div', 'card-list');
  identityForm.append(
    identityTarget,
    identityCandidate,
    makeField('確認原因', identityReason),
    identitySubmit
  );
  const reviewReads = createLatestGuard();
  async function loadIdentityReviews() {
    const isLatest = reviewReads();
    try {
      const data = await api(
        '/v1/business-delivery/retention/identity-reviews'
      );
      if (disposed || !isLatest()) return;
      reviewsOutput.replaceChildren();
      reviewsSummary.textContent =
        data.patients.length === 0 ? '沒有待確認的新紀錄。' : '';
      for (const p of data.patients)
        reviewsOutput.append(
          patientCard(p, [p.detail], '查詢候選', () => {
            provisional = { patientId: p.patientId, label: p.label };
            archivedCandidate = undefined;
            identityTarget.textContent = `新紀錄：${p.label}`;
            identityCandidate.textContent = '';
            void lookupCandidates(provisional);
          })
        );
    } catch (error) {
      if (!disposed && isLatest())
        reviewsSummary.textContent = reportError(error);
    }
  }
  async function lookupCandidates(record) {
    identityOutput.replaceChildren();
    try {
      const data = await api(
        `/v1/business-delivery/retention/identity-candidates?patientId=${encodeURIComponent(record.patientId)}`
      );
      // 每按一次就是一個新物件：連按（含同一筆）時，只有最後一次的回應算數。
      if (disposed || provisional !== record) return;
      identityOutput.append(
        element(
          'p',
          'result-summary',
          `${data.candidates.length} 筆候選封存身分。`
        )
      );
      data.candidates.forEach((c, index) => {
        const when = `封存時間 ${dateLabel(c.archivedAt)}`;
        identityOutput.append(
          patientCard(
            c,
            [`封存時間：${dateLabel(c.archivedAt)}`, holdLabel(c)],
            '選用此候選',
            () => {
              archivedCandidate = {
                patientId: c.patientId,
                label: `候選 ${index + 1}`
              };
              identityCandidate.textContent = `已選候選 ${index + 1}（${when}）`;
              identitySubmit.focus();
            },
            `候選 ${index + 1}`
          )
        );
      });
    } catch (error) {
      if (!disposed && provisional === record)
        setStatus(reportError(error), 'error');
    }
  }
  identityForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const record = provisional;
    const candidate = archivedCandidate;
    if (
      await runWrite(
        identitySubmit,
        'retention-confirm-identity',
        '/v1/business-delivery/retention/confirm-identity',
        {
          provisionalPatientId: record?.patientId ?? '',
          archivedPatientId: candidate?.patientId ?? '',
          reasonCode: identityReason.value
        },
        {
          refresh: true,
          stillValid: () =>
            provisional === record && archivedCandidate === candidate,
          responseLabel: () =>
            `身分已確認（${record.label}，${candidate.label}）：封存資料已復原，新預約已連回原紀錄。`
        }
      )
    ) {
      provisional = undefined;
      archivedCandidate = undefined;
      identityTarget.textContent = NO_PROVISIONAL;
      identityCandidate.textContent = '';
      identityOutput.replaceChildren();
      void loadIdentityReviews();
    }
  });

  retentionForms.append(
    searchForm,
    searchOutput,
    archiveForm,
    restoreForm,
    holdForm,
    deleteForm,
    element(
      'p',
      'section-description',
      '預約被標示「待櫃台確認」時，請先核對本人，再查詢候選並確認；確認後原封存資料復原、新預約連回原紀錄，新建的暫時紀錄會封存保留，不會刪除。'
    ),
    element('h4', '', '待確認的新紀錄'),
    reviewsSummary,
    reviewsOutput,
    identityForm,
    identityOutput
  );

  // The list is read a page at a time (A03): x-next-cursor, when present,
  // names the next page and 載入更多 fetches it without dropping what is shown.
  let pendingShown = 0;
  let pendingNextCursor;
  const pendingReads = createLatestGuard();
  async function loadPendingDeletion(cursor) {
    const isLatest = pendingReads();
    refreshPending.disabled = true;
    pendingMore.disabled = true;
    pendingSummary.textContent = '正在載入清單…';
    // 重讀第一頁時，來自清單的舊選取立刻作廢（順位會變，不重新對號）。
    if (cursor === undefined && selectedFromList) selectPatient(undefined);
    try {
      const { patients, next } = await requestPendingDeletionPage(api, cursor);
      if (disposed || !isLatest()) return;
      if (cursor === undefined) {
        // 讀取期間若又從舊清單選了人，也一併作廢。
        if (selectedFromList) selectPatient(undefined);
        pendingList.replaceChildren();
        pendingShown = 0;
      }
      pendingShown += patients.length;
      pendingNextCursor = next;
      pendingMore.hidden = next === undefined;
      pendingSummary.textContent =
        next === undefined
          ? `${pendingShown} 位患者待處理。`
          : `已顯示 ${pendingShown} 位患者，還有更多。`;
      const offset = pendingShown - patients.length;
      patients.forEach((patient, index) => {
        const position = offset + index + 1;
        pendingList.append(
          patientCard(
            patient,
            [
              `封存時間：${dateLabelSeconds(patient.archivedAt)}`,
              `可送人工刪除審理日：${dateLabel(patient.restorableUntil)}`,
              holdLabel(patient)
            ],
            '選這位',
            () =>
              selectPatient(
                patient,
                `待永久刪除清單第 ${position} 位（封存時間 ${dateLabelSeconds(patient.archivedAt)}）`,
                true
              ),
            `封存患者 第 ${position} 位`
          )
        );
      });
    } catch (error) {
      if (!isLatest()) return;
      // A failed first load clears the list; a failed 載入更多 keeps what is
      // shown and leaves the button to try the same page again.
      if (cursor === undefined) {
        if (selectedFromList) selectPatient(undefined);
        pendingList.replaceChildren();
        pendingMore.hidden = true;
      }
      pendingSummary.textContent = reportError(error);
    } finally {
      if (isLatest()) {
        refreshPending.disabled = false;
        pendingMore.disabled = false;
      }
    }
  }
  refreshPending.addEventListener('click', () => void loadPendingDeletion());
  pendingMore.addEventListener(
    'click',
    () => void loadPendingDeletion(pendingNextCursor)
  );

  let terminationCase;
  // 最後一次要求顯示的個案；載入中或失敗時 terminationCase 是空的，這個仍在。
  let openCaseId;
  const caseReads = createLatestGuard();
  const setTerminationCase = (record) => {
    terminationCase = record;
    closeSubmit.disabled = acknowledgmentSubmit.disabled = !record;
    for (const line of caseLines)
      line.textContent = record
        ? `對象：通知日 ${record.noticeDate}（${dateLabel(record.noticeStartedAt)} 建立）`
        : NO_CASE;
  };
  const renderTerminationCase = (record) => {
    caseReads(); // 還沒回來的讀取作廢，不能蓋掉剛顯示的這一案。
    openCaseId = record.terminationId;
    setTerminationCase(record);
    const card = element('article', 'event-panel');
    card.append(
      element(
        'h4',
        '',
        TERMINATION_STATE_LABELS[record.state] ?? '狀態需人工確認'
      ),
      element('p', '', `通知日期：${record.noticeDate}`),
      element('p', '', `通知時間：${dateLabel(record.noticeStartedAt)}`),
      element('p', '', `通知期限：${dateLabel(record.noticeDueAt)}`),
      element(
        'p',
        '',
        `受控保存期限：${record.controlledRetentionUntil ? dateLabel(record.controlledRetentionUntil) : '尚未排定'}`
      )
    );
    if (record.state === 'manual_close_review')
      card.append(
        element(
          'p',
          'form-status',
          '已提交人工結案審查；服務仍待人員確認，系統沒有停用服務或刪除資料。'
        )
      );
    const readiness = record.closeReadiness ?? {
      ready: false,
      missingSteps: []
    };
    card.append(
      element(
        'p',
        'result-summary',
        readiness.ready
          ? '必要步驟已記錄，可送交人工結案審查。'
          : `尚缺：${(readiness.missingSteps ?? []).map((step) => TERMINATION_RECEIPT_LABELS[step] ?? step).join('、') || '伺服器尚未提供清單'}`
      )
    );
    const receipts = element('div', 'card-list');
    for (const receipt of record.receipts ?? []) {
      const label =
        TERMINATION_RECEIPT_LABELS[receipt.receiptKind] ?? '確認項目';
      const item = element('p', 'section-description');
      const details = [
        label,
        `時間 ${receipt.acknowledgedAt ? dateLabel(receipt.acknowledgedAt) : '未提供'}`
      ];
      if (receipt.evidenceRef) details.push(`證據 ${receipt.evidenceRef}`);
      if (receipt.exportId) {
        const covered =
          receipt.from && receipt.to ? `${receipt.from} 至 ${receipt.to}` : '';
        const rows =
          typeof receipt.rowCount === 'number' ? `${receipt.rowCount} 筆` : '';
        details.push(
          ['匯出', covered, rows].filter(Boolean).join(' ') ||
            '匯出（期間未記錄）'
        );
      }
      if (receipt.sha256) details.push(`檔案驗證碼 ${receipt.sha256}`);
      item.textContent = details.join(' · ');
      receipts.append(item);
    }
    if (receipts.childElementCount === 0)
      receipts.append(element('p', 'section-description', '尚無確認紀錄。'));
    card.append(element('h4', '', '已記錄的確認'), receipts);
    terminationOutput.replaceChildren(card);
  };

  async function loadTermination(id, { preserveStatus = false } = {}) {
    const isLatest = caseReads();
    // 載入中或失敗時畫面上沒有個案，就不能對舊資料送出（同一案重讀也一樣）。
    openCaseId = id;
    setTerminationCase(undefined);
    terminationOutput.textContent = '正在載入合作個案…';
    try {
      const record = await api(
        `/v1/business-delivery/terminations/${encodeURIComponent(id)}`
      );
      if (disposed || !isLatest()) return undefined;
      renderTerminationCase(record);
      return record;
    } catch (error) {
      if (disposed || !isLatest()) return undefined;
      terminationOutput.textContent = reportError(error);
      if (!preserveStatus) setStatus(reportError(error), 'error');
      return undefined;
    }
  }

  const caseListReads = createLatestGuard();
  async function loadTerminationList() {
    const isLatest = caseListReads();
    refreshTerminations.disabled = true;
    terminationListSummary.textContent = '正在載入清單…';
    try {
      const { terminations } = await api('/v1/business-delivery/terminations');
      if (disposed || !isLatest()) return;
      terminationListSummary.textContent =
        terminations.length === 0
          ? '目前沒有合作終止個案。'
          : terminations.length >= TERMINATION_LIST_LIMIT
            ? `只顯示最近 ${TERMINATION_LIST_LIMIT} 筆。`
            : '';
      terminationList.replaceChildren(
        ...terminations.map((record) => {
          const card = element('article', 'event-panel');
          card.append(
            element(
              'strong',
              '',
              TERMINATION_STATE_LABELS[record.state] ?? '狀態需人工確認'
            ),
            element('p', '', `通知日期：${record.noticeDate}`),
            element('p', '', `通知期限：${dateLabel(record.noticeDueAt)}`)
          );
          const open = button('查看這一案');
          open.addEventListener(
            'click',
            () => void loadTermination(record.terminationId)
          );
          card.append(open);
          return card;
        })
      );
    } catch (error) {
      if (disposed || !isLatest()) return;
      terminationList.replaceChildren();
      terminationListSummary.textContent = reportError(error);
    } finally {
      if (isLatest()) refreshTerminations.disabled = false;
    }
  }
  refreshTerminations.addEventListener(
    'click',
    () => void loadTerminationList()
  );

  const updateAcknowledgementFields = () => {
    const dataReturn = receiptKind.value === 'data_return';
    exportField.hidden = !dataReturn;
    recentExports.disabled = !dataReturn;
    evidenceField.hidden = dataReturn;
    evidenceRef.disabled = dataReturn;
  };
  const exportReads = createLatestGuard();
  async function loadRecentExports() {
    const isLatest = exportReads();
    let jobs;
    try {
      ({ exports: jobs } = await api('/v1/business-delivery/exports'));
    } catch {
      if (!disposed && isLatest()) {
        recentExports.replaceChildren(
          new Option('最近的匯出讀不到，請重新整理頁面', '')
        );
        const retry = button('再讀一次匯出清單');
        retry.addEventListener('click', () => {
          retry.disabled = true;
          void loadRecentExports();
        });
        earlierExports.replaceChildren(
          element('p', '', '之前建立的匯出讀不到。'),
          retry
        );
      }
      return;
    }
    if (disposed || !isLatest()) return;
    recentExports.replaceChildren(new Option('請選擇', ''));
    for (const job of jobs)
      recentExports.append(new Option(job.label, job.exportId));
    showExportRows(jobs);
  }
  receiptKind.addEventListener('change', updateAcknowledgementFields);
  updateAcknowledgementFields();
  noticeForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const result = await runWrite(
      noticeSubmit,
      'termination-open',
      '/v1/business-delivery/terminations',
      { noticeDate: noticeDate.value },
      {
        reauthenticate: true,
        responseLabel: (record) =>
          `${TERMINATION_STATE_LABELS[record.state] ?? '終止通知已建立'}（通知日 ${record.noticeDate}）。`
      }
    );
    if (result && result.terminationId) {
      renderTerminationCase(result);
      void loadTerminationList();
    }
  });
  acknowledgmentForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!terminationCase) {
      setStatus(NO_CASE, 'error');
      return;
    }
    const kind = receiptKind.value;
    if (kind === 'data_return' && recentExports.value === '') {
      setStatus('請先選一筆已簽收的匯出。', 'error');
      recentExports.focus();
      return;
    }
    const readPayload = () =>
      receiptKind.value === 'data_return'
        ? { receiptKind: receiptKind.value, exportId: recentExports.value }
        : { receiptKind: receiptKind.value, evidenceRef: evidenceRef.value };
    const payload = readPayload();
    const { terminationId: id, noticeDate: caseDate } = terminationCase;
    const result = await runWrite(
      acknowledgmentSubmit,
      `termination-receipt-${id}-${kind}`,
      `/v1/business-delivery/terminations/${encodeURIComponent(id)}/acknowledgements`,
      payload,
      {
        reauthenticate: true,
        // 確認的內容（項目、匯出、證據）也是對象的一部分。
        stillValid: () =>
          terminationCase?.terminationId === id &&
          JSON.stringify(readPayload()) === JSON.stringify(payload),
        responseLabel: (response) => {
          const receipt =
            response.receipt ??
            response.receipts?.find((item) => item.receiptKind === kind) ??
            response;
          return `${TERMINATION_RECEIPT_LABELS[kind]}已記錄（通知日 ${caseDate}）；時間 ${receipt.acknowledgedAt ? dateLabel(receipt.acknowledgedAt) : '未提供'}。`;
        }
      }
    );
    // 等待期間換看另一案時，不把畫面拉回來。
    if (result && openCaseId === id)
      await loadTermination(id, { preserveStatus: true });
  });
  closeForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!terminationCase) {
      setStatus(NO_CASE, 'error');
      return;
    }
    const {
      terminationId: id,
      noticeDate: caseDate,
      version
    } = terminationCase;
    const result = await runWrite(
      closeSubmit,
      `termination-close-${id}`,
      `/v1/business-delivery/terminations/${encodeURIComponent(id)}/close`,
      { expectedVersion: version },
      {
        reauthenticate: true,
        stillValid: () =>
          terminationCase?.terminationId === id &&
          terminationCase.version === version,
        responseLabel: (record) =>
          `${
            record.state === 'manual_close_review'
              ? '已提交人工結案審查；未執行服務終止或資料刪除'
              : (TERMINATION_STATE_LABELS[record.state] ?? '結案狀態已更新')
          }（通知日 ${caseDate}）。`
      }
    );
    // undefined＝另一筆寫入進行中，這次沒有開始；不可重讀而讓那一筆的對象失效。
    if (result === undefined) return;
    if (result) void loadTerminationList();
    if (openCaseId === id) await loadTermination(id, { preserveStatus: true });
  });

  const onAccessChange = (event) => {
    synchronizePendingWriteKeyScope(storage?.getItem('calPilotCsrf'));
    if (event.detail?.authorized === true && isCurrentSession()) return;
    clearBusinessWriteIdempotencyKeys();
    if (!disposeView()) return;
    root.remove();
    navLink?.remove();
    target.history.replaceState(null, '', '#overview');
    if (!accessInvalidationNotified) {
      accessInvalidationNotified = true;
      onAccessInvalidated();
    }
  };
  const onHashChange = () => {
    if (target.location.hash !== '#business-section') stopPending();
  };
  const onPageHide = (event) => {
    if (event.persisted) {
      writeLock.controller?.abort();
      writeLock.controller = undefined;
      for (const controller of activeDownloadControllers) controller.abort();
      activeDownloadControllers.clear();
      return;
    }
    stopPending();
  };
  let viewListenersRemoved = false;
  const removeViewListeners = () => {
    if (viewListenersRemoved) return;
    viewListenersRemoved = true;
    target.removeEventListener(
      'beauessence:workbench-access-change',
      onAccessChange
    );
    target.removeEventListener('hashchange', onHashChange);
    target.removeEventListener('pagehide', onPageHide);
  };
  const disposeView = () => {
    if (disposed) {
      removeViewListeners();
      return false;
    }
    disposed = true;
    stopPending();
    removeViewListeners();
    return true;
  };
  target.addEventListener(
    'beauessence:workbench-access-change',
    onAccessChange
  );
  target.addEventListener('hashchange', onHashChange);
  target.addEventListener('pagehide', onPageHide, { once: true });
  monthForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void loadMonth();
  });

  void Promise.all([
    loadMonth(),
    loadMilestones(),
    loadPendingDeletion(),
    loadIdentityReviews(),
    loadRecentExports(),
    loadTerminationList()
  ]);
  return () => {
    if (!disposeView()) return;
    stepUpView?.dispose();
    content.replaceChildren();
    root.prepend(heading);
    content.hidden = true;
    availability.textContent = '';
    availability.hidden = false;
    heading.classList.add('visually-hidden');
  };
}
