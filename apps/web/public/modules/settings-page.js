import { PERMISSIONS, WEEKDAY_LABELS } from './constants.js';
import {
  readAnnouncementDraft,
  saveAnnouncement
} from './announcement-transport.js';
import { STILL_RUNNING } from './async-action.js';
import {
  chineseDate,
  exceptionText,
  scheduleDraftDiff
} from './schedule-draft-diff.js';
import { schedulesEqual } from './schedule-engine.js';
import {
  renderAccounts,
  renderAudit,
  renderBlocked,
  renderClosures,
  renderDelegations,
  renderDiff,
  renderExceptions,
  renderOutbox,
  renderReleases,
  renderWeekly,
  sameClosure
} from './settings-view.js';
import { styleWhenFree, whenFree } from './press.js';
import { keepPlace } from './scroll-motion.js';
import { taipeiTodayDate } from './taipei-time.js';
import { assertRenderable } from './trusted-html.js';
import { phraseBreaks, phraseHtml } from './ui-format.js';

// 營業時間、員工權限、公告與稽核頁的事件與重畫；admin-bootstrap 在打開這幾頁時才載入。
// ctx 同 slot-pickers：state 是 getter，永遠讀到最新；confirm 是確認框。

/**
 * 設定頁專用樣式，載入完成才畫畫面（同 slot-calendar 的做法）。失敗不快取：
 * 連線恢復後按「重試」要能重抓。
 */
let styles;
export function loadSettingsStyles(documentRef = globalThis.document) {
  styles ??= requestStyles(documentRef).catch((error) => {
    styles = undefined;
    throw error;
  });
  return styles;
}

function requestStyles(documentRef) {
  const stylesheet = documentRef.createElement('link');
  stylesheet.rel = 'stylesheet';
  stylesheet.href = '../workbench-settings.css';
  styleWhenFree(stylesheet);
  return new Promise((resolve, reject) => {
    stylesheet.addEventListener('load', resolve, { once: true });
    stylesheet.addEventListener(
      'error',
      () => {
        stylesheet.remove();
        reject(new Error('設定頁的樣式目前無法載入'));
      },
      { once: true }
    );
    documentRef.head.append(stylesheet);
  });
}

// 內容沒變就不重畫：重畫會讓正在操作的按鈕失去焦點。
function paint(element, html, after) {
  if (element.dataset.html === html) return;
  element.innerHTML = assertRenderable(html);
  element.dataset.html = html;
  after?.(element);
}

// 橫條的位置寫成 CSS 變數（CSP 不允許 style 屬性）。
function placeBars(root) {
  const track = root.querySelector('.st-week');
  for (const element of [track, ...root.querySelectorAll('[data-from]')])
    for (const name of ['hours', 'noon', 'dusk', 'from', 'to'])
      if (element?.dataset[name])
        element.style.setProperty(`--${name}`, element.dataset[name]);
}

// 發布被擋時伺服器回的說明（例如哪幾個時間有客人）；伺服器一收下改好的草稿、發布或捨棄就
// 清掉。`blocked` 是按「發布」那一刻的版本與內容；`replaced`：它已經被別人發布的新版換掉了。
let publishBlock = '';
let blocked;
let replaced = false;
let told; // 別人發布的這一版已經說過了：底部不再提。
let busy = 0; // 存草稿、發布、捨棄還沒有結果的有幾筆：有就都不能按「發布」「放棄」。
let doing = ''; // 發布或捨棄還沒有結果：說明是哪一種。這時不收「加入」「刪除」。
const refused = new Set(); // 這段時間按了、沒有收的：「還沒加入」「未刪除」…
let queue = Promise.resolve(); // 存草稿排隊做。
const forgetBlock = () => {
  publishBlock = '';
  replaced = false;
};
const PUBLISHING = '正在發布營業時間，請稍候。';
const DISCARDING = '正在捨棄還沒發布的修改，請稍候。';
const GONE = '這段已經不在了，請再看一次。';
const REPLACED = '別人先發布了新版，你剛才改的沒有留下，請重新修改。';
// 也可能就是自己那一次：回應沒收到，又按了一次。
const SAME = '已經有一樣的營業時間發布了，不用再發布。';
/** 真的有新的一版發布了，內容又和 `draft` 一樣。版本沒變就是草稿被捨棄，不能說發布了。 */
const sameOut = ({ scheduleMeta, scheduleDraft }, draft) =>
  scheduleMeta.publishedVersion !== draft.expectedVersion &&
  schedulesEqual(scheduleDraft, draft.schedule);
/** 底部那一塊收掉了：焦點回到標題；人已經在別頁就停在頂端那一句。 */
function toHeading({ elements }) {
  /** @type {HTMLElement} */
  const title = document.querySelector('#schedule-heading');
  title.setAttribute('tabindex', '-1');
  if (elements['schedule-section'].hidden)
    elements.status.focus({ preventScroll: true });
  else title.focus();
}
/**
 * 人就在這一頁：底部那一塊寫著原因，頂端只留給報讀。畫面很矮時那一塊不黏著、會捲出去，頂端
 * 照常看得到（workbench-settings.css 同一個條件，轉向也跟著換）。
 */
const here = ({ elements }) => !elements['schedule-section'].hidden;
/** 頂端那一句。在別頁看到的，要寫出說的是營業時間。 */
const topLine = (ctx, text = publishBlock) =>
  here(ctx) ? text : `營業時間${replaced ? '：' : ''}${text}`;
/** 頂端現在寫的就是擋下發布的那一句（換過頁的，前面多了「營業時間」）。 */
function topSaysBlock({ elements }) {
  const line = document.createElement('span');
  return [publishBlock, `營業時間${replaced ? '：' : ''}${publishBlock}`].some(
    (text) => {
      line.innerHTML = assertRenderable(phraseHtml(text));
      return elements.status.textContent === line.textContent;
    }
  );
}
/**
 * 被擋的那一份不在了，看是怎麼不在的。回傳頂端要換成哪一句；頂端已經在說別的就不換。
 * `stood`：焦點在底部那兩顆上。
 */
function noteReplaced(ctx, stood) {
  const { elements, state } = ctx;
  if (publishBlock === '' || replaced || state.scheduleMeta.draftDirty === true)
    return;
  const saying = topSaysBlock(ctx);
  // 沒有人發布過新的，是草稿被捨棄了：伺服器的原因留在頂端看得到。
  if (state.scheduleMeta.publishedVersion === blocked.expectedVersion) {
    forgetBlock();
    if (saying) elements.status.removeAttribute('data-aside');
    if (stood) elements.status.focus({ preventScroll: true });
    return;
  }
  if (sameOut(state, blocked)) {
    forgetBlock();
    told = state.scheduleMeta.publishedVersion;
    if (stood) toHeading(ctx);
    return saying ? SAME : undefined;
  }
  publishBlock = REPLACED;
  replaced = true;
  return saying ? topLine(ctx) : undefined;
}

function isOrphanError(error) {
  return (
    error?.reason === 'SCHEDULE_ORPHANS_APPOINTMENTS' ||
    error?.cause?.code === 'SCHEDULE_ORPHANS_APPOINTMENTS'
  );
}

function renderScheduleDock(ctx) {
  const { elements, state } = ctx;
  // 先記焦點在不在這兩顆上：舊一點的 Chrome 一停用按鈕就把焦點拿走。
  const old = [elements['discard-schedule'], elements['publish-schedule']];
  const stood = old.includes(document.activeElement);
  const saying = noteReplaced(ctx, stood);
  const meta = state.scheduleMeta;
  const dirty = meta.draftDirty === true;
  const conflict =
    meta.publishedVersion === told ? undefined : meta.draftConflict;
  // 沒發布成的原因只寫在這裡：別人剛發布過，草稿換掉了也要看得到。
  elements['schedule-dock'].hidden = !dirty && !conflict && publishBlock === '';
  // 底部已經說有還沒發布的修改：標題旁不再說「已發布」。
  elements['schedule-version-chip'].hidden = dirty || Boolean(conflict);
  // 另一位主管發布了新版：草稿已改為新版，用既有的琥珀提示色，不新增色碼。
  elements['schedule-draft-status'].textContent =
    conflict ?? (dirty ? '有還沒發布的修改' : '草稿與發布版本一致');
  elements['schedule-draft-status'].className =
    `status-chip ${conflict ? 'status-cancellation_requested' : dirty ? 'is-reserved' : 'is-available'}`;
  for (const button of old) button.disabled = !dirty || busy > 0;
  // 發布斷線留下的「重試」送的是那時候的內容：也一起等。
  const retry =
    elements['schedule-toolbar-status'].querySelector('.inline-retry');
  if (retry) retry.disabled = busy > 0;
  elements['schedule-diff'].hidden = !dirty;
  paint(
    elements['schedule-diff-list'],
    renderDiff(scheduleDraftDiff(state.schedule, state.scheduleDraft))
  );
  const why = elements['schedule-publish-blocked'];
  why.hidden = publishBlock === '';
  paint(why, replaced ? phraseBreaks(publishBlock) : phraseHtml(publishBlock));
  // 剛才改的已經換掉，沒有東西可以放棄或發布：只留「知道了」；本來停在「發布」的焦點跟過來。
  const seen = elements['schedule-replaced-seen'];
  seen.hidden = !replaced;
  for (const button of old) button.hidden = replaced;
  elements['schedule-draft-status'].hidden = replaced;
  if (stood && replaced) seen.focus({ preventScroll: true });
  // 頂端還是原本那一句的話一起換掉，也才唸得到。
  if (saying === SAME) ctx.message(SAME, 'success');
  else if (saying)
    ctx.message(saying, 'error', undefined, undefined, here(ctx));
  // 在別頁收到的那一句還在頂端：回到這一頁，底部已經寫著，頂端只留給報讀。
  else if (publishBlock !== '' && here(ctx) && topSaysBlock(ctx))
    elements.status.toggleAttribute('data-aside', true);
}

// ---- 公告：線上走 announcement-transport，本機走 store ----

let auditFilter = 'all';
let announcementRevision;
let announcementLoad;
let announcementBefore; // 第一次讀之前欄位的樣子；讀失敗再讀時照舊拿它比。
let announcementKey;

/** 整句都在畫面上，沒有被手機底部的選單蓋住。 */
function inView(line) {
  const { top, bottom } = line.getBoundingClientRect();
  const { scrollPaddingBottom } = getComputedStyle(document.documentElement);
  return (
    top >= 0 &&
    bottom <= window.innerHeight - (parseFloat(scrollPaddingBottom) || 0)
  );
}

const announcementFields = ({ elements }) => ({
  status: elements['announcement-status'].value,
  title: elements['announcement-title'].value,
  body: elements['announcement-body'].value
});

// 伺服器不收的字：控制字元、tab、隱形字元、表情符號。標題不能換行，內文可以。
const BAD_CHARACTER =
  /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Extended_Pictographic}]/u;
function unsavableText({ title, body }) {
  if (BAD_CHARACTER.test(title))
    return '標題不能有換行、tab、隱形字元或表情符號，請拿掉再存。';
  if (BAD_CHARACTER.test(body.replaceAll('\n', '')))
    return '內容不能有 tab、隱形字元或表情符號（換行可以），請拿掉再存。';
  return undefined;
}

// 標題在上、內文一行一段；預覽與「別人剛存的公告」共用。
const announcementLines = (title, body) =>
  [['strong', title], ...body.split('\n').map((line) => ['p', line])].map(
    ([tag, text]) =>
      Object.assign(document.createElement(tag), { textContent: text })
  );

/** 客人會看到的樣子；草稿客人看不到。 */
function paintAnnouncementPreview(ctx) {
  const { status, title, body } = announcementFields(ctx);
  ctx.elements['announcement-preview'].replaceChildren(
    ...(status === 'published'
      ? announcementLines(title, body)
      : [
          Object.assign(document.createElement('p'), {
            textContent: '草稿，客人看不到。'
          })
        ])
  );
}

// 別人先存的那一版：唯讀放在表單下方，按「改用這一版」才換掉欄位。
function theirsBlock(ctx) {
  const form = ctx.elements['announcement-form'];
  let box = form.querySelector('#announcement-theirs');
  if (box === null) {
    box = document.createElement('div');
    box.id = 'announcement-theirs';
    box.className = 'st-card';
    box.hidden = true;
    form.append(box);
  }
  return box;
}
function showTheirs(ctx, draft, title = '別人剛存的公告') {
  const box = theirsBlock(ctx);
  const label = Object.assign(document.createElement('h3'), {
    textContent: title
  });
  const use = Object.assign(document.createElement('button'), {
    type: 'button',
    className: 'button button-secondary',
    textContent: '改用這一版'
  });
  use.addEventListener('click', () => {
    fillAnnouncement(ctx, draft);
    box.hidden = true;
  });
  box.replaceChildren(
    label,
    ...announcementLines(draft.title, draft.body),
    use
  );
  box.hidden = false;
}
const NOTICE_TAKEN =
  '公告沒有存到：別人剛改過公告。你寫的還在；要用你的，再按一次儲存。';
// 衝突後：欄位留著，只把版本號換成最新並顯示別人那一版；讀不到就維持原樣並說明。
async function keepMineShowTheirs(ctx, latest) {
  try {
    const theirs = latest ?? (await whenFree(readAnnouncementDraft()));
    announcementRevision = theirs.revision;
    showTheirs(ctx, theirs);
  } catch {
    ctx.message(
      '公告沒有存到：別人剛改過公告，現在讀不到最新內容，請稍後再存。',
      'error',
      'announcement-form-status'
    );
  }
}

function fillAnnouncement(ctx, draft) {
  const { elements } = ctx;
  theirsBlock(ctx).hidden = true;
  elements['announcement-status'].value = draft.status;
  elements['announcement-title'].value = draft.title;
  elements['announcement-body'].value = draft.body;
  paintAnnouncementPreview(ctx);
}

const ANNOUNCEMENT_READING = '正在讀取公告…';
let announcementFailure;

// 只寫表單旁那一行，不經過 ctx.message：頂端可能還留著別頁的錯誤。
function announcementReading(line, reading) {
  line.textContent = reading ? ANNOUNCEMENT_READING : '';
  line.dataset.state = 'info';
  line.hidden = !reading;
}

// 線上：進這一頁時讀一次草稿版本；讀不到就不能存（沒有版本就沒辦法擋住覆蓋）。
function loadAnnouncement(ctx) {
  const { elements } = ctx;
  elements['announcement-form'].querySelector('[type="submit"]').disabled =
    announcementRevision === undefined;
  const line = elements['announcement-form-status'];
  // 還在讀就離開再回來，那一句可能已經被換頁收掉。
  if (
    announcementLoad === undefined ||
    (announcementRevision === undefined && line.textContent === '')
  )
    announcementReading(line, true);
  if (announcementLoad !== undefined) return;
  announcementBefore ??= JSON.stringify(announcementFields(ctx));
  const untouched = () =>
    JSON.stringify(announcementFields(ctx)) === announcementBefore;
  // 沒讀到就收起表單：空的欄位看起來像真的沒有公告。已經打的字、手指已經點進去的不收。
  const unread = (yes) =>
    elements['announcement-form'].toggleAttribute('data-unread', yes);
  announcementLoad = whenFree(readAnnouncementDraft())
    .then((draft) => {
      announcementRevision = draft.revision;
      unread(false);
      // 只收自己寫的；讀的期間換成別的訊息就不動。
      if (line.textContent === ANNOUNCEMENT_READING)
        announcementReading(line, false);
      if (elements.status.textContent === announcementFailure) {
        ctx.message('');
        elements.status.replaceChildren(); // 讓 :empty 成立
      }
      // 還在讀的時候就開始打字：打的留著，存著的那一份放在下面給他看。
      if (untouched()) fillAnnouncement(ctx, draft);
      else if (draft.title !== '' || draft.body !== '')
        showTheirs(ctx, draft, '原本存著的公告');
      elements['announcement-form'].querySelector('[type="submit"]').disabled =
        false;
    })
    .catch((error) => {
      announcementLoad = undefined;
      const collapsed =
        untouched() &&
        !elements['announcement-form'].contains(document.activeElement);
      // 收起來的在那一句上面：人捲到下面看別的，畫面不跳。
      keepPlace(
        () => line.getBoundingClientRect().top,
        () => unread(collapsed)
      );
      // 人已經在別頁：不蓋掉那一頁的訊息，回來時會再讀一次。
      if (window.location.hash !== '#communications-section')
        return announcementReading(line, false);
      announcementFailure = `公告暫時讀不到：${error.message}`;
      line.textContent = announcementFailure;
      line.hidden = false;
      // 正在打字，或表單旁那一句在畫面外：頂端照常寫，也不捲動。
      ctx.message(
        announcementFailure,
        'error',
        'announcement-form-status',
        undefined,
        collapsed && inView(line)
      );
      // 回到這一頁會再讀一次：換到別頁就收掉，不像別的錯誤要留著。
      elements.status.dataset.pageOnly = '';
    });
}

/** 主管登入時把設定頁的資料畫上去；其他帳號不動。 */
export function renderSettingsPages(ctx) {
  const { elements, state } = ctx;
  if (!ctx.isAdminSession()) return;
  if (state.online === true) {
    if (window.location.hash === '#communications-section')
      loadAnnouncement(ctx);
  } else {
    fillAnnouncement(ctx, state.workspace.announcement);
  }
  const m = state.workspace.maintenance;
  elements['maintenance-now'].textContent = state.maintenanceActive
    ? '現在：客人的預約頁暫停中。'
    : '現在：客人可以預約。';
  elements['maintenance-enabled'].checked = m.enabled;
  elements['maintenance-title'].value = m.title;
  elements['maintenance-body'].value = m.body;
  elements['maintenance-starts-at'].value = m.startsAt ?? '';
  elements['maintenance-resume-at'].value = m.resumeAt ?? '';
  elements['release-list'].innerHTML = assertRenderable(
    renderReleases(state.workspace)
  );
  ctx.countSummary(
    'release-list-summary',
    'release-list',
    '.release-row',
    '筆更新紀錄'
  );
  const draft = state.scheduleDraft;
  paint(elements['schedule-weekly'], renderWeekly(draft), placeBars);
  paint(elements['schedule-exceptions'], renderExceptions(draft));
  paint(elements['schedule-closures'], renderClosures(draft));
  paint(elements['blocked-initial-list'], renderBlocked(draft, 'initial'));
  paint(elements['blocked-follow-up-list'], renderBlocked(draft, 'follow_up'));
  renderScheduleDock(ctx);
  elements['account-list'].innerHTML = assertRenderable(
    renderAccounts(state.workspace)
  );
  ctx.countSummary(
    'account-summary',
    'account-list',
    '[data-account-row]',
    '個帳號'
  );
  elements['delegation-list'].innerHTML = assertRenderable(
    renderDelegations(state.workspace)
  );
  ctx.countSummary(
    'delegation-summary',
    'delegation-list',
    '[data-authorization-row]',
    '組授權碼'
  );
  // 一組都沒有時，清單那裡已經寫了「還沒有授權碼」。
  if (
    elements['delegation-list'].querySelector('[data-authorization-row]') ===
    null
  )
    elements['delegation-summary'].textContent = '';
  elements['audit-events'].innerHTML = assertRenderable(
    renderAudit(state, auditFilter)
  );
  for (const chip of elements['audit-filter'].querySelectorAll('button'))
    chip.setAttribute(
      'aria-pressed',
      String(chip.dataset.auditFilter === auditFilter)
    );
  elements['outbox-jobs'].innerHTML = assertRenderable(renderOutbox(state));
}

export function bindSettingsPages(ctx) {
  const { elements, post, runUiAction, message } = ctx;
  const confirmDialog = ctx.confirm;
  // 底部那一塊太高、要在裡面捲時：下面還有字就淡掉，看得出沒有講完（和頂端的訊息一樣）。
  const dock = elements['schedule-dock'];
  const fitDock = () =>
    dock.toggleAttribute(
      'data-more',
      dock.scrollHeight - dock.clientHeight - dock.scrollTop > 1
    );
  const sizes = new ResizeObserver(fitDock);
  for (const node of [dock, ...dock.children]) sizes.observe(node);
  dock.addEventListener('scroll', fitDock, { passive: true });
  /** 還沒有結果以前，「發布」「放棄」都不能按（按「重試」的那一次也一樣）。 */
  const whileBusy = (send) => async () => {
    busy += 1;
    renderScheduleDock(ctx);
    try {
      return await send();
    } finally {
      busy -= 1;
      renderScheduleDock(ctx);
    }
  };
  /**
   * 發布或捨棄：送出去就不收別的修改，不然會根據舊的版本、或和它互相蓋掉。說完結果才算有結果
   * （onSuccess、failureMessage 清掉），中間正好按下的也不收。
   */
  let since; // 開始發布或捨棄時，頂端是哪一句
  const alone = (text, send) => {
    const run = whileBusy(send);
    return () => {
      doing = text;
      refused.clear();
      since = elements.status.firstChild;
      return run();
    };
  };
  // 按了、沒做到，那一句就要一直看得到：後來才有結果的別筆不能把它蓋掉，兩件一起說。
  /** `was`（那時頂端的那一句）以後多出來的「沒做到」；沒有就是空字串。 */
  const undoneSince = (was) => {
    const { firstChild, dataset } = elements.status;
    const text = firstChild?.textContent ?? '';
    // 「仍在處理中」說的是還沒有結果的那一筆自己。
    return firstChild === was ||
      dataset.state !== 'error' ||
      text.endsWith(STILL_RUNNING)
      ? ''
      : text;
  };
  const withUndone = (undone, text) =>
    undone === '' ? text : `${undone} ${text}`;
  const sayDone = (undone, text, anchorId) =>
    undone === ''
      ? message(text, 'success', anchorId)
      : message(
          withUndone(undone, text),
          'error',
          document.querySelector(
            '.form-status[data-state="error"]:not([hidden])'
          )?.id
        );
  const notTaken = () => `${[...refused].join('、')}：${doing}`;
  /** 發布或捨棄有結果了，又可以按了：回傳這段時間沒做到的。 */
  const settled = () => {
    const others = undoneSince(since).replace(notTaken(), '').trim();
    const again =
      refused.size > 0 ? `${[...refused].join('、')}：請再按一次。` : '';
    doing = '';
    return again !== '' && others !== ''
      ? `${again} ${others}`
      : again + others;
  };
  /** 按「重試」又一樣沒做到：說是第幾次，才看得出剛才那一下有做。 */
  const countTries = () => {
    let tries = 0;
    return ({ retryable }) => {
      tries += 1;
      return retryable && tries > 1 ? `（試了 ${tries} 次）` : '';
    };
  };
  async function updateDraft(
    mutator,
    text,
    anchorId,
    control,
    failurePrefix = '還沒加入'
  ) {
    // 填的都留著，有結果以後再按一次。
    if (doing !== '') {
      refused.add(failurePrefix);
      message(notTaken(), 'error', anchorId);
      return false;
    }
    // 一併送畫面草稿所根據的已發布版本：背景重讀看到的新版本可能還沒套用到
    // 畫面（N-d）。有未發布變更時沿用草稿原本的根據，否則就是畫面上的已發布版本。
    // 按下去就記下：排隊或按「重試」時背景可能已經換成別人的新版，那時要擋下來。
    const { draftDirty, draftBaseVersion, publishedVersion } =
      ctx.state.scheduleMeta;
    const baseVersion = draftDirty ? draftBaseVersion : publishedVersion;
    let was; // 按下去（或按「重試」）那時頂端是哪一句
    const tried = countTries();
    let draft;
    // 等前一筆有結果，才從那時的草稿改起：兩筆不會互相蓋掉。
    const change = async () => {
      const now = ctx.state.scheduleDraft;
      // 上次其實存好了、只是沒讀到：不要再加一次。
      if (draft === undefined || !schedulesEqual(now, draft)) {
        draft = structuredClone(now);
        mutator(draft);
      }
      // 改好了，之前擋下發布的原因才不算數；沒存成就照樣留著。
      return post('/schedule/draft', { draft, baseVersion }, forgetBlock);
    };
    const save = whileBusy(() => {
      const turn = queue.then(change);
      queue = turn.catch(() => {});
      return turn;
    });
    return runUiAction({
      control,
      pendingLabel: '儲存中…',
      anchorId,
      action: () => {
        was = elements.status.firstChild;
        return save();
      },
      // 排在前面的沒存成、等的時候又按了別的沒做到：那一句和它的「重試」留著，不用這一筆的蓋掉。
      onSuccess: () => {
        if (undoneSince(was) === '') message(text, 'success', anchorId);
      },
      failureMessage: (error) => {
        const said = `${failurePrefix}：${error.message}`;
        if (error.code === 'REQUEST_ALREADY_PENDING') return said;
        const other = undoneSince(was);
        // 同一個原因就不寫兩遍。
        return other.includes(error.message)
          ? `${said}${tried(error)} 前一筆也沒存成，請再做一次。`
          : withUndone(other, `${said}${tried(error)}`);
      }
    });
  }

  // 時間不對：說是哪一種，把要改的那一格標出來、連到下面那一句；改對了就拿掉。
  const UNFILLED = '請填開始和結束時間。';
  const TIME_NOTES = {
    weekly: 'weekly-form-status',
    exception: 'date-exception-form-status',
    closure: 'closure-form-status'
  };
  const timeFields = (name) => [
    elements[`${name}-start`],
    elements[`${name}-end`]
  ];
  const timeProblem = (name) => {
    const [start, end] = timeFields(name).map(({ value }) => value);
    if (start === '' || end === '') return UNFILLED;
    return start >= end ? '結束時間要晚於開始時間。' : '';
  };
  const marked = {};
  const markTimes = (name, problem = '') => {
    marked[name] = problem;
    for (const field of timeFields(name))
      if (problem !== '' && (problem !== UNFILLED || field.value === '')) {
        field.setAttribute('aria-invalid', 'true');
        field.setAttribute('aria-describedby', TIME_NOTES[name]);
      } else {
        field.removeAttribute('aria-invalid');
        field.removeAttribute('aria-describedby');
      }
    return problem;
  };
  for (const name of Object.keys(TIME_NOTES))
    for (const field of timeFields(name))
      field.addEventListener('input', () => {
        if (marked[name])
          markTimes(
            name,
            timeProblem(name) === marked[name] ? marked[name] : ''
          );
      });
  /** 時間不對就說明，回傳 true。 */
  const badTimes = (name, prefix = '還沒加入') => {
    const problem = markTimes(name, timeProblem(name));
    if (problem !== '')
      message(`${prefix}：${problem}`, 'error', TIME_NOTES[name]);
    return problem !== '';
  };

  // 改已經有的一段：同一張表單，星期固定，時間先填好。
  let editing;
  const weeklyForm = elements['weekly-form'];
  const editWhat = weeklyForm.querySelector('#weekly-edit-what');
  const editCancel = weeklyForm.querySelector('#weekly-edit-cancel');
  // 收掉表單下面那一句；頁面最上面是同一句的話一起清掉，別的訊息留著。
  const dropProblem = (name = 'weekly') => {
    const status = elements[TIME_NOTES[name]];
    if (
      !status.hidden &&
      status.dataset.state === 'error' &&
      elements.status.textContent === status.textContent
    ) {
      message('');
      elements.status.replaceChildren();
    }
    status.hidden = true;
  };
  const setEditing = (next) => {
    editing = next;
    markTimes('weekly');
    weeklyForm.querySelector('.weekday-picker').hidden = next !== undefined;
    editWhat.hidden = editCancel.hidden = next === undefined;
    const save = weeklyForm.querySelector('[type="submit"]');
    save.textContent = next === undefined ? '加入' : '改成這個時間';
    save.className = `button button-${next === undefined ? 'secondary' : 'primary'}`;
    if (next === undefined) return;
    editWhat.textContent = `改${WEEKDAY_LABELS[next.weekday]} ${next.slot.startLocalTime}–${next.slot.endLocalTime}`;
    elements['weekly-start'].value = next.slot.startLocalTime;
    elements['weekly-end'].value = next.slot.endLocalTime;
    dropProblem();
    elements['weekly-start'].focus();
  };
  // 按完回到那一天的橫條；那一天沒有了就回到「每週固定時段」的標題。
  const leaveEditing = (weekday) => {
    // 「還沒改…」說的是剛才那一段，跟著收掉；「改成…了」留著。
    if (elements['weekly-form-status'].dataset.state === 'error') dropProblem();
    setEditing(undefined);
    const title = document.querySelector('#st-weekly-title');
    title.setAttribute('tabindex', '-1');
    (
      elements['schedule-weekly'].querySelector(
        `[data-weekly-row^="${weekday}:"]`
      ) ?? title
    ).focus();
  };
  elements['schedule-weekly'].addEventListener('click', ({ target }) => {
    const [weekday, index] = (
      target.closest('[data-weekly-row]')?.dataset.weeklyRow ?? ''
    )
      .split(':')
      .map(Number);
    const slot = ctx.state.scheduleDraft.weeklyAvailability.find(
      (item) => item.weekday === weekday
    )?.intervals[index];
    if (slot !== undefined) setEditing({ weekday, slot: { ...slot } });
  });
  editCancel.addEventListener('click', () => leaveEditing(editing.weekday));

  async function submitEdit(control, span) {
    const { weekday, slot } = editing;
    const same = (item) =>
      item.startLocalTime === slot.startLocalTime &&
      item.endLocalTime === slot.endLocalTime;
    const inDay = (item) => item.weekday === weekday;
    const now =
      ctx.state.scheduleDraft.weeklyAvailability.find(inDay)?.intervals ?? [];
    const day = WEEKDAY_LABELS[weekday];
    const hours = `${span.startLocalTime}–${span.endLocalTime}`;
    // 時間沒有動：和按「先不改」一樣，沒有東西要發布。
    if (now.some(same) && same(span)) return leaveEditing(weekday);
    const stay = now.some(same);
    if (stay && badTimes('weekly', '還沒改')) return;
    const problem = !stay
      ? '還沒改：這段已經不在了，請先按「先不改」再看一次。'
      : now.some(
            (item) =>
              !same(item) &&
              item.startLocalTime < span.endLocalTime &&
              span.startLocalTime < item.endLocalTime
          )
        ? `還沒改：${day}已經有和 ${hours} 重疊的時段。`
        : undefined;
    if (problem !== undefined)
      return message(problem, 'error', 'weekly-form-status');
    const saved = await updateDraft(
      (draft) => {
        const entry = draft.weeklyAvailability.find(inDay);
        // 排在前面的那一筆剛把它刪掉。
        if (!entry?.intervals.some(same)) throw new Error(GONE);
        entry.intervals = entry.intervals
          .map((item) => (same(item) ? span : item))
          .sort((a, b) => a.startLocalTime.localeCompare(b.startLocalTime));
      },
      `${day}改成 ${hours} 了，還沒發布。`,
      'weekly-form-status',
      control,
      '還沒改'
    );
    if (saved) leaveEditing(weekday);
  }

  weeklyForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (editing !== undefined)
      return submitEdit(event.submitter, {
        startLocalTime: elements['weekly-start'].value,
        endLocalTime: elements['weekly-end'].value
      });
    /** @type {NodeListOf<HTMLInputElement>} */
    const checked = document.querySelectorAll('.weekday-picker input:checked');
    const weekdays = [...checked].map((item) => Number(item.value));
    if (weekdays.length === 0)
      return message(
        '還沒加入：先選要加到週幾。',
        'error',
        'weekly-form-status'
      );
    const span = {
      startLocalTime: elements['weekly-start'].value,
      endLocalTime: elements['weekly-end'].value
    };
    if (badTimes('weekly')) return;
    const named = (days) => days.map((day) => WEEKDAY_LABELS[day]).join('、');
    const hours = `${span.startLocalTime}–${span.endLocalTime}`;
    // 重疊時先說是星期幾，不等存檔才收到一句「不可重疊」。
    const clash = weekdays.filter((weekday) =>
      ctx.state.scheduleDraft.weeklyAvailability
        .find((item) => item.weekday === weekday)
        ?.intervals.some(
          (interval) =>
            interval.startLocalTime < span.endLocalTime &&
            span.startLocalTime < interval.endLocalTime
        )
    );
    if (clash.length > 0)
      return message(
        `還沒加入：${named(clash)}已經有和 ${hours} 重疊的時段。`,
        'error',
        'weekly-form-status'
      );
    const added = await updateDraft(
      (draft) => {
        for (const weekday of weekdays) {
          let entry = draft.weeklyAvailability.find(
            (item) => item.weekday === weekday
          );
          if (entry === undefined) {
            entry = { weekday, intervals: [] };
            draft.weeklyAvailability.push(entry);
          }
          entry.intervals.push({ ...span });
          entry.intervals.sort((a, b) =>
            a.startLocalTime.localeCompare(b.startLocalTime)
          );
        }
        draft.weeklyAvailability.sort((a, b) => a.weekday - b.weekday);
      },
      `${named(weekdays)} ${hours} 加好了，還沒發布。`,
      'weekly-form-status',
      event.submitter,
      '還沒加入'
    );
    if (added) for (const item of checked) item.checked = false;
  });

  // 休診是整天，沒有開始與結束可填。
  const syncExceptionHours = () => {
    elements['exception-hours'].hidden =
      elements['exception-kind'].value !== 'extra_open';
  };
  elements['exception-kind'].addEventListener('change', () => {
    // 剛才說的是另一種安排的時間：紅框和那一句都收掉。
    if (marked.exception) {
      markTimes('exception');
      dropProblem('exception');
    }
    syncExceptionHours();
  });
  syncExceptionHours();

  /** 確認框問的是 `asked`，背景已經換成別的：不動它，請人再看一次。 */
  const dayChanged = (asked, anchorId, prefix) => {
    const now = ctx.state.scheduleDraft.dateExceptions.find(
      (item) => item.date === asked.date
    );
    if (now !== undefined && exceptionText(now) === exceptionText(asked))
      return false;
    message(`${prefix}：這一天剛剛被改過，請再看一次。`, 'error', anchorId);
    return true;
  };
  elements['date-exception-form'].addEventListener('submit', async (event) => {
    event.preventDefault();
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
    // 一天只有一種安排：換掉原本的要說出來，不能只說加好了。
    const old = ctx.state.scheduleDraft.dateExceptions.find(
      (item) => item.date === entry.date
    );
    const replaced =
      old !== undefined && exceptionText(old) !== exceptionText(entry);
    if (kind === 'extra_open' && badTimes('exception')) return;
    // 換掉之前先問。
    if (
      replaced &&
      !(await confirmDialog(
        `${chineseDate(entry.date)}原本是${exceptionText(old)}，要換成${exceptionText(entry)}${kind === 'extra_open' ? ' ' : ''}嗎？\n發布後才生效。`,
        { title: '換掉這一天原本的設定？', confirmLabel: '換成新的' }
      ))
    )
      return;
    if (replaced && dayChanged(old, 'date-exception-form-status', '還沒加入'))
      return;
    await updateDraft(
      (draft) => {
        draft.dateExceptions = [
          ...draft.dateExceptions.filter((item) => item.date !== entry.date),
          entry
        ].sort((a, b) => a.date.localeCompare(b.date));
      },
      replaced
        ? `${chineseDate(entry.date)}原本的「${exceptionText(old)}」已換成「${exceptionText(entry)}」，還沒發布。`
        : '這一天加好了，還沒發布。',
      'date-exception-form-status',
      event.submitter,
      '還沒加入'
    );
  });

  elements['closure-form'].addEventListener('submit', async (event) => {
    event.preventDefault();
    const entry = {
      date: elements['closure-date'].value,
      startLocalTime: elements['closure-start'].value,
      endLocalTime: elements['closure-end'].value,
      reason: elements['closure-reason'].value
    };
    if (badTimes('closure')) return;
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
      '這段時間加好了，還沒發布。',
      'closure-form-status',
      event.submitter,
      '還沒加入'
    );
  });

  // 初診、回診各一列：一次加一個時間。送出的仍是整份 { initial, follow_up }。
  elements['blocked-times-form'].addEventListener('submit', async (event) => {
    event.preventDefault();
    const kind = event.target.dataset.blockedKind;
    const field = event.target.querySelector('input');
    const time = field.value;
    if (time === '') return;
    const saved = await updateDraft(
      (draft) => {
        const current = draft.blockedTimes ?? {};
        draft.blockedTimes = {
          initial: [...(current.initial ?? [])],
          follow_up: [...(current.follow_up ?? [])]
        };
        if (!draft.blockedTimes[kind].includes(time))
          draft.blockedTimes[kind].push(time);
        draft.blockedTimes[kind].sort();
      },
      '固定不開放的時間加好了，還沒發布。',
      'blocked-times-form-status',
      event.submitter,
      '還沒加入'
    );
    if (saved) field.value = '';
  });

  elements['draft-schedule'].addEventListener('click', async (event) => {
    const weekly = event.target.closest('[data-remove-weekly]');
    const exception = event.target.closest('[data-remove-exception]');
    const closure = event.target.closest('[data-remove-closure]');
    const blockedChip = event.target.closest('[data-remove-blocked]');
    if (
      weekly === null &&
      exception === null &&
      closure === null &&
      blockedChip === null
    )
      return;
    const draftNow = ctx.state.scheduleDraft;
    const closed =
      closure === null
        ? undefined
        : draftNow.closures[Number(closure.dataset.removeClosure)];
    const [blockedKind, blockedTime] =
      blockedChip === null
        ? []
        : blockedChip.dataset.removeBlocked.split(/:(.*)/s);
    const [weekday, index] =
      weekly === null ? [] : weekly.dataset.removeWeekly.split(':').map(Number);
    const slot =
      weekly === null
        ? undefined
        : draftNow.weeklyAvailability.find((item) => item.weekday === weekday)
            ?.intervals[index];
    // 確認句寫出要刪的是哪一天（P3），不是籠統的「此設定」。
    const [what, when] =
      closure !== null
        ? [
            '這段不開放時間',
            `${chineseDate(closed.date)} ${closed.startLocalTime}–${closed.endLocalTime}`
          ]
        : blockedChip !== null
          ? [
              `這個${blockedKind === 'initial' ? '初診' : '回診'}不開放時間`,
              blockedTime
            ]
          : weekly === null
            ? ['這天的日期例外', chineseDate(exception.dataset.removeException)]
            : [
                '這個每週時段',
                `${WEEKDAY_LABELS[weekday]} ${slot.startLocalTime}–${slot.endLocalTime}`
              ];
    if (
      !(await confirmDialog(`確定刪除${what}？\n${when}\n發布後才生效。`, {
        danger: true,
        confirmLabel: '刪除'
      }))
    )
      return;
    // 用起訖時間比對：確認框開著時背景可能換了草稿，舊的位置會刪到別段。
    if (
      exception !== null &&
      dayChanged(
        draftNow.dateExceptions.find(
          (item) => item.date === exception.dataset.removeException
        ),
        'schedule-toolbar-status',
        '未刪除'
      )
    )
      return;
    const sameSlot = (item) =>
      item.startLocalTime === slot.startLocalTime &&
      item.endLocalTime === slot.endLocalTime;
    const inDay = (item) => item.weekday === weekday;
    if (
      weekly !== null &&
      !ctx.state.scheduleDraft.weeklyAvailability
        .find(inDay)
        ?.intervals.some(sameSlot)
    )
      return message(`未刪除：${GONE}`, 'error', 'schedule-toolbar-status');
    await updateDraft(
      (draft) => {
        if (weekly !== null) {
          const entry = draft.weeklyAvailability.find(inDay);
          if (!entry?.intervals.some(sameSlot)) throw new Error(GONE);
          entry.intervals = entry.intervals.filter((item) => !sameSlot(item));
          draft.weeklyAvailability = draft.weeklyAvailability.filter(
            (item) => item.intervals.length > 0
          );
        } else if (closure !== null)
          // 用內容比對：確認框開著時背景可能換了草稿，舊的索引會刪到別筆。
          draft.closures = (draft.closures ?? []).filter(
            (item) => !sameClosure(item, closed)
          );
        else if (blockedChip !== null)
          draft.blockedTimes = {
            initial: [...(draft.blockedTimes?.initial ?? [])],
            follow_up: [...(draft.blockedTimes?.follow_up ?? [])]
          };
        else
          draft.dateExceptions = draft.dateExceptions.filter(
            (item) => item.date !== exception.dataset.removeException
          );
        if (blockedChip !== null)
          draft.blockedTimes[blockedKind] = draft.blockedTimes[
            blockedKind
          ].filter((time) => time !== blockedTime);
      },
      '拿掉了，還沒發布。',
      'schedule-toolbar-status',
      weekly ?? exception ?? closure ?? blockedChip,
      '未刪除'
    );
  });

  /** 底部沒有事要處理了：不等下一次重讀，現在就收掉，焦點回到標題。 */
  const leaveDock = (refocus = true) => {
    told = ctx.state.scheduleMeta.publishedVersion;
    renderScheduleDock(ctx);
    // 等回應時已經到別的欄位了：不搶。
    if (refocus) toHeading(ctx);
  };
  // 只有「別人先發布了新版」那一句要人自己收：這時已經沒有草稿可以改、可以發布。
  elements['schedule-replaced-seen'].addEventListener('click', () => {
    const saying = topSaysBlock(ctx);
    forgetBlock();
    if (saying) {
      message('');
      elements.status.replaceChildren();
    }
    leaveDock();
  });

  /**
   * 問的時候畫面換成別人的新版：不送出，說剛才改的沒有留下。版本沒變（草稿在別的分頁被捨棄）
   * 就照送：人剛確認要發布這一份。
   */
  const overtaken = (draft) => {
    const { scheduleMeta } = ctx.state;
    if (
      scheduleMeta.draftDirty === true ||
      scheduleMeta.publishedVersion === draft.expectedVersion
    )
      return false;
    forgetBlock();
    if (sameOut(ctx.state, draft)) {
      message(SAME, 'success');
      leaveDock();
      return true;
    }
    publishBlock = REPLACED;
    replaced = true;
    renderScheduleDock(ctx);
    message(topLine(ctx), 'error', undefined, undefined, here(ctx));
    // 確認框開著時按了上一頁：底部那一塊不在這一頁。
    const seen = elements['schedule-replaced-seen'];
    (seen.offsetHeight ? seen : elements.status).focus({ preventScroll: true });
    return true;
  };
  elements['publish-schedule'].addEventListener('click', async () => {
    // 送出的就是按下去這一刻畫面上的，和它根據的版本；問的時候、等的時候，背景更新可能換成
    // 別人的新版。若另一分頁已發布，伺服器會擋下而不靜默覆蓋。
    const { scheduleDraft: schedule, scheduleMeta } = ctx.state;
    const sent = {
      expectedVersion: Math.min(
        scheduleMeta.draftBaseVersion ?? Infinity,
        scheduleMeta.publishedVersion
      ),
      schedule
    };
    if (
      !(await confirmDialog(
        '發布後，客人就會看到新的時段。如果有已經約好的客人會受影響，系統會先擋下來，列出是哪些時間。要發布嗎？',
        { confirmLabel: '發布營業時間' }
      )) ||
      overtaken(sent)
    )
      return;
    let own; // 伺服器收下的是第幾版
    const tried = countTries();
    await runUiAction({
      control: elements['publish-schedule'],
      pendingLabel: '發布中…',
      pendingMessage: PUBLISHING,
      anchorId: 'schedule-toolbar-status',
      action: alone(PUBLISHING, () =>
        post('/schedule/publish', sent, (result) => {
          own = result?.publishedVersion;
          forgetBlock();
        })
      ),
      onSuccess: () => {
        const undone = settled();
        renderScheduleDock(ctx); // 沒有草稿了：按鈕照樣不能按
        // 回應沒收到、按「重試」才收到的那一次：中間可能有別人又發布了。
        sayDone(
          undone,
          ctx.state.scheduleMeta.publishedVersion > own
            ? '你的營業時間已發布，之後其他主管又發布了新版，現在用的是新版。'
            : '營業時間已發布，客人預約頁的時段已跟著更新。',
          'schedule-toolbar-status'
        );
      },
      failureMessage: (error) => {
        const undone = settled();
        const said = `${isOrphanError(error) ? '還不能發布' : '未發布'}：${error.message}${tried(error)}`;
        // 伺服器不收：原因與怎麼處理留在發布列上。斷線、逾時照平常的寫，旁邊有「重試」。
        forgetBlock();
        if (!error.retryable) {
          publishBlock = said;
          blocked = sent;
        }
        renderScheduleDock(ctx);
        // 別人發布的剛好一樣：沒有原因要看，也沒有東西要處理。
        const gone = !error.retryable && publishBlock === '';
        // 訊息寫好、焦點還完以後（按「重試」的那一次也會走到這裡）。
        if (gone && sameOut(ctx.state, sent)) {
          queueMicrotask(() => {
            sayDone(undone, SAME);
            leaveDock(
              [document.body, elements.status].includes(document.activeElement)
            );
          });
          return SAME;
        }
        elements['schedule-dock'].scrollTop = 0; // 原因從頭看
        // 草稿在等的時候就換掉了：「發布」已經停用，焦點交給「知道了」。
        if (replaced && document.activeElement === document.body)
          elements['schedule-replaced-seen'].focus({ preventScroll: true });
        const line = withUndone(
          undone,
          error.retryable || gone ? topLine(ctx, said) : topLine(ctx)
        );
        // 底部那一塊只寫發布的原因：另一件沒做到的，頂端要看得到。
        if (undone !== '' && publishBlock !== '')
          queueMicrotask(() => message(line, 'error'));
        return line;
      },
      // 那一塊會一直留著：同一件事只看得到一次。
      shownElsewhere: () => publishBlock !== ''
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
    const tried = countTries();
    await runUiAction({
      control: elements['discard-schedule'],
      pendingLabel: '捨棄中…',
      // 發布斷線留下的「重試」一起換掉：等的時候也不能再按。
      pendingMessage: DISCARDING,
      anchorId: 'schedule-toolbar-status',
      action: alone(DISCARDING, () =>
        post('/schedule/discard', {}, forgetBlock)
      ),
      onSuccess: () => {
        const undone = settled();
        renderScheduleDock(ctx);
        sayDone(
          undone,
          '未發布營業時間變更已捨棄。',
          'schedule-toolbar-status'
        );
      },
      failureMessage: (error) =>
        withUndone(settled(), `未能捨棄：${error.message}${tried(error)}`)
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
          '要開放或關閉「櫃台刪除預約」嗎？關閉後櫃台不能刪除，授權碼會留著。',
          { confirmLabel: '確定' }
        ))
      )
        return;
      await runUiAction({
        control: delegationToggle,
        pendingLabel: '更新中…',
        action: () => post(`/workspace/delegations/${permission}/toggle`),
        onSuccess: () => message('已更新櫃台能不能刪除預約。', 'success')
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

  elements['announcement-form'].addEventListener('input', () =>
    paintAnnouncementPreview(ctx)
  );
  elements['announcement-form'].addEventListener('submit', async (event) => {
    event.preventDefault();
    const fields = announcementFields(ctx);
    if (ctx.state.online === true) {
      const bad = unsavableText(fields);
      if (bad !== undefined)
        return message(
          `公告沒有存到：${bad}`,
          'error',
          'announcement-form-status'
        );
      // 逾時後再按一次要帶同一把鍵（內容沒變），伺服器才會當成同一次。
      const fingerprint = JSON.stringify([announcementRevision, fields]);
      if (announcementKey?.fingerprint !== fingerprint)
        announcementKey = {
          fingerprint,
          value: `idem_${crypto.randomUUID().replaceAll('-', '')}`
        };
      let was;
      const tried = countTries();
      await runUiAction({
        control: event.submitter,
        pendingLabel: '儲存中…',
        anchorId: 'announcement-form-status',
        action: () => {
          was = elements.status.firstChild;
          return saveAnnouncement({
            expectedRevision: announcementRevision,
            ...fields,
            idempotencyKey: announcementKey.value
          });
        },
        onSuccess: (saved) => {
          announcementKey = undefined;
          // 用同一把鍵重送時，伺服器可能回「現在的內容」（別人改過的）：不一樣就不能說已儲存。
          if (
            saved.title !== fields.title ||
            saved.body !== fields.body ||
            saved.status !== fields.status
          ) {
            keepMineShowTheirs(ctx, saved);
            return message(
              withUndone(undoneSince(was), NOTICE_TAKEN),
              'error',
              'announcement-form-status'
            );
          }
          announcementRevision = saved.revision;
          theirsBlock(ctx).hidden = true;
          sayDone(
            undoneSince(was),
            fields.status === 'published'
              ? '公告已儲存，客人看得到了。'
              : '公告已存成草稿，客人看不到。',
            'announcement-form-status'
          );
        },
        failureMessage: (error) => {
          if (error.code === 'CONFLICT') keepMineShowTheirs(ctx);
          const said =
            error.code === 'CONFLICT'
              ? NOTICE_TAKEN
              : error.code === 'VALIDATION_FAILED'
                ? '公告沒有存到：標題或內容有不能用的字，請拿掉特殊符號或表情符號再存。'
                : `公告沒有存到：${error.message}${tried(error)}`;
          return error.code === 'REQUEST_ALREADY_PENDING'
            ? said
            : withUndone(undoneSince(was), said);
        }
      });
      return;
    }
    await runUiAction({
      control: event.submitter,
      pendingLabel: '儲存中…',
      anchorId: 'announcement-form-status',
      action: () => post('/workspace/announcement', fields),
      onSuccess: () =>
        message('患者公告已儲存。', 'success', 'announcement-form-status'),
      failureMessage: (error) => `未儲存：${error.message}`
    });
  });

  elements['maintenance-form'].addEventListener('submit', async (event) => {
    event.preventDefault();
    // 按下去那一刻填的；問的時候背景重畫會把欄位換回原本存的。
    const asked = {
      enabled: elements['maintenance-enabled'].checked,
      title: elements['maintenance-title'].value,
      body: elements['maintenance-body'].value,
      startsAt: elements['maintenance-starts-at'].value,
      resumeAt: elements['maintenance-resume-at'].value
    };
    if (
      asked.enabled &&
      !(await confirmDialog(
        '啟用後，生效時間內客人無法在預約頁約診。確定套用？',
        { danger: true, confirmLabel: '套用維護模式' }
      ))
    )
      return;
    await runUiAction({
      control: event.submitter,
      pendingLabel: '套用中…',
      anchorId: 'maintenance-form-status',
      action: () => post('/workspace/maintenance', asked),
      onSuccess: () =>
        message(
          ctx.state.maintenanceActive
            ? '預約頁的維護模式目前生效中。'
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
        message('已新增更新紀錄。', 'success', 'release-form-status'),
      failureMessage: (error) => `未新增：${error.message}`
    });
  });

  elements['audit-filter'].addEventListener('click', (event) => {
    const chip = event.target.closest('[data-audit-filter]');
    if (chip === null) return;
    auditFilter = chip.dataset.auditFilter;
    renderSettingsPages(ctx);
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
}
