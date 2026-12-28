import { clearHtml, renderFollowUps, statusIcon } from './admin-view.js';
import { NAME_UNREADABLE, UNASSIGNED } from './consultant-ui.js';
import { NOTICE_CHANNELS, PERMISSIONS } from './constants.js';
import {
  readContacts,
  reassignContact,
  recordContact
} from './contact-transport.js';
import {
  OUTCOME_LABELS,
  WAIT_CHOICES,
  contactReasonParts,
  dayText,
  followUpBadge,
  followUpQueues,
  followUpTarget,
  isCallToday,
  lastResultText,
  noticeMemory,
  followUpCounts,
  nextCallDay,
  splitContacts,
  telHref
} from './contact-view-model.js';
export { holdFollowUpSlot } from './slot-hold.js';
import { taipeiDate, taipeiTodayDate } from './taipei-time.js';
import { afterPress, pressing, styleWhenFree, whenFree } from './press.js';
import { assertRenderable } from './trusted-html.js';
import { icon } from './icons.js';
import { holdHeight, keepPlace, scrollToElement } from './scroll-motion.js';
import {
  escapeHtml,
  formatTime,
  phrase,
  phraseBreaks,
  phraseHtml
} from './ui-format.js';
import { keepFocus } from './workbench-sync.js';

// 回診頁：要聯絡的客人（線上）、還沒登錄醫師指示、醫師要他回診還沒約。
// admin-bootstrap 打開回診頁或線上登入後才載入；ctx 同 settings-page，state 是 getter。

let styles;
let styled = false;
export function loadFollowUpStyles(documentRef = globalThis.document) {
  styles ??= requestStyles(documentRef).catch((error) => {
    styles = undefined;
    throw error;
  });
  return styles;
}

/**
 * 這一位的登錄表單，等它的位置連續三格不動才回傳（最多等 30 格）。表單出現後，上面的
 * 內容可能還在變；曾固定只等兩格，電腦忙的時候不夠，量到的位置差 32px，捲過去後名字
 * 會被結果訊息蓋住。
 */
export async function settledForm(id) {
  const find = () =>
    document.querySelector(`[data-follow-up-form="${CSS.escape(id)}"]`);
  let last;
  for (let frame = 0, still = 0; frame < 30 && still < 3; frame += 1) {
    await new Promise((done) => requestAnimationFrame(done));
    const top = find()?.getBoundingClientRect().top;
    still = top === last ? still + 1 : 0;
    last = top;
  }
  return find();
}

function requestStyles(documentRef) {
  const stylesheet = documentRef.createElement('link');
  stylesheet.rel = 'stylesheet';
  stylesheet.href = '../workbench-followup.css';
  styleWhenFree(stylesheet);
  return new Promise((resolve, reject) => {
    stylesheet.addEventListener(
      'load',
      () => {
        styled = true;
        resolve();
      },
      { once: true }
    );
    stylesheet.addEventListener(
      'error',
      () => {
        stylesheet.remove();
        reject(new Error('回診頁的樣式目前無法載入'));
      },
      { once: true }
    );
    documentRef.head.append(stylesheet);
  });
}

const permissionsOf = (state) => state.session?.permissions ?? [];
const canManage = (state) =>
  permissionsOf(state).includes(PERMISSIONS.MANAGE_FOLLOW_UP);

/** 線上才有這份清單；約診小編沒有這項權限，伺服器也不給。 */
export const mayContact = (state) => state.online === true && canManage(state);

// ---- 要聯絡的客人 ----

const keyOf = (row) => `${row.target.kind}:${row.target.id}`;
let contacts; // { rows, truncated }，讀過才有
let phase = 'idle'; // idle | loading | ready | error | denied
let reading;
const forms = new Map(); // 展開中的結果表單：列 → { kind: 'no_answer' | 'call_later', value 選到一半的日期 }
let laterOpen = false;
const mores = new Set(); // 打開著的「更多」（手機）：列
// 手機把少用的收進「更多」；電腦四顆都在外面。分界同 workbench-followup.css。
const phone = globalThis.matchMedia?.('(max-width: 48rem)');
let pendingDraw = false;
// 正在送出時、按下到放開之間不重畫：按鈕被換掉，點了就沒有反應。
const writing = new Set(); // 正在送出的列
let release = () => {}; // 放開之後補畫

const patientOf = (state, id) => state.patients?.find((item) => item.id === id);
// 電話圖示：icons.js 沒有電話，線稿畫法同那裡（24 格、stroke 走 currentColor）。
const PHONE_ICON =
  '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 4h3l1.5 4-2 1.3a11 11 0 0 0 5.7 5.7l1.3-2 4 1.5v3a2 2 0 0 1-2 2A15 15 0 0 1 4.5 6a2 2 0 0 1 2-2z"/></svg>';
const telLink = (phone) =>
  phone
    ? `<a class="followup-tel" href="${escapeHtml(telHref(phone))}">${PHONE_ICON}${escapeHtml(phone)}</a>`
    : '';

const breakHtml = (text) => phraseBreaks(escapeHtml(text));

// 一句話的分段：日期時間加粗，其餘一般字重。
const partsHtml = (parts) =>
  parts
    .map((part) =>
      part.strong ? `<b>${breakHtml(part.text)}</b>` : breakHtml(part.text)
    )
    .join('');

const option = (value, label, selected) =>
  `<option value="${escapeHtml(value)}"${selected ? ' selected' : ''}>${escapeHtml(label)}</option>`;

/** `text`：現在是誰（純文字）；`field`：改的選單，改不了的沒有。 */
function ownerParts(row, state) {
  const roster = Array.isArray(state.consultants)
    ? state.consultants
    : undefined;
  const current = row.consultant;
  const known = roster?.find(
    (item) => item.consultantId === current?.consultantId
  );
  const name = current?.displayName ?? known?.displayName;
  const shown = current === undefined ? UNASSIGNED : (name ?? NAME_UNREADABLE);
  const text = `<p class="contact-owner"><span>誰在追：${current === undefined ? phrase(shown) : `<b>${phrase(escapeHtml(shown))}</b>`}</span></p>`;
  // 未到與過了時間還沒處理的：先處理那筆預約，這裡改不了誰在追。
  if (roster === undefined || row.reason === 'overdue')
    return { text, field: '' };
  const options = [option('', UNASSIGNED, current === undefined)];
  if (current !== undefined)
    options.push(option(current.consultantId, name ?? NAME_UNREADABLE, true));
  for (const item of roster)
    if (item.active && item.consultantId !== current?.consultantId)
      options.push(option(item.consultantId, item.displayName, false));
  const field = `<label class="contact-owner">誰在追<select data-contact-owner data-current="${escapeHtml(current?.consultantId ?? '')}">${options.join('')}</select><span class="contact-owner-note" role="status"></span></label>`;
  return { text, field };
}

function formHtml({ kind, value }, today) {
  const later = kind === 'call_later';
  return `<div class="contact-form" data-contact-form="${kind}"><div class="contact-when"><label>${later ? '哪一天再打' : `<span>下次哪天打${phrase('（可以不選）')}</span>`}<input type="date" name="nextCallOn" min="${today}" value="${escapeHtml(value)}"${later ? ' required' : ''}></label><p class="field-error" data-contact-error role="alert" hidden></p></div><button class="button button-tertiary" type="button" data-contact-cancel>先不要</button><button class="button button-primary" type="button" data-contact-send>${later ? '記下，之後再打' : '記下沒接'}</button></div>`;
}

// 為什麼要聯絡，用今天、找預約同一套狀態圖示；沒列到的是未到與過了時間還沒處理。
const REASON_STATUS = {
  rescheduled: 'confirmed',
  cancelled: 'cancelled',
  follow_up_unbooked: 'followup'
};

/** 手機：「更多」、常用的、展開的內容各占一格，放不下就換行；哪一格都不疊在別的上面。 */
function foldedHtml(key, name, often, rare) {
  const open = mores.has(key);
  const id = `contact-rare-${escapeHtml(key)}`;
  return `<button class="button contact-more" type="button" data-contact-more aria-expanded="${open}" aria-controls="${id}" aria-label="更多，${escapeHtml(name)}">更多<span class="contact-caret" aria-hidden="true">${icon('chevronDown')}</span></button><div class="contact-often">${often}</div><div class="contact-rare" id="${id}" data-contact-rare${open ? '' : ' hidden'}>${rare}</div>`;
}

/** 一列：姓名電話、為什麼、上次結果、下次哪天、誰在追，與記結果的按鈕。 */
export function contactRowHtml(row, state, today) {
  const patient = row.patient ?? {};
  const call = isCallToday(row, today);
  // 淡彩只給今天要打的那幾位的主要動作，其餘都是白底：一眼看得出先打誰。
  const lead = call ? 'button-primary' : 'button-secondary';
  const open = forms.get(keyOf(row));
  const overdue = row.reason === 'overdue';
  // 要回診還沒約的：在這裡就能約，不管那次看診多久以前。
  const bookable =
    row.reason === 'follow_up_unbooked' &&
    permissionsOf(state).includes(PERMISSIONS.CREATE_BOOKING);
  const outcomeButton = (outcome) =>
    `<button class="button ${outcome === 'do_not_contact' ? 'contact-quiet' : outcome === 'reached' && !bookable ? lead : 'button-secondary'}" type="button" data-contact-outcome="${outcome}"${open?.kind === outcome ? ' aria-expanded="true"' : outcome === 'no_answer' || outcome === 'call_later' ? ' aria-expanded="false"' : ''}>${OUTCOME_LABELS[outcome]}</button>`;
  // 一列一顆主要的，在最右邊（拇指側）：能約的是下一行的「約回診」，過了時間的是「去處理
  // 這一筆」，其餘是「聯絡到了」。會結束這一件的「不要再聯絡」最淡，靠左和「沒接」分開。
  // 畫面順序就是標記順序；手機是「更多」、沒接、聯絡到了，「約回診」在它們下面一行，展開的內容在最後，
  // 打開「更多」時前面的都不動。
  const name = patient.name ?? '這位客人';
  const owner = ownerParts(row, state);
  const rare = ['do_not_contact', 'call_later'].map(outcomeButton).join('');
  const often = ['no_answer', 'reached'].map(outcomeButton).join('');
  const book = bookable
    ? `<button class="button ${lead}" type="button" data-contact-outcome="book" aria-label="幫${escapeHtml(name)}約回診">約回診</button>`
    : '';
  const folded = !overdue && phone?.matches === true;
  const acts = overdue
    ? `<button class="button ${lead}" type="button" data-contact-go="${escapeHtml(row.appointmentId ?? row.target.id)}">去處理這一筆</button>`
    : folded
      ? foldedHtml(keyOf(row), name, often + book, owner.field + rare)
      : rare + often + book;
  return `<li class="contact-row${call ? ' is-today' : ''}" data-contact-row="${escapeHtml(keyOf(row))}"><div class="contact-who"><b>${escapeHtml(name)}</b>${call ? `<span class="contact-today">${row.nextCallOn === today ? '約好今天打' : '約好的日子過了'}</span>` : ''}${telLink(patient.phone)}${row.patientFlagged ? '<span class="contact-flag">要注意</span>' : ''}</div><p class="contact-why">${statusIcon(REASON_STATUS[row.reason] ?? 'overdue')}${partsHtml(contactReasonParts(row))}</p><div class="contact-meta"><span>${breakHtml(`上次：${lastResultText(row)}`)}</span>${row.nextCallOn ? `<span>${breakHtml(`下次打電話：${dayText(row.nextCallOn)}`)}</span>` : ''}${folded ? owner.text : owner.field || owner.text}</div><div class="contact-acts">${acts}</div>${open === undefined ? '' : formHtml(open, today)}</li>`;
}

const line = (text, retry) =>
  `<p class="contact-line" role="status">${escapeHtml(text)}${retry ? ' <button class="button button-tertiary" type="button" data-contact-reload>重試</button>' : ''}</p>`;

const listHtml = (rows, state, today) =>
  `<ul class="contact-list">${rows.map((row) => contactRowHtml(row, state, today)).join('')}</ul>`;

/** 之後再打的：今天不用處理，放在整頁最後，在「還沒登錄」「還沒約」之後。 */
export function laterHtml({ rows = [] }, state, today) {
  const { later } = splitContacts(rows, today);
  return later.length === 0
    ? ''
    : `<h3 class="subsection-title">之後再打</h3><details class="contact-later" data-contact-later${laterOpen ? ' open' : ''}><summary class="button button-secondary">看這 ${later.length} 位<span class="contact-later-arrow" aria-hidden="true">${icon('chevronDown')}</span></summary>${listHtml(later, state, today)}</details>`;
}

/** 「要聯絡的客人」那一段的內容（不含外框）；之後再打的在 laterHtml。 */
export function contactsHtml({ rows, truncated }, state, today, status) {
  if (rows === undefined)
    return status === 'error'
      ? line(
          globalThis.navigator?.onLine === false
            ? '目前沒有網路，要聯絡的客人要連線才看得到。'
            : '要聯絡的客人暫時讀不到。',
          true
        )
      : line('讀取中…');
  const { now: listed, later } = splitContacts(rows, today);
  // 過了時間還沒處理的在今天頁處理，不算在件數裡：另外放一段，上面有自己的標籤。
  const overdue = listed.filter((row) => row.reason === 'overdue');
  const now = listed.filter((row) => row.reason !== 'overdue');
  const list = (items) => listHtml(items, state, today);
  return [
    status === 'error' ? line('暫時更新不到，下面是先前讀到的。', true) : '',
    rows.length === 0 ? line('現在沒有要聯絡的客人。') : '',
    now.length > 0
      ? list(now)
      : later.length > 0 && !truncated && status !== 'error'
        ? line('今天的電話都打完了。')
        : '',
    overdue.length > 0
      ? `<p id="contact-overdue" class="contact-aside" tabindex="-1">過了時間<wbr>還沒處理的</p>${list(overdue)}`
      : '',
    truncated ? line(`只列出前面的 ${rows.length} 位，處理完再看後面的。`) : ''
  ].join('');
}

// 正在填的時候不重畫：背景更新只標記，等焦點離開再補畫。
const editing = (host) =>
  host.contains(document.activeElement) &&
  document.activeElement.matches('input, select, textarea');

const contactsShown = (state) => mayContact(state) && phase !== 'denied';

let host;
function drawContacts(ctx) {
  const { state, elements } = ctx;
  host = elements['contact-list'];
  const last = elements['contact-later'];
  const section = elements['contact-section'];
  section.hidden = !contactsShown(state);
  if (section.hidden) last.hidden = true;
  // 樣式還沒載好就先不畫，免得閃一下沒有樣式的清單。
  if (section.hidden || !styled) return;
  const listed = contacts ?? { rows: undefined };
  const today = taipeiTodayDate();
  const parts = [
    contactsHtml(listed, state, today, phase),
    laterHtml(listed, state, today)
  ];
  const html = parts.join('');
  if (host.dataset.html !== html) {
    if (editing(host) || editing(last) || pressing() || writing.size > 0) {
      pendingDraw = true;
      if (pressing()) afterPress(release);
      return;
    }
    pendingDraw = false;
    holdHeight(section, () =>
      keepFocus(() => {
        host.innerHTML = assertRenderable(parts[0]);
        last.innerHTML = assertRenderable(parts[1]);
      })
    );
    host.dataset.html = html;
  }
  // 和內容一起收：正在那一塊填或按著時名單變空，不能先把它藏起來。
  last.hidden = parts[1] === '';
}

const REREAD_MS = 15_000;
let readAt = 0;
// 別處（停用諮詢師、轉交）改了清單：下一次就重讀，不等省略的時間。
globalThis.addEventListener?.('contacts:changed', () => {
  readAt = 0;
});
let who;
let again;
/**
 * 讀清單；已經在讀就接同一次。force 略過「剛讀過」的省略，而且一定是現在之後才讀的：
 * 剛存好時還在路上的那一次可能是存之前的內容，等它回來再讀一次。
 */
export function refreshContacts(ctx, { force = false } = {}) {
  if (!mayContact(ctx.state)) return Promise.resolve();
  // 換了帳號：前一位的清單與判斷都不能留著。
  const account = ctx.state.session?.account?.id;
  if (account !== who) {
    who = account;
    contacts = undefined;
    phase = 'idle';
    readAt = 0;
    forms.clear();
    mores.clear();
  }
  if (phase === 'denied') return Promise.resolve();
  if (!force && Date.now() - readAt < REREAD_MS) return Promise.resolve();
  if (force && reading !== undefined)
    return (again ??= reading.then(() => {
      again = undefined;
      return refreshContacts(ctx, { force });
    }));
  reading ??= (async () => {
    if (contacts === undefined) phase = 'loading';
    try {
      contacts = await readContacts(ctx.request);
      phase = 'ready';
    } catch (error) {
      // 角色沒有這份清單：整段不出現，不當成錯誤。
      phase = error?.code === 'AUTHORIZATION_DENIED' ? 'denied' : 'error';
    }
    readAt = Date.now();
    drawContacts(ctx);
    // 上面那幾顆件數也是按鈕：按著就等放開再換。
    afterPress(() => {
      ctx.renderNav();
      // 樣式還沒載好就留著「正在載入…」或「重試」；載好時整頁會一起畫。
      if (styled) drawSummary(ctx);
    });
  })().finally(() => {
    reading = undefined;
  });
  return reading;
}

/** 側欄的件數。 */
export const badge = (state) =>
  followUpBadge(state, contacts?.rows, taipeiTodayDate());

// ---- 還沒登錄、還沒約 ----

function followUpName(state, appointment) {
  const patient = patientOf(state, appointment.patientId);
  return `<div class="contact-who"><b>${escapeHtml(patient?.name ?? '這位客人')}</b>${telLink(patient?.phone)}</div>`;
}

// 表單原樣沿用 admin-view 的 renderFollowUps，只在時段欄前面加「大概多久以後」與告知方式。
function decisionForm(state, appointment, editingIds, today) {
  const decision = state.followUps.find(
    (entry) => entry.appointmentId === appointment.id
  );
  const remembered = noticeMemory.get(appointment.patientId) ?? '';
  // 已經登錄過日期的帶出來：伺服器整份換掉，留空存檔會把醫師希望的日期清掉。
  // 已經過了也帶出來並說明：直接存會請櫃台改日期，或自己改成「不填」。
  const wanted =
    decision?.status === 'required' ? (decision.dueDate ?? '') : '';
  const passed = wanted !== '' && wanted < today;
  const wait = wanted === '' ? '' : 'custom';
  const extra = `<div class="follow-up-field followup-when" data-follow-up-when${decision?.status === 'required' ? '' : ' hidden'}><label><span>大概多久<span class="nowrap">以後回來</span></span><select name="wait">${WAIT_CHOICES.map(([value, label]) => option(value, label, value === wait)).join('')}</select></label><label class="followup-date" data-follow-up-custom${wanted === '' ? ' hidden' : ''}>日期<input type="date" name="customDate"${passed ? '' : ` min="${today}"`} value="${escapeHtml(wanted)}">${passed ? `<span class="field-hint">醫師原本希望 ${escapeHtml(dayText(wanted))}，已經過了。請改日期，或改選「不填」。</span>` : ''}</label><p class="field-error" data-wait-error role="alert" hidden></p></div>`;
  const notice = `<label class="follow-up-field followup-notice" data-follow-up-notice hidden>告知方式<select name="noticeChannel"><option value="">請選擇</option>${NOTICE_CHANNELS.map(
    ({ id, label }) => option(id, label, id === remembered)
  ).join(
    ''
  )}</select><span class="field-hint">${remembered ? '帶入客人上次的告知方式，可以改。' : '約回診要記下怎麼告知客人。'}</span></label>`;
  return (
    renderFollowUps({ ...state, appointments: [appointment] }, editingIds)
      // 列上已經寫了客人與項目；登錄後的「誰登錄的」在操作紀錄查得到。
      .replace(/<div class="follow-up-context">.*?<\/div>/, '')
      .replace(
        '<div data-follow-up-slot hidden></div>',
        `${extra}<div data-follow-up-slot hidden></div>${notice}`
      )
      .replace(
        /<button class="button button-primary follow-up-submit"(.*?<\/button>)/,
        `<div class="follow-up-submit"><div class="contact-acts"><button class="button button-tertiary" type="button" data-followup-toggle="${escapeHtml(appointment.id)}">${decision === undefined ? '先不登錄' : '不改了'}</button><button class="button button-primary"$1</div></div>`
      )
  );
}

/** 一週前的沒有列完，或這次沒讀到：說出來，不能看起來像都處理好了。what：登錄、約。 */
function olderText(state, what) {
  const text = {
    more: `太久以前的看診只找了一部分，可能還有沒${what}的。`,
    unread: `一週前還沒${what}的這次沒有讀到，請按「重新整理資料」。`
  }[state.appointmentsBacklog?.undecided];
  return text === undefined
    ? ''
    : `<p class="contact-line">${phraseHtml(text)}</p>`;
}

function unregisteredHtml(state, editingIds, today) {
  const { unregistered } = followUpQueues(state);
  const rows = [
    ...unregistered,
    // 按「調整」重新打開的已登錄看診也在這裡。
    ...state.appointments.filter(
      (item) =>
        item.status === 'completed' &&
        editingIds.has(item.id) &&
        !unregistered.includes(item)
    )
  ];
  const older = olderText(state, '登錄');
  if (rows.length === 0)
    return older || '<p class="contact-line">都登錄了。</p>';
  return `<ul class="contact-list">${rows
    .map((appointment) => {
      const open = editingIds.has(appointment.id);
      const when = `${dayText(taipeiDate(appointment.startsAt))}${formatTime(appointment.startsAt)} 看完`;
      return `<li class="contact-row" data-followup-row="${escapeHtml(appointment.id)}">${followUpName(state, appointment)}<p class="contact-why">${statusIcon('completed')}${breakHtml(`${when}${appointment.itemLabel ? `，${appointment.itemLabel}` : ''}`)}</p>${canManage(state) ? `<div class="contact-acts">${open ? '' : `<button class="button button-secondary" type="button" data-followup-toggle="${escapeHtml(appointment.id)}" aria-expanded="false">登錄回診</button>`}</div>` : ''}${open ? `<div class="followup-form">${decisionForm(state, appointment, editingIds, today)}</div>` : ''}</li>`;
    })
    .join('')}</ul>${older}`;
}

function unbookedHtml(state) {
  const { unbooked } = followUpQueues(state);
  const older = olderText(state, '約');
  // 還要打電話的那幾位怎麼算，由 drawAlso 填：名單可能比這一段晚到。
  const also = '<p class="contact-line" data-also-listed hidden></p>';
  if (unbooked.length === 0)
    return `${also}${older || '<p class="contact-line" data-none>沒有要約回診的客人。</p>'}`;
  const manage = canManage(state);
  return `${also}<ul class="contact-list">${unbooked
    .map(({ appointment, decision }) => {
      const id = escapeHtml(appointment.id);
      const item = appointment.itemLabel
        ? phrase(`${escapeHtml(appointment.itemLabel)}，`)
        : '';
      // 項目寫在前面：「（三）」後面接逗號，中間會空一格。
      const why =
        decision.dueDate === undefined
          ? `${item}醫師沒有指定日期`
          : `${item}醫師希望 <b>${breakHtml(dayText(decision.dueDate))}</b>`;
      return `<li class="contact-row" data-followup-pending-row="${id}">${followUpName(state, appointment)}<p class="contact-why">${statusIcon('followup')}${why}</p>${manage ? `<div class="contact-acts"><button class="button contact-quiet" type="button" data-follow-up-cancel="${id}">不用回診</button><button class="button button-secondary" type="button" data-follow-up-edit="${id}">調整</button><button class="button button-secondary" type="button" data-follow-up-book="${id}">約回診</button></div>` : ''}</li>`;
    })
    .join('')}</ul>${older}`;
}

/**
 * 件數：一段一個標籤，按了捲到那一段；0 件的不列。前三個照畫面的順序，加起來是側欄的
 * 數字；過了時間還沒處理的不算在裡面，放最後。
 */
export function summaryHtml(
  state,
  list,
  { today, ready, stale = false, editing = false }
) {
  const { calls, unregistered, unbooked, total } = followUpCounts(
    state,
    list?.rows,
    today
  );
  if (total > 0) {
    const overdue = (list?.rows ?? []).filter(
      (row) => row.reason === 'overdue'
    ).length;
    return [
      ['contact-heading', '要打', calls],
      ['follow-up-workflow-heading', '沒登錄', unregistered],
      ['follow-up-pending-heading', '沒約', unbooked],
      ['contact-overdue', '過了時間', overdue, '另有<span class="cut"></span>']
    ]
      .filter(([, , count]) => count > 0)
      .map(
        ([id, label, count, more = '']) =>
          `<button type="button" data-jump="${id}">${more}<span class="nowrap">${label} <b>${count}</b></span></button>`
      )
      .join('');
  }
  // 名單和預約都是最新、完整的，三段都沒有了，也沒有過了時間還沒處理的，才說「都處理完了」。
  if (
    !ready ||
    stale ||
    state.appointmentsTruncated === true ||
    list?.rows === undefined ||
    list.truncated ||
    list.rows.some((row) => row.reason === 'overdue') ||
    editing ||
    state.appointmentsBacklog?.undecided !== undefined ||
    followUpQueues(state).unbooked.length > 0
  )
    return '';
  const next = nextCallDay(list.rows, today);
  return clearHtml(
    '要追的回診<wbr>都處理完了',
    `要打電話的 0 位${next === undefined ? '' : '，'}`,
    next === undefined ? '' : `下一位要追的：${dayText(next)}`
  );
}

/**
 * 要回診還沒約、也要打電話的客人算在「要打電話」（或等日期到）：說清楚，「還沒約」的
 * 數字才不會看起來對不上。名單到了、變了都重算。
 */
function drawAlso({ state, elements }) {
  const box =
    elements['follow-up-pending-list'].querySelector('[data-also-listed]');
  if (box === null) return;
  const { alsoListed } = followUpCounts(
    state,
    contacts?.rows,
    taipeiTodayDate()
  );
  box.hidden = alsoListed === 0;
  // 同一位只算一次；每一位寫在他真正在的那一段。
  const inList = (rows) =>
    new Set(
      rows
        .filter(({ target }) => target.kind === 'follow_up')
        .map(({ target }) => target.id)
    ).size;
  const { later } = splitContacts(contacts?.rows ?? [], taipeiTodayDate());
  const waiting = inList(later);
  const calling = alsoListed - waiting;
  const where =
    waiting === 0
      ? '，在「要聯絡的客人」裡'
      : calling === 0
        ? '，在「之後再打」裡'
        : `：${calling} 位在「要聯絡的客人」，${waiting} 位在「之後再打」`;
  // 「沒約回診」和名單的名字都不從中間斷開。
  box.innerHTML = assertRenderable(
    alsoListed === 0
      ? ''
      : `${phraseHtml(`還有 ${alsoListed} 位也`)}<span class="nowrap">沒約回診</span>${phraseHtml(`${where}。`)}`
  );
  const none = box.parentElement.querySelector('[data-none]');
  if (none !== null) none.hidden = alsoListed > 0;
}

let summary;
export function drawSummary(ctx) {
  const { state, elements, editingFollowUps } = ctx;
  const html = summaryHtml(state, contacts, {
    today: taipeiTodayDate(),
    ready: phase === 'ready',
    stale: ctx.stale === true,
    editing: editingFollowUps.size > 0
  });
  const box = elements['follow-up-summary'];
  // 「正在載入…」蓋掉過，就算內容一樣也要重寫。
  if (summary !== html || box.dataset.ready !== 'true') {
    holdHeight(elements['follow-up-section'], () => {
      box.innerHTML = assertRenderable(html);
    });
    box.dataset.ready = 'true';
    summary = html;
  }
  // 上面已經說都處理完了：下面每一段不再各說一次「沒有」。
  const done = html.includes('data-clear');
  elements['follow-up-workflow'].hidden = done;
  elements['follow-up-pending'].hidden = done;
  // 還有一列在送出或正在填（pendingDraw）就先留著，畫好才收。
  const section = elements['contact-section'];
  const focused =
    document.activeElement !== null &&
    section.contains?.(document.activeElement);
  section.hidden =
    !contactsShown(state) ||
    (done && contacts.rows.length === 0 && !pendingDraw);
  if (section.hidden && focused)
    elements['follow-up-heading'].focus({ preventScroll: true });
  drawAlso(ctx);
}

/** 畫回診頁；回傳前 DOM 已更新，表單的占位與月曆由呼叫端接手。 */
export function renderFollowUpPage(ctx) {
  const field = document.activeElement;
  const form = field?.closest('#follow-up-list [data-follow-up-form]');
  // 正在填一位時，前一位剛存好、表單收起來：正在填的那一格留在原來的位置，焦點也還在。
  // 這次要收起來的就是那一張時（「先不登錄」、剛存好）不用留。
  if (!ctx.editingFollowUps.has(form?.getAttribute('data-follow-up-form')))
    return drawFollowUpPage(ctx);
  keepPlace(
    () => field.getBoundingClientRect().top,
    () => drawFollowUpPage(ctx)
  );
  /** @type {HTMLElement} */ (field).focus({ preventScroll: true });
}
function drawFollowUpPage(ctx) {
  const { state, elements, editingFollowUps } = ctx;
  const today = taipeiTodayDate();
  drawContacts(ctx);
  void refreshContacts(ctx);
  const list = elements['follow-up-list'];
  const html = unregisteredHtml(state, editingFollowUps, today);
  // 打開的表單整個搬進新的那一列：登錄到一半又打開另一位，前一位填的都還在。
  const open = [...list.querySelectorAll('.followup-form')].map((form) => [
    form.closest('[data-followup-row]').dataset.followupRow,
    form
  ]);
  list.innerHTML = assertRenderable(html);
  for (const [id, form] of open)
    list
      .querySelector(`[data-followup-row="${CSS.escape(id)}"] > .followup-form`)
      ?.replaceWith(form);
  elements['follow-up-pending-list'].innerHTML = assertRenderable(
    unbookedHtml(state)
  );
  drawSummary(ctx);
}

// ---- 動作 ----

let bound = false;
export function bindFollowUpPage(ctx) {
  if (bound) return;
  bound = true;
  const { elements } = ctx;
  const section = elements['follow-up-section'];
  const redraw = () => {
    drawContacts(ctx);
    drawSummary(ctx);
    ctx.renderNav();
  };
  // 員工自己按的只換那一列，立刻有反應；別列送到一半的按鈕不會被換掉。
  const rowNode = (key) =>
    section.querySelector(`[data-contact-row="${CSS.escape(key)}"]`);
  const redrawRow = (row) => {
    holdHeight(section, () => {
      rowNode(keyOf(row)).outerHTML = assertRenderable(
        contactRowHtml(row, ctx.state, taipeiTodayDate())
      );
    });
    host.dataset.html = '';
    return rowNode(keyOf(row));
  };
  // 這一位送完了：別列還在送出或正在填，整張會先不重畫，就只換這一列，不能拿舊的再
  // 送一次。正按著滑鼠就等放開，按鈕不會在手指底下移走。
  const settling = new Set();
  const owners = new Set(); // 等放開才換「誰在追」的列
  const settle = (key) => {
    if (pressing()) {
      settling.add(key);
      return afterPress(release);
    }
    settling.delete(key);
    writing.delete(key);
    redraw();
    if (!pendingDraw || rowNode(key) === null) return;
    const row = contacts?.rows.find((item) => keyOf(item) === key);
    if (row !== undefined) redrawRow(row);
    else {
      rowNode(key).remove();
      host.dataset.html = '';
    }
  };
  // 「更多」（手機）：一次開一顆，按 Escape 或點外面收起。
  let keyed; // 用鍵盤換到一半、還沒存的那個「誰在追」
  const openMore = () =>
    section.querySelector('[data-contact-more][aria-expanded="true"]');
  const rareOf = (more) =>
    more.parentElement.querySelector('[data-contact-rare]');
  const showMore = (more, open) => {
    mores.clear();
    if (open) mores.add(more.closest('[data-contact-row]').dataset.contactRow);
    more.setAttribute('aria-expanded', String(open));
    rareOf(more).hidden = !open;
  };
  document.addEventListener(
    'click',
    (event) => {
      const target = /** @type {Element} */ (event.target);
      const more = openMore();
      if (
        !more ||
        more.contains(target) ||
        rareOf(more).contains(target) ||
        target.closest('dialog')
      )
        return;
      // 上面那一列收起來，手指底下的按鈕不能跟著往上跑。
      keepPlace(
        () => target.getBoundingClientRect().top,
        () => showMore(more, false)
      );
    },
    true
  );
  // 先於預約卡的 Escape（appointment-card.js）；這一頁沒在畫面上時不管。
  document.addEventListener(
    'keydown',
    (event) => {
      const more = event.key === 'Escape' && openMore();
      const target = /** @type {Element} */ (event.target);
      if (!more || !more.offsetHeight || target.closest('dialog')) return;
      event.preventDefault();
      // 用鍵盤換到一半、還沒存的人：退回原本的，不存。
      const select = rareOf(more).querySelector('[data-contact-owner]');
      if (select && !select.disabled) {
        select.value = select.dataset.current;
        select.nextElementSibling.textContent = '';
        keyed = undefined;
      }
      more.focus({ preventScroll: true });
      showMore(more, false);
    },
    true
  );
  // 手機轉橫、視窗拉寬：換成那個寬度的排法。
  phone?.addEventListener('change', () => {
    const at = document.activeElement?.closest('[data-contact-row]');
    const key = at?.getAttribute('data-contact-row');
    mores.clear();
    redraw();
    // 原本那顆在這個寬度不在外面了：焦點留在同一位客人，不掉到頁首。
    const row = key && rowNode(key);
    if (row && !row.contains(document.activeElement))
      row.querySelector('.contact-acts button').focus({ preventScroll: true });
  });
  const rowOf = (target) => {
    const key = target.closest('[data-contact-row]')?.dataset.contactRow;
    return contacts?.rows.find((row) => keyOf(row) === key);
  };

  // 剛被別人更新：重讀並說明，不用舊版本再送一次。
  const guarded = (action) => async () => {
    try {
      return await action();
    } catch (error) {
      if (error?.code !== 'CONFLICT') throw error;
      await refreshContacts(ctx, { force: true });
      throw Object.assign(
        new Error('這一位剛被別人更新了，已重新讀取，請再看一下。'),
        {
          code: 'CONFLICT'
        }
      );
    }
  };
  const write = async (control, row, send, done) => {
    const key = keyOf(row);
    const action = guarded(() => send(row));
    // 「重試」只重跑 action 與 onSuccess：開始與收尾都放在這兩個裡面。
    await ctx.runUiAction({
      control,
      about: row.patient?.name ?? '這位客人',
      pendingLabel: '處理中…',
      pendingMessage: '正在記下，請稍候。',
      action: async () => {
        writing.add(key);
        try {
          return await action();
        } catch (error) {
          if (error?.code === 'CONFLICT') settle(key);
          else writing.delete(key);
          throw error;
        }
      },
      onSuccess: async () => {
        forms.delete(key);
        // 這一件記好了：之後同一位再列出來，「更多」是收著的。
        mores.delete(key);
        await refreshContacts(ctx, { force: true });
        settle(key);
        ctx.message(done, 'success');
        // 已經在填別的（下一位的日期、下面的登錄回診）：焦點不搶走。
        if (!document.activeElement?.matches('input, select, textarea'))
          elements[
            elements['contact-section'].hidden
              ? 'follow-up-heading'
              : 'contact-heading'
          ]?.focus({ preventScroll: true });
      },
      failureMessage: (error) => `沒有記下：${error.message}`
    });
    if (pendingDraw) redraw();
  };
  section.addEventListener('input', (event) => {
    const key = event.target.closest('[data-contact-row]')?.dataset.contactRow;
    const form = event.target.name === 'nextCallOn' && forms.get(key);
    if (form) form.value = event.target.value;
  });
  release = () => {
    for (const key of [...settling]) settle(key);
    for (const key of [...owners]) {
      owners.delete(key);
      showOwner(key);
    }
    if (pendingDraw) redraw();
  };

  section.addEventListener('click', async (event) => {
    const target = event.target;
    if (target.closest('[data-contact-reload]')) {
      phase = 'idle';
      void refreshContacts(ctx, { force: true });
      return redraw();
    }
    const jump = target.closest('[data-jump]');
    if (jump) {
      const title = document.getElementById(jump.dataset.jump);
      title.focus({ preventScroll: true });
      return scrollToElement(title, 'start', elements.status);
    }
    const more = target.closest('[data-contact-more]');
    if (more) {
      const open = more.getAttribute('aria-expanded') !== 'true';
      showMore(more, open);
      // 剛打開：整塊捲到底部選單列上面。
      if (open) scrollToElement(more.parentElement, 'nearest', elements.status);
      return;
    }
    const go = target.closest('[data-contact-go]');
    if (go) return ctx.goToAppointment(go.dataset.contactGo);
    const outcomeButton = target.closest('[data-contact-outcome]');
    const row = rowOf(target);
    if (row && writing.has(keyOf(row))) return;
    if (outcomeButton?.dataset.contactOutcome === 'book' && row) {
      try {
        (await whenFree(import('./booking-page.js'))).bookContact(row);
      } catch {
        return ctx.message(
          '建立預約沒有載入，請重新載入頁面後再試一次。',
          'error'
        );
      }
      window.location.hash = 'booking-section';
      return;
    }
    if (outcomeButton && row) {
      const outcome = outcomeButton.dataset.contactOutcome;
      if (outcome === 'no_answer' || outcome === 'call_later') {
        forms.set(keyOf(row), {
          kind: outcome,
          value: forms.get(keyOf(row))?.value ?? ''
        });
        mores.delete(keyOf(row));
        redrawRow(row).querySelector('input').focus();
        return;
      }
      const who = row.patient?.name ?? '這位客人';
      if (
        outcome === 'do_not_contact' &&
        !(await ctx.confirm(
          `${who}不要再聯絡了嗎？這一件會結束；之後診所再改期，還是會列出。`,
          { danger: true, confirmLabel: '不要再聯絡', cancelLabel: '返回' }
        ))
      )
        return;
      await write(
        outcomeButton,
        row,
        (current) => recordContact(ctx.request, current, { outcome }),
        `${who}：${OUTCOME_LABELS[outcome]}。`
      );
      return;
    }
    const cancel = target.closest('[data-contact-cancel]');
    if (cancel && row) {
      const kind = forms.get(keyOf(row))?.kind;
      forms.delete(keyOf(row));
      // 等著填的時候過了預約時間：結果按鈕換成「去處理這一筆」。
      const drawn = redrawRow(row);
      const opener = drawn.querySelector(
        `[data-contact-outcome="${kind}"], [data-contact-go]`
      );
      // 收在「更多」裡的那一顆看不到：焦點回到「更多」。
      (opener?.closest('[data-contact-rare]')
        ? drawn.querySelector('[data-contact-more]')
        : opener
      )?.focus();
      return;
    }
    const send = target.closest('[data-contact-send]');
    if (send && row) {
      const formBox = send.closest('[data-contact-form]');
      const outcome = formBox.dataset.contactForm;
      const input = formBox.querySelector('input');
      const error = formBox.querySelector('[data-contact-error]');
      error.hidden = outcome !== 'call_later' || input.value !== '';
      error.textContent = error.hidden ? '' : '請選一個日期。';
      if (!error.hidden) return input.focus();
      const who = row.patient?.name ?? '這位客人';
      await write(
        send,
        row,
        (current) =>
          recordContact(ctx.request, current, {
            outcome,
            nextCallOn: input.value
          }),
        `${who}：${OUTCOME_LABELS[outcome]}${input.value ? `，${dayText(input.value)}再打` : ''}。`
      );
    }
  });
  section.addEventListener(
    'toggle',
    (event) => {
      const { target } = event;
      if (!target.matches('[data-contact-later]')) return;
      laterOpen = target.open;
      // 收起來後選到一半的日期看不到了，不能再算「正在填」：整個工作臺的更新會一直等它
      // （workbench-sync.js 的 hasUnsentEdits 比的是 defaultValue）。日期已經記在 forms，
      // 重畫、再打開都還在。
      if (!laterOpen)
        for (const input of target.querySelectorAll('[name="nextCallOn"]'))
          input.defaultValue = input.value;
    },
    true
  );

  // 誰在追：改選就存；鍵盤在收合的選單上每按一次方向鍵就換值，先不存，按 Enter 或離開才存。
  // 正在填別列時整張不重畫：這一列的選單直接換成最新的人，之後再改才比得出來。
  const showOwner = (key) => {
    // 手指正按著：等放開再換，按鈕不會在手指底下移走。
    if (pressing()) {
      owners.add(key);
      return afterPress(release);
    }
    const select = rowNode(key)?.querySelector('[data-contact-owner]');
    const row = contacts?.rows.find((item) => keyOf(item) === key);
    if (!select || !row) return;
    // 手機：外面那一行「誰在追：」也要換成最新的。
    if (select.closest('[data-contact-rare]'))
      return keepFocus(() => redrawRow(row));
    const owner = row.consultant?.consultantId ?? '';
    select.value = owner;
    // 同事剛換成選單上沒有的人：整列重畫才看得到。
    if (select.value !== owner) return void redrawRow(row);
    select.dataset.current = owner;
    select.disabled = false;
    select.nextElementSibling.textContent = '';
  };
  const save = async (select) => {
    const row = rowOf(select);
    keyed = undefined;
    if (!row || select.value === select.dataset.current) return;
    const key = keyOf(row);
    // 沒存成時選單會退回原本的人，「重試」仍要送當時選的這一位。
    const owner = select.value;
    const chosen = select.selectedOptions[0].textContent;
    const note = select.nextElementSibling;
    // 存的時候選單停用，焦點會掉：掉了才放回去，已經去做別的就不搶。
    const refocus = (part) =>
      (document.activeElement === document.body ||
        document.activeElement === rowNode(key)?.querySelector('select')) &&
      rowNode(key)?.querySelector(part)?.focus({ preventScroll: true });
    select.disabled = true;
    note.textContent = '儲存中…';
    const saved = await ctx.runUiAction({
      about: row.patient?.name ?? '這位客人',
      pendingMessage: '正在記下是誰在追，請稍候。',
      action: guarded(() => reassignContact(ctx.request, row, owner)),
      onSuccess: async () => {
        // 「更多」照樣開著：這時候收起來，下面的人會整排往上跳，正要按的那一顆就跑掉了。
        await refreshContacts(ctx, { force: true });
        showOwner(key);
        // 存好回到「更多」：留在選單上會被當成正在填，背景更新一直等它。
        refocus('[data-contact-more]');
        ctx.message(
          owner === ''
            ? `${row.patient?.name ?? '這位客人'}現在沒人在追。`
            : `${row.patient?.name ?? '這位客人'}由${chosen}追。`,
          'success'
        );
      },
      failureMessage: (error) => `沒有記下：${error.message}`
    });
    showOwner(key);
    if (!saved)
      refocus(
        '[data-contact-more][aria-expanded="false"], [data-contact-rare]:not([hidden]) select'
      );
    if (pendingDraw) redraw();
  };
  section.addEventListener('keydown', (event) => {
    const select = event.target.closest('[data-contact-owner]');
    if (!select) return;
    if (event.key === 'Enter' && select.value !== select.dataset.current) {
      event.preventDefault();
      void save(select);
    } else if (/^(Arrow|Home|End|Page)/.test(event.key)) keyed = select;
  });
  section.addEventListener('pointerdown', () => {
    keyed = undefined;
  });
  section.addEventListener('focusout', (event) => {
    const select = event.target.closest('[data-contact-owner]');
    // 送出時停用選單也會走到這裡：不能再送一次。
    if (select?.disabled) return;
    if (select && select.value !== select.dataset.current) void save(select);
    else if (pendingDraw) window.setTimeout(redraw, 0);
  });
  section.addEventListener('change', (event) => {
    const select = event.target.closest('[data-contact-owner]');
    if (select) {
      if (keyed === select)
        select.nextElementSibling.textContent = '按 Enter 儲存';
      else void save(select);
      return;
    }
    // 回診決定表單：選了「需要回診」才問大概多久以後；選「自己選日期」才出現日期欄。
    const form = event.target.closest('[data-follow-up-form]');
    if (!form) return;
    if (event.target.name === 'status')
      form.querySelector('[data-follow-up-when]').hidden =
        event.target.value !== 'required';
    if (event.target.name === 'wait')
      form.querySelector('[data-follow-up-custom]').hidden =
        event.target.value !== 'custom';
  });

  // 登錄回診：在原地展開表單。
  elements['follow-up-list'].addEventListener('click', (event) => {
    const toggle = event.target.closest('[data-followup-toggle]');
    if (!toggle) return;
    const id = toggle.dataset.followupToggle;
    if (ctx.editingFollowUps.has(id)) ctx.editingFollowUps.delete(id);
    else ctx.editingFollowUps.add(id);
    ctx.render();
    const next = document.querySelector(
      `[data-followup-toggle="${CSS.escape(id)}"], [data-follow-up-edit="${CSS.escape(id)}"]`
    );
    const target = ctx.editingFollowUps.has(id)
      ? document.querySelector(
          `[data-follow-up-form="${CSS.escape(id)}"] select`
        )
      : next;
    if (target instanceof HTMLElement) target.focus({ preventScroll: true });
  });
}

/**
 * 回診決定要多送的欄位：大概多久以後換成的目標日期（P07）。有問題時在畫面上說明並回傳
 * undefined，呼叫端不要送。線上與本機的送出都用這一份。
 */
export function decisionExtras(ctx, form) {
  const data = new FormData(form);
  if (data.get('status') !== 'required') return {};
  const { error, ...target } = followUpTarget({
    schedule: ctx.state.schedule,
    wait: data.get('wait') ?? '',
    customDate: data.get('customDate') ?? '',
    today: taipeiTodayDate()
  });
  // 紅字寫在欄位正下方，不放到畫面上方的訊息列。
  const note = form.querySelector('[data-wait-error]');
  note.hidden = error === undefined;
  note.textContent = error ?? '';
  if (error === undefined) return target;
  (data.get('wait') === 'custom'
    ? form.elements.customDate
    : form.elements.wait
  ).focus();
  return undefined;
}
