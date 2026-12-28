import { isPausedResponse, PAUSED_FOR_STAFF } from './paused-response.js';
import { styleWhenFree, whenFree } from './press.js';
import { taipeiTodayDate } from './taipei-time.js';
import { appendPhrases } from './ui-format.js';

const REAUTH_TIMEOUT_MS = 120_000;
const RETENTION_REASONS = [
  ['patient_request', '患者要求'],
  ['retention_expired', '保存期限已到'],
  ['duplicate_record', '重複紀錄'],
  ['other', '其他']
];

const CORRECTION_REASONS = [
  ['', '請選原因'],
  ['wrong_date', '日期填錯'],
  ['launch_moved', '實際上線日改了'],
  ['other', '其他']
];

const CANCEL_REASONS = [
  ['', '請選原因'],
  ['opened_by_mistake', '開錯了'],
  ['cooperation_continues', '繼續合作'],
  ['other', '其他']
];

const EXPORT_STATUS_LABELS = {
  ready: '可下載',
  exhausted: '下載次數已用完',
  expired: '已到期',
  revoked: '已撤銷',
  purge_pending: '檔案已到清除期限，尚未確認清除',
  purged: '檔案已清除'
};
// 下載被拒後讀到的狀態，只寫不能下載的那幾種。
const DOWNLOAD_REFUSALS = {
  exhausted: '3 次下載都用完了',
  expired: '這份匯出已經超過 24 小時',
  revoked: '這份匯出已經撤銷',
  purge_pending: '這份匯出的檔案已到清除期限',
  purged: '這份匯出的檔案已經清除'
};
const MILESTONE_STATUS_LABELS = {
  not_started: '尚未開始',
  in_progress: '進行中',
  ended: '已結束',
  awaiting_acknowledgement: '等待主管確認',
  acknowledged: '已確認',
  blocked: '條件未完成',
  scheduled: '已排定',
  active: '進行中',
  reached: '已達成'
};
const isoDay = (time) => new Date(time).toISOString().slice(0, 10);
const dayBefore = (day) => isoDay(Date.parse(day) - 86400000);
const NO_PATIENT = '尚未選擇患者，請先用上面的「找患者」。';
const TARGET_CHANGED = '對象已變更，沒有送出，請重新選擇並確認。';
const CONTENT_CHANGED = '欄位內容已變更，沒有送出，請核對後再按一次。';
export const REAUTH_REFUSED = '重新登入沒有通過，或沒有權限。請再試一次。';
export const REAUTH_PENDING =
  '正在重新登入…如果打開了 Google 視窗，完成後請回到「預約營運工作臺」這個分頁，輸入驗證碼。';
const TERMINATION_STATE_LABELS = {
  termination_pending: '合作終止通知進行中',
  controlled_retention: '受控保留期',
  manual_close_review: '已提交人工結案審查',
  cancelled: '已取消'
};
const terminationState = ({ state }) =>
  TERMINATION_STATE_LABELS[state] ?? '狀態需人工確認';
const TERMINATION_RECEIPT_LABELS = {
  data_return: '資料返還',
  controlled_copy_retention: '受控副本保存',
  backup_disposition: '備份處置',
  audit_disposition: '稽核紀錄處置',
  access_revocation: '帳號權限撤銷'
};

// Keep write keys while this module remains loaded so disposing and mounting
// the workbench again after a lost response retries the same operation. The
// map contains only transient payload fingerprints and opaque keys; it never
// stores reauthentication tokens.
const pendingWriteKeys = new Map();
let pendingWriteKeysCsrf;
const accessChangeTargets = new WeakMap();

function synchronizePendingWriteKeyScope(csrf) {
  const scope = csrf || null;
  if (pendingWriteKeysCsrf === scope) return;
  pendingWriteKeys.clear();
  pendingWriteKeysCsrf = scope;
}

/** 這筆寫入動到誰：患者代碼，或合作終止個案（個案代碼在 action 裡）。取消以後可以
 * 再開一張，所以取消也算動到「開新的一張」：沒收到回應的舊開案鍵不能再沿用。 */
function writeTargets(fingerprint) {
  const [action, payload] = fingerprint.split('\u0000');
  // 個案代碼可以含「-」，回執種類不會；所以從兩端的固定字樣往中間取。
  const [, receipt, other] =
    /^termination-(?:receipt-(.+)-\w+|(?:close|cancel)-(.+))$/.exec(action) ??
    [];
  return Object.entries(JSON.parse(payload))
    .filter(([name]) => /patientId$/i.test(name))
    .map(([, id]) => id)
    .concat(
      receipt ?? other ?? [],
      /^termination-(open|cancel)/.test(action) ? 'open' : []
    );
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
    if (event.detail?.authorized !== true || !csrf) {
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
    const cleanup = () => {
      globalThis.clearTimeout(timer);
      target.removeEventListener('beauessence:reauth-result', onResult);
      signal?.removeEventListener('abort', onAbort);
    };
    const finish = (callback, value) => {
      cleanup();
      callback(value);
    };
    const cancelProviderRequest = () =>
      target.dispatchEvent(
        customEvent('beauessence:reauth-cancel', { requestId })
      );
    const onResult = (event) => {
      if (event.detail?.requestId !== requestId) return;
      if (event.detail.idToken) finish(resolve, event.detail.idToken);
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
  if (!csrf) throw new Error('用量與匯出需連線診所測試伺服器才能使用。');

  const verb = method.toUpperCase();
  const headers = {
    Accept: responseType === 'text' ? 'text/csv' : 'application/json'
  };
  if (verb !== 'GET') {
    headers['Content-Type'] = 'application/json';
    headers['X-CSRF-Token'] = csrf;
  }
  if (reauthToken) headers['x-reauth-id-token'] = reauthToken;

  // 一筆卡住不能鎖住整頁：30 秒沒回就算連線失敗，重試沿用同一個鍵。
  const deadline = AbortSignal.timeout(30_000);
  const response = await fetchImpl(path, {
    method: verb,
    credentials: 'same-origin',
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: signal ? AbortSignal.any([deadline, signal]) : deadline
  });
  const raw =
    responseType === 'text'
      ? await response.text()
      : await response.json().catch((error) => {
          // 讀到一半斷線或逾時不是「空的回應」，不能當成完成。
          if (error?.name === 'SyntaxError') return {};
          throw error;
        });
  if (!response.ok) {
    let parsed = raw;
    if (typeof raw === 'string') {
      try {
        parsed = JSON.parse(raw);
      } catch {
        // 不是 JSON：用下面的固定文字。
      }
    }
    const { code } = parsed?.error ?? {};
    const message = isPausedResponse(response)
      ? PAUSED_FOR_STAFF
      : parsed?.error?.message;
    // 法律保全不收這次的重新登入時也回 403，和沒有權限分不開：兩種都說。
    const refused =
      reauthToken &&
      code === 'AUTHORIZATION_DENIED' &&
      path.endsWith('/legal-hold');
    // 伺服器不收這個再驗證 token：通知日曆端橋接丟掉沿用中的那一份。
    if (refused || code === 'AUTHENTICATION_REQUIRED')
      target?.dispatchEvent(customEvent('beauessence:reauth-discard', {}));
    throw Object.assign(
      new Error(refused ? REAUTH_REFUSED : (message ?? '目前無法完成操作。')),
      { status: response.status, code }
    );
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
    'retention/pending-deletion' +
      (cursor === undefined ? '' : `?cursor=${encodeURIComponent(cursor)}`),
    {
      onResponse(response) {
        next = response?.headers?.get?.('x-next-cursor') || undefined;
      }
    }
  );
  return { patients: data.patients, next };
}

function element(tag, className, label) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (label !== undefined)
    if (tag === 'p') writeText(node, label);
    else node.textContent = zhDates(label);
  return node;
}

/** 整句換掉。日期、時間、數字和單位、引號裡的名稱和下面兩個詞整塊換行；文字不當成 HTML。 */
function writeText(node, text) {
  node.textContent = '';
  zhDates(text)
    .split(/(維護者|多輸入幾個字)/)
    .forEach((part, index) =>
      index % 2
        ? node.append(element('span', 'nowrap', part))
        : appendPhrases(node, part)
    );
}

/**
 * 日期一種寫法：「2026-10-01」都寫成「2026年10月1日」，和其他日期時間一樣。
 * 單據編號（不含空白）照原樣：裡面的日期改寫了，照畫面抄就抄錯。
 */
export const zhDates = (text) =>
  String(text).replace(
    /單據 \S+|(\d{4})-(\d\d)-(\d\d)/g,
    (all, year, month, day) => (year ? `${year}年${+month}月${+day}日` : all)
  );

function button(label, className = 'button button-secondary', type = 'button') {
  const node = element('button', className, label);
  node.type = type;
  return node;
}

function formOf(...nodes) {
  const form = element('form', 'filter-bar');
  form.append(...nodes);
  return form;
}

function onSubmit(form, run) {
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void run();
  });
}

function section(title, description) {
  const panel = element('article', 'event-panel');
  panel.append(element('h3', '', title));
  if (description)
    panel.append(element('p', 'section-description', description));
  return panel;
}

const submitButton = (label, kind = 'primary') =>
  button(label, `button button-${kind}`, 'submit');

function makeField(labelText, control, hint) {
  const label = element('label', '', labelText);
  label.append(control);
  if (hint) label.append(element('span', 'section-description', hint));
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

const evidenceInput = () =>
  input('text', 'evidenceRef', { autocomplete: 'off' });

// 單據編號是使用者自己的文件編號，不是系統代碼。
const evidenceLabel = (prefix, control) =>
  makeField(`${prefix}單據編號`, control, '收據或簽收單上的編號。');

const holdLabel = (p) => `法律保全：${p.legalHold ? '已' : '未'}設定`;

// 清單裡的一張卡（患者或合作終止個案）。標題只用給的顯示文字；沒有就用 title
// （ADR-0010：封存清單不顯示姓名或代碼）。
function listCard(record, lines, label, onPick, title = '患者') {
  const item = element('article', 'event-panel');
  item.append(
    element('strong', '', record.label ?? title),
    ...lines.map((line) => element('p', '', line))
  );
  const pick = button(label);
  pick.addEventListener('click', onPick);
  item.append(pick);
  return item;
}

function select(name) {
  const node = element('select');
  node.name = name;
  return node;
}

function reasonSelect(name, omit = [], reasons = RETENTION_REASONS) {
  const node = select(name);
  node.required = true;
  for (const [value, label] of reasons)
    if (!omit.includes(value)) node.append(new Option(label, value));
  return node;
}

// 台北固定比 UTC 早 8 小時；寫法和其他日期一樣（2027年2月6日 00:00）。
function dateLabel(value, length = 16) {
  const parsed = Date.parse(value);
  return !parsed
    ? '日期無法判讀'
    : zhDates(
        new Date(parsed + 8 * 3_600_000)
          .toISOString()
          .slice(0, length)
          .replace('T', ' ')
      );
}

// 封存時間到秒：清單改為「第 N 位」後，這是辨識同一分鐘封存兩人的唯一線索。
const dateLabelSeconds = (value) => dateLabel(value, 19);

/** 同一份資料重疊讀取時只認最後一次：讀取前呼叫，回傳「這次仍是最新的嗎」。 */
export function createLatestGuard() {
  let latest = 0;
  return () => {
    const turn = ++latest;
    return () => turn === latest;
  };
}

// 與伺服器的上限一致（合作終止清單、找患者）；達到時畫面註明還有沒列出來的。
const LIST_LIMIT = 20;

/** 沒列完時的那一句；舊的伺服器不說有沒有列完（沒有 hasMore），列滿了就用 full。 */
export const listNote = ({ patients, hasMore }, more, full) =>
  hasMore
    ? more
    : hasMore === false || patients.length < LIST_LIMIT
      ? ''
      : full;
/** 「待確認的新紀錄」上面那一行。沒讀完就停的時候，一筆都沒列也不能說沒有。 */
export const reviewsNote = (data) =>
  data.patients.length > 0
    ? listNote(
        data,
        `還有更多，這裡只列最新的 ${LIST_LIMIT} 筆，處理完會接著顯示。`,
        `最多列出 ${LIST_LIMIT} 筆，處理完再看有沒有其他筆。`
      )
    : data.hasMore
      ? '還有其他筆沒有列出來。'
      : '沒有待確認的新紀錄。';
const EXPORTS_FAILED = '最近的匯出讀不到，請再讀一次匯出清單';

/**
 * 數字算不算數（規則在 packages/domain 的 assessMonthlyUsageCompleteness）：月底後再等
 * 幾天，到 lockedAt 才可能完整；那之後還是 partial，就是中間有沒記錄到的；unknown 是
 * 過完那個月才開始記錄。
 */
export function monthNote(data, now = Date.now()) {
  if (data.completeness === 'complete')
    return `這個月${data.usageClassification === 'used' ? '有' : '沒有'}使用，數字完整。`;
  if (data.completeness !== 'partial') return '這個月沒有記錄，數字不能用。';
  if (now >= Date.parse(data.lockedAt)) return '有些沒有記錄到，數字可能少算。';
  return `數字還會增加，最快 ${dateLabel(data.lockedAt)} 之後才完整。`;
}

// 月用量：哪天到哪天，兩個大數字（預約建立數、員工人數），其餘一兩句話。不顯示任何金額。
function monthStatus(data) {
  const box = element('div', 'st-month');
  const figures = element('div', 'st-figures');
  for (const [value, caption] of [
    [data.bookingCreatedCount, '筆新建的預約'],
    [data.uniqueStaffUsers, '個員工帳號']
  ]) {
    const item = element('div');
    item.append(
      element('span', 'st-figure', value),
      element('span', '', caption)
    );
    figures.append(item);
  }
  const first = `${data.month}-01`;
  box.append(
    element(
      'p',
      '',
      `${data.scope === 'internal_synthetic' ? '測試資料' : '正式資料'}，${first} 至 ${dayBefore(monthAfter(first))}`
    ),
    figures,
    element('p', '', monthNote(data))
  );
  return box;
}

/** 下個月的同一天；沒有那一天就是月底（同伺服器算尾款最早可確認日的方式）。 */
export function monthAfter(day) {
  const [year, month, date] = day.split('-');
  const next = new Date(Date.UTC(year, month, date));
  if (next.getUTCDate() !== Number(date)) next.setUTCDate(0);
  return isoDay(next);
}

export function milestoneText(value) {
  const status = MILESTONE_STATUS_LABELS[value.status] ?? '狀態需人工確認';
  // 資料存的是結束的隔天；畫面寫最後一天。
  if (value.startDate && value.endExclusiveDate)
    return `${status} · ${value.startDate} 至 ${dayBefore(value.endExclusiveDate)}`;
  const date =
    value.startDate ??
    value.endExclusiveDate ??
    value.launchDate ??
    value.checkpointDate ??
    value.acknowledgedDate;
  // 上線日更正過：第一次確認的日期一起寫出來。
  const original = value.originalLaunchDate;
  return date
    ? `${status} · ${date}${original ? `（原本 ${original}）` : ''}`
    : status;
}

/** 尾款還不能確認時寫差什麼：先確認上線日，再滿一個月（同伺服器的條件）。 */
export function finalPaymentText({ formalLaunch, finalPayment }) {
  if (finalPayment.status !== 'blocked') return milestoneText(finalPayment);
  return formalLaunch.launchDate === undefined
    ? '還不能確認，要先確認正式上線日。'
    : `還不能確認，要等正式營運滿一個月（${monthAfter(formalLaunch.launchDate)}）。`;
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

// 開頁時驗證碼模組沒載到、這次伺服器說要驗證碼：再載一次，問完用同一個 send
// （同一把冪等鍵）重送。模組檔沒抓到時瀏覽器會記住失敗，只能請使用者重新整理。
// 等模組的期間頁面可以操作：check 在問驗證碼之前先核對對象。
async function retryWithStepUp(error, send, load, signal, check = () => {}) {
  if (error?.code !== 'STEP_UP_REQUIRED') throw error;
  const stepUp = await load();
  if (signal.aborted) throw error;
  if (!stepUp)
    throw new Error('驗證碼視窗載不到，這次沒有完成。請重新整理頁面再試一次。');
  check();
  // 第一次不再送：把已收到的拒絕交給模組的 run()，它問驗證碼後才真的重送。
  let refused = error;
  return stepUp.run(
    async () => {
      if (!refused) return send();
      const first = refused;
      refused = undefined;
      throw first;
    },
    { signal }
  );
}

/**
 * 商務寫入流程。writeLock 由整個分頁共用，同一時間只會有一筆寫入；失敗時保留
 * 冪等鍵並放開按鈕，重試沿用同一份 payload 與鍵，但每次都重新要求新的再驗證 token。
 *
 * 等待重新登入、等第一次的回應時畫面仍可操作。所以呼叫端交的是「怎麼讀」（readPayload），
 * 不是讀好的值：這裡在按下時讀一次，每一次呼叫 API 前（含問完驗證碼的重送）再讀一次，
 * 不一樣就不送出。payload 以外的條件（例如確認勾選）用 stillValid。這時鍵也保留：鍵綁定
 * 整份 payload，別人用不到；若同一對象先前有一次送出沒收到回應，清掉反而會讓重試變成
 * 第二次操作。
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
  getStepUp = () => undefined,
  loadStepUp = async () => undefined
}) {
  return async (
    control,
    action,
    path,
    readPayload,
    {
      reauthenticate = false,
      refresh = false,
      stillValid = () => true,
      responseLabel = () => '操作已完成。'
    } = {}
  ) => {
    if (!isViewActive()) return;
    if (writeLock.controller) return setStatus('上一個動作還在送出，請稍候。');
    const payload = readPayload();
    // 換了什麼就說什麼；沒變是 undefined。
    const changed = () => {
      if (!stillValid()) return TARGET_CHANGED;
      const now = readPayload();
      const keys = Object.keys({ ...payload, ...now }).filter(
        (key) => now[key] !== payload[key]
      );
      if (keys.some((key) => /Id$/.test(key))) return TARGET_CHANGED;
      return keys.length > 0 ? CONTENT_CHANGED : undefined;
    };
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
        ? await whenFree(requestToken({ target, signal: controller.signal }))
        : undefined;
      if (!isViewActive() || controller.signal.aborted) return false;
      const early = changed();
      if (early) {
        setStatus(early, 'error');
        settled = true;
        return false;
      }
      // 真的要送出才取鍵：取消重新登入時，不丟掉前一次待重試的鍵。
      const body = { idempotencyKey: nextKey(action, payload), ...payload };
      const check = () => {
        const message = changed();
        if (message) throw new Error(message);
      };
      const send = async () => {
        check();
        return api(path, {
          method: 'POST',
          body,
          signal: controller.signal,
          ...(reauthToken === undefined ? {} : { reauthToken })
        });
      };
      // 新模式：先問驗證碼（對話框蓋住整頁，問的時候改不了表單），再送出；伺服器說
      // 還沒驗證（剛好到期等）就再問一次，用同一個鍵再送一次。
      const result = await (stepUp?.guard(send, {
        signal: controller.signal,
        ask: askCode,
        say: setStatus
      }) ??
        send().catch((error) =>
          retryWithStepUp(error, send, loadStepUp, controller.signal, check)
        ));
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

/** 確認正式上線與尾款、永久刪除、法律保全只有主管；維護者（system_admin）
 * 只能看（MAINTAINER-ROLE-2026-12-15、OWNER-CONFIRM-2026-12-23；伺服器同樣拒絕）。 */
export function managerMay(role) {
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
    styleWhenFree(sheet);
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
  if (!csrf) {
    const removeAccessChangeListener = () => {
      target.removeEventListener(
        'beauessence:workbench-access-change',
        onAccessChange
      );
    };
    const onAccessChange = (event) => {
      if (event.detail?.authorized === true) return;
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
  // 所有寫入（含建立匯出）共用這一把鎖：同一時間只會有一筆進行中。
  const writeLock = { controller: undefined };
  const activeDownloadControllers = new Set();
  const viewController = new AbortController();
  const status = element('p', 'form-status');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');

  const abortSends = () => {
    writeLock.controller?.abort();
    writeLock.controller = undefined;
    for (const controller of activeDownloadControllers) controller.abort();
    activeDownloadControllers.clear();
  };
  const stopPending = () => {
    abortSends();
    viewController.abort();
  };
  const isCurrentSession = () => storage?.getItem('calPilotCsrf') === csrf;
  const isViewActive = () =>
    !disposed &&
    !viewController.signal.aborted &&
    authorized() &&
    isCurrentSession();
  const setStatus = (message, state = 'info') => {
    writeText(status, message);
    status.dataset.state = state;
  };
  // 這一頁只用商務交付這一組路徑，前綴寫在這一處。
  const api = (path, options = {}) =>
    whenFree(
      requestBusinessApi(`/v1/business-delivery/${path}`, {
        ...options,
        signal: options.signal ?? viewController.signal,
        storage,
        target,
        fetchImpl
      })
    );
  const nextKey = (action, payload) =>
    getBusinessWriteIdempotencyKey(action, payload, csrf);
  const clearKey = (action, payload) =>
    clearBusinessWriteIdempotencyKey(action, payload, csrf);
  // 員工驗證碼（STAFF-STEP-UP-2026-12-17）：工作臺只在新模式（或負責人給的設定連結）
  // 交來驗證碼模組；舊模式什麼都不載入，畫面與流程照舊。
  let stepUpView;
  let stepUpLoading;
  // 開頁載一次；沒載到的話，下次伺服器要驗證碼時再載。進行中的那次共用，不掛兩份。
  const loadStepUpView = () => {
    if (stepUpView) return Promise.resolve(stepUpView.stepUp);
    // 卡住 30 秒就當成沒載到，按鈕才不會一直停用。
    stepUpLoading ??= whenFree(
      Promise.race([
        loadStepUp(),
        new Promise((resolve) => setTimeout(resolve, 30_000))
      ])
    )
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
      .catch(() => {})
      .then(() => {
        stepUpLoading = undefined;
        return stepUpView?.stepUp;
      });
    return stepUpLoading;
  };
  void loadStepUpView();
  const runWrite = createBusinessWriteRunner({
    writeLock,
    isViewActive,
    nextKey,
    clearKey,
    setStatus,
    api,
    target,
    loadPendingDeletion,
    getStepUp: () => stepUpView?.stepUp,
    loadStepUp: loadStepUpView
  });

  // 「更新於」整個工作臺只有一份，跟著標題走；離開前要放回去，不能跟著內容清掉。
  const syncLine = target.document.querySelector('#sync-line');
  const headingRow = element('div', 'section-heading');
  headingRow.append(...[heading, syncLine].filter(Boolean));
  const monthPanel = section('每個月用了多少');
  const monthInput = input('month', 'month', {
    value: taipeiTodayDate().slice(0, 7)
  });
  const monthSubmit = submitButton('查看月報');
  const monthForm = formOf(makeField('月份', monthInput), monthSubmit);
  const monthOutput = element('div', 'st-month');
  monthPanel.append(monthForm, monthOutput);

  const milestonePanel = section('現在走到哪一步');
  const milestoneOutput = element('div', 'card-list');
  const milestoneForms = element('div', 'card-list');
  milestonePanel.append(milestoneOutput, milestoneForms);

  const exportPanel = section(
    '匯出預約資料',
    '只匯出預約欄位，不含操作紀錄。下載有次數和期限。'
  );
  const exportFrom = input('date', 'from');
  const exportTo = input('date', 'to');
  const exportSubmit = submitButton('重新登入並建立匯出');
  const exportForm = formOf(
    makeField('起始日期', exportFrom),
    makeField('結束日期', exportTo),
    exportSubmit
  );
  const exportList = element('div', 'card-list');
  exportList.tabIndex = -1;
  const exportRetry = button('再讀一次匯出清單');
  exportRetry.hidden = true;
  const exportListStatus = element('p', 'result-summary');
  exportPanel.append(
    exportForm,
    element('h3', '', '最近的匯出'),
    exportListStatus,
    exportRetry,
    exportList
  );

  const retentionPanel = section('找患者');
  const retentionForms = element('div', 'card-list');
  const pendingHeader = element('div', 'list-section-heading');
  pendingHeader.append(element('h3', '', '待永久刪除清單'));
  const refreshPending = button('重新整理清單');
  pendingHeader.append(refreshPending);
  const pendingSummary = element('p', 'result-summary');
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

  const terminationPanel = section(
    '開啟終止通知',
    '資料可以分幾份返還，保存期限從最後一份起算。帳號撤權要由人員實際操作並核對。'
  );
  const noticeDate = input('date', 'noticeDate', { value: taipeiTodayDate() });
  noticeDate.readOnly = true;
  const noticeSubmit = submitButton('重新登入並開啟終止通知');
  // 一次只能有一張：已有進行中的就收起表單，換成這一句。
  const noticeHint = element('p');
  const noticeForm = formOf(makeField('通知日期', noticeDate), noticeSubmit);
  const terminationListHeader = element('div', 'list-section-heading');
  terminationListHeader.append(element('h3', '', '合作終止個案'));
  const refreshTerminations = button('重新整理清單');
  terminationListHeader.append(refreshTerminations);
  const terminationListSummary = element('p', 'result-summary');
  const terminationList = element('div', 'card-list');
  const terminationOutput = element('div', 'card-list');
  const receiptKind = select('receiptKind');
  for (const kind of [
    'data_return',
    'backup_disposition',
    'audit_disposition',
    'access_revocation'
  ])
    receiptKind.append(new Option(TERMINATION_RECEIPT_LABELS[kind], kind));
  const evidenceRef = evidenceInput();
  const recentExports = select('recentExport');
  // 下拉照選項的寬度，不縮成一般欄寬，所以外面多一層。
  const exportField = element('div');
  exportField.append(makeField('已簽收的匯出', recentExports));
  // 列到第幾筆只寫在這裡，按「顯示更多」後讀螢幕的人聽到的也是這一句。
  const exportNote = element('p', 'result-summary');
  exportNote.setAttribute('role', 'status');
  const exportMore = button('顯示更多');
  const evidenceField = evidenceLabel('核對', evidenceRef);
  const acknowledgmentSubmit = submitButton('重新登入並記錄確認');
  const acknowledgmentForm = formOf(
    makeField('確認項目', receiptKind),
    exportField,
    exportNote,
    evidenceField,
    exportMore,
    acknowledgmentSubmit
  );
  const closeSubmit = submitButton('重新登入並送交結案審查', 'danger-outline');
  const closeForm = formOf(closeSubmit);
  const cancelReason = reasonSelect('reasonCode', [], CANCEL_REASONS);
  const cancelSubmit = submitButton('重新登入並取消通知', 'danger-outline');
  const cancelForm = formOf(makeField('取消原因', cancelReason), cancelSubmit);
  // 選了一案才有得登記；載入中或讀取失敗時收起來，不會對舊資料送出。
  const caseForms = element('div');
  const caseLine = element('p', 'result-summary');
  caseForms.append(
    element('h3', '', '登記這一案'),
    caseLine,
    acknowledgmentForm,
    closeForm,
    cancelForm
  );
  caseForms.hidden = true;
  terminationPanel.append(
    noticeForm,
    noticeHint,
    terminationListHeader,
    terminationListSummary,
    terminationList,
    terminationOutput,
    caseForms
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
  // 刪除、終止不和每天會用的排在一起：另外一組，前面寫「少用」。
  const rareTabs = element('div', 'st-chips st-rare');
  rareTabs.setAttribute('role', 'group');
  rareTabs.setAttribute('aria-label', '少用');
  rareTabs.append(element('span', '', '少用'), ...tabButtons.slice(3));
  tabRow.append(...tabButtons.slice(0, 3), rareTabs);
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
        `monthly-usage?month=${encodeURIComponent(monthInput.value)}`
      );
      if (!disposed) monthOutput.replaceChildren(monthStatus(data));
    } catch (error) {
      if (!disposed) writeText(monthOutput, reportError(error));
    } finally {
      monthSubmit.disabled = false;
    }
  };

  // 確認尾款後就不能更正：先寫出會算成哪一天，年份或月份選錯才看得出來。
  function launchDateField(data, label, hint) {
    const launchDate = input('date', 'launchDate');
    const preview = element('p', 'result-summary');
    launchDate.addEventListener('input', () => {
      const day = launchDate.value;
      const same =
        day === data.formalLaunch.launchDate ? '和現在的日期相同。' : '';
      launchDate.setCustomValidity(same);
      preview.textContent =
        same ||
        (day &&
          zhDates(
            `尾款最早 ${monthAfter(day)} 可確認，維護費從${data.policyVersion === 'BD-POLICY-2026-11-24' ? ` ${day} ` : '確認尾款的隔天'}起算。${Date.parse(taipeiTodayDate()) - Date.parse(day) > 30 * 86400000 ? '這是 30 天以前的日期，請再看一次年和月。' : ''}`
          ));
    });
    return [launchDate, makeField(label, launchDate, hint), preview];
  }

  // 確認上線日、更正上線日、確認尾款同一個送法。
  function milestoneForm(label, action, path, nodes, readPayload, done) {
    const submit = submitButton(label);
    const form = formOf(...nodes, submit);
    onSubmit(form, async () => {
      const payload = readPayload();
      if (
        await runWrite(submit, action, `milestones/${path}`, readPayload, {
          reauthenticate: true,
          responseLabel: () => done(payload)
        })
      )
        await loadMilestones();
    });
    return form;
  }

  const loadMilestones = async () => {
    milestoneOutput.replaceChildren(element('li', '', '正在載入…'));
    try {
      const data = await api('milestones');
      if (disposed) return;
      const rows = [
        ['試營運', data.trial],
        ['正式上線', data.formalLaunch],
        ['正式營運', data.formalOperation],
        ['尾款', data.finalPayment, finalPaymentText(data)],
        ['維護期', data.maintenance]
      ];
      milestoneOutput.replaceChildren(
        ...rows.map(([label, value, text = milestoneText(value)]) => {
          const item = element('article', 'event-panel');
          item.append(element('h4', '', label), element('p', '', text));
          return item;
        })
      );
      milestoneForms.replaceChildren();
      const { formalLaunch, finalPayment } = data;
      if (!managerMay(storage?.getItem('calPilotRole'))) {
        if (
          formalLaunch.status === 'awaiting_acknowledgement' ||
          finalPayment.status === 'awaiting_acknowledgement'
        )
          milestoneForms.append(element('p', '', MILESTONE_NOT_FOR_MAINTAINER));
        return;
      }
      if (formalLaunch.status === 'awaiting_acknowledgement') {
        const evidenceRef = evidenceInput();
        const [launchDate, ...dateNodes] = launchDateField(
          data,
          '正式上線日',
          '確認尾款前都可以更正。'
        );
        milestoneForms.append(
          element('h3', '', '確認正式上線日'),
          milestoneForm(
            '重新登入並確認正式上線日',
            'formal_launch',
            'formal_launch/acknowledgements',
            [...dateNodes, evidenceLabel('', evidenceRef)],
            () => ({
              expectedVersion: data.revision,
              evidenceRef: evidenceRef.value,
              launchDate: launchDate.value
            }),
            (sent) =>
              `正式上線日已確認：${sent.launchDate}（單據 ${sent.evidenceRef}）。`
          )
        );
      } else if (finalPayment.status !== 'acknowledged') {
        const reasonCode = reasonSelect('reasonCode', [], CORRECTION_REASONS);
        const [launchDate, ...dateNodes] = launchDateField(
          data,
          '正確的上線日'
        );
        launchDate.max = taipeiTodayDate();
        const fold = element('details', 'st-fold');
        fold.append(
          element('summary', '', '更正上線日'),
          milestoneForm(
            '重新登入並更正',
            'launch_correction',
            'formal_launch/corrections',
            [...dateNodes, makeField('更正原因', reasonCode)],
            () => ({
              expectedVersion: data.revision,
              launchDate: launchDate.value,
              reasonCode: reasonCode.value
            }),
            (sent) => `上線日已更正為 ${sent.launchDate}，原本的紀錄還在。`
          )
        );
        milestoneForms.append(fold);
      }
      if (finalPayment.status === 'awaiting_acknowledgement') {
        const evidenceRef = evidenceInput();
        milestoneForms.append(
          element('h3', '', '確認尾款'),
          milestoneForm(
            '重新登入並確認尾款',
            'final_payment',
            'final_payment/acknowledgements',
            [evidenceLabel('尾款', evidenceRef)],
            () => ({
              expectedVersion: data.revision,
              evidenceRef: evidenceRef.value
            }),
            (sent) => `尾款已確認（單據 ${sent.evidenceRef}）。`
          )
        );
      }
    } catch (error) {
      milestoneOutput.replaceChildren(
        element('p', 'result-summary', reportError(error))
      );
    }
  };

  // 每筆匯出一張卡片，清單重讀時沿用。還沒按「開啟」的只有名稱，沒有 job.status。
  const exportCards = new Map();
  const updateExportCard = (card, job) => {
    card.querySelector('[data-export-period]').textContent = zhDates(
      `${job.from} 至 ${job.to}`
    );
    card.querySelector('[data-export-status]').textContent =
      EXPORT_STATUS_LABELS[job.status] ?? '狀態需人工確認';
    card.querySelector('[data-export-summary]').textContent =
      `${job.rowCount} 筆 · 剩餘 ${job.downloadsRemaining} 次下載 · 約 ${Math.max(1, Math.round(job.byteLength / 1024))} KB\n下載期限 ${dateLabel(job.downloadExpiresAt)}\n清除期限 ${dateLabel(job.purgeAt)}`;
    card.querySelector('[data-export-hash]').textContent = job.sha256;
    const download = card.querySelector('[data-export-download]');
    download.hidden = job.status !== 'ready' || job.downloadsRemaining === 0;
    const revoke = card.querySelector('[data-export-revoke]');
    revoke.hidden = !['ready', 'exhausted'].includes(job.status);
  };

  const makeExportCard = (job) => {
    const card = element('article', 'event-panel');
    const heading = element('h4');
    heading.dataset.exportPeriod = '';
    const state = element('p', 'result-summary');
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
    const path = `exports/${encodeURIComponent(job.exportId)}`;
    actions.append(refresh, download, revoke);
    card.append(heading, state, summary, verify, actions);
    const relabel = (label) => {
      job.label = label;
      if (!job.status) heading.textContent = label;
    };
    if (job.status) updateExportCard(card, job);
    else {
      relabel(job.label);
      refresh.textContent = '開啟';
      for (const part of [state, verify, download, revoke]) part.hidden = true;
    }
    exportCards.set(job.exportId, { card, job, relabel });
    refresh.addEventListener('click', async () => {
      refresh.disabled = true;
      try {
        Object.assign(job, await api(path));
        state.hidden = verify.hidden = false;
        refresh.textContent = '查詢狀態';
        updateExportCard(card, job);
        setStatus('匯出狀態已更新。', 'success');
      } catch (error) {
        if (!job.status) summary.textContent = '讀取失敗，請再按一次「開啟」。';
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
          api(`${path}/download`, {
            responseType: 'text',
            signal: controller.signal
          });
        const result = await (stepUpView?.stepUp.guard(fetchCsv, {
          signal: controller.signal,
          say: setStatus
        }) ??
          fetchCsv().catch((error) =>
            retryWithStepUp(error, fetchCsv, loadStepUpView, controller.signal)
          ));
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
        job.downloadsRemaining = Math.max(0, job.downloadsRemaining - 1);
        if (!job.downloadsRemaining) job.status = 'exhausted';
        updateExportCard(card, job);
        setStatus('CSV 已下載。', 'success');
      } catch (error) {
        let refusal;
        // 和「查詢狀態」同一個讀取；讀不到就維持伺服器那一句。
        if (error?.code === 'CONFLICT')
          try {
            const latest = await api(path, { signal: controller.signal });
            if (controller.signal.aborted || !isCurrentSession()) return;
            updateExportCard(card, Object.assign(job, latest));
            refusal = DOWNLOAD_REFUSALS[job.status];
            // 按鈕收起來時，焦點留在這張卡片上。
            if (
              download.hidden &&
              [document.body, download].includes(document.activeElement)
            )
              refresh.focus({ preventScroll: true });
          } catch {
            // 照原本那句寫。
          }
        if (!controller.signal.aborted && isViewActive())
          setStatus(
            refusal
              ? `${refusal}，不能再下載。請重新建立匯出。`
              : reportError(error),
            'error'
          );
      } finally {
        activeDownloadControllers.delete(controller);
        download.disabled = false;
      }
    });
    revoke.addEventListener('click', async () => {
      const revoked = await runWrite(
        revoke,
        `export-revoke-${job.exportId}`,
        `${path}/revoke`,
        () => ({})
      );
      if (revoked) {
        Object.assign(job, { status: 'revoked', downloadsRemaining: 0 });
        updateExportCard(card, job);
      }
    });
    return card;
  };

  onSubmit(exportForm, async () => {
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
      'exports',
      readPayload,
      {
        reauthenticate: true,
        responseLabel: () =>
          `匯出檔已建立（${payload.from} 至 ${payload.to}）。`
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
      writeText(line, patient ? `已選：${label}` : NO_PATIENT);
  };
  // 四種患者寫入的唯一入口：對象和欄位在按下時固定，送出前再核對，成功訊息寫明是誰。
  const writePatient = (
    control,
    action,
    readFields,
    responseLabel,
    options
  ) => {
    const { label } = selected ?? {};
    // 成功後清單會重讀並重新編號，訊息裡的順位要寫明是原本那份清單的。
    const who = selectedFromList
      ? label.replace('待永久刪除清單', '原清單')
      : label;
    return runWrite(
      control,
      `retention-${action}`,
      `retention/${action}`,
      () => ({ patientId: selected?.patientId ?? '', ...readFields() }),
      {
        ...options,
        refresh: true,
        responseLabel: (result) => responseLabel(result, who)
      }
    );
  };
  const searchQuery = input('search', 'patientSearch', {
    autocomplete: 'off'
  });
  searchQuery.placeholder = '例：王小明 或 0912345678';
  searchQuery.maxLength = 30;
  const searchSubmit = submitButton('找患者');
  const searchForm = formOf(makeField('姓名或電話', searchQuery), searchSubmit);
  const searchOutput = element('div', 'card-list');
  onSubmit(searchForm, async () => {
    const q = searchQuery.value.trim();
    searchOutput.replaceChildren();
    searchSubmit.disabled = true;
    try {
      const data = await api('retention/patient-search', {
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
            : listNote(
                data,
                `還有更多，這裡只列最新的 ${LIST_LIMIT} 位。請多輸入幾個字。`,
                `最多顯示 ${LIST_LIMIT} 位，請多輸入幾個字。`
              )
        )
      );
      for (const p of data.patients)
        searchOutput.append(
          listCard(p, [p.detail], '選這位', () => selectPatient(p))
        );
    } catch (error) {
      if (!disposed) setStatus(reportError(error), 'error');
    } finally {
      searchSubmit.disabled = false;
    }
  });

  const archiveSubmit = submitButton('重新登入並封存', 'secondary');
  const archiveForm = formOf(element('h4', '', '封存'), archiveSubmit);
  onSubmit(archiveForm, async () => {
    // 封存成功後保留選取，方便立刻復原。
    await writePatient(
      archiveSubmit,
      'archive',
      () => ({}),
      (result, who) =>
        `已封存：${who}。資料不會自動刪除，管理者可復原；${dateLabel(result.restorableUntil)} 起列入人工審理清單。`,
      { reauthenticate: true }
    );
  });

  const restoreSubmit = submitButton('復原封存患者', 'secondary');
  const restoreForm = formOf(element('h4', '', '復原'), restoreSubmit);
  onSubmit(restoreForm, async () => {
    await writePatient(
      restoreSubmit,
      'restore',
      () => ({}),
      (_, who) => `封存資料已復原：${who}。`
    );
  });

  const hold = select('hold');
  hold.append(
    new Option('設定法律保全', 'true'),
    new Option('解除法律保全', 'false')
  );
  const holdReason = reasonSelect('reasonCode');
  const holdSubmit = submitButton('重新登入並更新法律保全', 'secondary');
  const holdForm = formOf(
    element('h4', '', '法律保全'),
    makeField('要做的事', hold),
    makeField('原因', holdReason),
    holdSubmit
  );
  onSubmit(holdForm, async () => {
    await writePatient(
      holdSubmit,
      'legal-hold',
      () => ({ hold: hold.value === 'true', reasonCode: holdReason.value }),
      (result, who) =>
        `${result.legalHold ? '法律保全已設定' : '法律保全已解除'}：${who}。`,
      { reauthenticate: true }
    );
  });

  const deleteReason = reasonSelect('reasonCode');
  const confirmationLabel = element('label', '', '我確認永久刪除此患者資料');
  confirmation = input('checkbox', 'confirmed');
  confirmation.required = false;
  confirmationLabel.prepend(confirmation);
  const deleteSubmit = submitButton('重新登入並永久刪除', 'danger-outline');
  const deleteForm = formOf(
    element('h4', '', '永久刪除（無法復原）'),
    targetLine(),
    makeField('原因', deleteReason),
    confirmationLabel,
    deleteSubmit
  );
  onSubmit(deleteForm, async () => {
    if (!confirmation.checked) {
      setStatus('請先確認永久刪除。', 'error');
      confirmation.focus();
      return;
    }
    if (
      await writePatient(
        deleteSubmit,
        'permanent-delete',
        () => ({ reasonCode: deleteReason.value }),
        (_, who) => `永久刪除已完成：${who}。`,
        { reauthenticate: true, stillValid: () => confirmation.checked }
      )
    )
      selectPatient(undefined);
  });

  // 新紀錄由「待確認的新紀錄」清單選取，候選由查詢結果選取；沒有手動輸入欄。
  let provisional;
  let archivedCandidate;
  const NO_PROVISIONAL = '請先按上面的「找封存的資料」。';
  const identityTarget = element('p', 'result-summary', NO_PROVISIONAL);
  const identityCandidate = element('p', 'result-summary', '');
  const identityReason = reasonSelect('reasonCode', ['retention_expired']);
  const identitySubmit = submitButton('確認為同一人並復原', 'secondary');
  const identityOutput = element('div', 'card-list');
  const reviewsSummary = element('p', 'result-summary');
  const reviewsOutput = element('div', 'card-list');
  const identityForm = formOf(
    identityTarget,
    identityCandidate,
    makeField('確認原因', identityReason),
    identitySubmit
  );
  const reviewReads = createLatestGuard();
  async function loadIdentityReviews() {
    const isLatest = reviewReads();
    try {
      const data = await api('retention/identity-reviews');
      if (disposed || !isLatest()) return;
      reviewsOutput.replaceChildren();
      writeText(reviewsSummary, reviewsNote(data));
      for (const p of data.patients)
        reviewsOutput.append(
          listCard(p, [p.detail], '找封存的資料', () => {
            provisional = { patientId: p.patientId, label: p.label };
            archivedCandidate = undefined;
            writeText(identityTarget, `新紀錄：${p.label}`);
            identityCandidate.textContent = '';
            void lookupCandidates(provisional);
          })
        );
    } catch (error) {
      if (!disposed && isLatest())
        writeText(reviewsSummary, reportError(error));
    }
  }
  async function lookupCandidates(record) {
    identityOutput.replaceChildren();
    try {
      const data = await api(
        `retention/identity-candidates?patientId=${encodeURIComponent(record.patientId)}`
      );
      // 每按一次就是一個新物件：連按（含同一筆）時，只有最後一次的回應算數。
      if (disposed || provisional !== record) return;
      identityOutput.append(
        element(
          'p',
          'result-summary',
          `找到 ${data.candidates.length} 筆封存的資料。`
        )
      );
      data.candidates.forEach((c, index) => {
        const label = `封存資料 ${index + 1}`;
        const when = `封存時間：${dateLabel(c.archivedAt)}`;
        identityOutput.append(
          listCard(
            c,
            [when, holdLabel(c)],
            '選這一筆',
            () => {
              archivedCandidate = { patientId: c.patientId, label };
              writeText(identityCandidate, `已選：${label}（${when}）`);
              identitySubmit.focus();
            },
            label
          )
        );
      });
    } catch (error) {
      if (!disposed && provisional === record)
        setStatus(reportError(error), 'error');
    }
  }
  onSubmit(identityForm, async () => {
    const record = provisional;
    const candidate = archivedCandidate;
    if (
      await runWrite(
        identitySubmit,
        'retention-confirm-identity',
        'retention/confirm-identity',
        () => ({
          provisionalPatientId: provisional?.patientId ?? '',
          archivedPatientId: archivedCandidate?.patientId ?? '',
          reasonCode: identityReason.value
        }),
        {
          refresh: true,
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
    element('h3', '', '處理選好的患者'),
    targetLine(),
    element(
      'p',
      'section-description',
      '封存後清單上看不到，隨時可以復原；系統不會自動刪除。永久刪除不能復原，設了法律保全的不能刪。'
    ),
    element(
      'p',
      'section-description',
      '封存或永久刪除後，Google 日曆上這位客人的預約和回診提醒會一起移除；復原後，只把還沒到時間的加回日曆。'
    ),
    archiveForm,
    restoreForm,
    ...(managerMay(storage?.getItem('calPilotRole'))
      ? [holdForm, deleteForm]
      : []),
    element('h3', '', '待確認的新紀錄'),
    element(
      'p',
      'section-description',
      '預約標著「待櫃台確認」時，先核對本人，再找出以前封存的資料並確認。確認後原資料復原、新預約連回原紀錄；新建的暫時紀錄會封存保留，不會刪除。'
    ),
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
      writeText(
        pendingSummary,
        next === undefined
          ? `${pendingShown} 位患者待處理。`
          : `已顯示 ${pendingShown} 位患者，還有更多。`
      );
      const offset = pendingShown - patients.length;
      patients.forEach((patient, index) => {
        const position = offset + index + 1;
        pendingList.append(
          listCard(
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
      writeText(pendingSummary, reportError(error));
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
    // 取消以後就沒有下一步了；還沒登記任何返還步驟的才能取消。
    caseForms.hidden = !record || record.state === 'cancelled';
    cancelForm.hidden =
      record?.state !== 'termination_pending' || record.receipts.length > 0;
    if (record)
      writeText(
        caseLine,
        `對象：通知日 ${record.noticeDate}（${dateLabel(record.noticeStartedAt)} 建立）`
      );
  };
  const renderTerminationCase = (record) => {
    caseReads(); // 還沒回來的讀取作廢，不能蓋掉剛顯示的這一案。
    openCaseId = record.terminationId;
    setTerminationCase(record);
    const card = element('article', 'event-panel');
    card.append(
      element('h4', '', terminationState(record)),
      element('p', '', `通知日期：${record.noticeDate}`),
      element('p', '', `通知時間：${dateLabel(record.noticeStartedAt)}`),
      element('p', '', `通知期限：${dateLabel(record.noticeDueAt)}`),
      element(
        'p',
        '',
        `受控保存期限：${record.controlledRetentionUntil ? dateLabel(record.controlledRetentionUntil) : '尚未排定'}`
      )
    );
    const { cancellation, closeReadiness } = record;
    card.append(
      element(
        'p',
        'result-summary',
        cancellation
          ? `取消原因：${new Map(CANCEL_REASONS).get(cancellation.reasonCode)}（${dateLabel(cancellation.cancelledAt)}）`
          : record.state === 'manual_close_review'
            ? '等待人員確認；系統沒有停用服務或刪除資料。'
            : closeReadiness.ready
              ? '必要步驟已記錄，可送交人工結案審查。'
              : `尚缺：${closeReadiness.missingSteps.map((step) => TERMINATION_RECEIPT_LABELS[step] ?? step).join('、')}`
      )
    );
    // 分幾份返還時，合計涵蓋哪些日期、中間缺哪些，結案前看得到。
    const { returnCoverage } = record;
    if (returnCoverage)
      for (const [label, periods] of [
        ['合計涵蓋', returnCoverage.ranges],
        ['中間缺', returnCoverage.gaps]
      ])
        if (periods.length)
          card.append(
            element(
              'p',
              'result-summary',
              `${label}：${periods.map(({ from, to }) => `${from} 至 ${to}`).join('、')}`
            )
          );
    const receipts = element('div', 'card-list');
    for (const receipt of record.receipts) {
      const details = [
        TERMINATION_RECEIPT_LABELS[receipt.receiptKind],
        `時間 ${dateLabel(receipt.acknowledgedAt)}`
      ];
      if (receipt.evidenceRef) details.push(`單據 ${receipt.evidenceRef}`);
      if (receipt.exportId)
        details.push(
          receipt.from
            ? `匯出 ${receipt.from} 至 ${receipt.to} ${receipt.rowCount} 筆`
            : '匯出（期間沒有記錄，不在合計裡）'
        );
      if (receipt.sha256) details.push(`檔案驗證碼 ${receipt.sha256}`);
      receipts.append(element('p', 'section-description', details.join(' · ')));
    }
    if (record.receipts.length === 0)
      receipts.append(element('p', 'section-description', '尚無確認紀錄。'));
    card.append(element('h4', '', '已記錄的確認'), receipts);
    terminationOutput.replaceChildren(element('h3', '', '這一案的內容'), card);
  };

  async function loadTermination(id, { preserveStatus = false } = {}) {
    const isLatest = caseReads();
    // 載入中或失敗時畫面上沒有個案，就不能對舊資料送出（同一案重讀也一樣）。
    openCaseId = id;
    setTerminationCase(undefined);
    terminationOutput.textContent = '正在載入合作個案…';
    try {
      const record = await api(`terminations/${encodeURIComponent(id)}`);
      if (disposed || !isLatest()) return;
      renderTerminationCase(record);
    } catch (error) {
      if (disposed || !isLatest()) return;
      writeText(terminationOutput, reportError(error));
      if (!preserveStatus) setStatus(reportError(error), 'error');
    }
  }

  const caseListReads = createLatestGuard();
  async function loadTerminationList() {
    const isLatest = caseListReads();
    refreshTerminations.disabled = true;
    terminationListSummary.textContent = '正在載入清單…';
    try {
      const { terminations } = await api('terminations');
      if (disposed || !isLatest()) return;
      const running = terminations.find(
        ({ state }) => !/review|cancelled/.test(state)
      );
      noticeForm.hidden = Boolean(running);
      writeText(
        noticeHint,
        running
          ? `已有進行中的終止通知（通知日 ${running.noticeDate}），處理完或取消才能再開。`
          : ''
      );
      writeText(
        terminationListSummary,
        terminations.length === 0
          ? '目前沒有合作終止個案。'
          : terminations.length >= LIST_LIMIT
            ? `最多列出最近 ${LIST_LIMIT} 筆。`
            : ''
      );
      terminationList.replaceChildren(
        ...terminations.map((record) =>
          listCard(
            { label: terminationState(record) },
            [
              `通知日期：${record.noticeDate}`,
              `通知期限：${dateLabel(record.noticeDueAt)}`
            ],
            '查看這一案',
            () => void loadTermination(record.terminationId)
          )
        )
      );
    } catch (error) {
      if (disposed || !isLatest()) return;
      terminationList.replaceChildren();
      writeText(terminationListSummary, reportError(error));
    } finally {
      if (isLatest()) refreshTerminations.disabled = false;
    }
  }
  refreshTerminations.addEventListener(
    'click',
    () => void loadTerminationList()
  );

  const evidenceHint = evidenceField.lastElementChild;
  let exportCursor;
  const updateAcknowledgementFields = () => {
    const dataReturn = receiptKind.value === 'data_return';
    exportField.hidden = recentExports.disabled = !dataReturn;
    exportNote.hidden = !dataReturn;
    exportMore.hidden = !dataReturn || !exportCursor;
    evidenceField.hidden = evidenceRef.disabled = dataReturn;
    // 欄位下面有說明的表單，樣式另有一套對齊（:has）；說明沒顯示時要拿掉，兩個下拉才會同高。
    if (dataReturn) evidenceHint.remove();
    else evidenceField.append(evidenceHint);
  };
  const exportReads = createLatestGuard();
  // 只在下拉後面加，不重建：選好的那一筆不動。
  const listExports = ({ exports: jobs, nextCursor }) => {
    for (const job of jobs)
      recentExports.append(
        new Option((job.label = zhDates(job.label)), job.exportId)
      );
    exportCursor = nextCursor;
    updateAcknowledgementFields();
    exportMore.disabled = false;
    const shown = recentExports.length - 1;
    writeText(
      exportNote,
      shown ? `已列出最近 ${shown} 筆${nextCursor ? '，還有更早的' : ''}。` : ''
    );
  };
  let moreFailed;
  exportMore.addEventListener('click', async () => {
    const isLatest = exportReads();
    exportMore.disabled = true;
    try {
      const page = await api(`exports?cursor=${exportCursor}`);
      if (disposed || !isLatest()) return;
      listExports(page);
      // 讀到了就收掉上一次的錯誤；別的訊息留著。
      if (moreFailed && status.textContent === moreFailed) setStatus('');
    } catch (error) {
      if (disposed || !isLatest()) return;
      exportMore.disabled = false;
      setStatus(reportError(error), 'error');
      moreFailed = status.textContent;
    }
    // 按鈕停用或收起會丟掉焦點：接回按鈕，到底了就接到下拉。人已經移到別處就不動。
    if ([document.body, exportMore].includes(document.activeElement))
      (exportMore.hidden ? recentExports : exportMore).focus({
        preventScroll: true
      });
  });
  async function loadRecentExports() {
    const isLatest = exportReads();
    exportMore.disabled = true;
    let page;
    try {
      page = await api('exports');
    } catch {
      if (!disposed && isLatest()) {
        recentExports.replaceChildren(new Option(EXPORTS_FAILED, ''));
        exportNote.textContent = '';
        exportCursor = undefined;
        updateAcknowledgementFields();
        exportRetry.hidden = false;
        exportListStatus.textContent = EXPORTS_FAILED;
        return true;
      }
      return;
    }
    if (disposed || !isLatest()) return;
    recentExports.replaceChildren(new Option('請選擇', ''));
    listExports(page);
    const jobs = page.exports;
    exportListStatus.textContent =
      jobs.length || exportCards.size ? '' : '最近沒有匯出。';
    const focused = document.activeElement;
    const listed = new Set(jobs.map((job) => job.exportId));
    exportList.replaceChildren(
      // 清單只列最近幾筆；已經開啟過而不在裡面的，這一頁先留著。
      ...[...exportCards.values()]
        .filter(({ job }) => job.status && !listed.has(job.exportId))
        .map(({ card }) => card),
      ...jobs.map((job) => {
        const known = exportCards.get(job.exportId);
        known?.relabel(job.label);
        return known?.card ?? makeExportCard(job);
      })
    );
    // 重排會把卡片拆下再裝回，「再讀一次」也要收起來：把焦點接回去，不讓鍵盤使用者
    // 回到頁首。
    exportRetry.hidden = true;
    if (focused === exportRetry) exportList.focus();
    else if (focused !== document.activeElement && exportList.contains(focused))
      focused.focus({ preventScroll: true });
  }
  // 報讀走整頁唯一的狀態列；這一區的文字只給看的人。
  exportRetry.addEventListener('click', async () => {
    exportListStatus.textContent = '讀取中…';
    if (await loadRecentExports()) setStatus(EXPORTS_FAILED, 'error');
    // 讀到了就收掉這一句；別的訊息留著。
    else if (status.textContent === EXPORTS_FAILED) setStatus('');
  });
  receiptKind.addEventListener('change', updateAcknowledgementFields);
  updateAcknowledgementFields();
  onSubmit(noticeForm, async () => {
    // 畫面開過夜：通知日有法律意義，不默默改日期送出。
    const today = taipeiTodayDate();
    if (noticeDate.value !== today) {
      noticeDate.value = today;
      return setStatus(`通知日已改成今天（${today}），請再按一次。`);
    }
    const result = await runWrite(
      noticeSubmit,
      'termination-open',
      'terminations',
      () => ({ noticeDate: noticeDate.value }),
      {
        reauthenticate: true,
        responseLabel: (record) =>
          `${terminationState(record)}（通知日 ${record.noticeDate}）。`
      }
    );
    if (result) renderTerminationCase(result);
    // 沒開成也重讀：可能別人剛開了一張。
    if (result !== undefined) void loadTerminationList();
  });
  // 登記確認、送審、取消同一個送法：等待重新登入時，對象與內容都不能變。
  function onCaseSubmit(form, submit, path, readPayload, done) {
    onSubmit(form, async () => {
      if (!terminationCase) return;
      const payload = readPayload();
      const { receiptKind: kind } = payload;
      if (payload.exportId === '') {
        setStatus('請先選一筆已簽收的匯出。', 'error');
        return recentExports.focus();
      }
      const { terminationId: id, noticeDate: day } = terminationCase;
      const result = await runWrite(
        submit,
        kind
          ? `termination-receipt-${id}-${kind}`
          : `termination-${path}-${id}`,
        `terminations/${encodeURIComponent(id)}/${path}`,
        readPayload,
        {
          reauthenticate: true,
          stillValid: () => terminationCase?.terminationId === id,
          responseLabel: () => done(`（通知日 ${day}）`, kind)
        }
      );
      // 沒收到回應時也可能已經成立，開案表單要不要出現看清單。
      if (result !== undefined) void loadTerminationList();
      // 登記好就清掉選的匯出，下一份要重新選，不會把同一份再送一次。
      if (result) recentExports.value = '';
      // undefined＝另一筆寫入進行中，這次沒有開始；不可重讀而讓那一筆的對象失效。
      // 登記沒成功時也不重讀，填好的內容留著再按一次。等待期間換看另一案時，不把
      // 畫面拉回來。
      if ((result || (result === false && !kind)) && openCaseId === id)
        await loadTermination(id, { preserveStatus: true });
    });
  }
  onCaseSubmit(
    acknowledgmentForm,
    acknowledgmentSubmit,
    'acknowledgements',
    () =>
      receiptKind.value === 'data_return'
        ? { receiptKind: receiptKind.value, exportId: recentExports.value }
        : { receiptKind: receiptKind.value, evidenceRef: evidenceRef.value },
    (day, kind) => `${TERMINATION_RECEIPT_LABELS[kind]}已記錄${day}。`
  );
  onCaseSubmit(
    closeForm,
    closeSubmit,
    'close',
    () => ({ expectedVersion: terminationCase.version }),
    (day) => `已提交人工結案審查${day}。`
  );
  onCaseSubmit(
    cancelForm,
    cancelSubmit,
    'cancel',
    () => ({
      expectedVersion: terminationCase.version,
      reasonCode: cancelReason.value
    }),
    (day) => `終止通知已取消${day}。`
  );

  const onAccessChange = (event) => {
    synchronizePendingWriteKeyScope(storage?.getItem('calPilotCsrf'));
    if (event.detail?.authorized === true && isCurrentSession()) return;
    clearBusinessWriteIdempotencyKeys();
    if (!disposeView()) return;
    if (root.contains(syncLine)) root.before(syncLine);
    root.remove();
    navLink?.remove();
    target.history.replaceState(null, '', '#overview');
    onAccessInvalidated();
  };
  const onHashChange = () => {
    if (target.location.hash !== '#business-section') stopPending();
  };
  const onPageHide = (event) => {
    // 之後可能回到這一頁（bfcache）：只停送出，讀取還能用。
    if (event.persisted) abortSends();
    else stopPending();
  };
  const disposeView = () => {
    target.removeEventListener(
      'beauessence:workbench-access-change',
      onAccessChange
    );
    target.removeEventListener('hashchange', onHashChange);
    target.removeEventListener('pagehide', onPageHide);
    if (disposed) return false;
    disposed = true;
    stopPending();
    return true;
  };
  target.addEventListener(
    'beauessence:workbench-access-change',
    onAccessChange
  );
  target.addEventListener('hashchange', onHashChange);
  target.addEventListener('pagehide', onPageHide, { once: true });
  onSubmit(monthForm, () => {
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
    if (content.contains(syncLine)) root.prepend(syncLine);
    content.replaceChildren();
    root.prepend(heading);
    content.hidden = true;
    availability.textContent = '';
    availability.hidden = false;
    heading.classList.add('visually-hidden');
  };
}
