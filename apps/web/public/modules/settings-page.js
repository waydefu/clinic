import { PERMISSIONS, WEEKDAY_LABELS } from './constants.js';
import {
  readAnnouncementDraft,
  saveAnnouncement
} from './announcement-transport.js';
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
import { keepPlace, moveBy, showNow } from './scroll-motion.js';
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
const forgetBlock = () => {
  publishBlock = '';
  replaced = false;
};
const REPLACED = '別人先發布了新版，你剛才改的沒有留下，請重新修改。';
// 也可能就是自己那一次：回應沒收到，又按了一次。
const SAME = '已經有一樣的營業時間發布了，不用再發布。';
/** 頂端那一句。在別頁看到的，要寫出說的是營業時間。 */
const topLine = ({ elements }, text = publishBlock) =>
  elements['schedule-section'].hidden
    ? `營業時間${replaced ? '：' : ''}${text}`
    : text;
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
/** 底部那一塊黏在畫面上，一直看得到。畫面很矮時（手機橫放）它跟著內容走，會捲出去。 */
const dockStays = ({ elements }) =>
  !elements['schedule-section'].hidden &&
  getComputedStyle(elements['schedule-dock']).position === 'sticky';
/** 它捲出去了：把原因捲回來。 */
function showBlock(ctx) {
  if (!dockStays(ctx)) showNow(ctx.elements['schedule-publish-blocked']);
}
/** 被擋的那一份不在了：原本的說明不算數，改說剛才改的沒有留下。 */
function noteReplaced(ctx) {
  const { message, state } = ctx;
  if (publishBlock === '' || replaced || state.scheduleMeta.draftDirty === true)
    return;
  // 沒有人發布過新的（是自己放棄的），或新的剛好一樣：不用說。
  if (
    state.scheduleMeta.publishedVersion === blocked.expectedVersion ||
    schedulesEqual(state.scheduleDraft, blocked.schedule)
  )
    return forgetBlock();
  const saying = topSaysBlock(ctx);
  publishBlock = REPLACED;
  replaced = true;
  // 頂端還是原本那一句的話一起換掉，也才唸得到。
  if (saying)
    message(topLine(ctx), 'error', undefined, undefined, dockStays(ctx));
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
  noteReplaced(ctx);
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
  elements['publish-schedule'].disabled = !dirty;
  elements['discard-schedule'].disabled = !dirty;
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
  // 在別頁收到的那一句還在頂端：回到這一頁，底部已經寫著，頂端只留給報讀。
  if (publishBlock !== '' && dockStays(ctx) && topSaysBlock(ctx))
    elements.status.toggleAttribute('data-aside', true);
}

// ---- 公告：線上走 announcement-transport，本機走 store ----

let auditFilter = 'all';
let announcementRevision;
let announcementLoad;
let announcementBefore; // 第一次讀之前欄位的樣子；讀失敗再讀時照舊拿它比。
let announcementKey;

/**
 * 只寫在欄位旁邊的錯誤：頂端那一份只留給報讀，同一件事只看得到一次。人已經在別頁，欄位旁邊
 * 看不到：頂端照常寫。
 */
function sayBeside({ elements, message }, text, anchorId) {
  const line = elements[anchorId];
  const here = !line.closest('[data-workspace-panel]').hidden;
  message(text, 'error', anchorId, undefined, here);
  if (here) showLine(line);
}
/** 把欄位旁那一句帶進畫面，也不被黏在底部的那一塊蓋住。 */
function showLine(line) {
  showNow(line);
  const dock = document.querySelector('#schedule-dock');
  const { top, bottom } = line.getBoundingClientRect();
  const over = bottom + 8 - dock.getBoundingClientRect().top;
  // 在別頁：那一塊沒有畫出來，不捲。
  if (dock.checkVisibility() && top < window.innerHeight && over > 0)
    moveBy(over);
}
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
// 衝突後：欄位留著，只把版本號換成最新並顯示別人那一版；讀不到就維持原樣並說明。
async function keepMineShowTheirs(ctx, latest) {
  try {
    const theirs = latest ?? (await whenFree(readAnnouncementDraft()));
    announcementRevision = theirs.revision;
    showTheirs(ctx, theirs);
  } catch {
    sayBeside(
      ctx,
      '別人剛改過公告，現在讀不到最新內容，請稍後再存。',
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
  async function updateDraft(
    mutator,
    text,
    anchorId,
    control,
    failurePrefix = '還沒加入'
  ) {
    const draft = structuredClone(ctx.state.scheduleDraft);
    mutator(draft);
    // 一併送畫面草稿所根據的已發布版本：背景重讀看到的新版本可能還沒套用到
    // 畫面（N-d）。有未發布變更時沿用草稿原本的根據，否則就是畫面上的已發布版本。
    // 和草稿同一刻記下：按「重試」時背景可能已經換成別人的新版。
    const { draftDirty, draftBaseVersion, publishedVersion } =
      ctx.state.scheduleMeta;
    const baseVersion = draftDirty ? draftBaseVersion : publishedVersion;
    return runUiAction({
      control,
      pendingLabel: '儲存中…',
      anchorId,
      action: () =>
        post(
          '/schedule/draft',
          { draft, baseVersion },
          // 改好了，之前擋下發布的原因才不算數；沒存成就照樣留著。
          forgetBlock
        ),
      onSuccess: () => message(text, 'success', anchorId),
      failureMessage: (error) => `${failurePrefix}：${error.message}`,
      besideOnly: anchorId === 'schedule-toolbar-status' ? undefined : showLine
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
      sayBeside(ctx, `${prefix}：${problem}`, TIME_NOTES[name]);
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
      ? '這段已經不在了，請先按「先不改」再看一次。'
      : now.some(
            (item) =>
              !same(item) &&
              item.startLocalTime < span.endLocalTime &&
              span.startLocalTime < item.endLocalTime
          )
        ? `還沒改：${day}已經有和 ${hours} 重疊的時段。`
        : undefined;
    if (problem !== undefined)
      return sayBeside(ctx, problem, 'weekly-form-status');
    const saved = await updateDraft(
      (draft) => {
        const entry = draft.weeklyAvailability.find(inDay);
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
      return sayBeside(ctx, '還沒加入：先選要加到週幾。', 'weekly-form-status');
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
      return sayBeside(
        ctx,
        `還沒加入：${named(clash)}已經有和 ${hours} 重疊的時段。`,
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
  const dayChanged = (asked, anchorId) => {
    const now = ctx.state.scheduleDraft.dateExceptions.find(
      (item) => item.date === asked.date
    );
    if (now !== undefined && exceptionText(now) === exceptionText(asked))
      return false;
    // 底部那一塊可能收著：刪除的照舊兩邊都寫。
    const text = '這一天剛剛被改過，請再看一次。';
    if (anchorId === 'schedule-toolbar-status')
      message(text, 'error', anchorId);
    else sayBeside(ctx, text, anchorId);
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
    if (replaced && dayChanged(old, 'date-exception-form-status')) return;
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
        'schedule-toolbar-status'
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
      return message(
        '這段已經不在了，請再看一次。',
        'error',
        'schedule-toolbar-status'
      );
    await updateDraft(
      (draft) => {
        if (weekly !== null) {
          const entry = draft.weeklyAvailability.find(inDay);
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
    if (!refocus) return;
    /** @type {HTMLElement} */
    const title = document.querySelector('#schedule-heading');
    title.setAttribute('tabindex', '-1');
    if (elements['schedule-section'].hidden)
      elements.status.focus({ preventScroll: true });
    else title.focus();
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

  /** 畫面已經換成別人的新版：不送出，說剛才改的沒有留下。`mine` 是按下去那一刻的。 */
  const overtaken = (mine) => {
    const { scheduleDraft, scheduleMeta } = ctx.state;
    if (
      scheduleMeta.draftDirty === true ||
      scheduleMeta.publishedVersion === mine?.expectedVersion
    )
      return false;
    forgetBlock();
    const same =
      mine === undefined
        ? !scheduleMeta.draftConflict
        : schedulesEqual(scheduleDraft, mine.schedule);
    if (same) {
      message(SAME, 'success');
      leaveDock();
      return true;
    }
    publishBlock = REPLACED;
    replaced = true;
    renderScheduleDock(ctx);
    // 確認框開著時按了上一頁：底部那一塊看不到，頂端照常寫。
    const here = !elements['schedule-section'].hidden;
    message(topLine(ctx), 'error', undefined, undefined, here);
    (here ? elements['schedule-replaced-seen'] : elements.status).focus({
      preventScroll: true
    });
    showBlock(ctx);
    return true;
  };
  elements['publish-schedule'].addEventListener('click', async () => {
    // 剛放開的那一下，延後的背景更新可能先換上來。
    if (overtaken()) return;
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
    await runUiAction({
      control: elements['publish-schedule'],
      pendingLabel: '發布中…',
      pendingMessage: '正在發布營業時間，請稍候。',
      anchorId: 'schedule-toolbar-status',
      action: () =>
        post('/schedule/publish', sent, (result) => {
          own = result?.publishedVersion;
          forgetBlock();
        }),
      onSuccess: () => {
        // 回應沒收到、按「重試」才收到的那一次：中間可能有別人又發布了。
        message(
          ctx.state.scheduleMeta.publishedVersion > own
            ? '你的營業時間已發布，之後其他主管又發布了新版，現在用的是新版。'
            : '營業時間已發布，客人預約頁的時段已跟著更新。',
          'success',
          'schedule-toolbar-status'
        );
      },
      failureMessage: (error) => {
        const said = `${isOrphanError(error) ? '還不能發布' : '未發布'}：${error.message}`;
        // 伺服器不收：原因與怎麼處理留在發布列上。斷線、逾時照平常的寫，旁邊有「重試」。
        forgetBlock();
        if (!error.retryable) {
          publishBlock = said;
          blocked = sent;
        }
        renderScheduleDock(ctx);
        // 別人發布的剛好一樣：沒有原因要看，也沒有東西要處理。
        const same = !error.retryable && publishBlock === '';
        // 訊息寫好、焦點還完以後（按「重試」的那一次也會走到這裡）。
        queueMicrotask(() => {
          if (same)
            leaveDock(
              [document.body, elements.status].includes(document.activeElement)
            );
          else if (publishBlock !== '') showBlock(ctx);
        });
        if (same) return SAME;
        elements['schedule-dock'].scrollTop = 0; // 原因從頭看
        // 草稿在等的時候就換掉了：「發布」已經停用，焦點交給「知道了」。
        if (replaced && document.activeElement === document.body)
          elements['schedule-replaced-seen'].focus({ preventScroll: true });
        return error.retryable ? topLine(ctx, said) : topLine(ctx);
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
    await runUiAction({
      control: elements['discard-schedule'],
      pendingLabel: '捨棄中…',
      anchorId: 'schedule-toolbar-status',
      action: () => post('/schedule/discard', {}, forgetBlock),
      onSuccess: () => {
        message(
          '未發布營業時間變更已捨棄。',
          'success',
          'schedule-toolbar-status'
        );
      },
      failureMessage: (error) => `未能捨棄：${error.message}`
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
        return sayBeside(ctx, bad, 'announcement-form-status');
      // 逾時後再按一次要帶同一把鍵（內容沒變），伺服器才會當成同一次。
      const fingerprint = JSON.stringify([announcementRevision, fields]);
      if (announcementKey?.fingerprint !== fingerprint)
        announcementKey = {
          fingerprint,
          value: `idem_${crypto.randomUUID().replaceAll('-', '')}`
        };
      await runUiAction({
        control: event.submitter,
        pendingLabel: '儲存中…',
        anchorId: 'announcement-form-status',
        action: () =>
          saveAnnouncement({
            expectedRevision: announcementRevision,
            ...fields,
            idempotencyKey: announcementKey.value
          }),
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
              '別人剛改過公告。你寫的還在；要用你的，再按一次儲存。',
              'error',
              'announcement-form-status'
            );
          }
          announcementRevision = saved.revision;
          theirsBlock(ctx).hidden = true;
          message(
            fields.status === 'published'
              ? '公告已儲存，客人看得到了。'
              : '公告已存成草稿，客人看不到。',
            'success',
            'announcement-form-status'
          );
        },
        failureMessage: (error) => {
          if (error.code === 'CONFLICT') {
            keepMineShowTheirs(ctx);
            return '別人剛改過公告。你寫的還在；要用你的，再按一次儲存。';
          }
          if (error.code === 'VALIDATION_FAILED')
            return '公告沒有存到：標題或內容有不能用的字，請拿掉特殊符號或表情符號再存。';
          return `公告沒有存到：${error.message}`;
        },
        besideOnly: showLine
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
      failureMessage: (error) => `未儲存：${error.message}`,
      besideOnly: showLine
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
