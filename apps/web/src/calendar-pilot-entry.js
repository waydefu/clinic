import { assertRenderable } from '../public/modules/trusted-html.js';
import {
  clearCoverForFocus,
  holdHeight,
  keepPlace,
  moveBy,
  scrollToElement
} from '../public/modules/scroll-motion.js';
import {
  isPausedResponse,
  PAUSED_FOR_STAFF
} from '../public/modules/paused-response.js';
import { showSessionEnded } from '../public/modules/session-ended.js';
import {
  afterPress,
  released,
  styleWhenFree,
  whenFree
} from '../public/modules/press.js';
import { activateFormPlaceholders } from '../public/modules/form-placeholders.js';
import { getApps, initializeApp } from 'firebase/app';
import {
  GoogleAuthProvider,
  TotpMultiFactorGenerator,
  getAuth,
  getMultiFactorResolver,
  getRedirectResult,
  multiFactor,
  onAuthStateChanged,
  reauthenticateWithPopup,
  signInWithRedirect,
  signOut
} from 'firebase/auth';
import {
  firstAuthStateChanged,
  resolveBootUser
} from '../public/modules/pilot-auth-state.js';
import {
  CALENDAR_PILOT_ASK_SIGN_IN_KEY,
  CALENDAR_PILOT_LOGOUT_INCOMPLETE_TEXT,
  verifyCalendarPilotClientSession,
  calendarPilotVerifiedActor,
  completeGoogleSignIn as completeGoogleTotpSignIn,
  isCalendarPilotLogoutInProgress,
  registerCalendarPilotReauthenticationBridge,
  startCalendarPilotClientSession,
  teardownCalendarPilotSessions
} from '../public/modules/pilot-google-totp-session.js';
import {
  bootCalendarPilot,
  createReauthReuse,
  isRecoverableLoadError,
  normalizeTotpCode,
  obtainFreshIdToken,
  wantsCalendarPilotOverlay,
  WRONG_ACCOUNT_MESSAGE,
  showBootFailure,
  STUCK_MS
} from './calendar-pilot-boot.js';
import { totpHelp } from './totp-help.js';
import {
  MAINTAINER_HREF,
  REVIEW_HREF,
  planCalendarScreen
} from './calendar-pilot-views.js';
import { promptReauthTotp } from './reauth-totp-dialog.js';
import { clearSavedFirebaseSignIn } from './saved-firebase-sign-in.js';
import {
  createAppointmentCancel,
  createBookingHandoff,
  createFreshHandoff,
  createCandidateReview,
  createTakeoverHandoff,
  actionText,
  lockButton
} from './calendar-pilot-actions.js';
import { calendarBlockTakesSlot } from '../public/vendor/domain/calendar-slot-occupancy.js';
import {
  allClear,
  allDayParts,
  byDate,
  CLINIC_SOURCE,
  GOOGLE_SOURCE,
  NO_CLINIC,
  candidateDetail,
  candidateGroup,
  candidateHeadline,
  candidateSubject,
  compareRows,
  isHandmade,
  isUnreadBooking,
  lacksClinicTime,
  lacksGoogleTime,
  needsBooking,
  neverClosed,
  displayTime,
  eventStart,
  taipeiDay,
  googleDayUrl,
  isGone,
  isOneSlot,
  slotParts,
  outcomeMessage,
  patientLabel,
  rangeParts,
  readableLabel,
  renderComparison,
  emptyListText,
  incompleteListNotice,
  oldestWait,
  shownCandidate,
  staleSyncNotice,
  syncMetrics,
  taipeiClock,
  takeoverBlock,
  phrases,
  textNode,
  timed,
  timeParts,
  whenSpans
} from './calendar-pilot-review.js';

const API = '/v1';
const CALENDAR_PILOT_FIREBASE_APP = 'calendar-pilot';
let csrfToken;
let auth;
let root;
let candidateAwaitingBooking;
let workbenchTitle;
let currentView = 'review';
const OPTIONAL_READS = [
  '/calendar/availability',
  '/calendar/synthetic-patients'
];
const MAINTAINER_DENIED = '這一頁只有維護者可以使用。';
const FILTERS = {
  all: '全部',
  appointment: '預約',
  busy: '忙碌',
  look: '要看一下'
};

/** 只動這台電腦上的登入，不連網路：斷線或維護中也要做得完。 */
export async function signOutCalendarPilotFirebase() {
  reauthReuse.clear();
  await (auth === undefined ? clearSavedFirebaseSignIn() : signOut(auth));
}

const escapeHtml = (value) =>
  String(value).replace(/[&<>"']/g, (mark) => `&#${mark.charCodeAt(0)};`);

const NETWORK_ERROR_MESSAGE = '網路連線中斷，請確認網路後再試一次。';
/** 暫停時登不進去，這一頁也讀不到；已經在畫面上的還看得到，只是不能改。 */
const pausedText = (path, method) =>
  method === 'GET'
    ? '預約頁暫停中，現在讀不到日曆。'
    : path === '/calendar-session'
      ? '預約頁暫停中，現在不能登入。'
      : PAUSED_FOR_STAFF;
const GENERIC_ERROR_MESSAGE = '目前無法完成操作，請稍後再試。';

/**
 * 只讀，讀到了不直接改畫面：重畫前讀的都用這個，全部讀完才一起等放開。限時幾秒的（within）
 * 也不能用下面那一個：手按著的時間會算進去，讀到了也說成讀不到。
 */
async function read(path, options = {}) {
  const headers = { Accept: 'application/json' };
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (csrfToken !== undefined && (options.method ?? 'GET') !== 'GET')
    headers['X-CSRF-Token'] = csrfToken;
  const lost = (cause) => {
    throw Object.assign(new Error(NETWORK_ERROR_MESSAGE, { cause }), {
      code: 'NETWORK_ERROR'
    });
  };
  // 連上了卻一直沒有回答，30 秒就算連線失敗，不讓整頁停在讀取中。
  const response = await fetch(`${API}${path}`, {
    ...options,
    headers,
    credentials: 'same-origin',
    signal: AbortSignal.timeout(30_000)
  }).catch(lost);
  // 讀到一半斷線或逾時不是「空的回應」，不能當成完成。
  const body = await response
    .json()
    .catch((error) => (error?.name === 'SyntaxError' ? {} : lost(error)));
  if (!response.ok) {
    // API 的訊息是固定中文；代理或 SDK 的英文原文不給員工看。
    const { code = 'REQUEST_FAILED', reason, ...refusal } = body?.error ?? {};
    // 伺服器自己擋下的，還沒開始做；沒有這個代碼的 429 可能是中間的代理，結果不明。
    // 暫停預約也是還沒開始做；伺服器那一句是給客人看的，會叫人打給自己的診所。
    const paused = isPausedResponse(response);
    const message = paused
      ? pausedText(path, options.method ?? 'GET')
      : code === 'RATE_LIMITED'
        ? '操作太快了，請等一分鐘再按。'
        : (refusal.message ?? '');
    throw Object.assign(
      new Error(
        /[\u4e00-\u9fff]/.test(message) ? message : GENERIC_ERROR_MESSAGE
      ),
      { code, reason, status: response.status, paused }
    );
  }
  return body;
}

/** 等到答案（成功或失敗）就要改畫面的：手按著按鈕時，放開才回來（press.js）。 */
const request = (path, options) => whenFree(read(path, options));

/**
 * 錯誤留在發生的那張卡片或表單裡，直到下一次結果；不用會自己消失的提示。
 * 清單在送出期間重畫過：寫到同一筆現在的卡片，已經不在清單上就寫到狀態列。
 */
function showInlineError(container, error) {
  const text = errorText(error);
  // 還沒放進頁面的整頁說明照常寫；只有清單裡的一筆會被重畫換掉。
  if (!container.isConnected && container.tagName === 'LI') {
    container = candidateCard(container.dataset.candidateId);
    if (container === null) {
      announce(text, 'error');
      return undefined;
    }
  }
  let node = container.querySelector(':scope > [data-inline-error]');
  if (!node) {
    node = textNode('p', 'cp-alert', '');
    node.dataset.tone = 'error';
    node.dataset.inlineError = '';
    node.setAttribute('role', 'alert');
    container.append(node);
  }
  node.replaceChildren(...phrases(text));
  return node;
}

const newButton = (label, primary) =>
  Object.assign(
    textNode(
      'button',
      `cp-button${primary ? ' cp-button-primary' : ''}`,
      label
    ),
    { type: 'button' }
  );

function errorText(error) {
  if (typeof error === 'string') return error;
  return currentView === 'maintainer' && error?.status === 403
    ? MAINTAINER_DENIED
    : (error?.message ?? GENERIC_ERROR_MESSAGE);
}

/**
 * 不可復原的動作先問一次：寫出對象與後果，預設焦點在「先不要」。
 * 回傳 true 才送出；關閉後焦點回到原按鈕。卡片上要先「重新讀取」的，主要的是「先不要」。
 */
function confirmAction(
  { title, detail, change = [], after = '', confirmLabel },
  opener
) {
  const unsure = opener.closest('li')?.querySelector('.cp-main > button');
  return new Promise((resolve) => {
    const dialog = textNode('dialog', 'cp-dialog', '');
    const body = textNode('div', 'cp-correction', '');
    const heading = textNode('h2', '', title);
    heading.id = 'cp-confirm-heading';
    const text = textNode('div', '', '');
    text.id = 'cp-confirm-detail';
    text.append(textNode('p', '', detail));
    // 診所與 Google 日曆各一列，順序固定：會變的先寫原本的（灰、細），新的在下一行，箭頭
    // 和新時間的第一塊連在一起，不會單獨占一行。日期一定寫：結束拖到隔天時，只寫後半
    // 會把隔天的結束當成新的開始。
    for (const [side, ...values] of change) {
      const row = textNode('p', 'cp-plan', '');
      const cell = textNode('span', '', '');
      for (const value of values) {
        const part = textNode('span', '', '');
        part.append(...whenSpans(value));
        if (cell.firstChild) {
          const arrow = textNode('span', '', '→\u00a0');
          arrow.ariaHidden = 'true';
          (part.querySelector('.cp-when > span') ?? part).prepend(
            arrow,
            textNode('span', 'cp-sr', '改成')
          );
        }
        cell.append(part, ' ');
      }
      row.append(textNode('span', '', side), ' ', cell);
      text.append(row);
    }
    if (after) text.append(textNode('p', 'cp-subtle', after));
    dialog.setAttribute('aria-labelledby', heading.id);
    dialog.setAttribute('aria-describedby', text.id);
    const actions = textNode('div', 'cp-actions', '');
    const back = newButton('先不要', unsure);
    back.onclick = () => dialog.close();
    // 只有取消客人的預約才用紅字；其他送出後無法復原的都是同一種。
    const cancels = confirmLabel.includes('取消');
    const go = newButton(confirmLabel, !cancels && !unsure);
    if (cancels) go.classList.add('cp-button-danger');
    go.onclick = () => dialog.close('confirm');
    actions.append(back, go);
    body.append(heading, text, actions);
    dialog.append(body);
    dialog.onclose = () => {
      dialog.remove();
      opener.focus();
      resolve(dialog.returnValue === 'confirm');
    };
    root.append(dialog);
    dialog.showModal();
    back.focus();
    // 放大字時按鈕在一屏以外：從標題開始看。WebKit 晚一點才捲到焦點，再放一次。
    const top = () => (dialog.scrollTop = 0);
    top();
    setTimeout(top);
  });
}

/**
 * 結果訊息寫在待審區塊頂端的狀態列（role=status，預留一行，平時是篩選筆數）。
 * 有結果時才黏在畫面上緣；它在篩選列之後，不會蓋到登出或重新整理。結果留到
 * 下一次重讀或換篩選，不會自己消失。near 是發生地點：清單以外的動作（建立、
 * 改期、切換來源）在那裡另放一行看得到的提示，狀態列負責報讀。
 */
let statusMessage = null;
let filterSummary = '';
let statusPaint = 0;
/** @type {(() => void) | undefined} 不再跟著捲。 */
let settling;
const statusLine = (scope = root) => scope.querySelector('[data-status-line]');

/**
 * 隔一個畫面再做：先前的改變（例如清空）已經畫出來、報讀器也看得到之後。那時又按著別的
 * 按鈕，就等放開。
 */
function afterNextFrame(callback) {
  requestAnimationFrame(() =>
    requestAnimationFrame(() => afterPress(callback))
  );
}

const listTop = () =>
  root.querySelector('[data-candidates]')?.getBoundingClientRect().top ?? 0;
/**
 * 字放大又遇到長的一句，結果會比說明句多好幾行、把清單往下推：看得到卡片時，頁面跟著捲
 * 一樣多，手指下的卡不動。
 */
function holdList(change) {
  if (listTop() < window.innerHeight) keepPlace(listTop, change);
  else change();
}
/**
 * WebKit 偶爾文字已經寫上去、樣式隔一兩個畫面才套上，那時候才變高：一秒內照樣跟著捲。往下
 * 捲過的頁面，瀏覽器可能已經自己捲回來（捲動錨定）：只補畫面上真的還差的那一段。
 */
function holdWhileSettling(line) {
  // 人已經去工作臺（整頁不在畫面上）、或這一頁沒有清單：量不到位置。
  if (!line.isConnected || !root.querySelector('[data-candidates]')) return;
  // 手機轉向、字放大也會讓它變高，那是人自己動的，不跟。
  const page = () =>
    window.innerWidth + getComputedStyle(document.documentElement).fontSize;
  const was = page();
  let seen = listTop(); // 在畫面上的位置
  let at = seen + window.scrollY; // 在整頁裡的位置
  const own = new ResizeObserver(() => {
    if (!line.isConnected || page() !== was) return done();
    const now = listTop();
    const grown = now + window.scrollY - at;
    // 差的不會比長高的多：多出來的是人自己捲的。
    const moved = Math.max(
      Math.min(grown, 0),
      Math.min(Math.max(grown, 0), now - seen)
    );
    if (seen < window.innerHeight) moveBy(moved);
    seen = listTop();
    at = seen + window.scrollY;
  });
  // 人自己捲的不算：清單在整頁裡沒有移動，記下新的位置就好。
  const follow = () => {
    const now = listTop();
    if (Math.abs(now + window.scrollY - at) < 1) seen = now;
  };
  const done = () => {
    own.disconnect();
    window.removeEventListener('scroll', follow);
  };
  settling = done;
  own.observe(line);
  window.addEventListener('scroll', follow, { passive: true });
  setTimeout(done, 1_000);
}

/**
 * 樣式（黏住與否）馬上換，文字先清空、隔一個畫面才寫入：狀態列剛被搬進新畫面，
 * 或和上一則訊息相同時，報讀器（尤其 VoiceOver）才會播報。
 */
function paintStatus() {
  const line = statusLine();
  settling?.();
  if (!line) return;
  holdList(() => {
    if (statusMessage) line.dataset.tone = statusMessage.tone;
    else delete line.dataset.tone;
    line.textContent = '';
  });
  // 同一段時間內連續更新只寫最後一次，同一則訊息不會被寫入兩遍。
  const paint = ++statusPaint;
  afterNextFrame(() => {
    if (paint !== statusPaint) return;
    holdList(() =>
      line.append(
        ...textNode('p', '', statusMessage?.text ?? filterSummary).childNodes
      )
    );
    holdWhileSettling(line);
  });
}

/** 不帶文字就是收掉上一則：下一筆送出時，畫面上不能還留著上一筆的「已新增」。 */
function announce(text, tone = 'info', near) {
  statusMessage = text ? { text, tone } : null;
  paintStatus();
  if (!near) return;
  const note = textNode('p', 'cp-alert', text);
  note.dataset.tone = tone;
  near.after(note);
}

/**
 * 焦點落在黏著的狀態列底下時讓開（共用 helper）；狀態列平常顯示篩選摘要，沒有
 * tone 時不處理。paintStatus 隔一個畫面才寫入文字，先等它寫完，helper 才量得到高度。
 */
function keepFocusClearOfStatus(event) {
  const line = statusLine();
  if (line?.dataset.tone === undefined) return;
  const target = event.target;
  afterNextFrame(() => {
    // 還在原位、沒有黏在畫面上緣，就沒有蓋住誰：不捲，不然下面的卡會移 7px。
    if (
      line.getBoundingClientRect().top <=
      parseFloat(getComputedStyle(line).top) + 1
    )
      clearCoverForFocus(target, line);
  });
}

function idempotency(prefix) {
  return `${prefix}_${crypto.randomUUID().replaceAll('-', '')}`;
}

/** @param {{ enrollmentKey?: string, error?: string }} [options] */
function promptTotp({ enrollmentKey, error: retryReason } = {}) {
  return new Promise((resolve) => {
    const region = root.querySelector('[data-otp-region]');
    region.hidden = false;
    region.innerHTML = assertRenderable(
      `<div class="cp-otp"><h2>${enrollmentKey ? '設定手機驗證器' : '輸入 6 位數驗證碼'}</h2>${enrollmentKey ? `<p>請把下面這串金鑰加進驗證器 App，它只出現一次，設好前別關這頁。</p><code class="cp-secret">${escapeHtml(enrollmentKey)}</code>` : ''}${totpHelp}<div data-client-form data-otp-form class="cp-form"><label class="cp-full">驗證碼<input name="code" inputmode="numeric" autocomplete="one-time-code" aria-describedby="cp-otp-error" required /></label><p class="cp-alert cp-full" data-tone="error" role="alert" id="cp-otp-error" data-otp-error hidden></p><button class="cp-button cp-button-primary cp-full" type="submit">驗證並繼續</button></div></div>`
    );
    activateFormPlaceholders(region);
    const form = region.querySelector('[data-otp-form]');
    // 負責人要求（F-W12-07）：進到驗證碼這一步就能直接輸入。
    const input = region.querySelector('[name="code"]');
    const alert = region.querySelector('[data-otp-error]');
    input.focus();
    if (retryReason) {
      // 先顯示空的，下一個畫面才寫入文字，報讀器才會播報。
      alert.hidden = false;
      input.setAttribute('aria-invalid', 'true');
      afterNextFrame(() => {
        alert.textContent = retryReason;
      });
    }
    const onSubmit = (event) => {
      event.preventDefault();
      const code = normalizeTotpCode(
        new FormData(event.currentTarget).get('code')
      );
      if (code === undefined) {
        alert.textContent = '請輸入 6 位數字。';
        alert.hidden = false;
        input.setAttribute('aria-invalid', 'true');
        input.focus();
        form.addEventListener('submit', onSubmit, { once: true });
        return;
      }
      region.hidden = true;
      resolve(code);
    };
    form.addEventListener('submit', onSubmit, { once: true });
  });
}

const reauthReuse = createReauthReuse();
// 商務區收到伺服器 401 時送出；沿用中的驗證已被拒絕，不能再給下一次。
window.addEventListener('beauessence:reauth-discard', () =>
  reauthReuse.clear()
);

const endSession = () =>
  teardownCalendarPilotSessions({
    deleteServerSession: () => read('/calendar-session', { method: 'DELETE' }),
    signOut: signOutCalendarPilotFirebase,
    storage: sessionStorage
  });
const endSessionAndReload = async () => {
  await whenFree(endSession());
  csrfToken = undefined;
  location.reload();
};

/** 每次都讓人選帳號：共用的電腦上不會沿用上一個人的。 */
const googleProvider = () =>
  new GoogleAuthProvider().setCustomParameters({ prompt: 'select_account' });

/** 開 Google 視窗重新登入。前面不能等任何東西，不然視窗會被瀏覽器擋掉。 */
async function popupIdToken(user) {
  const result = await reauthenticateWithPopup(user, googleProvider());
  return result.user.getIdToken(true);
}

async function secondFactorIdToken(error, assertSameAccount) {
  const resolver = getMultiFactorResolver(auth, error);
  const hint = resolver.hints.find(
    (item) => item.factorId === TotpMultiFactorGenerator.FACTOR_ID
  );
  if (!hint) throw new Error('這個帳號還沒有設定手機驗證器', { cause: error });
  // 輸錯時沿用同一個 resolver 在框內重試，最多三次。
  return promptReauthTotp({
    async verify(code) {
      const result = await resolver.resolveSignIn(
        TotpMultiFactorGenerator.assertionForSignIn(hint.uid, code)
      );
      // 取消之後登入仍可能完成，所以在這裡當場比對帳號。
      assertSameAccount(result.user.uid);
      return result.user.getIdToken(true);
    }
  });
}

/**
 * 工作臺登入過期、內容還留著時（modules/session-hold.js）：先換一次新的憑證，被停用或在別處
 * 登出的會在這裡失敗；通過後一直看著，登出或換成別的帳號就叫 onGone。回傳停止看的函式。
 */
export async function watchCalendarPilotSignOut(actorId, onGone) {
  await auth?.authStateReady?.();
  const kept = auth?.currentUser;
  if (kept?.uid !== actorId) return onGone();
  await kept.getIdToken(true);
  return onAuthStateChanged(auth, (now) => {
    if (now?.uid !== actorId) onGone();
  });
}

const NEVER_REUSED = { get: () => undefined, save() {}, clear() {} };
/**
 * 同一個人在同一頁重新登入，並由伺服器確認是同一個帳號、同一個角色。不是的話只丟錯
 * （auth/user-mismatch 或 SESSION_CHANGED），由呼叫端清掉；選錯帳號時不會送出登入。
 * `open()`：還在期限內。
 */
export async function resumeCalendarPilotSignIn({
  actorId,
  role,
  open = () => true
}) {
  const changed = (code) =>
    Object.assign(new Error('not the same sign-in'), { code });
  const user = auth?.currentUser;
  if (user?.uid !== actorId) throw changed('auth/user-mismatch');
  // 8 分鐘內驗證過的也不沿用：一定重新登入一次。
  reauthReuse.clear();
  let wrongAccount = false;
  const idToken = await obtainFreshIdToken({
    actorId,
    user,
    reuse: NEVER_REUSED,
    onWrongAccount() {
      wrongAccount = true;
    },
    popup: () => popupIdToken(user),
    mfa: secondFactorIdToken
  }).catch((error) => {
    throw wrongAccount ? changed('auth/user-mismatch') : error;
  });
  if (!open()) throw changed('SESSION_CHANGED');
  csrfToken = undefined;
  const session = await read('/calendar-session', {
    method: 'POST',
    body: JSON.stringify({ idToken })
  });
  if (session.role !== role) throw changed('SESSION_CHANGED');
  startCalendarPilotClientSession(sessionStorage, session);
  csrfToken = session.csrfToken;
  if (!(await verifyCalendarPilotClientSession(actorId))) {
    csrfToken = undefined;
    throw changed('SESSION_CHANGED');
  }
}

async function freshIdToken() {
  const user = auth?.currentUser;
  if (!user) throw new Error('請先登入');
  // 同一帳號 8 分鐘內沿用上一次驗證，不再開 Google 視窗（伺服器上限 10 分鐘）。
  return obtainFreshIdToken({
    actorId: calendarPilotVerifiedActor()?.actorId,
    user,
    reuse: reauthReuse,
    // 只有工作臺會要求重新登入。說明卡要先出現：登出一開始就會清掉登入狀態。登出沒
    // 完成時重新載入，開機流程會顯示「登出未完成」與重試。
    onWrongAccount() {
      afterPress(() => {
        showSessionEnded(WRONG_ACCOUNT_MESSAGE);
        endSession().catch(() => location.reload());
      });
    },
    popup: () => popupIdToken(user),
    mfa: secondFactorIdToken
  });
}

async function completeGoogleSignIn({ loginSecondFactor }) {
  return completeGoogleTotpSignIn({
    loginSecondFactor,
    getRedirectResult: () => getRedirectResult(auth),
    getMultiFactorResolver: (error) => getMultiFactorResolver(auth, error),
    totp: TotpMultiFactorGenerator,
    multiFactor,
    signOut() {
      reauthReuse.clear();
      return signOut(auth);
    },
    resolveBootUser: ({ redirectResult }) =>
      resolveBootUser({
        redirectResult,
        onAuthStateChanged: (callback) => onAuthStateChanged(auth, callback),
        currentUser: () => auth.currentUser
      }),
    promptTotp,
    getIdToken: (user, forceRefresh) => user.getIdToken(forceRefresh),
    createCalendarSession: (idToken) =>
      request('/calendar-session', {
        method: 'POST',
        body: JSON.stringify({ idToken })
      }),
    storage: sessionStorage
  });
}

// 標誌與描繪動畫用到才載入；讀不到時留著替代文字。
const LOGIN_MARK =
  '<img class="login-mark" alt="一森渼 Beau Essence" width="760" height="1480" />';
function showLoginMark() {
  import('../public/modules/signin-motion.js')
    .then((motion) => motion.showLockup(root.querySelector('img.login-mark')))
    .catch(() => {});
}

/**
 * 標誌沿用開機畫面已經載好的那一張：不先閃一格替代文字，也不從頭再描一次。
 * `silent`：接著開機畫面的同一句，只給人看、不報讀。
 */
function bootStatusView(message, { silent = false } = {}) {
  root.innerHTML = assertRenderable(`
    <main class="login-view" aria-labelledby="cp-boot-heading">
      <section class="login-card">
        ${LOGIN_MARK}
        <h1 id="cp-boot-heading" class="visually-hidden">診所工作臺</h1>
        <p data-login-status${silent ? '' : ' role="status" aria-live="polite"'}>${escapeHtml(message)}</p>
        <div data-otp-region hidden></div>
      </section>
    </main>`);
  const still = document.querySelector('.cp-boot-status img[src]');
  if (still)
    root.querySelector('img').setAttribute('src', still.getAttribute('src'));
  showLoginMark();
}

const BACK_TO_WORKBENCH = '<a class="cp-button" href="/staff">返回工作臺</a>';

function showLogin(statusMessage = '') {
  root.innerHTML = assertRenderable(`
    <main class="login-view" aria-labelledby="cp-login-heading">
      <section class="login-card">
        ${LOGIN_MARK}
        <h1 id="cp-login-heading" class="visually-hidden">${wantsCalendarPilotOverlay() ? '日曆審核登入' : '員工登入'}</h1>
        <p class="login-note" data-login-status role="status" aria-live="polite">${escapeHtml(statusMessage)}</p>
        <button class="cp-button cp-button-primary" data-google-login type="button">用 Google 帳號登入</button>
        <p class="login-lead">只有診所員工可以登入。</p>
        <p class="login-lead">這是測試網站，只放測試資料：請不要輸入真實客人的姓名、電話或病歷。</p>
        <div data-otp-region hidden></div>
      </section>
    </main>`);
  showLoginMark();
  root
    .querySelector('[data-google-login]')
    .addEventListener('click', async () => {
      const status = root.querySelector('[data-login-status]');
      status.textContent = '正在前往 Google 登入…';
      sessionStorage.removeItem(CALENDAR_PILOT_ASK_SIGN_IN_KEY);
      try {
        await whenFree(signInWithRedirect(auth, googleProvider()));
      } catch {
        status.textContent =
          '現在連不到 Google 登入，請重新整理再試；一直不行請找主管。';
      }
    });
}

/** 讀取失敗（不是 401）時保留登入狀態，就地說明並提供重新讀取。 */
function showLoadError(
  error,
  {
    heading = '日曆審核',
    lead = '目前無法讀取日曆資料。',
    retry = renderApplication
  } = {}
) {
  root.innerHTML = assertRenderable(`
    <main class="login-view" aria-labelledby="cp-load-heading">
      <section class="login-card">
        ${LOGIN_MARK}
        <h1 id="cp-load-heading">${escapeHtml(heading)}</h1>
        <p class="cp-alert" data-tone="error" role="alert" data-load-error></p>
        <button class="cp-button cp-button-primary" data-reload type="button">重新讀取</button>
        ${wantsCalendarPilotOverlay() ? BACK_TO_WORKBENCH : ''}
      </section>
    </main>`);
  showLoginMark();
  root.querySelector('[data-load-error]').textContent = error?.paused
    ? error.message
    : `${lead}${error?.code === 'NETWORK_ERROR' ? NETWORK_ERROR_MESSAGE : '請稍後再試一次；一直不行請找主管。'}`;
  const button = root.querySelector('[data-reload]');
  button.addEventListener('click', async () => {
    const release = lockButton(button, '正在讀取…');
    if (release === undefined) return;
    try {
      await retry();
    } catch (next) {
      // 與開機一致：401、403 與來歷不明的錯誤回到登入流程。
      if (!isRecoverableLoadError(next)) {
        location.reload();
        return;
      }
      showLoadError(next);
      root.querySelector('[data-reload]')?.focus();
    }
  });
}

/**
 * 登出沒有完成時，重新登入一定會被開機流程擋下；這裡只提供重試登出，成功後
 * 重新載入回到一般登入。
 */
function showLogoutLocked() {
  root.innerHTML = assertRenderable(`
    <main class="login-view" aria-labelledby="cp-logout-heading">
      <section class="login-card">
        <h1 id="cp-logout-heading">登出未完成</h1>
        <p id="cp-logout-reason" data-login-status role="status" aria-live="polite">${CALENDAR_PILOT_LOGOUT_INCOMPLETE_TEXT}</p>
        <button class="cp-button cp-button-primary" data-retry-logout type="button" aria-describedby="cp-logout-reason">重試登出</button>
      </section>
    </main>`);
  const button = root.querySelector('[data-retry-logout]');
  button.addEventListener('click', async () => {
    const release = lockButton(button, '正在登出…');
    if (release === undefined) return;
    try {
      await endSessionAndReload();
    } catch {
      release();
      root.querySelector('[data-login-status]').textContent =
        CALENDAR_PILOT_LOGOUT_INCOMPLETE_TEXT;
      button.focus();
    }
  });
}

const HEALTH_LABELS = {
  idle: '待命',
  syncing: '同步中',
  healthy: '正常',
  degraded: '異常，請通知維護者',
  expired: '已到期'
};

const UNDOABLE = '送出後無法復原。';
const CHANGEABLE = '之後要再改，請到工作臺改期。';

/**
 * 一顆決定按鈕：有 detail 就先確認，確認框標題與按鈕都用同一個後果文字。
 */
function decision(
  action,
  label,
  done,
  detail,
  after = UNDOABLE,
  /** @type {any} */ change = undefined
) {
  return {
    action,
    label,
    done,
    confirm: detail && {
      title: `${label}？`,
      detail,
      change,
      after,
      confirmLabel: label
    }
  };
}

/**
 * 依候選種類寫出每顆按鈕的後果、處理中文字、完成訊息與確認內容。「保留」（診所那一
 * 邊）一律排在第一個，另一邊排第二個：兩個時間塊照這個順序拿各自的決定。
 */
function candidateDecisions(candidate, { clinic: from, google: to }) {
  const { who: name, booking } = candidateSubject(candidate);
  // 忙碌寫到幾點結束；預約一律 30 分鐘，只寫開始。
  const at = (item) =>
    item?.startsAt
      ? ` ${(candidate.kind.includes('block') ? rangeParts(item.startsAt, item.endsAt) : timeParts(item.startsAt)).join('')}`
      : item?.allDay
        ? ` ${allDayParts(item.allDay).join('')}`
        : '';
  const google = at(candidate);
  // 結果訊息寫出是哪一天幾點：卡片這時已經不在清單上，看不到「這段時間」是哪段。
  // 手機上最多兩行（狀態列預留的高度）：再多會把清單往下推，Safari 不會自己捲回來。
  const handled = `已處理這一筆${google}。`;
  const clinic = at(candidate.before);
  const ours = clinic || '診所的時間';
  const theirs = google || ' Google 的時間';
  /** 確認框的兩列：每一列是一個值（不變），或原本的與改成的。 */
  const plan = (clinic, google) => [
    [CLINIC_SOURCE, ...clinic],
    [GOOGLE_SOURCE, ...google]
  ];
  const [reread, later] = clinic
    ? ['', CHANGEABLE]
    : ['可以按「先不要」，再按「重新讀取」，讀到時間再決定。', ''];
  // 門診預約採用後，系統會把那一格寫成 30 分鐘，並在診所原本的時間留一格「改期」；
  // 只改開始時間，Google 拖長的結束時間不算。合成預約（測試日曆）不會寫回 Google。
  const managed = candidate.displayLabel === '診所預約';
  // Google 上不是 30 分鐘的，兩列都寫到幾點結束，看得出多出來的那一段會收回；同一天的
  // 不重複日期。本來就是那個時間的寫「不變」。
  const long = managed && !isOneSlot(candidate);
  const goal = long ? slotParts(candidate.startsAt) : to;
  const becomes = (was) =>
    String(was) === String(goal)
      ? ['不變']
      : [was, long && was[0] === goal[0] ? goal.slice(1) : goal];
  const useGoogle = (action, after) =>
    decision(
      action,
      '採用 Google 的時間',
      `${name}已改到${theirs}。`,
      name,
      `${reread}${managed ? '診所原本的時間會留一格「改期」。' : ''}${after}`,
      plan(becomes(from), becomes(to))
    );
  const deleted = candidate.kind === 'cancel_appointment';
  // 要選哪一邊的卡片，「保留診所」一律排在前面。
  const keepClinic = deleted
    ? decision(
        'reject',
        '保留診所預約',
        `已保留${booking}${clinic}。`,
        `${booking}維持不變；Google 日曆會重新建立被刪除的事件。`
      )
    : decision(
        'reject',
        '保留診所的時間',
        `${name}維持${ours}。`,
        name,
        reread +
          // 還沒到診的，之後在工作臺仍可改期。
          (candidate.kind === 'update_appointment' &&
          candidate.status === 'pending' &&
          !candidate.visit
            ? later
            : UNDOABLE),
        plan(['不變'], [to, clinic ? from : ours])
      );
  // 兩邊都沒有東西會變：不用紅字。伺服器不收「放回來」，「無法復原」照實留著。
  if (isGone(candidate) || neverClosed(candidate))
    return [
      decision(
        'reject',
        '標記已處理',
        handled,
        `${name}${google}\n兩邊都不會變，只是把這筆從清單拿掉。`
      )
    ];
  if (candidate.kind === 'unmatched' || candidate.status === 'unmatched')
    return [
      decision(
        'reject',
        candidate.titlePrefill ? '不新增預約' : '標記已處理',
        handled,
        `${name}${google}\n${
          candidate.suggestedPatientId
            ? `還沒幫${candidate.suggestedPatientName}建立預約的話，請先建立；這張卡片會移除，不再提醒。`
            : isUnreadBooking(candidate)
              ? 'Google 日曆和診所都不會變，這裡也不再提醒。還沒通知維護者的話，請先通知。'
              : 'Google 日曆上會留著，診所這邊不會多一筆預約，這裡也不再提醒。'
        }`
      )
    ];
  if (candidate.kind === 'conflict' || candidate.status === 'conflict') {
    const keep = {
      ...keepClinic,
      action: 'resolve',
      extra: { resolution: 'system' }
    };
    // 門診預約經審核變成衝突時，只能保留診所這一邊（伺服器拒絕採用 Google）。
    // Google 上沒有寫幾點的也一樣。
    if (candidate.kind !== 'conflict' || lacksGoogleTime(candidate))
      return [keep];
    return [
      keep,
      {
        ...useGoogle('resolve', UNDOABLE),
        extra: { resolution: 'google' }
      }
    ];
  }
  // 不採用：伺服器只記下這筆處理過，診所與 Google 日曆都不動。
  const reject = (label, clinic, theirs = '這個事件會留著') =>
    decision(
      'reject',
      label,
      handled,
      name + google,
      UNDOABLE,
      plan([clinic], [theirs])
    );
  // 看不懂的事件：在步驟單裡決定（modules/calendar-steps.js）。
  if (candidate.kind === 'invalid_format') return [];
  // 已到診或看完的不能改時間；Google 上沒有寫幾點的沒有時間可以採用：不給一顆按了一定
  // 失敗的「採用」。
  if (
    candidate.visit ||
    (candidate.kind === 'update_appointment' && lacksGoogleTime(candidate))
  )
    return [keepClinic];
  if (candidate.kind === 'update_appointment')
    return [keepClinic, useGoogle('accept', later)];
  if (deleted)
    return [
      keepClinic,
      decision(
        'accept',
        '取消這筆預約',
        `已取消${booking}${clinic}。`,
        `${booking}會取消，時段會空出來。`,
        UNDOABLE,
        Array.isArray(from) ? [['時間', from]] : undefined
      )
    ];
  const [acceptLabel, ...rejected] = {
    create_appointment: ['新增這筆預約', '不新增預約', '不會新增預約'],
    create_block: [
      '新增忙碌時段',
      '不新增忙碌時段',
      '不會新增忙碌，這段時間照舊開放'
    ],
    update_block: ['採用 Google 的忙碌時間', '保留原忙碌時間', '忙碌時間不變'],
    release_block: [
      '解除忙碌時段',
      '保留忙碌時段',
      '忙碌時段還在，客人約不到這段時間',
      '不會加回來'
    ]
  }[candidate.kind] ?? ['核准', '拒絕', '不變'];
  // 忙碌是從 Google 日曆來的，按錯了也是回那裡改。寫在按下去之前的確認框：結果那一行在
  // 手機上最多兩行，再多會把清單往下推。
  const undo = {
    create_block: '要拿掉，請刪 Google 日曆那一格。',
    update_block: '要再改，請改 Google 日曆那一格。'
  }[candidate.kind];
  const done = `已${acceptLabel}${google || clinic}。`;
  // 只有「照日曆新增預約」是單純往前走的一步，才用主要按鈕；改時間、刪除與忙碌
  // 兩顆一樣重，不替員工選邊（負責人選的樣稿）。會寫入的都先問一次。
  const [effect, after, change] = {
    create_appointment: [
      name + google,
      '要改時間或取消，請到工作臺。',
      plan(['多一筆預約'], ['不變'])
    ],
    create_block: [
      name + google,
      `${undo}刪了之後再回這裡確認。`,
      plan(['這段時間不給客人約'], ['不變'])
    ],
    update_block: [
      name,
      `${undo}改了之後再回這裡確認。`,
      plan(becomes(from), ['不變'])
    ],
    release_block: ['這段時間會重新開放給客人預約。']
  }[candidate.kind] ?? [name + google];
  const accept = {
    ...decision('accept', acceptLabel, done, effect, after, change),
    primary: candidate.kind === 'create_appointment'
  };
  return ['update_block', 'release_block'].includes(candidate.kind)
    ? [reject(...rejected), accept]
    : [accept, reject(...rejected)];
}

/** 卡片上的一句話：系統不能接手這一格的原因與下一步。 */
function addTakeoverNote(item, text) {
  const note = textNode('p', 'cp-subtle', text);
  note.dataset.takeoverBlock = '';
  item.querySelector('.cp-main').append(note);
}

function openInGoogle(candidate, label = '在 Google 日曆打開') {
  const link = textNode('a', 'cp-button', label);
  link.href = googleDayUrl(eventStart(candidate));
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  return link;
}

const svg = (paths) =>
  `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${paths}</svg>`;
function seeTitle(candidate) {
  const link = openInGoogle(candidate, '看 Google 上的標題');
  link.insertAdjacentHTML(
    'beforeend',
    assertRenderable(svg('<path d="M9 5H5v14h14v-4M13 5h6v6M19 5l-9 9"/>'))
  );
  return link;
}
const ASKS = [
  [
    'book',
    '<circle cx="12" cy="8.5" r="3.7"/><path d="M5 19.5c.6-3.8 3-5.5 7-5.5s6.4 1.7 7 5.5"/>',
    '客人預約',
    '到工作臺<wbr>建立，<wbr>分三步'
  ],
  [
    'busy',
    '<circle cx="12" cy="12" r="8.5"/><path d="M12 7v5.3h4"/>',
    '忙碌',
    '這段時間<wbr>不給客人約'
  ],
  [
    'none',
    '<circle cx="12" cy="12" r="8.5"/><path d="m6 6 12 12"/>',
    '都不是',
    '從清單<wbr>拿掉'
  ]
];

/** 「這是什麼？」與三列選項：選了才打開步驟單，這裡不送出任何決定。 */
function askWhat(item, candidate, context) {
  const ask = textNode('div', 'cp-ask', '');
  ask.innerHTML = assertRenderable(
    `<h3>這是什麼？</h3>${ASKS.filter(
      ([kind]) => kind !== 'book' || context.mayBook
    )
      .map(
        ([kind, paths, title, hint]) =>
          `<button class="cp-button" type="button" data-ask="${kind}">${svg(paths)}<span>${title}<small>${hint}</small></span>${svg('<path d="m9 6 6 6-6 6"/>')}</button>`
      )
      .join('')}`
  );
  for (const row of ask.querySelectorAll('button'))
    row.addEventListener('click', async () => {
      const { height } = row.getBoundingClientRect();
      // 第一次按要等檔案：網路慢時不寫出來，看起來就像沒按到。
      const unlock = lockButton(row, '正在打開…', row.querySelector('small'));
      if (unlock === undefined) return;
      // 字變短了也留著原來的高度，下面的卡片才不會往上跳。
      row.style.minHeight = `${height}px`;
      try {
        const loaded = await loadSteps().finally(() => {
          unlock();
          row.style.minHeight = '';
        });
        // 等檔案的時候清單可能重讀過：不為舊的卡片打開。
        if (row.isConnected && !root.querySelector('dialog[open]'))
          loaded.open(candidate, row.dataset.ask, context);
      } catch (error) {
        showToolsLoadFailure(item, error);
      }
    });
  item.firstElementChild.append(ask);
}

function candidateItem(candidate, correctionContext) {
  const item = textNode('li', 'cp-list-item cp-event', '');
  item.dataset.candidateId = candidate.candidateId;
  item.dataset.status = candidate.status;
  item.dataset.version = String(candidate.expectedVersion);
  item.dataset.candidateGroup = candidateGroup(candidate);
  item.innerHTML = assertRenderable(
    `<div class="cp-row"><div class="cp-main"><strong class="cp-headline"></strong><p class="cp-subtle cp-detail"></p><p class="cp-subtle cp-meta"></p></div><dl class="cp-diff" data-candidate-diff></dl><div class="cp-actions"></div></div>`
  );
  const main = item.querySelector('.cp-main');
  const actions = item.querySelector('.cp-actions');
  const handmade = isHandmade(candidate);
  const block = handmade
    ? takeoverBlock(candidate, correctionContext.availability)
    : undefined;
  const headline = candidateHeadline(candidate, block);
  const title = item.querySelector('strong');
  title.tabIndex = -1;
  // 重點字整塊換行：窄螢幕不會把「客人」拆成兩行。
  const mark = textNode('span', 'cp-when', '');
  const words = textNode('mark', headline.deleted ? 'cp-mark-del' : '', '');
  // 放大文字時一行放不下：在詞的前面換行（「找不到｜是哪位客人」）。
  for (const part of headline.mark.split(
    /(?=是哪位|讀不出來|沒有對到|已經|哪些|不是 |不開放|整天的|或半點|回診 |或 45)/
  ))
    words.append(...phrases(part), document.createElement('wbr'));
  mark.append(words);
  title.append(
    ...textNode('p', '', headline.before).childNodes,
    document.createElement('wbr'),
    mark
  );
  const detail = item.querySelector('.cp-detail');
  // 不能直接新增時，原因與下一步寫在下面那一段，這裡不再叫人先去約。
  if (block === undefined || candidate.titlePrefill !== undefined)
    detail.append(
      ...textNode('p', '', candidateDetail(candidate, handmade)).childNodes
    );
  if (detail.textContent === '') detail.remove();
  // 兩邊的時間已經在卡片上；只有時間以外的欄位變了才寫變更了什麼。
  const others = (candidate.changedFields ?? []).filter(
    (field) => field !== 'startsAt' && field !== 'endsAt'
  );
  const meta = item.querySelector('.cp-meta');
  if (others.length > 0)
    meta.textContent = `變更 ${others.map((field) => (field === 'operationalStatus' ? '預約狀態' : '其他欄位')).join('、')}`;
  else meta.remove();
  if (candidate.suggestedPatientId && candidate.suggestedPatientName) {
    // 建議的病患寫在按鈕之前，按鈕本身也寫出是誰。
    main.append(
      textNode('p', 'cp-subtle', `建議對應：${candidate.suggestedPatientName}`)
    );
    const createBooking = newButton(
      `為${candidate.suggestedPatientName}建立預約`,
      true
    );
    const blocked = takeoverBlock(candidate, correctionContext.availability);
    createBooking.disabled =
      blocked?.past === true || !Date.parse(candidate.startsAt);
    createBooking.addEventListener('click', () =>
      handOffCandidate(candidate, createBooking)
    );
    actions.append(createBooking);
    // 系統不會接手的那一格：按之前就說約好以後還要自己做什麼。
    if (blocked !== undefined)
      addTakeoverNote(
        item,
        createBooking.disabled
          ? blocked.reason + blocked.next
          : `${blocked.reason}約好之後，請自行刪掉 Google 日曆上那一格。`
      );
  }
  if (handmade) {
    // 手打的事件：能新增就給按鈕；不能就直接寫為什麼與下一步，不等填完才說。
    if (block === undefined) {
      const takeOver = newButton('新增這筆預約', candidate.titlePrefill);
      takeOver.addEventListener('click', () =>
        takeOverCandidate(candidate, takeOver)
      );
      actions.append(takeOver);
    } else {
      // 標題已經寫了原因的，這裡只寫下一步。
      addTakeoverNote(
        item,
        candidate.titlePrefill === undefined
          ? `不能直接新增。${block.next}`
          : `不能直接新增：${block.reason}${block.next}`
      );
      if (!block.past) {
        const book = textNode('a', 'cp-button', '去建立預約');
        book.href = '/staff#booking-section';
        actions.append(book);
      }
    }
  }
  const rows = compareRows(candidate);
  const decisions = candidateDecisions(candidate, rows[0]);
  if (decisions.length === 0) {
    actions.append(seeTitle(candidate));
    askWhat(item, candidate, correctionContext);
  }
  // 找不到是誰：原標題可能有個資，不顯示，給一顆到那一天的按鈕。沒有建議對應的，要先
  // 看原標題才知道按哪一顆：它排第一，也只有它有底色。
  else if (item.dataset.candidateGroup === 'look' && !isGone(candidate)) {
    const open = openInGoogle(candidate);
    actions.append(open);
    if (!candidate.suggestedPatientId && !isUnreadBooking(candidate)) {
      open.classList.add('cp-button-primary');
      actions.prepend(open);
    }
  }
  // 不知道診所是幾點就沒辦法選：先給重讀，兩個時間塊排在後面、輕一級。
  if (lacksClinicTime(candidate) && !isUnreadBooking(candidate)) {
    const reread = newButton('重新讀取', true);
    reread.addEventListener('click', () => refreshAll(reread));
    main.append(reread);
  }
  const choices = decisions.map((decision) => {
    const choice = newButton('', decision.primary);
    choice.append(textNode('span', '', decision.label));
    choice.addEventListener('click', () =>
      reviewCandidate(
        candidate,
        decision.action,
        decision.extra ?? {},
        choice,
        decision
      )
    );
    return choice;
  });
  // 兩邊都有得寫、又是「保留診所還是照 Google」的，時間塊自己就是按鈕；只有一個時間
  // 的，同一種塊只寫時間，按鈕放旁邊。
  const paired =
    !rows[0].same &&
    rows[0].clinic !== NO_CLINIC &&
    decisions[0]?.label.startsWith('保留');
  renderComparison(
    item.querySelector('[data-candidate-diff]'),
    rows,
    paired ? choices : []
  );
  if (!paired) actions.append(...choices);
  if (!actions.hasChildNodes()) actions.remove();
  if (correctionContext.expired)
    for (const control of item.querySelectorAll('button'))
      control.disabled = true;
  return item;
}

const candidateCard = (candidateId, scope = root) =>
  [...scope.querySelectorAll('[data-candidates] > .cp-event')].find(
    (item) => item.dataset.candidateId === candidateId
  ) ?? null;

/** 處理完的卡 → 要留在它原位的結果。清單重畫、那張卡不見了才放上去。 */
const places = new WeakMap();
let closing;
let lastInput = {};
let moved = false;

function leaveResult(card, text, tone) {
  if (!card) return;
  const place = textNode('li', 'cp-alert', '');
  place.dataset.tone = tone;
  place.append(textNode('p', '', text));
  places.set(card, place);
}

/**
 * 處理完的那一格留著結果，和原本的卡一樣高：下面的卡一步都不動，別人的按鈕不會補到
 * 手指下。沒有別的卡可以按就不留，直接是空白畫面。回傳最後一格與它原本的位置。
 */
function keepPlaces(previous, shell) {
  const list = shell.querySelector('[data-candidates]');
  let last;
  let kept;
  if (list?.querySelector('.cp-event:not([hidden])'))
    for (const old of previous.querySelectorAll(
      '[data-candidates] > :not([hidden])'
    )) {
      let place = candidateCard(old.dataset.candidateId, shell);
      if (!place) {
        place = old.dataset.tone ? old.cloneNode(true) : places.get(old);
        if (!place) continue;
        const { top, height } = old.getBoundingClientRect();
        place.style.minHeight = `${height}px`;
        if (last) last.after(place);
        else list.prepend(place);
        kept = { place, top };
      }
      last = place;
    }
  return kept;
}

/**
 * 四秒後收起結果：一句二十幾個字的話，比工作臺只閃一下的亮色（1.6 秒）要多點時間讀，
 * 等的時候下面的卡照樣能按。手指按著、正在移動、對著按鈕，或鍵盤還在清單裡，晚一點再收。
 */
function closePlaces() {
  const list = root.querySelector('[data-candidates]');
  const notes = list?.querySelectorAll(':scope > .cp-alert') ?? [];
  if (!notes.length) return;
  const focused = document.activeElement;
  if (
    moved ||
    lastInput.buttons ||
    (lastInput.type === 'keydown' && list.contains(focused)) ||
    root.querySelector('dialog[open], .cp-event button:hover')
  ) {
    moved = false;
    closing = setTimeout(closePlaces, 500);
    return;
  }
  for (const note of notes) note.remove();
  // 手已經伸出去的那一下，會落在剛補上來的卡：半秒內按了不算，鍵盤與報讀器不受影響。
  list.style.pointerEvents = 'none';
  setTimeout(() => (list.style.pointerEvents = ''), 500);
  // 原位的收起了，同一句話留在上面那一條；報讀器已經唸過，不會再唸。
  if (statusMessage)
    holdList(() => (statusLine().dataset.tone = statusMessage.tone));
  const card = focused.closest('.cp-event');
  if (card?.getBoundingClientRect().top < 0) showWhole(card);
  keepFocusClearOfStatus({ target: focused });
}

/** 結果已經寫在原位：上面那一條先只給報讀器，同一句話看得到的只有一處。 */
function announceResult(text, tone, next) {
  announce(text, tone);
  if (root.querySelector('[data-candidates] > .cp-alert'))
    delete statusLine().dataset.tone;
  focusNextCard(next);
}

/**
 * 這張卡之後要接著看的：先是它後面的，再來是它前面的。記編號不記第幾張：重讀時
 * 可能多出日期更早、排在前面的一筆。
 */
function cardsAfter(candidateId) {
  const ids = [
    ...root.querySelectorAll('[data-candidates] > .cp-event:not([hidden])')
  ].map((item) => item.dataset.candidateId);
  const at = ids.indexOf(candidateId);
  return [...ids.slice(at + 1), ...ids.slice(0, Math.max(0, at)).reverse()];
}

/**
 * 決定後焦點移到下一張卡的標題，不放在某一顆按鈕上：一顆有深框，看起來像在推薦
 * 它。清單空了就回到清單標題。
 */
function focusNextCard(ids) {
  const card = ids
    .map((id) => candidateCard(id))
    .find((item) => item && !item.hidden);
  if (!card) {
    candidatesHeading()?.focus();
    return;
  }
  // 用手指或滑鼠處理的：畫面一點都不捲，不然下面的按鈕會跑到手指下。
  if (lastInput.type === 'keydown') {
    showWhole(card);
    // 狀態列的字隔一個畫面才寫入；折成兩行時會把卡片往下推，寫完再看一次。
    afterNextFrame(() => showWhole(card));
  }
  focusTitle(card, { preventScroll: true });
}

/**
 * 整張都在畫面內才不捲動。只露出一截（包括上緣藏在黏住的狀態列底下）時，立刻捲到
 * 看得見，再由 keepFocusClearOfStatus 讓出狀態列：鍵盤的焦點看得見比頁面不動優先
 * （WCAG 2.4.11）。不用 focus() 自己捲：平滑捲動還沒停時，讓開邏輯量到的位置不準。
 */
function showWhole(card) {
  const box = card.getBoundingClientRect();
  if (box.top < 0 || box.bottom > window.innerHeight)
    scrollToElement(
      card,
      box.height > window.innerHeight ? 'start' : 'nearest',
      undefined,
      'instant'
    );
}

const focusTitle = (card, options) =>
  card?.querySelector('strong').focus(options);

async function candidateDecided(candidate, message, response) {
  forgetBooking(candidate);
  const next = cardsAfter(candidate.candidateId);
  const outcome = outcomeMessage(response);
  const decided = candidateCard(candidate.candidateId);
  // 沒有照按鈕的意思完成：不用成功的綠色。
  const text = outcome ?? message;
  const tone = outcome === undefined ? 'info' : 'error';
  leaveResult(decided, text, tone);
  if (outcome === undefined) decided?.setAttribute('data-decided', '');
  try {
    await renderApplication();
  } catch (error) {
    decided?.removeAttribute('data-decided');
    const card = candidateCard(candidate.candidateId);
    if (card !== null)
      showInlineError(
        card,
        `已送出，但清單暫時無法重新讀取。${error?.message ?? GENERIC_ERROR_MESSAGE}`
      );
    return;
  }
  const card = candidateCard(candidate.candidateId);
  if (outcome !== undefined && card !== null) {
    showInlineError(card, outcome);
    focusTitle(card);
    return;
  }
  announceResult(text, tone, next);
}

/** 伺服器明確說沒有做（暫停預約也是）；斷線、其他 5xx 和沒有代碼的 429 都不知道做了沒有。 */
const isRefusal = (error) =>
  error?.paused === true ||
  (error?.status < 500 &&
    (error.status !== 429 || error.code === 'RATE_LIMITED'));
/**
 * 前一次不知道做了沒有，後來才被擋下的，還是不知道：可能就是前一次做好的。哪個動作結果
 * 不明，記在這張卡片的資料上；重讀清單後是新的一份，就不再記得。
 */
function failureText(label, error, candidate) {
  if (!isRefusal(error)) candidate.unknown = label;
  const said = errorText(error);
  if (candidate.unknown === undefined)
    return `「${label}」沒有完成，資料沒有變。${said}`;
  return `${error?.code === 'NETWORK_ERROR' ? '網路斷了，' : ''}不確定「${candidate.unknown}」有沒有完成。${isRefusal(error) ? said : '請稍後再按一次，不會做兩次。'}`;
}
const CONFLICT_UNREAD =
  '這筆剛被別人處理或更新過，但清單暫時無法重新讀取。請稍後再試。';

async function candidateFailed(candidate, error, button) {
  forgetBooking(candidate);
  if (error?.status !== 409) {
    // 寫出是哪個動作、資料有沒有變。再按一次會沿用同一個識別碼，不會做兩次。
    showInlineError(
      button.closest('li'),
      failureText(actionText(button).textContent, error, candidate)
    );
    if (button.isConnected) button.focus();
    else focusTitle(candidateCard(candidate.candidateId));
    return;
  }
  // 409：別人已處理或資料已更新。自動重讀清單，再把說明留在同一張卡上。
  const next = cardsAfter(candidate.candidateId);
  // 伺服器給了明確原因（例如時段已過）就照實說，不走「請通知維護者」。
  const serverReason = error.reason && error.message;
  let message = serverReason
    ? `${serverReason}資料沒有變。`
    : '這筆剛被別人處理或更新過。清單已重新讀取，請看過再按。';
  leaveResult(candidateCard(candidate.candidateId), message, 'error');
  try {
    await renderApplication();
  } catch {
    message = CONFLICT_UNREAD;
  }
  const card = candidateCard(candidate.candidateId);
  if (card === null) {
    announceResult(message, 'error', next);
    return;
  }
  // 重讀後版本與狀態都沒變：不是別人處理了，而是伺服器一直拒絕這筆。
  const unchanged =
    card.dataset.version === String(candidate.expectedVersion) &&
    card.dataset.status === candidate.status;
  showInlineError(
    card,
    serverReason
      ? `${serverReason}資料沒有變。不採用時，請按卡片上的另一個按鈕。`
      : unchanged
        ? '這筆處理不了，再按也一樣，診所那筆預約可能已經不在了。資料沒有變，請通知維護者。'
        : message
  );
  focusTitle(card);
}

/** 從工作臺回到審核頁：整頁放回來，重讀清單。 */
function remount() {
  document.documentElement.classList.add('calendar-pilot-active');
  document.body.append(root);
  bookings = new Map();
  return renderApplication();
}

const DELETE_OLD = '請先按「標記已處理」，最後再到 Google 日曆刪掉原本那一格。';
window.addEventListener(
  'beauessence:calendar-booking-created',
  async (event) => {
    const { candidateId, takeover } =
      /** @type {CustomEvent} */ (event).detail ?? {};
    if (
      typeof candidateId !== 'string' ||
      candidateId !== candidateAwaitingBooking ||
      root === undefined
    )
      return;
    candidateAwaitingBooking = undefined;
    try {
      await remount();
      announce(
        takeover === true
          ? '預約已建立，日曆上原本那一格已交給系統。'
          : `預約已建立。${DELETE_OLD}`
      );
    } catch {
      announce(
        `預約已建立，但清單暫時無法重新讀取。${takeover === true ? '' : DELETE_OLD}`,
        'error'
      );
    }
  }
);

const TOOLS_FAILED =
  '這個功能目前無法載入，請檢查網路後重新整理頁面，再試一次。';
/** 只有按了才用到的畫面共用的函式：工具與步驟單各拿自己要的。 */
const shared = {
  CONFLICT_UNREAD,
  GENERIC_ERROR_MESSAGE,
  UNDOABLE,
  activateFormPlaceholders,
  announce,
  appointmentsHeading,
  assertRenderable,
  cancelAppointment: (...args) => cancelAppointment(...args),
  candidateCard,
  candidateDecided,
  createCandidateReview,
  createFreshHandoff,
  displayTime,
  empty,
  failureText,
  focusNextCard,
  getRoot: () => root,
  idempotency,
  isRefusal,
  lockButton,
  newButton,
  openInGoogle,
  patientLabel,
  rangeParts,
  readableLabel,
  remount,
  request,
  rerender: () => renderApplication(),
  seeTitle,
  showInlineError,
  showToolsLoadFailure,
  styleWhenFree,
  takeoverBlock,
  taipeiClock,
  taipeiDay,
  takesSlot: calendarBlockTakesSlot,
  phrases,
  textNode,
  timed,
  timeParts,
  whenFree,
  whenSpans
};
/**
 * 第一次用到才載入。沒抓到就丟出看得懂的訊息：瀏覽器會記住失敗的模組，同一個
 * 網址再 import 也不會重抓，所以重試只能重新整理頁面（作法同 settings-page）。
 */
const lazy = (load) => {
  // 記住的是「正在載」：載好之前再按一次，等的是同一份，不會做出兩份。
  let ready;
  return () =>
    (ready ??= whenFree(load()).catch(() => {
      ready = undefined;
      throw new Error(TOOLS_FAILED);
    }));
};
const loadTools = lazy(async () =>
  (await import('../public/modules/calendar-pilot-tools.js')).createTools(
    shared
  )
);
/** 「這個事件要看一下」的步驟單：按了，或這個分頁還有沒走完的，才載入。 */
let steps;
const loadSteps = lazy(
  async () =>
    (steps = await (
      await import('../public/modules/calendar-steps.js')
    ).createSteps({
      ...shared,
      handoff,
      loadTools,
      setDeletionLeft(value, shell) {
        deletionLeft = value;
        paintEmpty(shell);
      }
    }))
);

/** 工具沒載入：錯誤訊息後面附「重新整理頁面」。 */
function showToolsLoadFailure(container, error) {
  const note = showInlineError(container, error);
  if (note === undefined) return;
  note.dataset.toolsFailed = '';
  const reload = newButton('重新整理頁面');
  reload.addEventListener('click', () => location.reload());
  note.append(' ', reload);
}

function appointmentsHeading() {
  return root.querySelector('[data-appointments]')?.previousElementSibling;
}

const reviewCandidate = createCandidateReview({
  request,
  idempotency,
  confirmAction,
  onSend: announce,
  onDecided: candidateDecided,
  onFailed: candidateFailed
});
const cancelAppointment = createAppointmentCancel({
  request,
  idempotency,
  confirmAction,
  async onDone(message, button) {
    try {
      await renderApplication();
    } catch (error) {
      showInlineError(
        button.closest('li'),
        `預約已取消，但清單暫時無法重新讀取。${error?.message ?? GENERIC_ERROR_MESSAGE}`
      );
      return;
    }
    announce(message, 'info', appointmentsHeading());
  },
  onFailed(error, button) {
    showInlineError(button.closest('li'), error);
    button.focus();
  }
});
const handoff = {
  handoffToStaffWorkbench,
  announce,
  setAwaitingCandidate(candidateId) {
    candidateAwaitingBooking = candidateId;
  },
  target: window,
  // 重讀整份清單再找這一筆：伺服器沒有單筆讀取，不新增端點。
  async readCandidate(candidateId) {
    return (await request('/calendar/candidates')).find(
      (item) => item.candidateId === candidateId
    );
  },
  blockOf(fresh) {
    return takeoverBlock(fresh, lastAvailability);
  },
  showError: showInlineError
};
const handOffCandidate = createBookingHandoff(handoff);
const takeOverCandidate = createTakeoverHandoff(handoff);

/**
 * 建一份新的畫面（尚未放進頁面）。資料讀完、內容填好後才一次換掉舊畫面，
 * 所以重繪時頁面不會先塌成空骨架，捲動位置也不必靠瀏覽器的捲動錨定。
 * review：同步摘要與待審清單；maintainer：日曆來源與合成預約工具
 * （MAINTAINER-ROLE-2026-12-15）；denied：非維護者開了維護者頁。
 */
function applicationShell({ view, denied, showMaintainerLink }) {
  const template = document.createElement('div');
  const maintainerPage = view === 'maintainer';
  const pageLink = maintainerPage
    ? `<a class="cp-button${denied ? ' cp-button-primary' : ''}" href="${REVIEW_HREF}">回到日曆審核</a>`
    : showMaintainerLink
      ? `<a class="cp-button" href="${MAINTAINER_HREF}">維護者工具</a>`
      : '';
  const reviewPage = view === 'review' && !denied;
  const syncDetails =
    '<details class="cp-sync" data-sync-details><summary data-sync-summary></summary><div class="cp-status" data-status-grid></div></details>';
  const chips = Object.keys(FILTERS)
    .map(
      (value) =>
        `<button class="cp-chip" type="button" data-filter="${value}" aria-pressed="${value === 'all'}"></button>`
    )
    .join('');
  const reviewBody = `<section class="cp-undelivered" data-undelivered hidden></section><section class="cp-review"><h2 class="cp-sr-heading" id="cp-candidates-heading" tabindex="-1" data-candidates-heading>待確認的 Google 日曆變更</h2><div class="cp-chips" role="group" aria-label="看哪一類" data-candidate-filter data-value="all">${chips}</div><p class="cp-status-line" role="status" data-status-line></p><div class="cp-lead" data-lead></div><ul class="cp-list" data-candidates></ul></section>`;
  // 待審清單排在最前面：手機上先看到要決定的那一筆（A1）。標籤之間不留空白：下載量
  // 上限很緊，縮排也算在內。
  const topbar = `<header class="cp-topbar"><div class="brand cp-brand"><img class="brand-mark" src="/assets/brand-mark.webp" alt="" /><div><strong>一森渼診所</strong><div class="cp-page"><span>日曆審核</span><b class="cp-badge">測試資料</b></div></div></div><div class="cp-actions">${pageLink}${BACK_TO_WORKBENCH}<button class="cp-button" data-logout>登出</button></div></header>`;
  const body = reviewPage
    ? `<section class="cp-head"><div class="cp-row"><h1>${pageHeading(view).replace('診所', '診所<span class="cut"></span>')}</h1><div class="sync-line"><span>更新於 <span class="cp-nowrap">${taipeiClock(new Date().toISOString())}</span></span><button class="text-button" type="button" data-refresh>${document.getElementById('sync-refresh').innerHTML}</button></div></div><div class="cp-syncbox">${syncDetails}</div></section>${reviewBody}`
    : `<section class="cp-card cp-overview"><div class="cp-row"><div><h1>${pageHeading(view)}</h1></div><p class="cp-alert">不得輸入真實資料</p></div>${denied ? `<p class="cp-alert" data-tone="error" role="alert">${MAINTAINER_DENIED}</p>` : syncDetails}${maintainerPage ? '<p class="cp-status-line" role="status" data-status-line></p>' : ''}</section>`;
  template.innerHTML = assertRenderable(
    `<div class="cp-shell"${reviewPage ? ' data-view="review"' : ''}><a class="skip-link" href="#cp-main">跳至主要內容</a>${topbar}<main class="cp-grid" id="cp-main">${body}</main></div>`
  );
  const shell = template.firstElementChild;
  activateFormPlaceholders(shell);
  return shell;
}

function pageHeading(view) {
  return view === 'maintainer' ? '維護者工具' : '日曆和診所不一樣的';
}

function empty(list, text) {
  list.append(textNode('li', 'cp-empty', text));
}

/** 第幾次重畫。讀取期間又重畫或登出，先前那一次就不畫，不會蓋掉後來的畫面。 */
let renderCount = 0;
/** 按了登出：結果不是整頁重載就是鎖定，之後任何還在途中的動作都不可把審核頁畫回來。 */
let leaving = false;
/** 上次讀到的未送達清單：處理一筆後的重畫沿用它，不必每次都等。 */
let unsent;
/** 上次讀到的待人處理接手與已被占用的時段：卡片判斷能不能新增時用。 */
let takeoverNotices;
let lastAvailability;

/**
 * 讀完資料才換掉畫面；讀取失敗時丟出錯誤，舊畫面原樣保留。狀態列
 * （[data-status-line]）是同一個節點，換畫面時搬進新畫面，報讀器不會失去它。
 * 回傳 false：讀取期間畫面已經換過或已登出，這一次沒有畫。
 */
async function renderApplication({ rereadUnsent = false } = {}) {
  if (leaving) return false;
  const readAt = Date.now();
  const turn = ++renderCount;
  const plan = planCalendarScreen({
    search: location.search,
    role: calendarPilotVerifiedActor()?.actorRole
  });
  if (root.querySelector(':scope > .cp-shell') === null)
    bootStatusView('正在讀取日曆資料…');
  let denied = plan.denied;
  let data = new Map();
  // 和其他資料同時讀、一起畫：清單排在最上面，晚到會把要按的卡片往下推。
  const reading =
    plan.showDeliveryFailures && (rereadUnsent || unsent === undefined)
      ? readNotices('delivery-failures')
      : undefined;
  const readingNotices = plan.showTakeoverNotices
    ? readNotices('takeover-notices')
    : undefined;
  if (!denied) {
    try {
      data = new Map(
        await whenFree(
          Promise.all(
            plan.requests.map(async (path) => [
              path,
              await read(path).catch((error) => {
                // 到期或這個環境沒有測試名單：清單照畫，用得到它的按鈕另外停用。
                if (error.status === 503 && OPTIONAL_READS.includes(path))
                  return undefined;
                throw error;
              })
            ])
          )
        )
      );
    } catch (error) {
      // 維護者頁的讀取被伺服器拒絕：和非維護者一樣只顯示說明，不當成登入失效。
      if (plan.view !== 'maintainer' || error?.status !== 403) throw error;
      denied = true;
    }
  }
  // 主要資料到了就最多再等兩秒：卡住時當成讀不到，給「再試一次」。
  const readingBookings = readBookings(data.get('/calendar/candidates') ?? []);
  const answer = reading === undefined ? unsent : await within(2_000, reading);
  const notices =
    readingNotices === undefined ? null : await within(2_000, readingNotices);
  await within(2_000, readingBookings);
  const noticeError = await loadNoticeView(answer, notices);
  if (sessionStorage.getItem('calPilotSteps'))
    await loadSteps().catch(() => {});
  const tools =
    plan.view === 'maintainer' && !denied
      ? await loadTools().catch((error) => error)
      : undefined;
  // 要用的都到齊了：手按著按鈕就等放開。從這裡到畫好，中間不能再等別的。
  await released();
  // 先確認還是最新一次才記下來：較早的讀取不可把舊清單寫回去。
  if (leaving || turn !== renderCount) return false;
  unsent = answer;
  takeoverNotices = notices;
  currentView = plan.view;
  const sync = data.get('/calendar/status');
  const sources = data.get('/calendar/sources') ?? [];
  const candidates = byDate(
    (data.get('/calendar/candidates') ?? []).map((item) =>
      shownCandidate(item, bookings.get(item.appointmentId))
    )
  );
  const availability = data.get('/calendar/availability');
  lastAvailability = availability;
  const appointments = data.get('/calendar/synthetic-appointments') ?? [];
  const patients = data.get('/calendar/synthetic-patients') ?? [];
  const shell = applicationShell({
    view: plan.view,
    denied,
    showMaintainerLink: plan.showMaintainerLink
  });
  shell
    .querySelector('[data-logout]')
    .addEventListener('click', async ({ currentTarget: control }) => {
      leaving = true;
      control.disabled = true;
      try {
        await endSessionAndReload();
      } catch {
        csrfToken = undefined;
        showLogoutLocked();
      } finally {
        control.disabled = false;
      }
    });
  // 分頁標題跟著畫面標題，不沿用工作臺的 <title>；交回工作臺時還原。
  workbenchTitle ??= document.title;
  document.title = `${pageHeading(plan.view)}｜一森渼診所`;
  // 跳到主要內容：不改網址 hash（工作臺會聽 hashchange），只暫時讓 main 可聚焦。
  shell.querySelector('.skip-link').addEventListener('click', (event) => {
    event.preventDefault();
    const main = root.querySelector('#cp-main');
    main.tabIndex = -1;
    main.addEventListener('blur', () => main.removeAttribute('tabindex'), {
      once: true
    });
    main.focus({ preventScroll: true });
  });
  const reviewPage = plan.view === 'review' && !denied;
  if (sync !== undefined) {
    // 手機上同步指標收成一行摘要（點開看時間），桌機預設展開。
    const stale = staleSyncNotice(sync);
    // 停了就不能再寫「同步正常」：伺服器的 health 只有下一次同步才會改。
    const health =
      stale !== '' && sync.lastSuccessfulSyncAt
        ? '已停止'
        : (HEALTH_LABELS[sync.health] ?? '未知');
    shell.querySelector('[data-sync-summary]').textContent = reviewPage
      ? '日曆連線狀況'
      : `同步${health.replace(/^同步/, '')}・待確認 ${sync.pendingCandidateCount}・兩邊都改過 ${sync.conflictCount}`;
    const statusGrid = shell.querySelector('[data-status-grid]');
    for (const [label, value] of syncMetrics(sync, health)) {
      const metric = textNode('div', 'cp-metric', '');
      const valueNode = textNode('strong', '', '');
      valueNode.append(...whenSpans(value));
      metric.append(textNode('span', 'cp-nowrap', label), ' ', valueNode);
      statusGrid.append(metric);
    }
    const attention =
      stale ||
      (sync.health === 'expired'
        ? '日曆同步已到期，請找主管。'
        : reviewPage && sync.health === 'degraded'
          ? `同步${health}。`
          : '');
    const details = shell.querySelector('[data-sync-details]');
    if (attention !== '') {
      const notice = textNode('p', 'cp-alert', attention);
      notice.dataset.syncNotice = '';
      if (stale !== '') notice.dataset.staleSync = '';
      if (reviewPage) details.before(notice);
      else details.after(notice);
    } else if (reviewPage)
      shell
        .querySelector('#cp-main')
        .append(shell.querySelector('.cp-syncbox'));
  }
  if (reviewPage) {
    const lead = shell.querySelector('[data-lead]');
    emptySync = undefined;
    deletionLeft = false;
    if (candidates.length > 0)
      lead.append(
        ...textNode(
          'p',
          '',
          `${candidates.length} 筆要確認${candidates.length > 1 ? '，照日期排' : ''}。Google\u00a0已經改了，診所等確認後才改。`
        ).childNodes
      );
    else {
      lead.textContent = sync ? emptyListText(sync) : '';
      if (sync && allClear(sync)) {
        emptySync = sync;
        // 頁首的標題移到清單的位置，全頁只有這一個；焦點也回到它。
        const heading = shell.querySelector('h1');
        lead.replaceChildren(heading);
        lead.setAttribute('data-empty', '');
        candidatesHeading(shell).remove();
        heading.dataset.candidatesHeading = '';
        heading.tabIndex = -1;
        paintEmpty(shell);
      }
    }
    const candidateList = shell.querySelector('[data-candidates]');
    const context = {
      patients,
      availability,
      // 沒有測試客人名單（正式環境）或讀不到已約時段：這裡約不成，只能到工作臺約。
      busyOnly: patients.length === 0 || availability === undefined,
      mayBook: plan.mayBook,
      expiresAt: sync.expiresAt,
      expired: sync.health === 'expired',
      // 這份清單什麼時候開始讀的：步驟單用它分辨清單是不是送出以前的。
      readAt
    };
    for (const candidate of candidates)
      candidateList.append(candidateItem(candidate, context));
    steps?.sync(shell, candidates, context);
    const incomplete = incompleteListNotice(sync, candidates);
    if (incomplete !== '')
      candidateList.before(textNode('p', 'cp-alert', incomplete));
    const filterBox = /** @type {HTMLElement} */ (
      shell.querySelector('[data-candidate-filter]')
    );
    const chips = [...filterBox.querySelectorAll('button')];
    // 沒有要確認的：四顆「0」沒有用處，上面那句話已經說完。
    filterBox.hidden = candidates.length === 0;
    const countOf = (value) =>
      value === 'all'
        ? candidates.length
        : candidates.filter((item) => candidateGroup(item) === value).length;
    for (const chip of chips)
      chip.textContent = `${FILTERS[chip.dataset.filter]} ${countOf(chip.dataset.filter)}`;
    // 篩選筆數寫在狀態列（role=status）：看得到，報讀器也會唸。
    // 第一次同步完成前不寫「共 0 筆」。
    const countFiltered = (visible) =>
      filterBox.dataset.value === 'all'
        ? candidates.length === 0 &&
          !sync.lastSuccessfulSyncAt &&
          staleSyncNotice(sync) !== ''
          ? ''
          : `共 ${candidates.length} 筆${oldestWait(candidates)}`
        : `${FILTERS[filterBox.dataset.value]} ${visible} 筆，全部 ${candidates.length} 筆`;
    filterSummary = countFiltered(candidates.length);
    shell
      .querySelector('[data-refresh]')
      .addEventListener('click', (event) => refreshAll(event.currentTarget));
    filterBox.addEventListener('click', (event) => {
      const chip = /** @type {HTMLElement} */ (event.target).closest('button');
      if (chip === null || chip.dataset.filter === filterBox.dataset.value)
        return;
      filterBox.dataset.value = chip.dataset.filter;
      filterBox.dispatchEvent(new Event('change'));
    });
    filterBox.addEventListener('change', () => {
      const value = filterBox.dataset.value;
      for (const chip of chips)
        chip.setAttribute(
          'aria-pressed',
          String(chip.dataset.filter === value)
        );
      const visible = countOf(value);
      for (const item of /** @type {HTMLElement[]} */ ([
        ...candidateList.children
      ])) {
        const { candidateGroup: group } = item.dataset;
        // 沒有分類的是「這一類目前沒有」或處理完留下的位置：換一類就不用了。
        if (group) item.hidden = value !== 'all' && group !== value;
        else item.remove();
      }
      if (visible === 0 && candidates.length > 0)
        empty(candidateList, '這一類目前沒有要確認的。');
      statusMessage = null;
      filterSummary = countFiltered(visible);
      paintStatus();
    });
  }
  if (tools !== undefined) {
    try {
      if (tools instanceof Error) throw tools;
      tools.mountMaintainer(shell, {
        sources,
        appointments,
        availability,
        patients,
        sync
      });
    } catch (error) {
      showToolsLoadFailure(shell.querySelector('#cp-main'), error);
    }
  }

  if (reviewPage) {
    const undelivered = /** @type {HTMLElement} */ (
      shell.querySelector('[data-undelivered]')
    );
    showNotices(undelivered, noticeError);
    if (undelivered.hidden) undelivered.remove();
  }

  const previous = root.querySelector(':scope > .cp-shell');
  if (plan.view !== 'review') filterSummary = '';
  statusMessage = null;
  const details = shell.querySelector('[data-sync-details]');
  if (details !== null)
    details.open =
      previous?.querySelector('[data-sync-details]')?.open ??
      (!reviewPage && !window.matchMedia('(max-width: 48rem)').matches);
  if (previous === null) {
    root.replaceChildren(shell);
    paintStatus();
    return true;
  }
  // 保留員工選好的候選類型，清單才不會在決定後突然變長、跳到別處。
  const filterValue = previous.querySelector('[data-candidate-filter]')?.dataset
    .value;
  // 別張卡還沒解決的失敗說明跟著搬過去；員工自己按「重新讀取」才清掉。
  if (!rereadUnsent)
    for (const note of previous.querySelectorAll(
      '[data-candidate-id] > [data-inline-error]'
    )) {
      const { candidateId, version } = note.parentElement.dataset;
      shell
        .querySelector(
          `[data-candidate-id="${CSS.escape(candidateId)}"][data-version="${version}"]`
        )
        ?.append(note);
    }
  const filter = /** @type {HTMLElement | null} */ (
    shell.querySelector('[data-candidate-filter]')
  );
  if (filter !== null && filterValue !== undefined && filterValue !== 'all') {
    filter.dataset.value = filterValue;
    filter.dispatchEvent(new Event('change'));
  }
  const kept = rereadUnsent ? undefined : keepPlaces(previous, shell);
  // 先換畫面再搬狀態列：從還在頁面上的舊畫面抽走它，上方內容會先少一行，
  // Chromium 的捲動錨定就把整頁往上捲，決定後下一張卡跟著偏移。
  const line = statusLine(previous);
  const swap = () =>
    holdHeight(root, () => {
      previous.replaceWith(shell);
      if (line !== null) statusLine(shell)?.replaceWith(line);
    });
  // 上面多了或少了別的東西：捲回來，讓那一格停在原本的地方。
  if (kept)
    keepPlace(
      () =>
        shell.isConnected ? kept.place.getBoundingClientRect().top : kept.top,
      swap
    );
  else swap();
  clearTimeout(closing);
  closing = setTimeout(closePlaces, 4_000);
  paintStatus();
  return true;
}

/**
 * 還沒送到 Google 日曆的預約。讀取失敗只影響這一塊：一行訊息加重試，
 * 審核頁照常使用。姓名只用 textContent 放進畫面，不進網址、log 或屬性。
 * 要人看一下的接手（takeover-notices）也這樣讀，讀不到就當作沒有：這一塊只是提醒。
 */
const readNotices = (kind) =>
  read(`/appointments/calendar-${kind}`).then(
    // read 把讀到一半或不是 JSON 的回應當成 {}：一樣是讀不到。
    (body) => (Array.isArray(body?.items) ? body : null),
    () => null
  );

/**
 * 清單沒說的（診所這筆是不是已到診、清單沒帶到的時間）向既有的單筆預約讀。
 * 讀不到就照常給兩顆按鈕，伺服器仍會擋下不能改的。
 * 讀到的留到按「重新讀取」、那一筆剛處理過，或從工作臺回來：伺服器限制每人
 * 每分鐘的讀取次數，不能每處理一筆就把整張清單的預約全部重讀。
 */
let bookings = new Map();
/** 忘掉剛處理過的那一筆。換一個新的 Map，還在路上的舊回應寫不進來。 */
const forgetBooking = ({ appointmentId }) => {
  bookings = new Map(bookings);
  bookings.delete(appointmentId);
};
const readBookings = (candidates, known = bookings) =>
  Promise.all(
    candidates
      .filter((item) => needsBooking(item) && !known.has(item.appointmentId))
      .map(({ appointmentId }) =>
        read(`/bookings/${encodeURIComponent(appointmentId)}`).then(
          (booking) => known.set(appointmentId, booking),
          () => {}
        )
      )
  );

/** 最多等這麼久，逾時當成讀不到（null）。 */
const within = (ms, reading) =>
  Promise.race([
    reading,
    new Promise((resolve) => setTimeout(resolve, ms, null))
  ]);

/** 整份讀完了，而且一筆都沒有。 */
const isNothingLeft = (list) =>
  list?.items.length === 0 && list.truncated !== true;

/** 清單空了、同步也正常時的同步狀態；清單還有東西時沒有。 */
let emptySync;
/** 日曆上還有一格要自己刪（calendar-steps.js 說的）。 */
let deletionLeft = false;

/**
 * 清單空了：兩份清單都讀完、都沒有東西，日曆上也沒有要刪的，才畫成完成的樣子（在
 * clear-banner.css，和「今天沒有預約」同一套）。上面收掉一筆、讀到一份之後再算一次。
 */
function paintEmpty(shell = root) {
  const lead = shell.querySelector('[data-lead][data-empty]');
  if (lead === null) return;
  const lists = [unsent, takeoverNotices];
  const left = deletionLeft
    ? '還有一格要到\u00a0Google\u00a0日曆刪掉。'
    : lists.some((list) => list && !isNothingLeft(list))
      ? '上面還有要處理的。'
      : '';
  const { lastSuccessfulSyncAt } = emptySync;
  const clear =
    left === '' && lastSuccessfulSyncAt && lists.every(isNothingLeft);
  lead.toggleAttribute('data-clear', Boolean(clear));
  const heading = lead.querySelector('h1');
  heading.innerHTML = assertRenderable(
    clear ? '日曆和診所<wbr>都一致了' : '沒有要確認的<wbr>變更'
  );
  lead.replaceChildren(heading);
  heading.insertAdjacentHTML(
    'afterend',
    assertRenderable(
      clear
        ? `<span>有新的變更會列在這裡</span><span>上次同步 <span class="cp-when">${displayTime(lastSuccessfulSyncAt)}</span></span>`
        : `<span>${left}</span>`
    )
  );
  document.title = `${heading.textContent}｜一森渼診所`;
}

let noticeView;
/** 有東西要列才載入那一區的畫面檔；載不到就回傳錯誤，寫在那一區，其他照常。 */
async function loadNoticeView(...lists) {
  if (lists.every((list) => !list || isNothingLeft(list))) return undefined;
  try {
    noticeView ??= await import('../public/modules/calendar-notices.js');
    return undefined;
  } catch {
    return new Error(TOOLS_FAILED);
  }
}

/** 還沒送到的與要看一下的畫在同一區；都沒有就整區不顯示。 */
function showNotices(section, loadError) {
  section.replaceChildren();
  if (unsent === null) {
    const note = textNode(
      'p',
      'cp-alert',
      '還沒送到 Google 日曆的預約目前讀不到。 '
    );
    note.dataset.tone = 'error';
    note.setAttribute('role', 'status');
    const retry = newButton('再試一次');
    retry.addEventListener('click', async () => {
      const release = lockButton(retry, '正在讀取…');
      if (release === undefined) return;
      const answer = await within(5_000, readNotices('delivery-failures'));
      const failed = await whenFree(loadNoticeView(answer, takeoverNotices));
      // 等的時候整頁已經重畫：這個答案比較舊，不用。
      if (!section.isConnected) return;
      unsent = answer;
      // 重畫會拿掉剛按的按鈕：焦點放回新的按鈕，或清單的標題。
      showNotices(section, failed);
      paintEmpty();
      (section.querySelector('button, h2') ?? candidatesHeading())?.focus();
    });
    note.append(retry);
    section.append(note);
  }
  if (loadError !== undefined) showToolsLoadFailure(section, loadError);
  else
    noticeView?.drawNotices(
      section,
      { unsent, takeovers: takeoverNotices },
      {
        announce,
        displayTime,
        lockButton,
        phrases,
        request,
        showInlineError,
        fallbackFocus: candidatesHeading,
        onAcknowledged(appointmentId) {
          takeoverNotices.items = takeoverNotices.items.filter(
            (item) => item.appointmentId !== appointmentId
          );
          paintEmpty();
        }
      }
    );
  section.hidden = section.childElementCount === 0;
}

const candidatesHeading = (scope = root) =>
  scope.querySelector('[data-candidates-heading]');

/** 重新整理：重讀同步狀態與清單；401／403 回登入，其他失敗留在按鈕旁。 */
async function refreshAll(button) {
  const id = button.closest('li')?.dataset.candidateId;
  const release = lockButton(button, '正在讀取…');
  if (release === undefined) return;
  bookings = new Map();
  try {
    if (!(await renderApplication({ rereadUnsent: true }))) {
      release();
      return;
    }
  } catch (error) {
    release();
    if (!isRecoverableLoadError(error)) {
      location.reload();
      return;
    }
    showInlineError(button.closest('.cp-main, .cp-head'), error);
    button.focus();
    return;
  }
  // 先顯示訊息再移焦點：焦點落在訊息底下時才會被讓開。
  // 零寬空格：放大字時在這裡換行，句號不會自己一行。
  announce('已讀取最新的\u200b清單。');
  // 從卡片按的留在那張卡，不跳回頁面最上面。
  const card = candidateCard(id);
  (
    card?.querySelector('.cp-main button') ??
    card?.querySelector('strong') ??
    root.querySelector('[data-refresh]')
  )?.focus();
}

async function handoffToStaffWorkbench() {
  const verified =
    calendarPilotVerifiedActor() ??
    (await whenFree(verifyCalendarPilotClientSession(auth.currentUser?.uid)));
  if (
    !verified ||
    (auth.currentUser?.uid !== undefined &&
      verified.actorId !== auth.currentUser.uid) ||
    isCalendarPilotLogoutInProgress(sessionStorage)
  ) {
    throw new Error('沒有登入成功，請再登入一次。');
  }
  document.documentElement.classList.remove('calendar-pilot-active');
  document.documentElement.classList.add('synthetic-workbench-ready');
  // 工作臺還在讀第一次的資料：留著「正在讀取工作臺資料…」，不露出空白（renderGate 收掉）。
  if (document.querySelector('.app-shell[hidden]')) {
    document.documentElement.classList.add('workbench-opening');
    // 這麼久還在、也沒有別的說明：工作臺的程式沒有下載到，就沒有人會收掉它，請人重新整理；
    // 程式在跑（admin-bootstrap.js 記的），只是資料還沒讀完，就請人再等，讀不到它自己會說。
    setTimeout(() => {
      const status = document.getElementById('cal-pilot-boot-status');
      if (status.getClientRects().length === 0) return;
      if (document.documentElement.hasAttribute('data-workbench-running'))
        status.replaceChildren(
          // 放大文字時在逗號換行，「一下」不拆開。
          ...['還在讀取，', '請再等一下。'].map((text) =>
            Object.assign(document.createElement('span'), {
              className: 'phrase',
              textContent: text
            })
          )
        );
      else showBootFailure();
    }, STUCK_MS);
  }
  if (workbenchTitle !== undefined) document.title = workbenchTitle;
  root?.remove();
}

void bootCalendarPilot({
  initializeAuth: (config) =>
    (auth = getAuth(
      getApps().find(({ name }) => name === CALENDAR_PILOT_FIREBASE_APP) ??
        initializeApp(config, CALENDAR_PILOT_FIREBASE_APP)
    )),
  mountRoot() {
    root = document.createElement('div');
    root.className = 'calendar-pilot-root';
    root.addEventListener('focusin', keepFocusClearOfStatus);
    // 收起結果之前要知道手指、滑鼠與鍵盤在做什麼；手指開始捲動時是 pointercancel。
    for (const type of [
      'pointerdown',
      'pointermove',
      'pointerup',
      'pointercancel',
      'keydown',
      'scroll'
    ])
      window.addEventListener(
        type,
        (event) => {
          moved = true;
          if (type !== 'scroll') lastInput = event;
        },
        { capture: true, passive: true }
      );
    document.body.append(root);
    // 都處理完了的畫面：不等它，沒下載到只是少了裝飾；手按著按鈕時載到，放開才生效。
    const banner = document.createElement('link');
    banner.rel = 'stylesheet';
    banner.href = './clear-banner.css';
    styleWhenFree(banner);
    document.head.append(banner);
  },
  setCsrfToken(value) {
    csrfToken = value;
  },
  registerReauthBridge: () =>
    registerCalendarPilotReauthenticationBridge({
      target: window,
      getFreshIdToken: freshIdToken
    }),
  bootStatusView,
  showLogin,
  showLoadError,
  showLogoutLocked,
  renderApplication,
  handoffToStaffWorkbench,
  awaitFirstAuthState: (currentAuth) =>
    firstAuthStateChanged((callback) =>
      onAuthStateChanged(currentAuth, callback)
    ),
  completeGoogleSignIn
}).catch(() => {
  root?.remove();
  showBootFailure();
});
