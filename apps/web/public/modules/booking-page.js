import { SLOT_MINUTE_MARKS } from '../vendor/domain/schedule.js';
import { datedLabel, renderTagPicker } from './admin-view.js';
import {
  BOOKABLE_ITEMS,
  BOOKING_KIND_LABELS,
  MAX_BOOKING_ITEMS,
  NOTICE_CHANNELS,
  PERMISSIONS
} from './constants.js';
import {
  followUpQueues,
  itemNames,
  noticeMemory
} from './contact-view-model.js';
import { phoneError, phoneHint, upsertPatient } from './patient-registry.js';
import { hasPermission } from './permissions.js';
import { styleWhenFree } from './press.js';
import { moveTo, scrollToElement } from './scroll-motion.js';
import { dayText, slotWhen } from './slot-calendar.js';
import { slotHoldHtml } from './slot-hold.js';
import { renderTagOptions } from './tag-picker.js';
import { taipeiDate } from './taipei-time.js';
import { assertRenderable } from './trusted-html.js';
import {
  dayLabel,
  escapeHtml,
  formatTime,
  phrase,
  phraseBreaks,
  phraseHtml
} from './ui-format.js';

/**
 * 建立預約頁：打開這一頁才載入程式與樣式（同回診頁、設定頁）。
 *
 * `ctx` 是 admin-bootstrap 交進來的狀態與動作，`ctx.state` 是 getter，永遠讀到最新。
 * 表單的骨架寫在 index.html；膠囊選項底層是原生的 radio／checkbox，由這裡補上。
 */

let styles;
export function loadBookingStyles(documentRef = globalThis.document) {
  styles ??= requestStyles(documentRef).catch((error) => {
    styles = undefined;
    throw error;
  });
  return styles;
}

function requestStyles(documentRef) {
  const stylesheet = documentRef.createElement('link');
  stylesheet.rel = 'stylesheet';
  stylesheet.href = '../workbench-booking.css';
  styleWhenFree(stylesheet);
  return new Promise((resolve, reject) => {
    stylesheet.addEventListener('load', () => resolve(), { once: true });
    stylesheet.addEventListener(
      'error',
      () => {
        stylesheet.remove();
        reject(new Error('建立預約頁的樣式目前無法載入'));
      },
      { once: true }
    );
    documentRef.head.append(stylesheet);
  });
}

// ---- 這一頁的狀態 ----

let kind = 'initial';
let slotId;
// 上次送出時選的那一格。重讀時那個月沒讀到，重試也要送同一份內容。
let sentSlot;
// 上次送出不知道有沒有成功：那一格變成已占用，多半就是自己約到的。
let unsure = false;
// 從日曆審核帶來的：{ patientId, patientName, candidateId, startsAt, takeover }。
// takeover：審核頁確認過伺服器會接手那一格（時間不改的話）。看不懂的事件沒有客人
// （patientId、patientName 是 undefined），時段不能約時也沒有 startsAt。
let suggestion;
// 接手日曆上手打的事件：{ candidateId, startsAt, read }。時間鎖定為事件的時間；
// 預填的姓名電話只放在表單欄位裡，不進網址、瀏覽器儲存或 log，離開就清掉。
let takeover;
// 從看診紀錄或「要聯絡的客人」約回診：{ patientId, name, phone, itemIds, itemLabel, from }。
// 看診超過一週就不在 state.appointments 裡，所以要用的都帶著，不回頭去找來源。
let followUp;
// 「要聯絡的客人」按了約回診，等這一頁打開再帶進表單。
let waiting;
// 系統上線前來過、要補登的客人。
let registering = false;
// 使用者動過這張表單；程式帶入的不算。
let touched = false;
// 使用者自己填過或選過這一次門診的欄位（VISIT_FIELDS）。
let chose = false;
let submitting = false;
// 每清一次表單就加一：晚到的結果用它認出表單已經換成別筆。
let round = 0;

const KIND_LABELS = { initial: '初診', follow_up: '回診' };
const KINDS = Object.entries(KIND_LABELS).map(([id, label]) => ({ id, label }));
const NATIONALITIES = [
  { id: 'domestic', label: '本國' },
  { id: 'foreign', label: '外國' }
];
const SOURCES = [
  { id: 'listed', label: '有，從名單選' },
  { id: 'pre_launch', label: '沒有，系統上線前來過' }
];

/** 帶著日曆來的客人或事件：一般的「建立預約」要先丟掉。 */
const carried = () => (suggestion ?? followUp ?? takeover) !== undefined;
/** 身分已經由伺服器認得的客人：不再問姓名電話，只送患者 id。 */
const known = () =>
  suggestion?.patientId === undefined ? followUp : suggestion;
/** 選好的那一格；手上的時段裡沒有時，用送出那時候的。 */
const chosenSlot = ({ slots }) =>
  slots.find(({ id }) => id === slotId) ??
  (sentSlot?.id === slotId ? sentSlot : undefined);
/**
 * 建立後要交給系統的那一格日曆事件。建議的客人只在審核頁說可以接手、而且時間沒有
 * 改時才算；伺服器只收時間完全一樣的事件。
 */
function takenCandidate(state) {
  if (takeover !== undefined) return takeover.candidateId;
  const slot = chosenSlot(state);
  return suggestion?.takeover === true &&
    slot !== undefined &&
    Date.parse(slot.startsAt) === Date.parse(suggestion.startsAt)
    ? suggestion.candidateId
    : undefined;
}
/** 選了回診、還沒說是哪一位：只給名單，不給月曆與其他欄位。 */
const picking = () =>
  kind === 'follow_up' && known() === undefined && !registering;

/**
 * 補登「系統上線前來過」的客人：伺服器只在線上、只給櫃台、主管與維護者
 * （OWNER-ANSWERS-2026-12-17）；約診小編沒有這項權限。
 */
export const mayRegister = (state) =>
  state.online === true &&
  hasPermission(state, PERMISSIONS.CREATE_PRE_LAUNCH_FOLLOW_UP);

/** 待約回診的名單，醫師希望的日期早的在前，沒有指定日期的在後。 */
export function returningRows(state) {
  return followUpQueues(state)
    .unbooked.map(({ appointment, decision }) => ({
      id: appointment.id,
      patient: state.patients?.find(
        (item) => item.id === appointment.patientId
      ),
      itemLabel: appointment.itemLabel,
      dueDate: decision.dueDate
    }))
    .sort((a, b) => (a.dueDate ?? '9').localeCompare(b.dueDate ?? '9'));
}

const OCCUPYING = ['confirmed', 'cancellation_requested'];
/** 同一支電話還有沒看的預約時，回傳那一筆；伺服器會拒絕，先說比較省事。 */
export function samePhoneBooking(state, phone, now = Date.now()) {
  const digits = String(phone).replace(/\D/g, '');
  if (digits.length < 8) return undefined;
  const owners = new Map(
    (state.patients ?? [])
      .filter((item) => String(item.phone ?? '').replace(/\D/g, '') === digits)
      .map((item) => [item.id, item.name])
  );
  const found = state.appointments.find(
    (item) =>
      owners.has(item.patientId) &&
      OCCUPYING.includes(item.status) &&
      Date.parse(item.startsAt) > now
  );
  return found && { name: owners.get(found.patientId), ...found };
}

// ---- 檢查（依畫面由上到下）----

const daysInMonth = (month) =>
  month >= 1 && month <= 12
    ? new Date(Date.UTC(2024, month, 0)).getUTCDate()
    : 31;
const checked = (fieldset) => fieldset.querySelector(':checked')?.value ?? '';

// 規則和 domain 的病患資料檢查一致（packages/domain/src/patient-identity.ts）。
// 每一項：這一欄叫什麼、有什麼問題（沒問題是 falsy）。
const TAKEOVER_SLOT_GONE =
  '日曆上這一格現在不能約。請回審核頁重新整理，或改用「建立預約」另外約。';
// 接手被伺服器拒絕時，訊息之後接的下一步。原因的白話由伺服器給。
const TAKEOVER_NEXT = {
  CALENDAR_TAKEOVER_NOT_AVAILABLE:
    '請回審核頁重新整理，這一格還在的話再按一次「新增這筆預約」。',
  CALENDAR_TAKEOVER_EVENT_CHANGED:
    '請回審核頁重新整理，再按一次「新增這筆預約」。',
  CALENDAR_TAKEOVER_EVENT_IN_USE:
    '請先解除那段不開放的設定，再回審核頁新增；或改用「建立預約」另外約。',
  CALENDAR_TAKEOVER_TIME_DIFFERS:
    '請到 Google 日曆把這一格改成 30 分鐘，或改用「建立預約」另外約。'
};
/** 錯誤裡的接手原因代碼（本機合成模式包在 cause 裡，一路往裡找）。 */
function takeoverReason(error) {
  for (let at = error; at instanceof Error; at = /** @type {any} */ (at.cause))
    for (const key of [
      /** @type {any} */ (at).reason,
      /** @type {any} */ (at).code
    ])
      if (Object.hasOwn(TAKEOVER_NEXT, key ?? '')) return key;
  return undefined;
}
const CHECKS = {
  'booking-slot-group': [
    '時段',
    (_field, ctx) =>
      !ctx.state.slots.some(({ id }) => id === slotId) &&
      (takeover === undefined ? '請選一個時段。' : TAKEOVER_SLOT_GONE)
  ],
  'booking-name': ['姓名', ({ value }) => !value.trim() && '請填寫姓名。'],
  'booking-phone': [
    '電話',
    ({ value }, { elements }) =>
      value.trim()
        ? phoneError(value.trim(), checked(elements['booking-nationality']))
        : '請填寫電話。'
  ],
  'booking-birth-month': [
    '生日',
    ({ value }) =>
      !value.trim()
        ? '請填寫生日的月份。'
        : !/^(?:0?[1-9]|1[0-2])$/.test(value.trim()) && '月份請填 1–12 的數字。'
  ],
  'booking-birth-day': [
    '生日',
    ({ value }, { elements }) => {
      const last = daysInMonth(Number(elements['booking-birth-month'].value));
      const day = value.trim();
      if (day === '') return '請填寫生日的日期。';
      return (
        (!/^\d{1,2}$/.test(day) || Number(day) < 1 || Number(day) > last) &&
        `日期請填 1–${last} 的數字。`
      );
    }
  ],
  'booking-nationality': ['國籍', (field) => !checked(field) && '請選擇國籍。'],
  'booking-items': [
    '看什麼',
    (field) => {
      const { length } = field.querySelectorAll(':checked');
      if (length === 0) return '請至少選一項。';
      return (
        length > MAX_BOOKING_ITEMS && `最多選 ${MAX_BOOKING_ITEMS}\u00a0項。`
      );
    }
  ],
  'booking-notice-channel': [
    '告知方式',
    (field) => !checked(field) && '請選擇告知方式。'
  ]
};
const issueOf = (field, ctx) =>
  !field.matches(':disabled') && CHECKS[field.id][1](field, ctx);

// 焦點到要補的那一欄，整塊（欄名、輸入欄、紅字）捲進畫面：只靠瀏覽器的聚焦捲動，月曆會停在
// 日期那一排，上面的紅字看不到。瞬間到位，聚焦後「讓開底部的條」才量得準。
const focusField = (field, cover) => {
  const group = field.matches('fieldset');
  scrollToElement(
    field.closest('.booking-field') ?? field,
    group ? 'start' : 'center',
    cover,
    'instant'
  );
  const target = group
    ? field.querySelector('[data-slot-day][tabindex="0"], input:checked, input')
    : field;
  // 月曆還在讀、那一格不能改：沒有東西可以選，焦點放在整塊上。
  if (target === null) field.tabIndex = -1;
  (target ?? field).focus({ preventScroll: true });
};

// 伺服器拒絕的原因落在哪一欄；其他原因只寫在底部的條。
const FIELD_OF_REASON = {
  SLOT_TAKEN: 'booking-slot-group',
  SLOT_TOO_SOON: 'booking-slot-group',
  SLOT_KIND_MISMATCH: 'booking-slot-group',
  SLOT_UNAVAILABLE: 'booking-slot-group',
  PHONE_ACTIVE_BOOKING_LIMIT: 'booking-phone',
  ACTIVE_BOOKING_LIMIT: 'booking-name',
  DUPLICATE_ACTIVE_BOOKING: 'booking-name',
  PATIENT_IDENTITY_AMBIGUOUS: 'booking-name',
  CONSULTANT_UNAVAILABLE: 'booking-consultant'
};
/** 錯誤在哪一欄。本機合成模式的原因代碼包在 cause 裡，一路往裡找。 */
export function failedField(error) {
  for (let at = error; at instanceof Error; at = /** @type {any} */ (at.cause))
    for (const key of [
      /** @type {any} */ (at).reason,
      /** @type {any} */ (at).code
    ])
      if (Object.hasOwn(FIELD_OF_REASON, key ?? ''))
        return FIELD_OF_REASON[key];
  return undefined;
}

// ---- 畫面 ----

const chips = (name, options, required = false) =>
  options
    .map(
      ({ id, label }, index) =>
        `<label class="tag-option"><input type="radio" name="${name}" value="${id}"${required && index === 0 ? ' required' : ''}>${escapeHtml(label)}</label>`
    )
    .join('');

function fillChoices({ elements }) {
  for (const [id, html] of [
    ['booking-kind', chips('bookingKind', KINDS)],
    ['booking-nationality', chips('nationality', NATIONALITIES, true)],
    ['booking-notice-channel', chips('noticeChannel', NOTICE_CHANNELS, true)],
    [
      'booking-items',
      renderTagOptions(BOOKABLE_ITEMS, [], { data: 'data-booking-item' })
    ],
    ['booking-tags', renderTagPicker()]
  ])
    elements[id].insertAdjacentHTML('beforeend', assertRenderable(html));
}

const choose = (fieldset, value) => {
  for (const input of fieldset.querySelectorAll('input[type="radio"]'))
    input.checked = input.value === value;
};

const telHtml = (phone) =>
  phone ? `<span class="booking-tel">${escapeHtml(phone)}</span>` : '';
const wishHtml = ({ dueDate, itemLabel }) =>
  `${dueDate ? `醫師希望 ${escapeHtml(dayText(dueDate))}` : '醫師沒有指定日期'}${itemLabel ? `，${escapeHtml(itemLabel)}` : ''}`;

/** 選了回診：先問是哪一位。名單就在這裡，不用先去翻看診紀錄。 */
function returningHtml(state) {
  const source = mayRegister(state)
    ? `<fieldset id="booking-source" class="chip-set" role="radiogroup"><legend>這位客人在系統裡有看診紀錄嗎？</legend>${chips('returningSource', SOURCES)}</fieldset>`
    : '';
  if (registering)
    return `${source}<p class="booking-hint">系統上線前來過的客人，補登後就能約回診。</p>`;
  const rows = returningRows(state)
    .map(
      (row) =>
        `<li class="booking-row"><div><b>${escapeHtml(row.patient?.name ?? '這位客人')}</b>${telHtml(row.patient?.phone)}<p class="booking-hint">${wishHtml(row)}</p></div><button class="button button-primary" type="button" data-booking-pick="${escapeHtml(row.id)}" aria-label="幫${escapeHtml(row.patient?.name ?? '這位客人')}選回診時間">選時間</button></li>`
    )
    .join('');
  return `${source}<h4>哪一位要回診？</h4><p class="booking-hint">名單是醫師說要回診、還沒約的客人。沒有的，先到${phrase('「回診」')}登錄，或改約初診。</p>${rows === '' ? '<p class="booking-empty">現在沒有要約回診的客人。</p>' : `<ul class="booking-rows">${rows}</ul>`}`;
}

/** 已經知道是哪一位（從看診紀錄約回診）：一張卡，可以換一位。 */
function knownHtml() {
  return `<div class="booking-row booking-known"><div><b>${escapeHtml(followUp.name ?? '這位客人')}</b>${telHtml(followUp.phone)}<p class="booking-hint">${wishHtml({ dueDate: followUp.from, itemLabel: followUp.itemLabel })}</p></div><button class="button button-tertiary" type="button" data-booking-change>換一位</button></div>`;
}

const setHtml = (host, html) => {
  // 內容沒變就不重畫，背景更新時焦點留在原本的按鈕上。
  if (host.dataset.html === html) return false;
  host.innerHTML = assertRenderable(html);
  host.dataset.html = html;
  return true;
};

function syncPhone(ctx) {
  // 正在建立：清單裡一出現剛建立的那一筆，這裡會把它當成「已經有預約」。
  if (submitting) return;
  const { elements, state } = ctx;
  const phone = elements['booking-phone'];
  const hint = elements['booking-phone-hint'];
  const other = samePhoneBooking(state, phone.value);
  const text =
    other === undefined
      ? phoneHint(checked(elements['booking-nationality']))
      : `這支電話已經有預約：${other.name ?? '這位客人'} ${slotWhen(other.startsAt)}。一支電話只能有一筆，要換時間請到那一筆改期。`;
  if (hint.textContent !== text)
    hint.innerHTML = assertRenderable(phraseHtml(text));
  hint.classList.toggle('is-warning', other !== undefined);
}

const slotText = (slot, when = slotWhen) =>
  slot === undefined
    ? '還沒選時間'
    : `${when(slot.startsAt)} ${KIND_LABELS[kind]}`;

/** 底部的條只寫月日：上面的月曆看得到是哪一年，隔年的時段條也不會變高。 */
const barWhen = (startsAt) => `${dayLabel(startsAt)}${formatTime(startsAt)}`;

/** 還缺的，照表單順序：名稱 → 要跳去的欄位。生日的月、日算一項，跳到先缺的那一格。 */
const lacking = (ctx) => {
  const found = new Map();
  for (const [id, [name]] of Object.entries(CHECKS))
    if (!found.has(name) && issueOf(ctx.elements[id], ctx)) found.set(name, id);
  return found;
};
const lackName = (name) => (name === '時段' ? '時間' : name);

/**
 * 底部的條：選了哪個時間、還缺什麼（同改期）。兩項以內寫名稱，再多只寫幾項，條才不會變高。
 * 按過「建立預約」還有漏填，就逐項列成按鈕（按了到那一欄），補好一項少一顆。
 */
function drawHint(ctx) {
  const { elements } = ctx;
  const slot = chosenSlot(ctx.state);
  const found = lacking(ctx);
  const status = elements['booking-form-status'];
  const listing =
    found.size > 0 && !status.hidden && status.dataset.state === 'missing';
  setHtml(
    elements['booking-lacks'],
    listing
      ? [...found]
          .map(
            ([name, id]) =>
              `<button class="button button-secondary" type="button" data-booking-lack="${id}">${lackName(name)}</button>`
          )
          .join('')
      : ''
  );
  const lacks = [...found.keys()].filter((name) => name !== '時段');
  const count = lacks.length;
  const rest = count > 2 ? ` ${count}\u00a0項資料` : lacks.join('、');
  // 都填好了才連初診、回診一起寫；還有缺的時候，時間一行、缺的一行。
  const parts = listing
    ? [
        slot ? `${barWhen(slot.startsAt)}，` : '',
        `還缺 ${found.size}\u00a0項`
      ].filter(Boolean)
    : count === 0
      ? [slotText(slot, barWhen)]
      : slot
        ? [`${barWhen(slot.startsAt)}，`, `還缺${rest}`]
        : [`還缺時間${count > 2 ? '和' : '、'}${rest}`];
  // 字都是固定的欄位名稱、件數與時間。
  elements['booking-slot-hint'].innerHTML = assertRenderable(
    parts.map((part) => `<span>${phraseBreaks(part)}</span>`).join('')
  );
  // 都補好了：頂端唸過的那句「還缺…」一起收掉。
  if (
    count === 0 &&
    slot &&
    elements['booking-form-status'].dataset.state === 'missing'
  )
    ctx.clearStatus();
}

/** 接手時表單上方那句話：資料從哪來（時間寫在「什麼時候」那一欄）。 */
const takeoverNote = ({ read }) =>
  `來自 Google 日曆。${
    read
      ? '客人資料是從日曆標題讀出來的，請核對。'
      : '日曆標題讀不出客人資料，請自己填。'
  }`;

/** 選好的時段在填表途中被別人約走：標出來、請改選，不等送出才知道。 */
function dropTakenSlot(ctx) {
  const slot = ctx.state.slots.find(({ id }) => id === slotId);
  if (submitting || slot?.reservationId === undefined) return;
  // 留著讓人按「重試」，送同一份內容；真的被別人約走，伺服器會說。
  if (unsure && slotId === sentSlot?.id) return;
  slotId = undefined;
  const text =
    takeover === undefined
      ? `${slotWhen(slot.startsAt)} 剛被約走了，請改選別的時段。`
      : `${slotWhen(slot.startsAt)} 剛被約走了。請回審核頁重新整理，或改用「建立預約」另外約。`;
  ctx.showFieldError(ctx.elements['booking-slot-group'], text);
  ctx.message(text, 'error', 'booking-form-status');
}

/** 接手：選中事件那一格（還空著、掛號別對得上才選）。 */
function lockTakeoverSlot({ slots }) {
  if (takeover === undefined || slotId !== undefined) return;
  const slot = slots.find(
    (item) =>
      item.startsAt === takeover.startsAt &&
      item.reservationId === undefined &&
      (!takeover.read || item.kind === kind)
  );
  if (slot === undefined) return;
  slotId = slot.id;
  // 日曆標題沒有掛號別時，照這一格是初診還是回診的時段。
  if (!takeover.read) kind = slot.kind;
}

function draw(ctx) {
  const { elements, state } = ctx;
  if (registering && !mayRegister(state)) registering = false;
  dropTakenSlot(ctx);
  lockTakeoverSlot(state);
  const list = picking();
  const who = known();
  choose(elements['booking-kind'], kind);
  // 接手：時間已經定了，那個時間是初診還是回診的時段也就定了，另一種不給選。
  const minute = takeover && new Date(takeover.startsAt).getUTCMinutes();
  for (const input of elements['booking-kind'].querySelectorAll('input'))
    input.closest('label').hidden =
      takeover !== undefined &&
      !SLOT_MINUTE_MARKS[input.value].includes(minute);
  // 只剩一種就不用選，寫在時間那一行。
  elements['booking-kind'].hidden = takeover !== undefined;
  const returning = elements['booking-returning'];
  returning.hidden =
    kind !== 'follow_up' || suggestion?.patientId !== undefined;
  if (!returning.hidden) {
    const focused = document.activeElement?.closest('#booking-returning');
    const key = /** @type {any} */ (document.activeElement)?.value;
    if (
      setHtml(
        returning,
        followUp === undefined ? returningHtml(state) : knownHtml()
      )
    ) {
      const source = returning.querySelector('#booking-source');
      if (source !== null) {
        choose(source, registering ? 'pre_launch' : 'listed');
        if (focused && key)
          source.querySelector(`[value="${CSS.escape(key)}"]`)?.focus();
      }
    }
  }
  elements['booking-form'].classList.toggle('is-picking', list);
  for (const id of ['booking-slot-group', 'booking-details', 'booking-dock'])
    elements[id].hidden = list;
  const identity = elements['booking-patient'];
  identity.hidden = identity.disabled = who !== undefined;
  syncPhone(ctx);

  const slot = chosenSlot(state);
  drawHint(ctx);
  elements['booking-suggestion'].hidden =
    suggestion === undefined && takeover === undefined;
  elements['booking-suggestion-label'].textContent =
    takeover !== undefined
      ? takeoverNote(takeover)
      : suggestion === undefined
        ? ''
        : suggestion.patientId === undefined
          ? `來自 Google 日曆${suggestion.startsAt ? `：${slotWhen(suggestion.startsAt)}` : ''}。請看日曆上的標題，填上客人資料；建好會回到日曆審核的下一步。`
          : `來自 Google 日曆：${suggestion.patientName} ${slotWhen(suggestion.startsAt)}。資料已經在系統裡，選好看什麼和告知方式就能建立。${
              slot !== undefined &&
              Date.parse(slot.startsAt) !== Date.parse(suggestion.startsAt)
                ? '時間和日曆上不一樣，建立後 Google 上那一筆要自己刪掉。'
                : ''
            }`;
  // 看不懂的事件：標題要到 Google 上看，和日曆審核卡片上的那一顆一樣。
  let look = elements['booking-suggestion'].querySelector('a');
  if (suggestion?.look === undefined) look?.remove();
  else {
    if (look === null) {
      look = document.createElement('a');
      look.className = 'button button-secondary';
      look.target = '_blank';
      look.rel = 'noopener noreferrer';
      look.textContent = '看 Google 上的標題';
      elements['booking-suggestion-label'].after(look);
    }
    look.href = suggestion.look;
  }
  // 接手的時間照 Google 日曆，不能改：月曆收起來，只留一行時間。
  elements.slots.hidden = takeover !== undefined;
  const group = elements['booking-slot-group'];
  let locked = group.querySelector('[data-locked-time]');
  if (takeover === undefined) locked?.remove();
  else {
    if (locked === null) {
      locked = document.createElement('p');
      locked.className = 'booking-locked-time';
      locked.dataset.lockedTime = '';
      group.append(locked);
    }
    locked.textContent = `${BOOKING_KIND_LABELS[kind]}，${slotWhen(takeover.startsAt)}。照 Google 日曆上的時間，不能改`;
  }
  if (!list && takeover === undefined && ctx.isActive()) {
    // 月曆載好之前先留好高度，下面的欄位和按鈕不會往下掉。
    if (elements.slots.childElementCount === 0)
      elements.slots.innerHTML = assertRenderable(
        slotHoldHtml(state, kind, {
          from: slot ? taipeiDate(slot.startsAt) : followUp?.from
        })
      );
    ctx.picker('bookingPicker', elements.slots, {
      kind,
      selectedSlotId: slotId,
      from: followUp?.from
    });
  }
}

// 這一次門診的欄位：看什麼、告知方式、備註（含常用備註）、諮詢師。
const VISIT_FIELDS =
  '#booking-items, #booking-notice-channel, #booking-tags, #booking-note, #booking-consultant';

/** 換掉帶進來的客人：上面那些欄位不留給下一位；日曆接手與掛號別照舊。 */
function resetVisit({ elements }) {
  chose = false;
  for (const id of ['booking-items', 'booking-notice-channel', 'booking-tags'])
    for (const input of elements[id].querySelectorAll('input'))
      input.checked = false;
  elements['booking-note'].value = '';
  const consultant = /** @type {HTMLSelectElement | null} */ (
    document.getElementById('booking-consultant')
  );
  if (consultant !== null) consultant.value = '';
}

function clear(ctx) {
  const { elements } = ctx;
  round += 1;
  unsure = false;
  kind = 'initial';
  slotId = suggestion = followUp = takeover = waiting = undefined;
  registering = touched = chose = false;
  elements['booking-form'].reset();
  for (const id of [...Object.keys(CHECKS), 'booking-consultant']) {
    const field = elements[id] ?? document.getElementById(id);
    if (field !== null) ctx.showFieldError(field);
  }
  elements['booking-draft'].hidden = true;
  elements['booking-form-status'].hidden = true;
  elements['booking-form-status'].textContent = '';
}

/** 顯示表單（不是上一筆的結果）；上次填到一半的內容還在時說一聲。 */
function showForm(ctx) {
  const { elements } = ctx;
  elements['booking-done'].hidden = true;
  elements['booking-leave'].hidden = false;
  elements['booking-workflow'].hidden = false;
  const draft = elements['booking-draft'];
  draft.hidden = !touched || carried();
  const who =
    elements['booking-name'].value.trim() ||
    elements['booking-phone'].value.trim();
  draft.firstElementChild.textContent = who
    ? `上次填到一半的是 ${who}，內容還在。`
    : '上次填到一半的內容還在。';
}

/** 換到這一頁時 `entered` 是 true；之後只是資料更新的重畫。 */
export function renderBookingPage(ctx, entered = false) {
  if (entered) showForm(ctx);
  draw(ctx);
  if (!entered || waiting === undefined) return;
  const row = waiting;
  waiting = undefined;
  void mayReplace(ctx).then((yes) => yes && fillFollowUp(ctx, row));
}

/** 月曆選到時段。 */
export function selectSlot(ctx, id) {
  slotId = id;
  touched = true;
  const { elements } = ctx;
  ctx.showFieldError(elements['booking-slot-group']);
  // 只剩時段沒補的那句說明已經過時。
  if (elements['booking-form-status'].dataset.state === 'error')
    ctx.clearStatus();
  draw(ctx);
}

// ---- 從別處打開 ----

/** 一般的「建立預約」：丟掉日曆或回診帶來的客人，自己填到一半的留著。 */
export function openBooking(ctx, options) {
  waiting = undefined;
  if (carried()) clear(ctx);
  ctx.open(options);
  showForm(ctx);
  draw(ctx);
}

/** 有自己填到一半的內容：離開這一頁、換成別人、去看日曆都看這個。 */
export const isBookingTouched = () => touched;

/** 從別處帶客人進來之前：表單上有填到一半的內容就先問。 */
const mayReplace = async (ctx) =>
  !touched ||
  ctx.confirm('建立預約那一頁還有填到一半的內容，打開這一筆會清掉它。', {
    confirmLabel: '清掉並打開',
    cancelLabel: '先不要'
  });

/** 日曆帶來的那一筆沒有打開：停在原本填到一半的表單，說清楚怎麼接下去。 */
function keepDraft(ctx) {
  ctx.open();
  showForm(ctx);
  draw(ctx);
  ctx.message(
    '日曆那一筆沒有打開。這一筆填完或清掉以後，再到日曆審核頁按一次。',
    'info',
    'booking-form-status'
  );
}

/** 從看診紀錄約回診。 */
export async function openFollowUp(ctx, sourceId) {
  if (await mayReplace(ctx)) fillFollowUp(ctx, fromVisit(ctx.state, sourceId));
}

/** 從「要聯絡的客人」約回診：那一列就有全部的資料，換到這一頁時帶進表單。 */
export function bookContact(row) {
  waiting = {
    patientId: row.target.id,
    name: row.patient?.name,
    phone: row.patient?.phone,
    itemIds: row.serviceIds,
    itemLabel: itemNames(row.serviceIds),
    from: row.dueAt === undefined ? undefined : taipeiDate(row.dueAt)
  };
}

/** 這一頁還沒畫出來就換到別頁或登出：那位客人不留到下一次打開。 */
export const forgetContact = () => {
  waiting = undefined;
};

/** 系統裡的看診紀錄 → 表單要帶的內容；沒有這筆或沒有回診指示時是 undefined。 */
function fromVisit(state, sourceId) {
  const source = state.appointments.find((item) => item.id === sourceId);
  const decision = state.followUps.find(
    (item) => item.appointmentId === sourceId
  );
  if (source === undefined || decision === undefined) return undefined;
  const { name, phone } =
    state.patients?.find((item) => item.id === source.patientId) ?? {};
  return {
    patientId: source.patientId,
    name,
    phone,
    itemIds: source.itemIds,
    itemLabel: source.itemLabel,
    from: decision.dueDate
  };
}

/**
 * 客人、看什麼、上次的告知方式先帶好。`keepTakeover`：接手日曆事件時在同一頁從名單選
 * 這位客人，鎖定的時間要留著；從別頁進來的一律不留，免得沾到另一位客人。看不懂的事件
 * 帶來的時間也一樣留著。
 */
function fillFollowUp(ctx, customer, keepTakeover = false) {
  const { elements } = ctx;
  if (customer === undefined) return;
  const kept = keepTakeover ? [takeover, suggestion, suggestion && slotId] : [];
  clear(ctx);
  [takeover, suggestion, slotId] = kept;
  kind = 'follow_up';
  followUp = customer;
  for (const input of elements['booking-items'].querySelectorAll('input'))
    input.checked =
      customer.itemIds?.includes(input.dataset.bookingItem) === true;
  choose(
    elements['booking-notice-channel'],
    noticeMemory.get(customer.patientId)
  );
  ctx.open();
  showForm(ctx);
  draw(ctx);
}

const GOOGLE_DAY =
  /^https:\/\/calendar\.google\.com\/calendar\/r(\/day\/\d+\/\d+\/\d+)?$/;

/** 從日曆審核帶來的客人與時間。 */
export async function openSuggestion(ctx, detail) {
  if (!(await mayReplace(ctx))) return keepDraft(ctx);
  clear(ctx);
  suggestion = {
    patientId: detail.patientId,
    patientName: detail.patientName,
    candidateId: detail.candidateId,
    startsAt: detail.startsAt,
    takeover: detail.takeover === true,
    // 只有到那一天的網址，不含標題與客人。
    look: GOOGLE_DAY.test(detail.look) ? detail.look : undefined
  };
  ctx.open();
  showForm(ctx);
  draw(ctx);
  if (detail.startsAt === undefined) return;

  // 事件可能在還沒讀到的月份；不先讀回來，會把空著的時段說成不可預約。
  const month = taipeiDate(detail.startsAt).slice(0, 7);
  const { slotMonths } = ctx.state;
  if (slotMonths?.includes(month) === false && month > slotMonths[0]) {
    const name = `${Number(month.slice(5))}月的時段`;
    ctx.message(`正在讀取${name}…`, 'info', 'booking-form-status');
    try {
      await ctx.readSlotMonth(month);
    } catch {
      ctx.message(
        `${name}讀不到，請在月曆翻到那個月再試一次。`,
        'warning',
        'booking-form-status'
      );
      return;
    }
    if (suggestion?.candidateId !== detail.candidateId) return;
    ctx.clearStatus();
  }

  const slot = ctx.state.slots.find(
    (item) =>
      item.startsAt === detail.startsAt && item.reservationId === undefined
  );
  if (slot !== undefined) {
    slotId = slot.id;
    kind = slot.kind;
  }
  draw(ctx);
  if (slot === undefined)
    ctx.message(
      `日曆上的 ${slotWhen(detail.startsAt)} 現在不能約，請另選時段。`,
      'warning',
      'booking-form-status'
    );
}

/**
 * 從日曆審核接手一筆手打的事件：時間鎖定為事件的時間，伺服器讀出來的療程、
 * 掛號別、姓名、電話、生日月日先填好（讀不出來就空白）。
 */
export async function openTakeover(ctx, detail) {
  const { elements } = ctx;
  if (!(await mayReplace(ctx))) return keepDraft(ctx);
  clear(ctx);
  const prefill = detail.prefill;
  takeover = {
    candidateId: detail.candidateId,
    startsAt: detail.startsAt,
    read: prefill !== undefined
  };
  if (prefill !== undefined) {
    kind = prefill.bookingKind;
    // 回診要先說是哪一位；系統上線前來過的客人補登，名單裡的客人從名單選。
    registering = kind === 'follow_up' && mayRegister(ctx.state);
    if (!picking()) {
      elements['booking-name'].value = prefill.name;
      elements['booking-phone'].value = prefill.phoneDigits;
      elements['booking-birth-month'].value = String(
        Number(prefill.birthMonthDay.slice(2, 4))
      );
      elements['booking-birth-day'].value = String(
        Number(prefill.birthMonthDay.slice(5, 7))
      );
    }
    for (const input of elements['booking-items'].querySelectorAll('input'))
      input.checked = input.dataset.bookingItem === prefill.serviceId;
  }
  ctx.open();
  showForm(ctx);
  draw(ctx);

  // 事件可能在還沒讀到的月份；不先讀回來，會把空著的時段說成不可預約。
  const month = taipeiDate(detail.startsAt).slice(0, 7);
  const { slotMonths } = ctx.state;
  if (slotMonths?.includes(month) === false && month > slotMonths[0]) {
    ctx.message(
      `正在讀取${Number(month.slice(5))}月的時段…`,
      'info',
      'booking-form-status'
    );
    try {
      await ctx.readSlotMonth(month);
    } catch {
      ctx.message(
        '這個月的時段讀不到，請回審核頁重新整理後再試一次。',
        'warning',
        'booking-form-status'
      );
      return;
    }
    if (takeover?.candidateId !== detail.candidateId) return;
    ctx.clearStatus();
  }
  draw(ctx);
  if (slotId === undefined && !picking())
    ctx.message(TAKEOVER_SLOT_GONE, 'warning', 'booking-form-status');
}

/**
 * 離開建立預約頁：日曆帶來的姓名電話與鎖定的時間不留著，也不沾到下一筆。送出中也清：
 * 內容已經送出去了，晚到的結果由 submit 另外說。
 */
export function dropTakeover(ctx) {
  if (takeover !== undefined) clear(ctx);
}

/** 登出、換帳號：帶入的客人與填到一半的內容都不留給下一個人。 */
export function resetBooking(ctx) {
  clear(ctx);
  ctx.elements['booking-done'].hidden = true;
  draw(ctx);
}

// ---- 送出 ----

const monthDay = ({ elements }) =>
  `--${[elements['booking-birth-month'], elements['booking-birth-day']]
    .map((field) => field.value.trim().padStart(2, '0'))
    .join('-')}`;

/** 送給 `/bookings` 的內容：身分三種來源各送各的，不混在一起。 */
function bookingBody(ctx) {
  const { elements, state } = ctx;
  const ids = (id, key) =>
    [...elements[id].querySelectorAll(':checked')].map(
      (input) => input.dataset[key]
    );
  const who = known();
  const taken = takenCandidate(state);
  const body = {
    slotId,
    bookingKind: kind,
    itemIds: ids('booking-items', 'bookingItem'),
    noteTags: ids('booking-tags', 'bookingTag'),
    noteText: elements['booking-note'].value,
    consultantId: ctx.consultantPicked(),
    noticeChannel: checked(elements['booking-notice-channel']),
    origin: 'staff',
    // 只送候選編號；事件編號與版本由伺服器在建立預約時自己讀。
    ...(taken === undefined ? {} : { calendarCandidateId: taken })
  };
  if (who !== undefined) {
    const record = state.patients?.find((item) => item.id === who.patientId);
    return {
      ...body,
      // 線上與日曆帶來的只認伺服器的患者 id；本機合成的回診要整份身分資料。
      ...(suggestion !== undefined || state.online || record === undefined
        ? {}
        : {
            patient: {
              name: record.name,
              phone: record.phone,
              birthDate: `--${String(record.birthDate ?? '').slice(-5)}`,
              nationality: record.nationality
            }
          }),
      onBehalfPatientId: who.patientId
    };
  }
  const patient = {
    name: elements['booking-name'].value.trim(),
    phone: elements['booking-phone'].value.trim(),
    birthDate: monthDay(ctx),
    nationality: checked(elements['booking-nationality'])
  };
  return {
    ...body,
    patient,
    ...(registering && kind === 'follow_up' ? { preLaunchPatient: true } : {}),
    onBehalfPatientId: upsertPatient(state, patient).id
  };
}

/** 完成橫幅線下那一行：「初診 止鼾」空一格接電話。 */
function doneDetail(state, appointment) {
  if (appointment === undefined) return '';
  const phone = state.patients.find(
    (item) => item.id === appointment.patientId
  )?.phone;
  return [
    [KIND_LABELS[appointment.bookingKind], appointment.itemLabel]
      .filter(Boolean)
      .join(' '),
    phone
  ]
    .filter(Boolean)
    .join('\u3000');
}

function showDone(ctx, { created, name, startsAt, noteLost, takenOver }) {
  const { elements } = ctx;
  const done = elements['booking-done'];
  const detail = doneDetail(ctx.state, created);
  // 接手：下一步是回審核頁（那一格已經交給系統），所以那顆是主要按鈕。
  const seeClass = takenOver === undefined ? 'primary' : 'secondary';
  done.innerHTML = assertRenderable(
    `<div id="booking-done-text"><div class="next-up-open is-banner"><span class="next-up-time"><strong>${formatTime(startsAt)}</strong></span><span class="next-up-body"><span class="next-up-lead">約好了，<wbr><span class="nowrap">${datedLabel(startsAt)}</span></span><span class="next-up-name">${escapeHtml(name || '這位客人')}</span></span>${detail && `<span class="next-up-meta"><span>${escapeHtml(detail)}</span></span>`}</div></div>${takenOver === undefined ? '' : '<p class="booking-done-takeover">Google 日曆上那一格會跟著更新，不會變成兩筆。</p>'}${noteLost ? '<p class="booking-done-note">備註可能沒有存到，請打開這一筆確認。</p>' : ''}<div class="booking-done-acts"><button class="button button-tertiary" type="button" data-booking-again>再建一筆</button>${created === undefined ? '' : `<button class="button button-${seeClass}" type="button" data-booking-see="${escapeHtml(created.id)}">看這一筆</button>`}${takenOver === undefined ? '' : `<button class="button button-primary" type="button" data-booking-back-review="${escapeHtml(takenOver)}">回日曆審核頁</button>`}</div>`
  );
  elements['booking-workflow'].hidden = true;
  // 已經建好了，沒有東西可以「先不要」。
  elements['booking-leave'].hidden = true;
  done.hidden = false;
  moveTo(0);
  done.focus({ preventScroll: true });
}

function failed(ctx, error) {
  const { elements } = ctx;
  unsure = error.retryable === true;
  const id = failedField(error);
  const field = id && (elements[id] ?? document.getElementById(id));
  const reason = error.message.replace(/[。.]$/, '');
  // 接手被拒絕：伺服器說原因，後面接這一步該怎麼辦。
  let next = '';
  if (takenCandidate(ctx.state) !== undefined)
    next = TAKEOVER_NEXT[takeoverReason(error)] ?? '';
  // 建議的客人在審核頁上是另一顆按鈕，時段也可以在這裡直接改選。
  if (suggestion !== undefined)
    next = next.replace(
      '新增這筆預約',
      () => `為${suggestion.patientName}建立預約`
    );
  else if (takeover !== undefined && next === '' && id === 'booking-slot-group')
    next = '請回審核頁重新整理，或改用「建立預約」另外約。';
  if (field && !field.matches(':disabled')) {
    if (id === 'booking-slot-group') {
      // 換掉這個時段，並重讀那個月：被約走的不能還留在月曆上。
      const slot = chosenSlot(ctx.state);
      slotId = undefined;
      if (slot !== undefined && ctx.state.slotMonths !== undefined)
        ctx
          .readSlotMonth(taipeiDate(slot.startsAt).slice(0, 7))
          .catch(() => {});
      draw(ctx);
    }
    ctx.showFieldError(field, `${reason}。${next}`);
    focusField(field, elements.status);
  }
  return unsure
    ? `不確定有沒有建立：${reason}。請按「重試」，不會重複建立。`
    : `沒有建立：${reason}。${next}`;
}

/** 日曆審核要知道帶過來的那一筆送出了、建好了、沒建成，還是人先離開了。 */
const tellReview = (what, detail) =>
  window.dispatchEvent(
    new CustomEvent(`beauessence:calendar-booking-${what}`, { detail })
  );

async function submit(ctx, event) {
  event.preventDefault();
  if (picking()) return;
  const { elements } = ctx;
  // 漏填、格式錯、沒選時段一次列出：每一欄、每一組在自己旁邊寫出原因，焦點到第一個錯處。
  const issues = Object.keys(CHECKS).filter((id) =>
    ctx.showFieldError(elements[id], issueOf(elements[id], ctx))
  );
  if (issues.length > 0) {
    // 條上逐項列出、補上會跟著減少；這裡把同一份名單唸出來。
    ctx.message(
      `還缺${[...lacking(ctx).keys()].map(lackName).join('、')}`,
      'missing',
      'booking-form-status'
    );
    drawHint(ctx);
    focusField(elements[issues[0]], elements.status);
    return;
  }
  const bookedSlot = ctx.state.slots.find(({ id }) => id === slotId);
  sentSlot = bookedSlot;
  const when = slotText(bookedSlot);
  const who = known();
  const name =
    who === undefined
      ? elements['booking-name'].value.trim()
      : (suggestion?.patientName ?? followUp?.name);
  const channel = checked(elements['booking-notice-channel']);
  const suggested = suggestion?.candidateId;
  const takenOver = takenCandidate(ctx.state);
  // 等回應的時候表單可能已經清掉、換成另一位客人：那時只說結果，不碰表單。
  const mine = round;
  // 只有結果不明才有「重試」；那時表單已清掉就不再送，前一次仍可能已經約成。
  let unsent = false;
  submitting = true;
  try {
    await ctx.runUiAction({
      control: event.submitter ?? undefined,
      pendingLabel: '建立中…',
      pendingMessage: '正在建立預約，請稍候。',
      anchorId: 'booking-form-status',
      action: () => {
        // 按「重試」時表單已經是另一筆：不能拿別人的內容補送。
        if (round !== mine) {
          unsent = true;
          return Promise.reject(
            new Error('那一筆的內容已經清掉，沒有再送一次')
          );
        }
        submitting = true;
        tellReview('sending', { candidateId: suggested });
        return ctx.post('/bookings', bookingBody(ctx), () => {
          // 已經建好，只是畫面還在等手放開：那一下按「先不要」或換頁，不問「還沒建立」。
          if (round === mine) touched = false;
        });
      },
      onSuccess: () => {
        const created = ctx.state.appointments.find(
          (item) => item.slotId === bookedSlot.id && item.status === 'confirmed'
        );
        if (who !== undefined) noticeMemory.set(who.patientId, channel);
        // 約好的客人不用再打：回到回診頁時重讀那份清單。
        window.dispatchEvent(new CustomEvent('contacts:changed'));
        const noteLost = ctx.noteSaveFailed();
        submitting = false;
        const same = round === mine;
        if (same) clear(ctx);
        draw(ctx);
        ctx.clearStatus();
        if (same && ctx.isActive())
          showDone(ctx, {
            created,
            name,
            startsAt: bookedSlot.startsAt,
            noteLost,
            takenOver
          });
        else
          ctx.message(
            `已約好：${name ? `${name} ` : ''}${when}。${noteLost ? '備註可能沒有存到，請打開這一筆確認。' : ''}`,
            noteLost ? 'warning' : 'success'
          );
        // 接手的由員工按「回日曆審核頁」：那一格不用再標記已處理。
        if (suggested !== undefined && takenOver === undefined)
          tellReview('created', { candidateId: suggested });
      },
      failureMessage: (error) => {
        submitting = false;
        const unknown = unsent || error.retryable === true;
        tellReview('failed', {
          candidateId: suggested,
          unknown,
          // 被約走的是哪個時間：人可能改選過，不一定是事件自己的那個。
          taken:
            failedField(error) === 'booking-slot-group' && bookedSlot.startsAt,
          reason: error.message
        });
        return round === mine
          ? failed(ctx, error)
          : `${name || '剛才那一筆'}${unknown ? '不確定有沒有建立，請到「找預約」看一下' : '沒有建立'}：${error.message.replace(/[。.]$/, '')}。${takenOver === undefined ? '' : '沒有的話，請到日曆審核頁再試一次。'}`;
      }
    });
  } finally {
    submitting = false;
  }
}

// ---- 接線 ----

async function leave(ctx) {
  if (
    touched &&
    !(await ctx.confirm('這一筆還沒建立。離開會清掉填到一半的內容。', {
      confirmLabel: '清掉並離開',
      cancelLabel: '繼續填'
    }))
  )
    return;
  const left = suggestion;
  clear(ctx);
  ctx.back();
  // 看不懂的事件：回到日曆審核同一筆的步驟單。
  if (left !== undefined && left.patientId === undefined)
    tellReview('left', { candidateId: left.candidateId });
}

let bound = false;
export function bindBookingPage(ctx) {
  if (bound) return;
  bound = true;
  const { elements } = ctx;
  const form = elements['booking-form'];
  fillChoices(ctx);
  // 自己驗，說明寫在欄位旁邊，不用瀏覽器的英文氣泡。
  form.noValidate = true;
  form.addEventListener('submit', (event) => void submit(ctx, event));
  form.addEventListener('change', ({ target }) => {
    if (target.name === 'bookingKind') {
      kind = target.value;
      slotId = undefined;
      if (kind === 'initial') {
        if (followUp !== undefined) resetVisit(ctx);
        followUp = undefined;
        registering = false;
      }
      draw(ctx);
    } else if (target.name === 'returningSource') {
      registering = target.value === 'pre_launch';
      slotId = undefined;
      draw(ctx);
    }
  });
  // 改過的欄位修好了就收掉說明；還沒修好不搶先換字（R-8）。國籍換了，電話欄原本
  // 的說明也跟著換成對應的那一句。
  for (const type of ['input', 'change'])
    form.addEventListener(type, ({ target }) => {
      touched = true;
      if (target.closest(VISIT_FIELDS)) chose = true;
      const field = target.closest('fieldset[aria-describedby]') ?? target;
      if (field.id in CHECKS && !issueOf(field, ctx)) ctx.showFieldError(field);
      if (field.id === 'booking-consultant') ctx.showFieldError(field);
      const phone = elements['booking-phone'];
      if (target.name === 'nationality' && phone.hasAttribute('aria-invalid'))
        ctx.showFieldError(phone, issueOf(phone, ctx));
      if (target === phone || target.name === 'nationality') syncPhone(ctx);
      drawHint(ctx);
    });
  elements['booking-lacks'].addEventListener('click', ({ target }) => {
    const { bookingLack } = target.closest('button')?.dataset ?? {};
    if (bookingLack) focusField(elements[bookingLack], elements.status);
  });
  elements['booking-returning'].addEventListener(
    'click',
    async ({ target }) => {
      const pick = target.closest('[data-booking-pick]');
      if (pick !== null) {
        // 自己填過看什麼、備註這些欄位，選名單上的人會蓋掉：先問。
        if (chose && !(await mayReplace(ctx))) return;
        fillFollowUp(ctx, fromVisit(ctx.state, pick.dataset.bookingPick), true);
        elements['booking-returning']
          .querySelector('[data-booking-change]')
          ?.focus();
      } else if (target.closest('[data-booking-change]') !== null) {
        resetVisit(ctx);
        followUp = undefined;
        slotId = undefined;
        draw(ctx);
        elements['booking-returning'].querySelector('button, input')?.focus();
      }
    }
  );
  const startOver = () => {
    clear(ctx);
    ctx.clearStatus();
    showForm(ctx);
    draw(ctx);
    elements['booking-heading'].focus({ preventScroll: true });
  };
  elements['booking-heading'].tabIndex = -1;
  elements['booking-draft-clear'].addEventListener('click', startOver);
  elements['booking-suggestion-clear'].addEventListener('click', startOver);
  elements['booking-leave'].addEventListener('click', () => void leave(ctx));
  elements['booking-done'].addEventListener('click', ({ target }) => {
    const see = target.closest('[data-booking-see]');
    const back = target.closest('[data-booking-back-review]');
    if (back !== null)
      // 回審核頁：那裡會重讀清單，這一筆已經不在待確認裡。
      tellReview('created', {
        candidateId: back.dataset.bookingBackReview,
        takeover: true
      });
    else if (see !== null) ctx.goToAppointment(see.dataset.bookingSee);
    else if (target.closest('[data-booking-again]') !== null) startOver();
  });
}
