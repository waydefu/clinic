// 展開的預約卡片（今天、找預約共用；本週下一片也用這一支）。
//
// 整列鋪滿成一張淡彩卡片：上半是原本那一列（由 admin-view.js 畫），下半是這裡畫的
// 生日、國籍、病歷號、備註與動作。第一次按名字才載入，不佔工作臺首次傳輸量。
//
// 一次只開一張。有沒存的備註、或改期、取消、注意、改回的面板開到一半，就算「沒存」，
// 收起或換別張之前先問。背景重畫清單時，卡片整個節點搬進新的那一列，輸入到一半的
// 字與焦點都留著（keepCardAcross）；換頁、換篩選讓那一列不見時先收著（parked），
// 再打開同一筆就接回來。

import {
  ACTIVE_BOOKING_STATUSES,
  APPOINTMENT_STATUS_LABELS,
  BOOKING_NOTE_TAGS,
  PERMISSIONS
} from './constants.js';
import { isSessionHeld } from './calendar-pilot-authority.js';
import { activateFormPlaceholders } from './form-placeholders.js';
import { icon } from './icons.js';
import { telHref } from './contact-view-model.js';
import { birthDateHasYear, maskIdentityDocument } from './patient-registry.js';
import { scrollToElement, showNow } from './scroll-motion.js';
import { slotHoldHtml } from './slot-hold.js';
import { taipeiDate, taipeiTodayDate } from './taipei-time.js';
import { assertRenderable } from './trusted-html.js';
import {
  appendPhrases,
  escapeHtml,
  phrase,
  phraseBreaks,
  phraseHtml
} from './ui-format.js';
import {
  appointmentTarget,
  notesEditable,
  renderTagPicker,
  waitingFollowUp,
  whatLine
} from './admin-view.js';

/** 「更多」：少用的動作收在裡面，按了在原地展開。樣式在 workbench-daily.css 的 .appt-more。 */
const moreHtml = (inner) =>
  inner === ''
    ? ''
    : `<details class="appt-more" data-card-more><summary class="button appt-card-btn">更多<span class="appt-caret" aria-hidden="true">${icon('chevronDown')}</span></summary><div class="appt-more-list">${inner}</div></details>`;

export const FLAG_REASON_MAX = 40;
/** 代碼與 packages/contracts 的 ArrivalCorrectionReasonSchema 相同。 */
export const REVERT_REASONS = Object.freeze([
  { id: 'arrival_wrong_patient', label: '按錯人' },
  { id: 'arrival_not_yet_here', label: '客人其實還沒到' }
]);

/** 放大到放不下時從「改回」後面換行，不從「還沒到診」中間斷開。 */
const NOT_YET = `<span>${phraseBreaks('改回<wbr>還沒到診')}</span>`;

// 「待櫃台確認」的兩個出口（IDENTITY-REVIEW-EXITS-2026-12-23）。代碼與 packages/contracts
// 的 ResolveIdentityReviewRequestSchema 相同；標示屬於客人，同一位客人的預約一起拿掉。
const identityAction = (outcome, view) => ({
  path: 'identity-review',
  pending: '處理中…',
  working: '正在拿掉「待櫃台確認」，請稍候。',
  done: (who) =>
    `已拿掉${who}的「待櫃台確認」，同一位客人的其他預約也一起拿掉了。`,
  failed: '沒有拿掉「待櫃台確認」',
  body: ({ reasonCode }) => ({ outcome, reasonCode }),
  ...view
});
export const IDENTITY_ACTIONS = Object.freeze({
  identity_other: identityAction('not_same_person', {
    label: '不是同一人',
    conflict: '可能已經有人處理過。如果「待櫃台確認」還在，請找主管。',
    hint: '以前封存的資料裡，沒有一份是這位客人。如果有一份是同一個人，請找主管處理，不要按這個。送出後不能復原。',
    ask: '怎麼確認的？',
    reasons: [
      { id: 'identity_never_visited', label: '客人說以前沒來過' },
      { id: 'identity_details_differ', label: '核對過資料，不是同一人' }
    ],
    submit: '確定不是同一人'
  }),
  identity_deleted: identityAction('old_record_deleted', {
    label: '舊資料已刪除',
    conflict:
      '以前的資料可能還在，或已經有人處理過。如果「待櫃台確認」還在，請找主管。',
    hint: '以前封存的資料已經永久刪除，沒有可以核對的了。',
    ask: '為什麼刪除？',
    reasons: [
      { id: 'identity_deleted_on_request', label: '客人要求刪除' },
      { id: 'identity_deleted_by_clinic', label: '診所整理資料時刪除' }
    ],
    submit: '確定已刪除'
  })
});
const nhiCardAction = (nhiCardMissing, done) => ({
  path: 'nhi-card',
  pending: '處理中…',
  working: '正在更新健保卡註記，請稍候。',
  done,
  failed: '未更新健保卡註記',
  body: () => ({ nhiCardMissing })
});
/** 只有卡片裡按得到的動作怎麼送出：放在這裡，工作臺第一次打開不用下載。 */
export const CARD_PLANS = Object.freeze({
  ...IDENTITY_ACTIONS,
  nhi_card_set: nhiCardAction(true, (who) => `已補記${who} 本次未帶健保卡。`),
  nhi_card_clear: nhiCardAction(
    false,
    (who) => `已拿掉${who} 的未帶健保卡註記。`
  )
});

const NATIONALITY = { domestic: '本國', foreign: '外國' };
const segmenter =
  typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter('zh-Hant', { granularity: 'grapheme' })
    : undefined;
const graphemes = (text) =>
  segmenter === undefined
    ? [...text]
    : [...segmenter.segment(text)].map((part) => part.segment);

const patientOf = (state, appointment) =>
  state.patients.find((item) => item.id === appointment.patientId);

/**
 * 這筆預約在卡片裡看得到哪些動作（純函式；每個角色與狀態的表格測試就測這個）。
 * 照角色與狀態只列能做的；不可逆的（danger）排最後。找預約的列沒有主要動作，
 * 所以 `find` 時卡片也要放。
 */
export function cardActions(
  state,
  appointment,
  { find = false, today = taipeiTodayDate(), now = Date.now() } = {}
) {
  const own = state.session?.permissions ?? [];
  const delegated = state.session?.delegatable ?? [];
  // 管理者與維護者＝握有「刪除預約」權限的人（與刪除、注意標記同一組）。
  const supervisor = own.includes(PERMISSIONS.DELETE_APPOINTMENT);
  const status = appointment.status;
  const open = ACTIVE_BOOKING_STATUSES.includes(status);
  const unstarted =
    status === 'confirmed' || status === 'cancellation_requested';
  const isToday = taipeiDate(appointment.startsAt) === today;
  const decision = state.followUps.find(
    (item) => item.appointmentId === appointment.id
  );
  const waiting = waitingFollowUp(state, appointment, decision);
  const canFollowUp = [...own, ...delegated].includes(
    PERMISSIONS.MANAGE_FOLLOW_UP
  );
  const online = state.online === true;
  const list = [];
  const add = (id, label, mark, extra = {}) =>
    list.push({ id, label, mark, ...extra });

  // 找預約的卡片永遠給「到診」；不是當天時按鈕標成停用並說明原因（visit timing）。
  if (find && unstarted) add('arrive', '到診', 'check');
  if (find && status === 'arrived') add('complete', '完成看診', 'check');
  if (status === 'arrived')
    add(
      'complete_without_card',
      `<span>${phraseBreaks('完成看診（未帶卡）')}</span>`,
      'check'
    );
  if (find && status === 'completed' && decision === undefined && canFollowUp)
    add('follow_up_confirm', '登錄回診', 'refresh');
  if (waiting && canFollowUp) {
    // 和「回診」頁同一組字：約回診、調整、不用回診（卡片上多一個「回診」好分辨）。
    add('follow_up_book', '約回診', 'check');
    add('follow_up_edit', '調整回診', 'refresh');
    add('follow_up_cancel', '不用回診', 'x');
  }
  // 手機的改期放在卡片裡（桌機的在列上）。
  if (unstarted) add('card_reschedule', '改期', 'calendar', { phone: !find });
  if (patientOf(state, appointment)?.phone)
    add('tel', '打電話', 'tel', { phone: true });
  if (unstarted) add('print_intake', '列印到診單', 'print');
  // 注意：只有線上、而且是主管與維護者（與刪除同一組權限）。
  if (online && own.includes(PERMISSIONS.DELETE_APPOINTMENT))
    add(
      appointment.patientFlagged === true ? 'flag_clear' : 'flag_set',
      appointment.patientFlagged === true ? '解除注意' : '加上注意',
      'alert'
    );
  if (online && status === 'arrived' && isToday && supervisor)
    add('revert_arrival', NOT_YET, 'refresh');
  // 完成看診後補記或拿掉（與完成看診同一組權限）。
  if (
    online &&
    status === 'completed' &&
    own.includes(PERMISSIONS.COMPLETE_VISIT)
  )
    if (appointment.nhiCardMissing === true)
      add('nhi_card_clear', '拿掉未帶卡', 'refresh');
    else add('nhi_card_set', '補記未帶卡', 'check');
  // 櫃台、主管與維護者（與改備註同一組）。
  if (
    online &&
    appointment.identityReviewRequired === true &&
    own.includes(PERMISSIONS.CREATE_BOOKING)
  )
    for (const [id, { label }] of Object.entries(IDENTITY_ACTIONS))
      add(id, label, id === 'identity_other' ? 'x' : 'check');
  if (
    online &&
    status === 'no_show' &&
    isToday &&
    own.includes(PERMISSIONS.CORRECT_NO_SHOW)
  )
    add('correct_no_show', '更正爽約', 'refresh');
  // 不可逆的紅字排最後，和一般動作分開（RISK_IDS）。
  // 已到診的，預約開始前先藏著：客人就在這裡，不用寫「開始後才能記」。
  if (unstarted || status === 'arrived')
    add('no_show', '爽約', 'noShow', {
      danger: true,
      whenDue: !unstarted,
      hidden: !unstarted && Date.parse(appointment.startsAt) > now
    });
  if (open) add('cancel', '取消預約', 'can', { danger: true });
  // 櫃台被委派時也能刪，按下去要出示授權碼（D-006；線上沒有委派）。
  if ([...own, ...delegated].includes(PERMISSIONS.DELETE_APPOINTMENT))
    add('delete', '刪除紀錄', 'bin', { danger: true });
  return list;
}

const BLOCKED_WORD = {
  arrived: '已到診',
  completed: '已完成',
  cancelled: '已取消',
  no_show: '已標記爽約'
};
/**
 * 找預約勾選後不能按的原因。`closed`＝狀態不能一起處理的（擋兩顆），`early`＝還沒開始的
 * （只擋爽約；時間規則沒載到是 undefined），`total`＝勾了幾筆。
 */
export function batchWhy(closed, early, total) {
  const words = closed.map(({ status }) => BLOCKED_WORD[status]);
  const [first] = words;
  const both =
    closed.length === 0
      ? ''
      : total > 1
        ? `${[...new Set(words)].map((word) => `${word} ${words.filter((each) => each === word).length} 筆`).join('、')}，不能一起取消或標記爽約。`
        : first === BLOCKED_WORD.arrived
          ? `這筆${first}，要取消或標記爽約請打開它。`
          : `這筆${first}，不能再取消或標記爽約。`;
  const noShow =
    early === undefined
      ? '「標記爽約」目前無法載入，請重新整理後再試。'
      : early.length === 0
        ? ''
        : total > 1
          ? `還沒開始 ${early.length} 筆，不能標記爽約。`
          : '還沒開始的預約不能標記爽約。';
  return { both, noShow };
}

/** 原因寫在按鈕上面，報讀接到被擋住的那一顆。 */
export function drawBatchWhy(elements, closed, early, total) {
  const { both, noShow } = batchWhy(closed, early, total);
  const box = elements['appointment-batch-why'];
  const button = elements['appointment-batch-no-show'];
  box.hidden = button.hidden || both + noShow === '';
  const html = [
    ['batch-why-both', both],
    ['batch-why-no-show', noShow]
  ]
    .filter(([, text]) => text !== '')
    .map(([id, text]) => `<span id="${id}">${text}</span>`)
    .join('');
  // 沒變就不重寫：每分鐘重畫一次，不要重複報讀。
  if (box.innerHTML !== html) box.innerHTML = assertRenderable(html);
  elements['appointment-batch-cancel'].setAttribute(
    'aria-describedby',
    both && 'batch-why-both'
  );
  button.setAttribute(
    'aria-describedby',
    `${both && 'batch-why-both'} ${noShow && 'batch-why-no-show'}`.trim()
  );
}

function factsHtml(state, appointment) {
  const record = patientOf(state, appointment);
  // 生日：新預約只有月日（`--05-20`），換成「5月20日」；舊紀錄可能帶年份，照原樣。
  const birth = !record?.birthDate
    ? ''
    : birthDateHasYear(record.birthDate)
      ? record.birthDate
      : String(record.birthDate)
          .slice(2)
          .split('-')
          .map(Number)
          .map((part, index) => `${part}${index === 0 ? '月' : '日'}`)
          .join('');
  // 國籍先看預約上的（這次到診的事實）；C1 清單不帶病患資料時也要顯示。
  const nationality =
    NATIONALITY[appointment.intakeNationality ?? record?.nationality];
  const rows = [
    ['生日', birth],
    ['國籍', nationality],
    ['身分', appointment.identityReviewRequired === true ? '待櫃台確認' : ''],
    // 證件只存在舊紀錄，遮罩後才顯示。
    [
      '證件',
      record?.nationalId || record?.passportNumber
        ? maskIdentityDocument(record)
        : ''
    ],
    ['病歷號', record?.medicalRecordNumber],
    [
      '健保卡',
      typeof record?.hasNhiCard === 'boolean'
        ? record.hasNhiCard
          ? '預計攜帶'
          : '未登記攜帶'
        : ''
    ]
  ].filter(([, value]) => value !== undefined && value !== '');
  const flag =
    appointment.patientFlagged === true
      ? `<p class="appt-flag"><span class="appt-chip is-attn">注意</span><span>${escapeHtml(appointment.patientFlagReason ?? '沒有寫原因')}</span></p>`
      : '';
  const requested =
    appointment.status === 'cancellation_requested'
      ? `<p class="appt-legacy">這筆原本寫著${phrase('「取消待確認」，')}現在當成${APPOINTMENT_STATUS_LABELS.confirmed}；要取消請按${phrase('「取消預約」。')}</p>`
      : '';
  const message = appointment.patientNote
    ? `<p class="appt-message"><span>客人留言</span>${escapeHtml(appointment.patientNote)}</p>`
    : '';
  const facts = rows
    .map(
      ([name, value]) =>
        `<div><dt>${name}</dt><dd>${escapeHtml(value)}</dd></div>`
    )
    .join('');
  return `${flag}${requested}${facts === '' ? '' : `<dl class="appt-facts">${facts}</dl>`}${message}`;
}

const notesHtml = (appointment) =>
  notesEditable(appointment)
    ? `<div data-client-form class="notes-form appt-notes" data-notes-form="${escapeHtml(appointment.id)}"><span class="appt-notes-label" id="appt-notes-label-${escapeHtml(appointment.id)}">備註</span><fieldset class="tag-picker appt-tags-pick"><legend class="visually-hidden">常用備註（可複選）</legend>${renderTagPicker(appointment.noteTags ?? [], 'notes')}</fieldset><input class="appt-note-input" name="noteText" type="text" maxlength="120" placeholder="自己寫，不寫病情" aria-labelledby="appt-notes-label-${escapeHtml(appointment.id)}" value="${escapeHtml(appointment.noteText ?? '')}"><button class="button button-secondary" type="submit">儲存</button></div>`
    : '';

function actionHtml(state, appointment, action) {
  const id = escapeHtml(appointment.id);
  const mark = `<span aria-hidden="true">${icon(action.mark)}</span>`;
  const cls = `button appt-card-btn${action.danger ? ' is-danger' : ''}${action.phone ? ' is-phone-only' : ''}`;
  if (action.id === 'tel')
    return `<a class="${cls}" href="${escapeHtml(telHref(patientOf(state, appointment).phone))}">${mark}${action.label}</a>`;
  if (action.id === 'card_reschedule')
    return `<button class="${cls}" type="button" data-card-reschedule data-appointment-id="${id}">${mark}${action.label}</button>`;
  if (action.id === 'flag_clear')
    return `<button class="${cls}" type="button" data-patient-flag="clear" data-appointment-id="${id}">${mark}${action.label}</button>`;
  if (action.id.startsWith('follow_up_') && action.id !== 'follow_up_confirm') {
    const hook = {
      follow_up_book: 'data-follow-up-book',
      follow_up_edit: 'data-follow-up-edit',
      follow_up_cancel: 'data-follow-up-cancel'
    }[action.id];
    return `<button class="${cls}" type="button" ${hook}="${id}">${mark}${action.label}</button>`;
  }
  return `<button class="${cls}" type="button" data-appointment-action="${action.id}" data-appointment-id="${id}"${action.whenDue ? ' data-when-due' : ''}${action.hidden ? ' hidden' : ''}>${mark}${action.label}</button>`;
}

const countHtml = (left) => phraseHtml(`還可以寫 ${left} 個字`);
const whoHtml = (name, verb) =>
  `<fieldset class="appt-who"><legend>是誰要${verb}的？</legend><label><input type="radio" name="${name}" value="patient">客人要${verb}的</label><label><input type="radio" name="${name}" value="clinic">診所要${verb}的</label><span class="appt-error" data-card-error role="alert"></span></fieldset>`;

const reasonSelect = (reasons) =>
  `<select name="reason"><option value="">請選擇原因</option>${reasons.map((reason) => `<option value="${reason.id}">${reason.label}</option>`).join('')}</select>`;

const panelsHtml = (appointment) => {
  const id = escapeHtml(appointment.id);
  const close = (label) =>
    `<button class="button button-tertiary" type="button" data-card-panel-close>${label}</button>`;
  return [
    `<div data-client-form class="appt-panel reschedule-form" data-reschedule-form="${id}" hidden><p class="appt-panel-who">改期，原本是：<b data-card-target></b></p>${whoHtml('changeRequestedBy', '改')}<div class="slot-host" data-slot-host="reschedule" role="group" aria-label="改期至"></div><span class="appt-error" data-slot-error role="alert"></span><input type="hidden" name="slotId"><div class="appt-panel-actions"><p data-reschedule-hint><span>還沒選日期<span>，</span></span><span>還沒選是誰要改的</span></p>${close('不改期')}<button class="button button-primary" type="submit">確認改期</button></div></div>`,
    `<div data-client-form class="appt-panel" data-appointment-form="cancel" hidden><p class="appt-panel-who">取消這一筆：<b data-card-target></b></p>${whoHtml('changeRequestedBy', '取消')}<div class="appt-panel-actions"><p data-cancel-hint>還沒選是誰要取消的</p>${close('不要取消')}<button class="button is-danger" type="submit">確認取消</button></div></div>`,
    `<div data-client-form class="appt-panel" data-appointment-form="flag" hidden><p class="appt-hint">櫃台會看到提醒；客人看不到，也不影響預約。</p><label class="appt-flag-field"><span>${phraseBreaks(`寫一句原因（${FLAG_REASON_MAX} 字以內，不要寫病情、診斷、用藥）`)}</span><input name="reason" type="text" autocomplete="off"></label><p class="appt-count" data-card-count>${countHtml(FLAG_REASON_MAX)}</p><span class="appt-error" data-card-error role="alert"></span><div class="appt-panel-actions">${close('先不加')}<button class="button button-primary" type="submit">加上注意</button></div></div>`,
    ...Object.entries(IDENTITY_ACTIONS).map(
      ([kind, { hint, ask, reasons, submit }]) =>
        `<div data-client-form class="appt-panel" data-appointment-form="${kind}" hidden><p class="appt-hint">${hint}</p><label class="appt-revert-field">${ask}${reasonSelect(reasons)}</label><span class="appt-error" data-card-error role="alert"></span><div class="appt-panel-actions">${close('先不處理')}<button class="button button-primary" type="submit">${submit}</button></div></div>`
    ),
    `<div data-client-form class="appt-panel" data-appointment-form="revert" hidden><p class="appt-hint">${phraseHtml('這一筆會變回還沒到診，預約時間不變；客人到了再按一次「到診」。')}</p><label class="appt-revert-field"><span>${phraseBreaks('為什麼要<wbr>改回<wbr>還沒到診？')}</span>${reasonSelect(REVERT_REASONS)}</label><span class="appt-error" data-card-error role="alert"></span><div class="appt-panel-actions">${close('不改回')}<button class="button button-primary" type="submit">${NOT_YET}</button></div></div>`
  ].join('');
};

const PRIMARY_IDS = new Set(['arrive', 'complete', 'follow_up_confirm']);
const RISK_IDS = new Set(['no_show', 'cancel']);

/**
 * 主要動作（到診、完成看診、登錄回診）放卡片上緣右側；處理「待櫃台確認」的放在那一行
 * 字的下面；其餘在下面一排。
 */
function actionParts(state, appointment, options) {
  const list = cardActions(state, appointment, options);
  const html = (items) =>
    items.map((action) => actionHtml(state, appointment, action)).join('');
  const identity = html(list.filter(({ id }) => id in IDENTITY_ACTIONS));
  // 「預約開始後才能標記爽約」接在爽約按鈕後面，所以爽約自己一格。
  const risk = list
    .filter(({ id }) => RISK_IDS.has(id))
    .map((action) => `<span>${actionHtml(state, appointment, action)}</span>`)
    .join('');
  return {
    primary: html(list.filter(({ id }) => PRIMARY_IDS.has(id))),
    facts: `${factsHtml(state, appointment)}${identity === '' ? '' : `<div class="appt-identity">${identity}</div>`}`,
    // 刪除收在「更多」裡，不和「取消預約」排在一起：兩個長得像，按錯就回不來。
    rest: `${html(
      list.filter(
        ({ id }) =>
          !PRIMARY_IDS.has(id) &&
          !RISK_IDS.has(id) &&
          !(id in IDENTITY_ACTIONS) &&
          id !== 'delete'
      )
    )}${risk === '' ? '' : `<div class="appt-risk">${risk}</div>`}${moreHtml(html(list.filter(({ id }) => id === 'delete')))}`
  };
}

/** 卡片下半的內容。 */
export function renderCardBody(state, appointment, options = {}) {
  const {
    primary,
    facts,
    rest: actions
  } = actionParts(state, appointment, options);
  const id = escapeHtml(appointment.id);
  return `<div class="appt-detail" id="appt-detail-${id}" role="group" aria-label="預約內容"><p class="appt-updated" data-card-updated role="status" hidden></p><div class="appt-primary" data-card-primary>${primary}</div><p class="appt-what-line">${escapeHtml([whatLine(appointment), patientOf(state, appointment)?.phone].filter(Boolean).join('　'))}</p><div class="appt-facts-host" data-card-facts>${facts}</div>${notesHtml(appointment)}<div class="appt-actions" data-card-actions>${actions}</div>${panelsHtml(appointment)}</div>`;
}

// 被別人改過要看得出來：只比這幾個會讓卡片內容不同的欄位。第一行是預約本身，
// 第二行是回診決定（JSON 裡沒有換行字元，可以用換行分開）。
const signature = (state, appointment) => {
  const decision = state.followUps?.find(
    (item) => item.appointmentId === appointment.id
  );
  return `${JSON.stringify([
    appointment.status,
    appointment.startsAt,
    // 空的備註：剛存好時是空清單、空字，重讀回來是沒有這兩欄。兩種是同一件事。
    [...(appointment.noteTags ?? [])].sort(),
    (appointment.noteText ?? '').trim(),
    appointment.patientFlagged === true,
    appointment.patientFlagReason,
    appointment.consultant?.consultantId,
    appointment.identityReviewRequired === true,
    appointment.nhiCardMissing === true
  ])}\n${JSON.stringify([
    decision?.status,
    decision?.scheduledAppointmentId,
    decision?.current
  ])}`;
};
// 這台自己建立的預約。
const booked = new Set();
/** 剛約成一筆；約的是回診時，重讀後才會出現在來源那一筆的回診決定上。 */
export const noteOwnBooking = (id) => booked.add(id);
// 只差「這是不是最新的指示」，或剛約好的回診是這台自己約的：按鈕要換，但沒有人改過
// 這筆，不用提醒。原本就約好的那一筆不見了，是別人取消的，照常提醒。
const sameWords = (now, before) => {
  const [booking, decision] = now.split('\n');
  const [oldBooking, oldDecision] = before.split('\n');
  const [status, visit] = JSON.parse(decision);
  const [oldStatus, oldVisit] = JSON.parse(oldDecision);
  return (
    booking === oldBooking &&
    status === oldStatus &&
    (visit === oldVisit || (oldVisit === null && booked.has(visit)))
  );
};
const bookingPart = (seen) => seen.slice(0, seen.indexOf('\n'));

let current;
// 那一列不見時還沒存的卡片：預約編號 → { detail 整張卡片, seen 收著時預約的樣子 }。
const parked = new Map();
// 那一列不在畫面上了（換頁、換篩選、清空另一張清單）：沒存的先收著，其餘丟掉。
function park() {
  document.removeEventListener('keydown', onKey);
  const { id, detail, deps, seen } = current;
  current = undefined;
  detail.remove();
  const state = deps.getState();
  const appointment = state.appointments.find((item) => item.id === id);
  if (!unsaved(detail) || appointment === undefined) return;
  const own = deps.own?.() === true;
  // 自己剛送出的寫入讓那一列換了位置：再打開時不說改過了。送出的那張稍後會整張
  // 丟掉，也不先說「幫你留著」。
  parked.set(id, {
    detail,
    seen: own ? noteSettled(detail, state, appointment) : seen
  });
  if (!own) deps.parked?.(id);
}
/** 要丟的卡片（已經確認或已經送出）：不收著。 */
function discard() {
  document.removeEventListener('keydown', onKey);
  current.detail.remove();
  current = undefined;
}
function live() {
  // 登入過期、整個工作臺先收在記憶體裡（session-hold.js）不是換頁：卡片照樣開著。
  if (current !== undefined && !current.row.isConnected && !isSessionHeld())
    park();
  return current;
}
export const openCardId = () => live()?.id;
/** 開著的卡片在哪一頁。 */
export const openCardPanel = () =>
  live()?.row.closest('[data-workspace-panel]')?.id;

/** 登出、換帳號：填到一半的內容不留給下一個人。 */
export function forgetCards() {
  parked.clear();
  if (current === undefined) return;
  document.removeEventListener('keydown', onKey);
  current.detail.remove();
  setOpen(current.row, false);
  current = undefined;
}

/** 卡片裡有沒有還沒存的東西：面板開著，或備註欄與勾選跟原本不同。 */
export const isCardDirty = () =>
  live() !== undefined && unsaved(current.detail);
function unsaved(detail) {
  if (detail.querySelector('.appt-panel:not([hidden], [data-sent])') !== null)
    return true;
  return notesTyped(detail);
}
/**
 * 伺服器收下了，畫面還在等手放開：先記成存好了，那一下 click 換到別張卡片時才不會問
 * 「還有還沒存的內容」。`note` 是送出的備註：之後又改過的欄位照樣算還沒存。
 */
export function markSent(inside, note) {
  inside.closest('.appt-panel')?.setAttribute('data-sent', '');
  if (note === undefined) return;
  for (const field of inside.querySelectorAll('input'))
    if (field.type === 'checkbox')
      field.defaultChecked = note.noteTags.includes(field.value);
    else field.defaultValue = note.noteText;
}
const notesTyped = (detail) =>
  [...detail.querySelectorAll('.notes-form input')].some((field) =>
    field.type === 'checkbox'
      ? field.checked !== field.defaultChecked
      : field.value !== field.defaultValue
  );

/**
 * 備註欄的「原狀」一律是系統裡存著的那一份：沒動過的欄位跟著換，打到一半的留著，
 * 所以沒按「儲存」的字不會因為做了別的動作就被當成已存。存的時候會去掉前後空白，
 * 只差空白就算存好了。回傳還有沒有沒存的。
 */
function noteSync(detail, appointment) {
  const text = appointment.noteText ?? '';
  for (const field of detail.querySelectorAll('.notes-form input')) {
    if (field.type === 'checkbox') {
      const touched = field.checked !== field.defaultChecked;
      field.defaultChecked = (appointment.noteTags ?? []).includes(field.value);
      if (!touched) field.checked = field.defaultChecked;
    } else {
      const touched = field.value !== field.defaultValue;
      field.defaultValue = text;
      if (!touched || field.value.trim() === text.trim()) field.value = text;
    }
  }
  const typed = notesTyped(detail);
  // 沒有要選的了（存好了，或跟現在的一樣）：那一段收掉。
  if (!typed) detail.querySelector('.appt-notes-taken')?.remove();
  return typed;
}
/** 這張備註表單是照哪一份填的：欄位的「原狀」（見 noteSync）。 */
export const notesSeen = (form) => ({
  noteTags: [...form.querySelectorAll('input[type="checkbox"]')]
    .filter((field) => field.defaultChecked)
    .map((field) => field.value),
  noteText: form.querySelector('.appt-note-input').defaultValue
});
/** 兩份備註一樣不一樣：標籤不分先後，前後空白不算。 */
export const sameNote = (a, b) =>
  JSON.stringify([
    [...(a.noteTags ?? [])].sort(),
    (a.noteText ?? '').trim()
  ]) ===
  JSON.stringify([[...(b.noteTags ?? [])].sort(), (b.noteText ?? '').trim()]);
/** 換上現在的備註，並回傳這筆預約現在的樣子。 */
function noteSettled(detail, state, appointment) {
  noteSync(detail, appointment);
  return signature(state, appointment);
}
const noteWords = ({ noteTags = [], noteText = '' }) =>
  [
    ...BOOKING_NOTE_TAGS.filter(({ id }) => noteTags.includes(id)).map(
      ({ label }) => label
    ),
    noteText
  ]
    .filter(Boolean)
    .join('、');
/**
 * 儲存被退回，因為別人先改了備註：把別人的備註（重讀到的 `fresh`）換成表單的「原
 * 狀」，自己送出的整份留著，問員工要留哪一份。不換原狀的話，再按幾次都會被退回。只換
 * 備註，其他欄位等背景更新。回傳要寫在結果訊息的那一句。
 */
export function notesTaken(id, fresh) {
  if (fresh === undefined)
    return '備註還沒存：別人剛改過，但現在讀不到最新的內容。請稍後再按一次「儲存」。';
  // 等的時候卡片收起來了：再打開時 catchUp 會說。
  const card = live();
  if (card?.id !== id) return undefined;
  const state = card.deps.getState();
  const appointment = state.appointments.find((item) => item.id === id);
  const form = card.detail.querySelector('.appt-notes');
  if (appointment === undefined || form === null) return undefined;
  appointment.noteTags = fresh.noteTags;
  appointment.noteText = fresh.noteText;
  const mine = [...form.querySelectorAll('input')].map((field) => [
    field,
    field.checked,
    field.value
  ]);
  const typed = noteSync(card.detail, appointment);
  // 兩份擇一：沒動過的標籤也照自己送出的，不混進別人的。
  if (typed)
    for (const [field, checked, value] of mine)
      if (field.type === 'checkbox') field.checked = checked;
      else field.value = value;
  card.seen = signature(state, appointment);
  // 上面那句說的是更早的一次，留著會互相矛盾。
  card.detail.querySelector('[data-card-updated]').hidden = true;
  const words = noteWords(appointment);
  const changed = `別人剛把備註${words === '' ? '清空了' : `改成「${words}」`}`;
  form.querySelector('.appt-notes-taken')?.remove();
  // 標記是固定的，別人寫的內容由 phraseHtml 跳脫。
  form.insertAdjacentHTML(
    'beforeend',
    assertRenderable(
      '<div class="appt-notes-taken"><p class="appt-updated"></p><div class="appt-notes-choice"><button class="button button-secondary" type="submit">照我打的存</button><button class="button button-tertiary" type="button" data-notes-theirs>用別人改的</button></div></div>'
    )
  );
  const taken = form.querySelector('.appt-notes-taken');
  taken.querySelector('p').innerHTML = assertRenderable(
    phraseHtml(
      `${changed}。${typed ? '你打的還在，還沒存，要留哪一份？' : '已經換成他的。'}`
    )
  );
  if (!typed) taken.querySelector('.appt-notes-choice').remove();
  showNow(taken);
  return typed
    ? `備註還沒存：${changed}。請在卡片上選要留哪一份。`
    : `備註沒有存：${changed}，已經換成他的。`;
}
const notePart = (seen) =>
  JSON.stringify(JSON.parse(bookingPart(seen)).slice(2, 4));

/**
 * 卡片打開（或收著）的期間這一筆變了：動作與資料換成最新的，備註照 noteSync，並在
 * 卡片上方寫明。`said` 是一般的那一句；自己剛送出的不用說，傳空字串。
 */
function catchUp(detail, row, state, appointment, seen, said) {
  const now = signature(state, appointment);
  drawActions(detail, row, state, appointment);
  const locked = !notesEditable(appointment);
  const notes = detail.querySelector('.appt-notes');
  // 內容沒變，備註欄該在就在、該收就收：不用動。
  if (now === seen && locked === (notes === null)) return now;
  const note = detail.querySelector('[data-card-updated]');
  // 取消或爽約之後被更正回來：備註欄跟著回來，「不能再改」那句收掉。
  if (!locked && notes === null) {
    note.hidden = true;
    detail
      .querySelector('[data-card-actions]')
      .insertAdjacentHTML(
        'beforebegin',
        assertRenderable(notesHtml(appointment))
      );
    activateFormPlaceholders(detail);
  }
  const typed = noteSync(detail, appointment);
  let text = sameWords(now, seen) ? '' : said;
  if (locked) notes?.remove();
  if (typed && locked) {
    text = '這筆預約已取消或爽約，備註不能再改；剛才打的備註沒有存。';
  } else if (typed && notePart(now) !== notePart(seen)) {
    const words = noteWords(appointment);
    // 先前問「要留哪一份」說的是更早的內容，收掉，改用這一句。
    notes?.querySelector('.appt-notes-taken')?.remove();
    text = `備註${words === '' ? '剛被清空' : `剛被改成「${words}」`}。你打的還沒存，按「儲存」會換掉它。`;
  }
  if (text !== '') {
    note.innerHTML = assertRenderable(phraseHtml(text));
    note.hidden = false;
  }
  return now;
}

function setOpen(row, open) {
  row.classList.toggle('is-open', open);
  for (const button of row.querySelectorAll('[data-appointment-open]'))
    if (button.localName === 'button') {
      button.setAttribute('aria-expanded', String(open));
      // 找預約的按鈕：開著就寫「收起」（與本週頁同一個說法）。
      if (button.classList.contains('appt-open')) {
        button.textContent = open ? '收起' : '打開';
        button.setAttribute(
          'aria-label',
          `${open ? '收起' : '打開'} ${button.dataset.who ?? ''} 的預約`
        );
      }
    }
}

function onKey(event) {
  if (
    event.key !== 'Escape' ||
    event.defaultPrevented ||
    current === undefined ||
    event.target.closest?.('dialog') !== null
  )
    return;
  event.preventDefault();
  void closeAppointmentCard();
}

/**
 * 收起卡片；有沒存的內容先問（force 略過）。回傳 true＝收起了。`only`：只收這一筆的
 * 卡片——送出後才收的地方要帶，等回應時員工可能已經打開別人的卡片在填。
 * @param {{ force?: boolean, only?: string, restoreFocus?: boolean }} [options]
 */
export async function closeAppointmentCard({
  force = false,
  only,
  restoreFocus = true
} = {}) {
  // 送出成功後收這一張：重畫時若已經先收著了，一起丟掉，再打開不會看到舊的面板。
  if (force && only !== undefined) parked.delete(only);
  if (live() === undefined || (only !== undefined && current.id !== only))
    return true;
  if (!force && isCardDirty()) {
    const { id, deps } = current;
    const keep = await current.deps.confirm(
      '這張卡片有還沒存的內容，收起來就會不見。',
      {
        title: '收起來嗎？',
        confirmLabel: '不存，收起來',
        cancelLabel: '繼續填',
        danger: true
      }
    );
    if (!keep) return false;
    // 確認框開著的時候那一列可能已經重畫掉、換了頁：說了要丟，就不收著。
    if (parked.delete(id)) deps.dropped?.(id);
    if (current === undefined || current.id !== id) return true;
    if (!current.row.isConnected) {
      discard();
      return true;
    }
  }
  const { row, detail } = current;
  const hadFocus = detail.contains(document.activeElement);
  current = undefined;
  document.removeEventListener('keydown', onKey);
  detail.remove();
  setOpen(row, false);
  const opener = row.querySelector('button[data-appointment-open]');
  if (restoreFocus && (hadFocus || document.activeElement === document.body))
    opener?.focus({ preventScroll: true });
  return true;
}

const clearError = (panel) => {
  for (const error of panel.querySelectorAll('.appt-error'))
    error.textContent = '';
};

/**
 * 面板接在按到的那一顆下面：列上的「改期」放卡片最上面；卡片裡的放在那一排按鈕後面
 * （手機一排兩顆，後面還有別的）。
 */
function placePanel(detail, panel, opener) {
  const host = detail.querySelector('[data-card-actions]');
  if (host.contains(opener)) {
    const cells = [...host.children].filter((cell) => cell !== panel);
    const at = cells.findIndex((cell) => cell.contains(opener));
    // 那個動作已經不能做了（狀態換了）：放在整排後面。
    if (at === -1) return void host.append(panel);
    const { bottom } = cells[at].getBoundingClientRect();
    const next = cells.find(
      (cell, index) =>
        index > at && cell.getBoundingClientRect().top >= bottom - 1
    );
    host.insertBefore(panel, next ?? null);
  } else if (detail.contains(opener))
    opener.closest('.appt-detail > *').after(panel);
  else detail.firstElementChild.after(panel);
}
const OPENERS = {
  cancel: 'cancel',
  flag: 'flag_set',
  revert: 'revert_arrival'
};
const openerOf = (panel) => {
  const kind = panel.dataset.appointmentForm;
  return kind === undefined
    ? '[data-card-reschedule]'
    : `[data-appointment-action="${OPENERS[kind]}"]`;
};

/** 改期還缺什麼：漏的那一欄旁邊寫紅字，焦點帶到第一個漏的；都填好才回傳 true。 */
function rescheduleReady(panel) {
  const who = panel.querySelector('input:checked') !== null;
  const slot = panel.elements.slotId.value !== '';
  const host = panel.querySelector('[data-slot-host]');
  const dayPicked =
    host.querySelector('[data-slot-day][aria-pressed="true"]') !== null;
  const error = panel.querySelector('[data-slot-error]');
  if (!who)
    panel.querySelector('[data-card-error]').textContent =
      '請先選是客人要改，還是診所要改。';
  if (!slot) {
    // 日期在月曆上半、時間在下半：紅字放在漏的那一頭。
    if (dayPicked) host.after(error);
    else host.before(error);
    error.textContent = dayPicked ? '請先選時間。' : '請先選日期。';
  }
  const missed = !who
    ? panel.querySelector('input[type="radio"]')
    : slot
      ? null
      : (host.querySelector(
          dayPicked ? '[data-select-slot]' : '[data-slot-day][tabindex="0"]'
        ) ?? host.querySelector('button'));
  missed?.focus();
  if (who && !slot) showNow(error);
  return who && slot;
}

/** 收起面板並清掉填過的內容：沒清掉會算成還沒存，擋住背景更新。 */
function resetPanel(panel) {
  panel.hidden = true;
  clearError(panel);
  // 月曆的年份與月份不是填的東西：清掉會變成一格空白。
  for (const field of panel.querySelectorAll(
    'input, select:not([data-sc-month])'
  ))
    if (field.type === 'radio') field.checked = false;
    else if (field.localName !== 'input' || field.type !== 'hidden')
      field.value = '';
  const count = panel.querySelector('[data-card-count]');
  if (count !== null)
    count.innerHTML = assertRenderable(countHtml(FLAG_REASON_MAX));
  // 清掉了，「還沒選…」那一句要跟著改。
  panel.dispatchEvent(new Event('change'));
}

/** 收起面板，焦點還給打開卡片的按鈕。 */
export function closePanel(panel) {
  resetPanel(panel);
  const opener = current?.opener;
  // 從「更多」裡打開的：選單已經收起來，焦點回到「更多」。
  const more = opener?.closest('details:not([open])')?.firstElementChild;
  (opener?.isConnected
    ? (more ?? opener)
    : current?.row.querySelector('button')
  )?.focus({ preventScroll: true });
}

function wire(detail, deps) {
  // 補好了，那一欄的紅字就收掉。
  detail.addEventListener('change', (event) => {
    const who = event.target.closest('.appt-who');
    if (who !== null) clearError(who);
  });
  detail.addEventListener('click', (event) => {
    if (event.target.closest('[data-slot-day], [data-select-slot]') !== null)
      detail.querySelector('[data-slot-error]').textContent = '';
    if (event.target.closest('[data-notes-theirs]') !== null) {
      for (const field of detail.querySelectorAll('.notes-form input'))
        if (field.type === 'checkbox') field.checked = field.defaultChecked;
        else field.value = field.defaultValue;
      detail.querySelector('.appt-notes-taken').remove();
      detail.querySelector('.appt-note-input').focus({ preventScroll: true });
      return;
    }
    if (event.target.closest('[data-card-panel-close]') === null) return;
    closePanel(event.target.closest('.appt-panel'));
  });
  detail.addEventListener('input', (event) => {
    if (event.target.name !== 'reason' || event.target.localName !== 'input')
      return;
    const parts = graphemes(event.target.value);
    if (parts.length > FLAG_REASON_MAX)
      event.target.value = parts.slice(0, FLAG_REASON_MAX).join('');
    const left = FLAG_REASON_MAX - Math.min(parts.length, FLAG_REASON_MAX);
    detail.querySelector('[data-card-count]').innerHTML = assertRenderable(
      countHtml(left)
    );
  });
  // 改期、取消、注意、改回送出後卡片會收起來：備註還沒存就先停下來說，不要一起丟掉。
  detail.addEventListener('submit', (event) => {
    const panel = event.target.closest('.appt-panel');
    if (panel === null || !notesTyped(detail)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    panel.querySelector('[data-card-error]').textContent =
      '備註還沒存。請先按備註的「儲存」，或改回原本的，再送出這裡。';
    detail.querySelector('.appt-note-input').focus();
  });
  // 沒填完就停在這裡；填好的由 admin-bootstrap.js 送出。
  detail.addEventListener('submit', (event) => {
    const panel = event.target.closest('[data-reschedule-form]');
    if (panel === null) return;
    clearError(panel);
    if (rescheduleReady(panel)) return;
    event.preventDefault();
    event.stopPropagation();
  });
  detail.addEventListener('submit', async (event) => {
    const form = event.target.closest('[data-appointment-form]');
    if (form === null) return;
    event.preventDefault();
    const kind = form.dataset.appointmentForm;
    const id = current.id;
    const data = new FormData(form);
    const error = (text, field) => {
      form.querySelector('[data-card-error]').innerHTML = assertRenderable(
        phraseHtml(text)
      );
      (field ?? form.querySelector('input, select'))?.focus();
    };
    clearError(form);
    let payload;
    if (kind === 'cancel') {
      if (data.get('changeRequestedBy') === null)
        return error('請先選是客人要取消，還是診所要取消。');
      payload = { changeRequestedBy: data.get('changeRequestedBy') };
    } else if (kind === 'flag') {
      const reason = String(data.get('reason') ?? '').trim();
      if (reason === '' || graphemes(reason).length > FLAG_REASON_MAX)
        return error(`請寫一句原因（1 到 ${FLAG_REASON_MAX} 個字）。`);
      payload = { reason };
    } else {
      if (!data.get('reason')) return error('請選一個原因。');
      payload = { reasonCode: data.get('reason') };
    }
    const done = await deps.run(kind, id, payload, event.submitter);
    if (done) await closeAppointmentCard({ force: true, only: id });
  });
}

/** 資料與動作換成這筆預約現在的樣子；備註與打開的面板不動。 */
function drawActions(detail, row, state, appointment) {
  const parts = actionParts(state, appointment, {
    find: row.classList.contains('is-find')
  });
  detail.querySelector('[data-card-facts]').innerHTML = assertRenderable(
    parts.facts
  );
  // 「更多」開著的時候重畫，照樣開著。
  const host = detail.querySelector('[data-card-actions]');
  const more = host.querySelector('[data-card-more]')?.open === true;
  // 接在按鈕下面的面板在這一排裡面：先移開，換好再接回去，填到一半的才留著。
  const panels = host.querySelectorAll('.appt-panel');
  detail.append(...panels);
  host.innerHTML = assertRenderable(parts.rest);
  for (const panel of panels)
    if (!panel.hidden)
      placePanel(detail, panel, host.querySelector(openerOf(panel)) ?? host);
  if (more) host.querySelector('[data-card-more]')?.setAttribute('open', '');
  detail.querySelector('[data-card-primary]').innerHTML = assertRenderable(
    parts.primary
  );
  // 標示已經拿掉（重試成功，或從同一位客人的另一筆處理好了）：面板不能再送出。
  if (appointment.identityReviewRequired !== true)
    for (const kind of Object.keys(IDENTITY_ACTIONS))
      resetPanel(detail.querySelector(`[data-appointment-form="${kind}"]`));
  nameTargets(detail, state, appointment);
}

/** 取消、改期的面板寫明是哪一位、哪一天幾點；別人改過時間要跟著換。 */
function nameTargets(detail, state, appointment) {
  for (const target of detail.querySelectorAll('[data-card-target]')) {
    target.textContent = '';
    appendPhrases(target, appointmentTarget(state, appointment.id));
  }
}

/**
 * 在這一列原地展開成卡片。`deps`：getState()、confirm()、run(kind, id, payload,
 * control)（取消、注意、改回的送出）、mountReschedule(form, id)、cover（黏住的結果訊息）、
 * parked(id)（沒存的卡片先收著時告訴員工）、dropped(id)（先收著的又說不要了）。
 * 傳入的 row 只要是帶 data-appointment-card 的元素。
 */
export async function openAppointmentCard(row, appointment, deps) {
  if (live()?.row === row) return true;
  if (!(await closeAppointmentCard())) return false;
  const state = deps.getState();
  const kept = parked.get(appointment.id);
  let detail = kept?.detail;
  if (detail === undefined) {
    const holder = document.createElement('div');
    holder.innerHTML = assertRenderable(
      renderCardBody(state, appointment, {
        find: row.classList.contains('is-find')
      })
    );
    detail = holder.firstElementChild;
    activateFormPlaceholders(detail);
    nameTargets(detail, state, appointment);
    wire(detail, deps);
  } else {
    parked.delete(appointment.id);
    catchUp(
      detail,
      row,
      state,
      appointment,
      kept.seen,
      '這筆預約在收起來的時候改過了，已更新成最新的內容。'
    );
  }
  row.append(detail);
  setOpen(row, true);
  current = {
    row,
    id: appointment.id,
    detail,
    deps,
    seen: signature(state, appointment)
  };
  document.addEventListener('keydown', onKey);
  // 標題列（上半那一列）留在畫面內；卡片比畫面高時對齊上緣。手機的卡片比較長，底下又有
  // 導覽列：沒有整張看得到就對齊上緣，打開的就是眼前這一筆。
  const { top, bottom, height } = row.getBoundingClientRect();
  const phone = window.matchMedia('(max-width: 48rem)').matches;
  const room = window.innerHeight * 0.8;
  const start = height > room || (phone && (top < 0 || bottom > room));
  scrollToElement(row, start ? 'start' : 'nearest', deps.cover);
  return true;
}

/** 開某個面板（改期、取消、注意、改回）；卡片沒開就先開。 */
export async function showCardPanel(kind, opener) {
  if (live() === undefined) return undefined;
  const form = current.detail.querySelector(
    kind === 'reschedule'
      ? '[data-reschedule-form]'
      : `[data-appointment-form="${kind}"]`
  );
  if (form === null) return undefined;
  for (const panel of current.detail.querySelectorAll('.appt-panel'))
    panel.hidden = panel !== form;
  form.removeAttribute('data-sent');
  // 收起「更多」：不讓「刪除紀錄」緊貼在表單上面，手機上會按錯。
  current.detail.querySelector('[data-card-more]')?.removeAttribute('open');
  clearError(form);
  current.opener = opener;
  placePanel(current.detail, form, opener);
  const host = form.querySelector('[data-slot-host]:empty');
  if (host !== null) {
    // 月曆還沒載好就先留好高度：下面捲到定位之後，頁面不再動。
    const state = current.deps.getState();
    const appointment = state.appointments.find(
      (item) => item.id === current.id
    );
    host.innerHTML = assertRenderable(
      slotHoldHtml(state, appointment.bookingKind, {
        original: taipeiDate(appointment.startsAt)
      })
    );
    current.deps.mountReschedule(form, current.id);
  }
  showNow(form);
  // 第一次改期由月曆接手焦點；先放進表單，就分不出是不是人自己點的。
  if (host === null)
    form.querySelector('input:not([type="hidden"]), select')?.focus({
      preventScroll: true
    });
  return form;
}

const FOCUSABLE = 'input, select, button, a, summary';
function describeFocus(detail) {
  const field = /** @type {HTMLInputElement} */ (document.activeElement);
  if (!detail.contains(field)) return undefined;
  const all = [...detail.querySelectorAll(FOCUSABLE)];
  return {
    index: all.indexOf(field),
    start: field.selectionStart ?? undefined,
    end: field.selectionEnd ?? undefined
  };
}

/**
 * 自己的寫入剛完成。卡片開在沒顯示的面板上時，這次不會重畫（只畫顯示中的面板），
 * 要等切回那一頁才重畫，那時已經不算自己的寫入；先記下寫入後的內容，那次重畫對得上
 * 就不說「被別人改過」（畫面驗收 12/18：在回診頁登錄後切回找預約，卡片誤報）。
 * 只放過回診決定的變化：預約本身也變了，是別人的修改一起讀回來了（背景同步、另一個
 * 分頁），照常提醒並換上最新的備註，免得按「儲存」洗掉別人寫的（審查 12/18）。
 */
export function noteOwnWrite() {
  if (current === undefined) return;
  const state = current.deps.getState();
  const appointment = state?.appointments?.find(
    (item) => item.id === current.id
  );
  const now =
    appointment === undefined ? undefined : signature(state, appointment);
  current.own =
    now !== undefined &&
    now !== current.seen &&
    bookingPart(now) === bookingPart(current.seen)
      ? now
      : undefined;
}

/**
 * 重畫清單（redraw）時讓打開的卡片跟著活下來：卡片節點搬進新的那一列，輸入到一半的
 * 字、勾選與焦點都不動；那筆被別人改過，在卡片內寫明並更新動作與資料。
 * `own`＝這次重畫是自己剛送出的結果，不算別人改的；內容和 noteOwnWrite 記下的一樣（sameWords）也算。
 */
export function keepCardAcross(container, redraw) {
  if (live() === undefined || !container.contains(current.row)) {
    // 卡片在另一張清單上（或沒有卡片），這邊照常重畫。
    redraw();
    return;
  }
  const { detail, deps } = current;
  const focus = describeFocus(detail);
  const before = current.row.contains(document.activeElement)
    ? /** @type {HTMLElement} */ (document.activeElement)
    : undefined;
  const label = before?.dataset?.appointmentAction;
  redraw();
  const state = deps.getState();
  const appointment = state.appointments.find((item) => item.id === current.id);
  const row = container.querySelector(
    `[data-appointment-card="${CSS.escape(current.id)}"]`
  );
  // 這一筆被篩掉、換頁或已刪除：卡片收起來。
  if (row === null || appointment === undefined) return park();
  current.row = row;
  row.append(detail);
  setOpen(row, true);
  const now = signature(state, appointment);
  if (now !== current.seen) {
    // 切回來之前背景可能已經重讀過，只多了「這是最新的指示」，一樣是自己寫的。
    const own =
      deps.own?.() === true ||
      (current.own !== undefined && sameWords(now, current.own));
    current.own = undefined;
    current.seen = catchUp(
      detail,
      row,
      state,
      appointment,
      current.seen,
      own ? '' : '這筆預約剛被別人改過，已更新成最新的內容。'
    );
  }
  if (focus !== undefined) {
    const target = [...detail.querySelectorAll(FOCUSABLE)][focus.index];
    target?.focus({ preventScroll: true });
    if (focus.start !== undefined && target?.setSelectionRange)
      target.setSelectionRange(focus.start, focus.end);
  } else if (before !== undefined && !before.isConnected) {
    (label === undefined
      ? row.querySelector('button[data-appointment-open]')
      : row.querySelector(`[data-appointment-action="${label}"]`)
    )?.focus({ preventScroll: true });
  }
}
