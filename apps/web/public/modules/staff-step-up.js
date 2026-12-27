import { isSessionHeld } from './calendar-pilot-authority.js';
import { afterPress, whenFree } from './press.js';
import { taipeiMinutes } from './taipei-time.js';
import { appendPhrases } from './ui-format.js';

// 員工敏感操作的驗證碼（STAFF-STEP-UP-2026-12-17）。
//
// 只有伺服器回報 `server` 模式時才改變畫面與流程。`firebase` 模式（沒設定時的預設）
// 與「查不到模式」一律照舊：照舊用 Google 重新登入，什麼都不多問、不多擋。
// 驗證結果只記在伺服器的登入 session；瀏覽器只記「到幾點」給畫面顯示。驗證碼、
// 綁定許可碼與設定金鑰都只留在記憶體與畫面上，不寫進任何 storage、網址或紀錄。

const BASE_PATH = '/v1/staff-step-up';
// 到期前這幾秒就當成過期：送出途中剛好到期會被伺服器拒絕，先問一次比較順。
const EXPIRY_MARGIN_MS = 15_000;

export const STEP_UP_TEXT = Object.freeze({
  title: '輸入驗證碼',
  lead: '刪除、匯出這類操作要確認是你本人。請打開手機的驗證器 App，輸入「一森渼 操作確認」那一列現在的 6 位數字。',
  after: '通過後 10 分鐘內不用再輸入。換手機或驗證器不見了，請找負責人。',
  field: '6 位數字',
  confirm: '確認',
  checking: '正在確認…',
  cancel: '取消',
  empty: '請輸入 6 位數字。',
  invalid: '數字不對，或已經換成下一組了。請輸入驗證器上現在的 6 位數字。',
  locked:
    '輸錯太多次，先鎖住一段時間（第一次 15 分鐘）。請稍後再試；急用請找負責人。',
  notEnrolled: '你還沒有設定驗證碼，這個操作要先設定。請找負責人當面設定。',
  sessionEnded: '這次登入已經結束（可能是連續輸錯太多次）。請重新登入。',
  unavailable: '驗證服務暫時不能用，請稍後再試。',
  network: '連線失敗，請稍後再試。',
  cancelled: '已取消，沒有送出。',
  waiting: '請在跳出來的視窗輸入驗證碼。',
  sending: '正在送出…'
});

export const STEP_UP_PANEL_TEXT = Object.freeze({
  heading: '驗證碼',
  needed:
    '刪除、匯出這類操作，送出前要輸入手機驗證器上的 6 位數字；輸入一次管 10 分鐘。',
  verifiedUntil: (clock) =>
    `已輸入驗證碼。${clock} 以前做刪除、匯出這類操作，不用再輸入。`,
  end: '現在結束',
  ending: '正在結束…',
  ended: '已結束。下次做刪除、匯出這類操作，要再輸入驗證碼。',
  notEnrolled:
    '你還沒有設定驗證碼，刪除、匯出這類操作會被擋下。請找負責人當面設定。',
  setupHeading: '設定驗證碼',
  setupLead:
    '負責人會當面給你一組「設定許可碼」（10 分鐘內有效、只能用一次）。請用自己的手機設定。',
  permitField: '設定許可碼',
  start: '開始設定',
  startWithLogin: '重新登入並開始設定',
  starting: '正在準備…',
  keyLead:
    '在手機的驗證器 App 點「＋」→「輸入設定金鑰」：帳戶名稱填「一森渼 操作確認」（和登入用的那一列分開），金鑰貼上下面這串（空格不用打），類型選「依時間」。這串只顯示這一次，10 分鐘內要完成，完成前請不要離開這一頁。',
  copy: '複製這串',
  copied: '已複製。',
  openApp: '在這支手機的驗證器開啟',
  codeField: '驗證器上現在的 6 位數字',
  finish: '完成設定',
  finishing: '正在設定…',
  done: '設定完成。之後做刪除、匯出這類操作，輸入驗證器上的 6 位數字就好；剛才用過的那組數字不能再用，請等它換下一組。',
  permitInvalid: '許可碼要是 16 個以上的英文字母或數字，請照負責人給的輸入。',
  closed: '現在沒有開放設定驗證碼，請找負責人。',
  denied: '許可碼不對或已經過期，請找負責人重新給一組。',
  conflict:
    '已經設定過了，或設定超過 10 分鐘、換了頁面。要重來請按「開始設定」；要換手機請找負責人重設。'
});

/** 驗證器顯示「123 456」、全形數字或從別處貼上都收；整理後必須剛好 6 位數字。 */
export function normalizeStepUpCode(value) {
  const digits = String(value ?? '')
    .replace(/[\uFF10-\uFF19]/g, (digit) =>
      String.fromCharCode(digit.charCodeAt(0) - 0xff10 + 0x30)
    )
    .replace(/[\s\-‐-―]/g, '');
  return /^[0-9]{6}$/.test(digits) ? digits : undefined;
}

/** 輸入框只留數字（最多 6 位）：貼上「123 456」會直接變成「123456」。 */
export function stepUpCodeInputValue(value) {
  return String(value ?? '')
    .replace(/[\uFF10-\uFF19]/g, (digit) =>
      String.fromCharCode(digit.charCodeAt(0) - 0xff10 + 0x30)
    )
    .replace(/[^0-9]/g, '')
    .slice(0, 6);
}

/** 只收伺服器約定的三個欄位；形狀不對就當成不知道（照舊模式處理）。 */
export function parseStepUpStatus(value) {
  if (value === null || typeof value !== 'object') return undefined;
  const { mode, enrolled, verifiedUntil } = value;
  if (mode !== 'firebase' && mode !== 'server') return undefined;
  if (typeof enrolled !== 'boolean') return undefined;
  if (
    verifiedUntil !== null &&
    (typeof verifiedUntil !== 'string' ||
      Number.isNaN(Date.parse(verifiedUntil)))
  )
    return undefined;
  return { mode, enrolled, verifiedUntil };
}

function stepUpFailure(status, code, cause) {
  const error = new Error(
    stepUpErrorMessage({ status, code }) ?? '目前無法完成操作，請稍後再試。',
    cause === undefined ? undefined : { cause }
  );
  error.name = 'StepUpRequestError';
  return Object.assign(error, {
    status,
    ...(typeof code === 'string' ? { code } : {})
  });
}

/** 只認驗證碼自己的失敗（其他錯誤、舊模式的訊息一律照舊，回傳 undefined）。 */
export function stepUpOwnMessage(error) {
  return error?.name === 'StepUpRequestError' ||
    String(error?.code).startsWith('STEP_UP_')
    ? stepUpErrorMessage(error)
    : undefined;
}

/** 驗證碼相關的失敗 → 一句白話；不是驗證碼的問題回傳 undefined。 */
export function stepUpErrorMessage(error) {
  const code = error?.code;
  if (code === 'STEP_UP_INVALID') return STEP_UP_TEXT.invalid;
  if (code === 'STEP_UP_LOCKED') return STEP_UP_TEXT.locked;
  if (code === 'STEP_UP_NOT_ENROLLED') return STEP_UP_TEXT.notEnrolled;
  if (code === 'STEP_UP_CANCELLED') return STEP_UP_TEXT.cancelled;
  if (error?.status === 401 || code === 'AUTHENTICATION_REQUIRED')
    return STEP_UP_TEXT.sessionEnded;
  if (error?.status === 503 || code === 'SERVICE_UNAVAILABLE')
    return STEP_UP_TEXT.unavailable;
  if (
    code === 'NETWORK_ERROR' ||
    error?.name === 'TypeError' ||
    error?.name === 'TimeoutError'
  )
    return STEP_UP_TEXT.network;
  return undefined;
}

/**
 * @typedef {{ method?: string, body?: unknown, reauthToken?: string,
 *   signal?: AbortSignal }} StepUpCallOptions
 */

/**
 * @param {string} path
 * @param {StepUpCallOptions & { fetchImpl: typeof fetch,
 *   storage: Pick<Storage, 'getItem'> | undefined }} options
 */
async function callStepUp(
  path,
  { method = 'GET', body, reauthToken, signal, fetchImpl, storage }
) {
  const csrf = storage?.getItem('calPilotCsrf');
  if (typeof csrf !== 'string' || csrf === '')
    throw stepUpFailure(401, 'AUTHENTICATION_REQUIRED');
  const headers = { Accept: 'application/json', 'X-CSRF-Token': csrf };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (typeof reauthToken === 'string' && reauthToken !== '')
    headers['x-reauth-id-token'] = reauthToken;
  // 卡住的連線 30 秒後當成斷線。
  const deadline = AbortSignal.timeout(30_000);
  let response;
  let data;
  try {
    response = await fetchImpl(`${BASE_PATH}${path}`, {
      method,
      credentials: 'same-origin',
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: signal ? AbortSignal.any([deadline, signal]) : deadline
    });
    data = await response.json().catch((error) => {
      // 讀到一半逾時或斷線不是「空的回應」。
      if (response.ok && error?.name !== 'SyntaxError') throw error;
      return undefined;
    });
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw stepUpFailure(0, 'NETWORK_ERROR', error);
  }
  if (!response.ok) {
    const code = data?.error?.code;
    throw stepUpFailure(
      response.status,
      typeof code === 'string' ? code : undefined
    );
  }
  return data;
}

function cancelledError() {
  return Object.assign(new Error(STEP_UP_TEXT.cancelled), {
    code: 'STEP_UP_CANCELLED'
  });
}

/**
 * 6 位數驗證碼框：單一欄位、可貼上。按確認時呼叫 verify(code)；數字不對就留在框內
 * 重輸，其他失敗（鎖定、登入結束、服務中斷）關框並拒絕。取消或 signal 中止也拒絕。
 */
export function promptStepUpCode({
  verify,
  signal,
  documentRef = globalThis.document
}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(cancelledError());
      return;
    }
    const make = (tag, className, text) => {
      const node = documentRef.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined)
        if (tag === 'p') appendPhrases(node, text, documentRef);
        else node.textContent = text;
      return node;
    };
    const dialog = make('dialog', 'confirm-dialog');
    dialog.dataset.stepUpDialog = '';
    dialog.setAttribute('aria-labelledby', 'step-up-heading');
    dialog.setAttribute('aria-describedby', 'step-up-lead');
    const form = make('form');
    form.noValidate = true;
    const heading = make('h2', 'confirm-dialog-title', STEP_UP_TEXT.title);
    heading.id = 'step-up-heading';
    const lead = make('p', 'confirm-dialog-message', STEP_UP_TEXT.lead);
    lead.id = 'step-up-lead';
    const label = make('label', 'confirm-dialog-secret', STEP_UP_TEXT.field);
    const input = make('input', 'cp-otp-input');
    Object.assign(input, {
      name: 'code',
      type: 'text',
      inputMode: 'numeric',
      autocomplete: 'one-time-code',
      spellcheck: false
    });
    input.setAttribute('enterkeyhint', 'done');
    const error = make('p', 'field-error');
    error.id = 'step-up-error';
    error.setAttribute('role', 'alert');
    error.hidden = true;
    input.setAttribute('aria-describedby', error.id);
    label.append(input);
    const after = make('p', 'section-description', STEP_UP_TEXT.after);
    const actions = make('div', 'confirm-dialog-actions');
    const cancel = make(
      'button',
      'button button-secondary',
      STEP_UP_TEXT.cancel
    );
    cancel.type = 'button';
    const confirm = make(
      'button',
      'button button-primary',
      STEP_UP_TEXT.confirm
    );
    confirm.type = 'submit';
    actions.append(cancel, confirm);
    form.append(heading, lead, label, error, after, actions);
    dialog.append(form);

    let settled = false;
    const finish = (settle, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      if (dialog.open) dialog.close();
      dialog.remove();
      settle(value);
    };
    const onCancel = () => finish(reject, cancelledError());
    const onAbort = () => finish(reject, cancelledError());
    const showError = (message) => {
      error.textContent = message;
      error.hidden = false;
      input.setAttribute('aria-invalid', 'true');
      input.focus();
    };
    // 貼上或自動填入「123 456」時，欄位直接整理成 6 位數字。
    input.addEventListener('input', () => {
      const cleaned = stepUpCodeInputValue(input.value);
      if (cleaned !== input.value) input.value = cleaned;
      if (!error.hidden) {
        error.hidden = true;
        input.removeAttribute('aria-invalid');
      }
    });
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (confirm.disabled) return;
      const code = normalizeStepUpCode(input.value);
      if (code === undefined) {
        showError(STEP_UP_TEXT.empty);
        return;
      }
      confirm.disabled = true;
      confirm.textContent = STEP_UP_TEXT.checking;
      try {
        await verify(code);
        finish(resolve, undefined);
      } catch (failure) {
        if (settled) return;
        if (failure?.name === 'AbortError') {
          finish(reject, cancelledError());
          return;
        }
        if (failure?.code === 'STEP_UP_INVALID') {
          confirm.disabled = false;
          confirm.textContent = STEP_UP_TEXT.confirm;
          input.value = '';
          showError(STEP_UP_TEXT.invalid);
          return;
        }
        finish(reject, failure);
      }
    });
    cancel.addEventListener('click', onCancel);
    // Esc 關框等於取消。
    dialog.addEventListener('close', onCancel);
    signal?.addEventListener('abort', onAbort, { once: true });
    // 登入過期、等人重新登入：不能在說明卡上面打開。
    if (isSessionHeld()) return onCancel();
    documentRef.body.append(dialog);
    dialog.showModal();
    input.focus();
  });
}

/**
 * 一個登入 session 的驗證碼狀態。status：undefined＝還沒查；null＝查不到（照舊
 * 模式處理）；物件＝伺服器的回答。
 */
export function createStaffStepUp({
  fetchImpl = globalThis.fetch,
  storage = globalThis.sessionStorage,
  now = () => Date.now(),
  prompt = promptStepUpCode
} = {}) {
  let status;
  let loading;
  const listeners = new Set();
  const set = (next) => {
    status = next;
    for (const listener of listeners) listener(status);
  };
  const call = (
    /** @type {string} */ path,
    /** @type {StepUpCallOptions} */ options = {}
  ) => whenFree(callStepUp(path, { ...options, fetchImpl, storage }));

  const session = {
    csrf: storage?.getItem('calPilotCsrf') ?? null,
    get status() {
      return status;
    },
    /** 伺服器確定是新模式才是 true；還沒查到或查不到都是 false（照舊）。 */
    get serverMode() {
      return status?.mode === 'server';
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** 別人（工作臺）剛查到的模式直接用，不必再問一次伺服器。 */
    seed(next) {
      const parsed = parseStepUpStatus(next);
      if (parsed !== undefined) set(parsed);
    },
    load(/** @type {{ signal?: AbortSignal }} */ { signal } = {}) {
      loading ??= call('', { signal })
        .then(parseStepUpStatus, () => undefined)
        .then((next) => {
          loading = undefined;
          set(next ?? null);
          return status;
        });
      return loading;
    },
    verifiedNow() {
      const until = Date.parse(status?.verifiedUntil ?? '');
      return Number.isFinite(until) && until - now() > EXPIRY_MARGIN_MS;
    },
    /** 新模式且還沒驗證（或快到期）時跳出驗證碼框；其他情況直接過。 */
    async ensure(/** @type {{ signal?: AbortSignal }} */ { signal } = {}) {
      if (!session.serverMode || session.verifiedNow()) return;
      if (status.enrolled === false)
        throw stepUpFailure(403, 'STEP_UP_NOT_ENROLLED');
      await prompt({
        signal,
        verify: async (code) => {
          const next = parseStepUpStatus(
            await call('/verify', { method: 'POST', body: { code }, signal })
          );
          if (next === undefined) throw stepUpFailure(503);
          set(next);
        }
      });
    },
    /**
     * 執行一次請求；伺服器回「還沒驗證」（剛好到期、或在別的分頁結束了）時，
     * 問一次驗證碼再送同一筆（同一個 operation，冪等鍵不變）。只重送一次。
     */
    async run(
      operation,
      /** @type {{ signal?: AbortSignal }} */ { signal } = {}
    ) {
      try {
        return await operation();
      } catch (error) {
        try {
          return await session.recover(error, operation, { signal });
        } catch (failure) {
          // 伺服器的拒絕訊息是固定英文：換成白話，所在頁面直接顯示就好。
          const text = stepUpOwnMessage(failure);
          throw text === undefined || failure?.name === 'StepUpRequestError'
            ? failure
            : Object.assign(new Error(text, { cause: failure }), {
                code: failure.code,
                status: failure.status
              });
        }
      }
    },
    /**
     * 敏感操作的入口：新模式（且 ask）先確定驗證過，再用 run() 送出；舊模式直接 run()。
     * say 是所在頁面的狀態列，等驗證碼時提示一句。
     */
    async guard(
      operation,
      /** @type {{ signal?: AbortSignal, ask?: boolean, say?: (text: string) => void }} */ {
        signal,
        ask = true,
        say
      } = {}
    ) {
      if (ask) await session.prepare({ signal, say });
      return session.run(operation, { signal });
    },
    /** 新模式才做：還沒驗證就提示並跳出驗證碼框，通過後提示送出中。 */
    async prepare(
      /** @type {{ signal?: AbortSignal, say?: (text: string) => void }} */ {
        signal,
        say
      } = {}
    ) {
      if (!session.serverMode) return;
      if (!session.verifiedNow()) say?.(STEP_UP_TEXT.waiting);
      await session.ensure({ signal });
      say?.(STEP_UP_TEXT.sending);
    },
    /** run() 的後半：已經收到失敗時用。不是「還沒驗證」就原樣丟回。 */
    async recover(
      error,
      operation,
      /** @type {{ signal?: AbortSignal }} */ { signal } = {}
    ) {
      if (error?.code !== 'STEP_UP_REQUIRED') throw error;
      // 伺服器既然這樣回答，就是新模式；登入狀態以伺服器為準。
      set({
        mode: 'server',
        enrolled: status?.enrolled ?? true,
        verifiedUntil: null
      });
      await session.ensure({ signal });
      return operation();
    },
    async end(/** @type {{ signal?: AbortSignal }} */ { signal } = {}) {
      const next = parseStepUpStatus(
        await call('/end', { method: 'POST', signal })
      );
      set(next ?? { ...status, verifiedUntil: null });
    },
    enrollStart({ permit, reauthToken, signal }) {
      return call('/enrollment/start', {
        method: 'POST',
        body: { permit },
        reauthToken,
        signal
      });
    },
    async enrollConfirm({ permit, code, reauthToken, signal }) {
      await call('/enrollment/confirm', {
        method: 'POST',
        body: { permit, code },
        reauthToken,
        signal
      });
      loading = undefined;
      await session.load({ signal });
    }
  };
  return session;
}

let shared;

/** 這個分頁共用一份（商務區與預約卡片的刪除看到同一個「到幾點」）；換人登入就換一份。 */
export function sharedStaffStepUp() {
  const csrf = globalThis.sessionStorage?.getItem('calPilotCsrf') ?? null;
  if (shared === undefined || shared.csrf !== csrf)
    shared = createStaffStepUp();
  return shared;
}

function clockOf(iso) {
  const minutes = taipeiMinutes(iso);
  const pad = (value) => String(value).padStart(2, '0');
  return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

function setupErrorMessage(error) {
  if (error?.status === 404) return STEP_UP_PANEL_TEXT.closed;
  if (error?.code === 'AUTHORIZATION_DENIED' || error?.status === 403)
    return (
      stepUpErrorMessage(error) ??
      (error?.code === 'VALIDATION_FAILED'
        ? STEP_UP_PANEL_TEXT.permitInvalid
        : STEP_UP_PANEL_TEXT.denied)
    );
  if (error?.code === 'CONFLICT' || error?.status === 409)
    return STEP_UP_PANEL_TEXT.conflict;
  if (error?.status === 400) return STEP_UP_PANEL_TEXT.permitInvalid;
  return (
    stepUpErrorMessage(error) ??
    (typeof error?.message === 'string' && /[一-鿿]/.test(error.message)
      ? error.message
      : '目前無法完成操作，請稍後再試。')
  );
}

/**
 * 商務區頂端的驗證碼區塊。新模式：顯示「到幾點」與「現在結束」；沒設定時顯示設定
 * 流程。舊模式：整塊隱藏，除非網址帶 `stepUpSetup=1`（負責人當面開放設定時才給的
 * 連結），這時只顯示設定流程，送出前照舊用 Google 重新登入。
 */
export function mountStaffStepUpPanel({
  container,
  stepUp,
  requestToken,
  setupRequested = false,
  documentRef = globalThis.document,
  clipboard = globalThis.navigator?.clipboard,
  isActive = () => true,
  say = /** @type {(text: string, state?: string) => void} */ (() => {})
}) {
  const make = (tag, className, text) => {
    const node = documentRef.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined)
      if (tag === 'p') appendPhrases(node, text, documentRef);
      else node.textContent = text;
    return node;
  };
  const T = STEP_UP_PANEL_TEXT;
  container.hidden = true;
  container.dataset.stepUpPanel = '';
  container.append(make('h3', '', T.heading));
  const line = make('p', 'section-description');
  line.dataset.stepUpLine = '';
  const endButton = make('button', 'button button-secondary', T.end);
  endButton.type = 'button';
  endButton.dataset.stepUpEnd = '';
  // 結果訊息寫在所在頁面原本的狀態列（say），這裡不另立第二個狀態列。

  // ---- 設定流程 -----------------------------------------------------------
  const setup = make('div', 'card-list');
  setup.dataset.stepUpSetup = '';
  setup.hidden = true;
  setup.append(
    make('h4', '', T.setupHeading),
    make('p', 'section-description', T.setupLead)
  );
  const permitForm = make('form', 'filter-bar');
  permitForm.noValidate = true;
  const permitInput = make('input');
  Object.assign(permitInput, {
    name: 'permit',
    type: 'text',
    autocomplete: 'off',
    spellcheck: false,
    autocapitalize: 'off'
  });
  const permitLabel = make('label', '', T.permitField);
  permitLabel.append(permitInput);
  const startButton = make('button', 'button button-primary', T.start);
  startButton.type = 'submit';
  permitForm.append(permitLabel, startButton);

  const keyBox = make('div', 'card-list');
  keyBox.hidden = true;
  const keyLead = make('p', '', T.keyLead);
  const keyText = make('code', 'cp-secret');
  keyText.dataset.stepUpKey = '';
  const keyActions = make('div', 'filter-bar');
  const copyButton = make('button', 'button button-secondary', T.copy);
  copyButton.type = 'button';
  const openLink = make('a', 'button button-secondary', T.openApp);
  keyActions.append(copyButton, openLink);
  const codeForm = make('form', 'filter-bar');
  codeForm.noValidate = true;
  const codeInput = make('input', 'cp-otp-input');
  Object.assign(codeInput, {
    name: 'code',
    type: 'text',
    inputMode: 'numeric',
    autocomplete: 'one-time-code',
    spellcheck: false
  });
  const codeLabel = make('label', '', T.codeField);
  codeLabel.append(codeInput);
  const finishButton = make('button', 'button button-primary', T.finish);
  finishButton.type = 'submit';
  codeForm.append(codeLabel, finishButton);
  keyBox.append(keyLead, keyText, keyActions, codeForm);
  setup.append(permitForm, keyBox);
  // 錯誤也寫在區塊底部：手機上商務頁的狀態列可能在螢幕外。螢幕閱讀器只念狀態列那一份。
  const note = make('p', 'field-error');
  note.hidden = true;
  note.setAttribute('aria-hidden', 'true');
  container.append(line, endButton, setup, note);
  /** @param {string} text @param {string} [state] */
  const tell = (text, state) => {
    say(text, state);
    note.textContent = state === 'error' ? text : '';
    note.hidden = state !== 'error';
  };

  // 許可碼與金鑰只在這個閉包與畫面上；完成、重來或離開就清掉。
  let permit;
  const forgetKey = () => {
    permit = undefined;
    keyText.textContent = '';
    openLink.removeAttribute('href');
    codeInput.value = '';
    keyBox.hidden = true;
    permitForm.hidden = false;
  };

  const loginFirst = () => stepUp.status?.mode !== 'server';
  const paint = (status) => {
    if (!isActive()) return;
    const server = status?.mode === 'server';
    const showSetup =
      status !== undefined &&
      status !== null &&
      status.enrolled === false &&
      (server || setupRequested);
    container.hidden = !(server || showSetup);
    setup.hidden = !showSetup;
    startButton.textContent = loginFirst() ? T.startWithLogin : T.start;
    if (!server) {
      line.hidden = true;
      endButton.hidden = true;
      return;
    }
    line.hidden = false;
    if (!status.enrolled) {
      line.textContent = T.notEnrolled;
      endButton.hidden = true;
    } else if (stepUp.verifiedNow()) {
      line.textContent = T.verifiedUntil(clockOf(status.verifiedUntil));
      endButton.hidden = false;
    } else {
      line.textContent = T.needed;
      endButton.hidden = true;
    }
  };
  const unsubscribe = stepUp.subscribe(paint);
  // 到期時把「到幾點」換回說明，不必等下一次操作。這一塊會變高或變矮，下面的分頁鈕跟著移：
  // 正按著就等放開；交出去的是同一個函式，按很久也只排一次。
  const expire = () => paint(stepUp.status);
  const clock = globalThis.setInterval(() => afterPress(expire), 30_000);

  endButton.addEventListener('click', async () => {
    endButton.disabled = true;
    endButton.textContent = T.ending;
    try {
      await stepUp.end();
      tell(T.ended, 'success');
    } catch (error) {
      tell(setupErrorMessage(error), 'error');
    } finally {
      endButton.disabled = false;
      endButton.textContent = T.end;
    }
  });

  permitForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (startButton.disabled) return;
    const value = permitInput.value.trim();
    if (!/^[A-Za-z0-9]{16,64}$/.test(value)) {
      tell(T.permitInvalid, 'error');
      permitInput.focus();
      return;
    }
    forgetKey();
    startButton.disabled = true;
    tell(T.starting);
    try {
      // 舊模式要先用 Google 重新登入（含手機驗證碼）；這是第一個非同步動作，
      // Google 視窗才不會被瀏覽器當成彈出廣告擋掉。
      const reauthToken = loginFirst()
        ? await whenFree(requestToken())
        : undefined;
      const result = await stepUp.enrollStart({ permit: value, reauthToken });
      if (!isActive()) return;
      permit = value;
      permitInput.value = '';
      keyText.textContent = String(result.secret).replace(
        /(.{4})(?=.)/g,
        '$1 '
      );
      const uri = String(result.otpauthUri);
      if (/^otpauth:\/\//.test(uri)) openLink.href = uri;
      openLink.hidden = !openLink.hasAttribute('href');
      keyBox.hidden = false;
      // 金鑰出來後只留下一步，免得以為還要再填一次許可碼。
      permitForm.hidden = true;
      tell('');
      codeInput.focus();
    } catch (error) {
      tell(setupErrorMessage(error), 'error');
    } finally {
      startButton.disabled = false;
    }
  });

  copyButton.addEventListener('click', async () => {
    try {
      await clipboard.writeText(keyText.textContent.replaceAll(' ', ''));
      tell(T.copied, 'success');
    } catch {
      // 不能複製（瀏覽器不允許）就請人照著打；金鑰仍在畫面上。
      tell('這台裝置不能自動複製，請照著畫面上的字輸入。', 'error');
    }
  });

  codeInput.addEventListener('input', () => {
    const cleaned = stepUpCodeInputValue(codeInput.value);
    if (cleaned !== codeInput.value) codeInput.value = cleaned;
  });

  codeForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (finishButton.disabled || permit === undefined) return;
    const code = normalizeStepUpCode(codeInput.value);
    if (code === undefined) {
      tell(STEP_UP_TEXT.empty, 'error');
      codeInput.focus();
      return;
    }
    finishButton.disabled = true;
    tell(T.finishing);
    try {
      const reauthToken = loginFirst()
        ? await whenFree(requestToken())
        : undefined;
      await stepUp.enrollConfirm({ permit, code, reauthToken });
      if (!isActive()) return;
      forgetKey();
      tell(T.done, 'success');
    } catch (error) {
      codeInput.value = '';
      if (error?.code === 'STEP_UP_INVALID') {
        tell(STEP_UP_TEXT.invalid, 'error');
        codeInput.focus();
      } else {
        // 許可碼已用掉或過期：金鑰也作廢，回到第一步。
        if (error?.status === 409 || error?.status === 403) forgetKey();
        tell(setupErrorMessage(error), 'error');
      }
    } finally {
      finishButton.disabled = false;
    }
  });

  paint(stepUp.status);
  return () => {
    unsubscribe();
    globalThis.clearInterval(clock);
    forgetKey();
  };
}

/**
 * 商務頁用的一次接好：驗證碼區塊、文字改成「輸入驗證碼」、開頁時查一次模式。
 * 放在這裡而不是商務頁本身，商務頁延後載入的大小才不會超過預算。
 */
export function attachStaffStepUp({
  content,
  target,
  signal,
  isActive,
  say,
  requestToken,
  documentRef = globalThis.document
}) {
  const stepUp = sharedStaffStepUp();
  const panel = documentRef.createElement('article');
  panel.className = 'event-panel';
  // 放在商務區標題列下面、分頁按鈕上面。
  const heading = content.querySelector(':scope > .section-heading');
  if (heading) heading.after(panel);
  else content.prepend(panel);
  let setupRequested = false;
  try {
    setupRequested =
      new URL(target.location.href).searchParams.get('stepUpSetup') === '1';
  } catch {
    // 測試用的假視窗沒有網址。
  }
  const disposePanel = mountStaffStepUpPanel({
    container: panel,
    stepUp,
    setupRequested,
    requestToken: () => requestToken({ target, signal }),
    isActive,
    say,
    documentRef
  });
  // 新模式：按鈕與說明不再寫「重新登入」，改成要輸入驗證碼。
  const relabel = (current) => {
    if (current?.mode !== 'server') return;
    for (const node of content.querySelectorAll('button'))
      if (node.textContent.startsWith(RELOGIN_PREFIX))
        node.textContent = node.textContent.slice(RELOGIN_PREFIX.length);
    for (const node of content.querySelectorAll('p.section-description'))
      if (node.textContent.includes(RETENTION_RELOGIN))
        node.textContent = node.textContent.replace(
          RETENTION_RELOGIN,
          RETENTION_CODE
        );
  };
  const stop = stepUp.subscribe(relabel);
  // 之後才畫出來的按鈕（里程碑等）也要改字；改完的字不再以「重新登入並」開頭，不會一直觸發。
  const Observer = documentRef.defaultView?.MutationObserver;
  const watcher = Observer
    ? new Observer(() => relabel(stepUp.status))
    : undefined;
  watcher?.observe(content, { childList: true, subtree: true });
  // 工作臺已經把查到的模式交過來（seed）就直接用；沒有才查一次。
  if (stepUp.status === undefined || stepUp.status === null)
    void stepUp.load({ signal });
  else relabel(stepUp.status);
  return {
    stepUp,
    panel,
    dispose() {
      stop();
      watcher?.disconnect();
      disposePanel();
    }
  };
}

const RELOGIN_PREFIX = '重新登入並';
const RETENTION_RELOGIN = '封存與永久刪除要重新登入。';
const RETENTION_CODE = '封存、永久刪除與法律保全要輸入驗證碼。';
