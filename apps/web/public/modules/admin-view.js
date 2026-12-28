import {
  APPOINTMENT_STATUS_LABELS,
  BOOKING_KIND_LABELS,
  BOOKING_NOTE_TAGS,
  FOLLOW_UP_NOTE_TAGS,
  PATIENT_REQUEST_TAGS,
  PERMISSIONS,
  ROLE_LABELS,
  ACTIVE_BOOKING_STATUSES
} from './constants.js';
import {
  OVERDUE_MINUTES,
  movedByPatient,
  patientCancelled,
  patientRescheduled
} from './case-management.js';
import { icon } from './icons.js';
import { renderTagOptions } from './tag-picker.js';
import { followUpDueTimes, isUpcomingSlot } from './schedule-engine.js';
import {
  taipeiDate,
  taipeiIso,
  taipeiMinutes,
  taipeiTodayDate
} from './taipei-time.js';
import {
  dayLabel,
  emptyState as renderEmptyState,
  escapeHtml,
  phrase,
  phraseBreaks,
  phraseHtml,
  formatTime
} from './ui-format.js';
import {
  activeOperationalTasks,
  isWorkbenchCapabilityEnabled
} from './workbench-scope-policy.js';

// 工作臺的空狀態用線稿日曆圖示（患者頁用 sprite 的 cal 圖示，見 ui-format.js）。
export const emptyState = (title, description) =>
  renderEmptyState(title, description, icon('calendar'));

// 這兩個只有工作臺用；constants.js 與 ui-format.js 在患者頁的靜態載入鏈上。
/** 只用於顯示舊紀錄，新預約不會再出現這些選項。 */
const LEGACY_REQUEST_TAGS = Object.freeze([
  ...PATIENT_REQUEST_TAGS,
  { id: 'foreign_national', label: '外籍人士' }
]);
export function roleLabel(role) {
  return ROLE_LABELS[role] ?? role;
}

function patient(state, id) {
  return state.patients.find((item) => item.id === id);
}

/** 「12月23日（三）」；不是今年的才寫年份。 */
export function datedLabel(value) {
  const year = taipeiDate(value).slice(0, 4);
  return `${year === taipeiTodayDate().slice(0, 4) ? '' : `${year}年`}${dayLabel(value)}`;
}

// 確認句、稽核與日曆列寫「哪一位、哪個時段」，不露內部 id（workbench-5、workbench-8）。
/** 這筆預約的客人姓名；沒有留姓名時用中性說法。 */
export const patientName = (state, id) => {
  const item = state.appointments.find((entry) => entry.id === id);
  return patient(state, item?.patientId)?.name ?? '這位客人';
};

export function appointmentTarget(state, id) {
  const item = state.appointments.find((entry) => entry.id === id);
  if (item === undefined)
    return id === 'workspace' ? '工作臺設定' : '已刪除的預約';
  // 「王小明 12月23日（三）14:00」。
  return `${patientLabel(state, item.patientId)} ${datedLabel(item.startsAt)}${formatTime(item.startsAt)}`;
}

// 清單只顯示遮罩後的身分證字號，避免在櫃台螢幕上完整外露。
// C1 伺服器清單不帶病患資料（ADR-0007），沒有姓名時顯示「（未留姓名）」，不印任何編號。
function patientLabel(state, id) {
  const record = patient(state, id);
  return record?.name ?? '（未留姓名）';
}

// 列上的狀態字。「要求取消」不再是一種狀態（2026-12-17 負責人拿掉）：資料若真的
// 出現這個值，當成已約。每一種的圖示形狀都不同，本週與回診頁也用這一份。
// 字取自共用表，清單、本週與匯出檔才會說同一個詞；最後兩種是工作臺自己細分的，匯出沒有。
export const STATUS_ROW = {
  confirmed: [APPOINTMENT_STATUS_LABELS.confirmed, 'clock'],
  arrived: [APPOINTMENT_STATUS_LABELS.arrived, 'arrived'],
  completed: [APPOINTMENT_STATUS_LABELS.completed, 'check'],
  followup: [APPOINTMENT_STATUS_LABELS.follow_up_required, 'refresh'],
  no_show: [APPOINTMENT_STATUS_LABELS.no_show, 'noShow'],
  cancelled: [APPOINTMENT_STATUS_LABELS.cancelled, 'can'],
  self: ['客人取消', 'self'],
  overdue: ['未到', 'late']
};
// 已結束的列：矮一點、淡一點；今天頁把它們收成一行，按了才展開。
const ENDED_KEYS = new Set([
  'completed',
  'followup',
  'no_show',
  'cancelled',
  'self'
]);
const OVERDUE_MS = OVERDUE_MINUTES * 60_000;
const isUnstarted = (status) =>
  status === 'confirmed' || status === 'cancellation_requested';

function managerLabel(state, id) {
  return state.caseManagers.find((item) => item.id === id)?.label ?? id;
}

function tagLabels(ids, catalogue) {
  return (ids ?? [])
    .map((id) => catalogue.find((tag) => tag.id === id)?.label)
    .filter((label) => label !== undefined);
}

// ---- 今天與找預約的列 ----------------------------------------------------------

export { dayLabel };

const keep = (html) => html && `<span class="nowrap">${html}</span>`;

/** 看完了，還沒登錄醫師指示：回診頁、側欄件數與「已結束」那一行共用這個判斷。 */
export const needsInstruction = (appointment, decision) =>
  appointment.status === 'completed' && decision === undefined;

/** 回診決定要排但還沒排：列上寫「要回診」。 */
export function waitingFollowUp(state, appointment, decision) {
  return (
    appointment.status === 'completed' &&
    decision?.status === 'required' &&
    decision.scheduledAppointmentId === undefined &&
    (!state.online || decision.current === true)
  );
}

function entryKey(state, entry, now) {
  const { appointment, decision, mode } = entry;
  if (
    mode === 'followup' ||
    waitingFollowUp(state, appointment, decision) ||
    appointment.status === 'follow_up_required'
  )
    return 'followup';
  if (appointment.status === 'cancelled')
    return appointment.patientCancelledAt ? 'self' : 'cancelled';
  if (['completed', 'no_show', 'arrived'].includes(appointment.status))
    return appointment.status;
  return Date.parse(appointment.startsAt) < now - OVERDUE_MS
    ? 'overdue'
    : 'confirmed';
}

/** 本週頁用的狀態代號（STATUS_ROW 的鍵），和今天、找預約同一個判斷。 */
export const statusKey = (state, appointment, now) =>
  entryKey(
    state,
    {
      appointment,
      decision: state.followUps?.find(
        (item) => item.appointmentId === appointment.id
      )
    },
    now
  );

/** 狀態圖示：只給眼睛看，旁邊一定有字（或說明文字）。 */
export const statusIcon = (key) =>
  `<span class="status-icon" aria-hidden="true">${icon(STATUS_ROW[key][1])}</span>`;

/** 現在線插在第幾列之後：starts 是還沒結束的列的開始時間（毫秒，由早到晚）。 */
export function nowLineIndex(starts, now) {
  return starts.filter((start) => start <= now).length;
}

// 時間牌的底色：上午蜜黃、下午葉綠、晚上霧藍；牌上的字寫明是哪一段（不只靠顏色）。
/** @type {[number, string, string][]} */
export const PERIODS = [
  [720, 'honey', '上午'],
  [1020, 'leaf', '下午'],
  [1440, 'mist', '晚上']
];
export const periodOf = (iso) => {
  const minutes = taipeiMinutes(iso);
  return PERIODS.find(([end]) => minutes < end);
};

/** 時間牌底色的意思，寫在清單下面；今天頁與本週頁共用。只列畫面上有的時段。 */
export const toneKey = (tints) => {
  const items = PERIODS.filter(([, tint]) => tints.has(tint)).map(
    ([, tint, label]) => `<li><span class="is-${tint}"></span>${label}</li>`
  );
  return items.length === 0
    ? ''
    : `<ul class="tone-key"><li>時間的底色</li>${items.join('')}</ul>`;
};

function noteChips(state, entry) {
  const { appointment, decision, mode } = entry;
  const notes = tagLabels(appointment.noteTags, BOOKING_NOTE_TAGS);
  // W3：這一次忘了帶健保卡。它是預約層級的事實，與患者的「預計攜帶」分開。
  if (appointment.nhiCardMissing === true) notes.push('本次未帶健保卡');
  notes.push(...tagLabels(appointment.requestTags, LEGACY_REQUEST_TAGS));
  if (appointment.patientNote) notes.push('客人留言');
  if (appointment.noteText) notes.push(appointment.noteText);
  if (mode === 'followup' && decision !== undefined) {
    notes.push(...tagLabels(decision.tags, FOLLOW_UP_NOTE_TAGS));
    if (decision.noteText) notes.push(decision.noteText);
  }
  return [
    appointment.patientFlagged === true
      ? '<span class="appt-chip is-attn">注意</span>'
      : '',
    appointment.identityReviewRequired === true
      ? '<span class="appt-chip is-attn">待櫃台確認</span>'
      : '',
    appointment.bookedOnline === true
      ? '<span class="appt-chip is-web">網路預約</span>'
      : '',
    movedByPatient(appointment)
      ? '<span class="appt-chip is-web">客人自己改期</span>'
      : '',
    ...notes.map((note) => `<span class="appt-chip">${escapeHtml(note)}</span>`)
  ].join('');
}

// 列上唯一的主要動作；沒到當天不顯示到診（isVisitTransitionDue 的同一個規則）。
function primaryOf(state, entry, key, canManageFollowUp) {
  const { appointment, decision } = entry;
  if (key === 'confirmed' || key === 'overdue')
    return taipeiDate(appointment.startsAt) === taipeiTodayDate()
      ? { id: 'arrive', label: '到診', mark: 'check' }
      : undefined;
  if (key === 'arrived')
    return { id: 'complete', label: '完成看診', mark: 'check' };
  if (key === 'completed' && canManageFollowUp && decision === undefined)
    return { id: 'follow_up_confirm', label: '登錄回診', mark: 'refresh' };
  return undefined;
}

/** 項目名稱：認不得的代碼（只有英文字母、數字、底線）不原樣給員工看。 */
export const itemText = (label) =>
  /^[\w-]+$/.test(label ?? 'x') && /[a-z_]/i.test(label ?? '')
    ? '其他項目'
    : (label ?? '');

/** 「初診 睡眠檢查」：卡片與下一位用的一行說明。 */
export const whatLine = (appointment) =>
  `${BOOKING_KIND_LABELS[appointment.bookingKind] ?? ''} ${itemText(appointment.itemLabel)}`.trim();

/**
 * 一列（今天與找預約共用）。展開的卡片由 appointment-card.js 接在 .appt-line 後面。
 * options：find（找預約的列）、selected、next（下一位）、canManageFollowUp、
 * cell（諮詢師欄的 html，線上才有）、now。
 */
function appointmentRow(state, entry, options) {
  const { appointment } = entry;
  const key = entryKey(state, entry, options.now);
  const id = escapeHtml(appointment.id);
  const who = patientLabel(state, appointment.patientId);
  const phone = patient(state, appointment.patientId)?.phone ?? '';
  const [, tint, period] = periodOf(appointment.startsAt);
  const waitingDate = entry.mode === 'followup' && !entry.decision?.dueDate;
  const clock = waitingDate
    ? '稍後再排'
    : escapeHtml(formatTime(entry.effectiveStart));
  const lead = key === 'overdue' || key === 'arrived' || options.next === true;
  const primary = options.find
    ? undefined
    : primaryOf(state, entry, key, options.canManageFollowUp);
  const kind =
    entry.mode === 'followup' ? 'follow_up' : appointment.bookingKind;
  const open = `data-appointment-open="${id}"`;
  const chips = noteChips(state, entry);
  const statusHtml = `<span class="appt-status is-${key}">${statusIcon(key)}<span>${STATUS_ROW[key][0]}</span></span>`;
  const whatHtml = `<span class="appt-what"><span class="appt-kindline"><span class="appt-kind is-${kind === 'follow_up' ? 'follow' : 'initial'}">${escapeHtml(BOOKING_KIND_LABELS[kind] ?? '')}</span><span class="appt-item">${escapeHtml(itemText(appointment.itemLabel))}</span></span>${chips === '' ? '' : `<span class="appt-tags">${chips}</span>`}</span>`;
  const phoneHtml = `<span class="appt-phone">${escapeHtml(phone)}</span>`;
  const consultant = options.cell?.(appointment) ?? '';
  const consultantHtml =
    consultant === ''
      ? ''
      : `<span class="appt-consultant">${consultant}</span>`;
  const classes = [
    'appt-row',
    `tone-${tint} st-${key}`,
    ENDED_KEYS.has(key) ? 'is-ended' : '',
    key === 'overdue' ? 'is-late' : '',
    options.next === true ? 'is-next' : '',
    options.find ? 'is-find' : ''
  ]
    .filter(Boolean)
    .join(' ');
  const attributes = `class="${classes}" data-appointment-card="${id}" data-appointment-start="${Date.parse(appointment.startsAt)}"${entry.mode === 'followup' ? ` data-follow-up-pending="${id}"` : ''}`;
  if (options.find) {
    // 不是今年的有年份，比較長：欄位寬一點，放不下就在日期和時間之間換行，日期不從中間斷開。
    const date = datedLabel(entry.effectiveStart);
    const time = waitingDate ? '稍後再排期' : formatTime(entry.effectiveStart);
    const when = `${date}${time}`;
    const whenHtml = `<span class="appt-when${date.includes('年') ? ' has-year' : ''}" ${open}>${phrase(escapeHtml(date))}${phrase(time)}</span>`;
    return `<li ${attributes}><div class="appt-line"><label class="row-select-hit"><input type="checkbox" class="row-select" data-appointment-select="${id}" aria-label="${escapeHtml(`選取 ${who} ${when}`)}"${options.selected ? ' checked' : ''}></label>${whenHtml}<span class="appt-name-text">${escapeHtml(who)}</span>${phoneHtml}${whatHtml}${statusHtml}${consultantHtml}<button class="appt-open" type="button" ${open} aria-expanded="false" aria-controls="appt-detail-${id}" aria-label="${escapeHtml(`打開 ${who} 的預約`)}" data-who="${escapeHtml(who)}">打開</button></div></li>`;
  }
  const move =
    isUnstarted(appointment.status) && entry.mode !== 'followup'
      ? `<button class="appt-move" type="button" data-appointment-action="reschedule" data-appointment-id="${id}" aria-label="${escapeHtml(`改期 ${who}`)}">改期</button>`
      : '';
  const action =
    primary === undefined
      ? ''
      : `<button class="button appointment-primary-action appt-act ${lead ? 'is-lead' : 'is-plain'}" type="button" data-appointment-action="${primary.id}" data-appointment-id="${id}" aria-label="${escapeHtml(`${primary.label} ${who}`)}">${primary.label}</button>`;
  return `<li ${attributes}><div class="appt-line"><span class="appt-time" ${open}><span class="visually-hidden">${period} </span>${clock}</span><button class="appt-name" type="button" ${open} aria-expanded="false" aria-controls="appt-detail-${id}"><span class="appt-name-text">${escapeHtml(who)}</span><span class="appt-caret" aria-hidden="true">${icon('chevronDown')}</span></button>${phoneHtml}${whatHtml}${statusHtml}${consultantHtml}${move}${action}</div></li>`;
}

const canManageFollowUpOf = (state) =>
  [
    ...(state.session?.permissions ?? []),
    ...(state.session?.delegatable ?? [])
  ].includes(PERMISSIONS.MANAGE_FOLLOW_UP);

/** 這一天（台北日期）的預約，每筆都是一個佇列項目。 */
export const todayEntries = (state, day) =>
  state.appointments
    .filter((item) => taipeiDate(item.startsAt) === day)
    .map((appointment) => ({
      appointment,
      decision: state.followUps.find(
        (item) => item.appointmentId === appointment.id
      ),
      mode: 'normal',
      effectiveStart: appointment.startsAt
    }));

const byStart = (left, right) =>
  Date.parse(left.entry.appointment.startsAt) -
    Date.parse(right.entry.appointment.startsAt) ||
  left.entry.appointment.id.localeCompare(right.entry.appointment.id);

// 線上載入「一週前到之後」的預約，更早的只有還沒處理完的（同本週頁）。
const loadedSince = (now) =>
  taipeiDate(new Date(now - 7 * 86_400_000).toISOString());

/**
 * 一週前還沒處理完的，這次有沒有缺：沒讀到、太多沒列完、只找了一部分。沒有缺是空字串。
 * `overdueOnly`：只看過了時間還沒標結果的。
 * @param {{ appointmentsBacklog?: { overdue?: string, undecided?: string } }} state
 */
export function backlogGap(state, overdueOnly = false) {
  const { overdue, undecided: older } = state.appointmentsBacklog ?? {};
  const undecided = overdueOnly ? undefined : older;
  if (overdue === 'unread' || undecided === 'unread')
    return '更早還沒處理完的這次沒有讀到，請按「重新整理資料」';
  return [
    overdue === 'more' ? '過了時間還沒處理的太多，沒有列完' : '',
    undecided === 'more' ? '太久以前看完還沒登錄的只找了一部分' : ''
  ]
    .filter(Boolean)
    .join('；');
}
const sentence = (text) => (text === '' ? '' : `${text}。`);

/** 那一天有沒有門診：手上有那天的時段，或營業時間有開。 */
const hasClinic = (state, day) =>
  state.slots.some((slot) => taipeiDate(slot.startsAt) === day) ||
  followUpDueTimes(state.schedule, day).length > 0;

function dayMessage(state, day, now) {
  if (state.online === true && day <= loadedSince(now))
    return [
      '一週前的預約只列還沒處理完的',
      `${backlogGap(state) || '這一天沒有還沒處理完的'}。`
    ];
  // 現在的營業時間不一定是那天的，過去的日子不說有沒有開。
  if (day < taipeiDate(new Date(now).toISOString()))
    return ['這天沒有預約', '這一天已經過了。'];
  // 時段只載入近幾個月的，有沒有開看營業時間。
  return hasClinic(state, day)
    ? ['這天沒有預約', '有客人預約後會出現在這裡。']
    : ['這天沒有門診', '營業時間沒有開這一天；要加開可以到「營業時間」。'];
}

/** 今天一位都沒有（取消的不算）：上面已經寫了，清單不再說一次。 */
const nothingToday = (state, day) => {
  const { total, noShow } = todaySummary(state, day);
  return day === taipeiTodayDate() && total + noShow === 0;
};

/** 收起來的人裡還有事沒做的，跟著「已結束 N 位」一起寫；都做完了就不寫。 */
function endedTodo(ended) {
  const count = (test) => ended.filter(({ entry }) => test(entry)).length;
  const parts = [
    [
      count(({ appointment, decision }) =>
        needsInstruction(appointment, decision)
      ),
      '<span class="cut"></span>還沒登錄<span class="cut"></span>回診'
    ],
    [
      count(({ appointment }) => appointment.identityReviewRequired === true),
      '待櫃台確認'
    ]
  ].filter(([number]) => number > 0);
  // 一件一段：放不下就整段換到下一行，不從字中間斷開。
  return parts
    .map(
      ([number, text], index) =>
        `<span class="appt-todo phrase"><span class="nowrap">${index === 0 ? '（' : ''}${number}\u00a0位</span>${text}${index === parts.length - 1 ? '）' : '，'}</span>`
    )
    .join('');
}

/**
 * 欄名（桌機）、收成一行的已結束、現在線、進行中與未來的列。沒有進行中的就直接展開，
 * 不讓人多按一次；`endedOpen` 是員工自己按過的，`openId` 是展開中的那一筆。
 * @param {any} state
 * @param {{ day?: string, now?: number, nextId?: string, cell?: (appointment: any) => string, endedOpen?: boolean, openId?: string }} [options]
 */
export function renderToday(
  state,
  {
    day = taipeiTodayDate(),
    now = Date.now(),
    nextId,
    cell,
    endedOpen,
    openId
  } = {}
) {
  const entries = todayEntries(state, day);
  if (entries.length === 0) {
    if (nothingToday(state, day)) return '';
    const [title, text] = dayMessage(state, day, now);
    return emptyState(title, text);
  }
  const canManageFollowUp = canManageFollowUpOf(state);
  const rows = entries
    .map((entry) => ({ entry, key: entryKey(state, entry, now) }))
    .sort(byStart);
  const html = ({ entry, key }) =>
    appointmentRow(state, entry, {
      now,
      cell,
      canManageFollowUp,
      next: entry.appointment.id === nextId && key === 'confirmed'
    });
  const ended = rows.filter(({ key }) => ENDED_KEYS.has(key));
  const active = rows.filter(({ key }) => !ENDED_KEYS.has(key));
  const open =
    ended.some(({ entry }) => entry.appointment.id === openId) ||
    (endedOpen ?? active.length === 0);
  const fold =
    ended.length === 0
      ? ''
      : `<li class="appt-ended"><details data-ended${open ? ' open' : ''}><summary><span>已結束 ${ended.length}\u00a0位${endedTodo(ended)}</span><span class="appt-caret" aria-hidden="true">${icon('chevronDown')}</span></summary><ul class="appt-list">${ended.map(html).join('')}</ul></details></li>`;
  const activeHtml = active.map(html);
  if (day === taipeiTodayDate()) {
    const index = nowLineIndex(
      active.map(({ entry }) => Date.parse(entry.appointment.startsAt)),
      now
    );
    activeHtml.splice(index, 0, nowLineHtml(now));
  }
  // 有底色的時間牌只有「已約」；未到是紅的、已到診是白的，旁邊都寫著字。
  const tints = new Set(
    active
      .filter(({ key }) => key === 'confirmed')
      .map(({ entry }) => periodOf(entry.appointment.startsAt)[1])
  );
  const heads = [
    '時間',
    '客人',
    '電話',
    '看診',
    '狀態',
    ...(cell === undefined ? [''] : ['諮詢師', '']),
    ''
  ]
    .map((name) => `<span>${name}</span>`)
    .join('');
  return `<div class="appt-head${cell === undefined ? '' : ' has-consultant'}" aria-hidden="true">${heads}</div><ul class="appt-list${cell === undefined ? '' : ' has-consultant'}">${fold}${activeHtml.join('')}</ul>${toneKey(tints)}`;
}

const nowLineHtml = (now) =>
  `<li class="appt-now" data-now-line><span>現在 ${escapeHtml(formatTime(new Date(now).toISOString()))}</span></li>`;

/**
 * 每分鐘校正現在線：只搬那一條線與改它的字，不重畫清單、不動焦點。
 * 回傳 false＝這個清單沒有現在線（不是今天，或沒有預約）。
 */
export function updateNowLine(list, now = Date.now()) {
  const line = list.querySelector('[data-now-line]');
  if (line === null) return false;
  const rows = [...list.querySelectorAll('.appt-row:not(.is-ended)')];
  const index = nowLineIndex(
    rows.map((row) => Number(row.dataset.appointmentStart)),
    now
  );
  const before = rows[index] ?? null;
  const text = `現在 ${formatTime(new Date(now).toISOString())}`;
  if (line.firstElementChild.textContent !== text)
    line.firstElementChild.textContent = text;
  if (line.nextElementSibling !== before)
    line.parentElement.insertBefore(line, before);
  return true;
}

/** 這幾筆算幾位：爽約與取消不算進去，爽約另外數。今天頁與本週頁同一個算法。 */
export function headcount(statuses) {
  const noShow = statuses.filter((status) => status === 'no_show').length;
  return {
    total: statuses.filter((status) => status !== 'cancelled').length - noShow,
    noShow
  };
}
/** 「，另有爽約 1」：不在前面的位數裡；沒有就不寫。 */
export const noShowText = (count) =>
  count > 0 ? `，另有${APPOINTMENT_STATUS_LABELS.no_show}\u00a0${count}` : '';

/** 「10 位，看完 2，在等 1，另有爽約 1，可約 17」：手機上一行放得下。 */
export function todaySummary(state, day = taipeiTodayDate()) {
  const statuses = state.appointments
    .filter((item) => taipeiDate(item.startsAt) === day)
    .map(({ status }) => status);
  const count = (status) => statuses.filter((item) => item === status).length;
  return {
    ...headcount(statuses),
    done: count('completed'),
    waiting: count('arrived'),
    available: state.slots.filter(
      (slot) =>
        slot.reservationId === undefined && taipeiDate(slot.startsAt) === day
    ).length
  };
}

export function renderTodaySummary(
  state,
  day = taipeiTodayDate(),
  now = Date.now()
) {
  // 線上模式旁邊就有「資料更新於」與重新整理，不寫兩次時間。
  const updated =
    state.online === true
      ? ''
      : `<span class="today-updated">${escapeHtml(formatTime(new Date(now).toISOString()))} 更新</span>`;
  const counts = todaySummary(state, day);
  // 只載入一部分的那天不寫成全天的人數。
  if (state.online === true && day <= loadedSince(now))
    return counts.total === 0
      ? ''
      : `列出 <span id="confirmed-count">${counts.total}</span> 筆（一週前的只列還沒處理完的）${phraseHtml(sentence(backlogGap(state)))}`;
  if (nothingToday(state, day)) return updated;
  const open =
    day === taipeiTodayDate() && counts.available > 0
      ? `，可約\u00a0<span id="available-count">${counts.available}</span>`
      : '';
  return phraseBreaks(
    `<span id="confirmed-count">${counts.total}</span>\u00a0位，看完\u00a0<span id="completed-count">${counts.done}</span>，在等\u00a0${counts.waiting}${noShowText(counts.noShow)}${open}${updated}`
  );
}

// 今天頁的提醒膠囊（#task-list）。每一項都有去處；數量是 0 的不顯示（紅只給過時）。
// 「取消待確認」不再有：「要求取消」這個狀態已經拿掉，資料裡的舊值算已約。
const OPERATIONAL_TASKS = [
  // Frozen descriptors remain beside their renderer implementation for a
  // future reviewed reactivation. activeOperationalTasks() removes them from
  // the Phase 1 projection before counts or links are rendered.
  // W2：過了預約時間 OVERDUE_MINUTES 分鐘、狀態仍停在「預約成立」。
  {
    key: 'overdueArrivals',
    title: '未到',
    short: '未到',
    href: '#appointments-section',
    mark: 'late',
    tone: 'alert'
  },
  {
    key: 'patientCancellations',
    title: '客人自己取消',
    short: '客人取消',
    href: '#appointments-section',
    mark: 'can',
    tone: 'quiet'
  },
  {
    key: 'patientReschedules',
    title: '客人自己改期',
    short: '客人改期',
    href: '#appointments-section',
    mark: 'day',
    tone: 'quiet'
  },
  {
    key: 'pendingFollowUps',
    title: '回診待辦',
    // 「回診」兩個字在 320px 的手機上收起來，才和人數同一行。
    lead: '回診',
    short: '待辦',
    href: '#follow-up-section',
    mark: 'refresh',
    tone: 'mist'
  },
  {
    key: 'pendingCaseAssignments',
    title: '個管要指派',
    short: '個管',
    href: '#case-section',
    mark: 'care',
    tone: 'leaf'
  },
  {
    key: 'outboxPending',
    title: '日曆要確認',
    short: '日曆要確認',
    href: '#audit-section',
    mark: 'sync',
    tone: 'honey'
  }
];

function taskCount(tasks, key) {
  const value = tasks[key];
  return Array.isArray(value) ? value.length : (value ?? 0);
}

export function renderTasks(state) {
  const canViewGovernance =
    state.session?.permissions?.includes(PERMISSIONS.MANAGE_COMMUNICATIONS) ??
    false;
  return activeOperationalTasks(OPERATIONAL_TASKS)
    .map((task) => ({ ...task, count: taskCount(state.tasks, task.key) }))
    .filter(
      (task) =>
        task.count > 0 && (task.key !== 'outboxPending' || canViewGovernance)
    )
    .map(
      (task) =>
        `<a class="task-card task-pill is-${task.tone}" data-task-key="${task.key}" href="${task.href}" aria-label="${escapeHtml(`${task.title} ${task.count}`)}"><span class="status-icon" aria-hidden="true">${icon(task.mark)}</span><span class="task-word">${task.lead ? `<span>${task.lead}</span>` : ''}${escapeHtml(task.short)}</span><b>${task.count}</b></a>`
    )
    .join('');
}

/**
 * 「下一位」：還沒到的、已約的最早一筆，而且在今天。時間字串自帶 +08:00 偏移，
 * 直接用毫秒比較（與 `isUpcomingSlot` 同一個做法）。
 */
export const nextUpAppointment = (state, now = Date.now()) =>
  state.appointments
    .filter(
      (item) => isUnstarted(item.status) && Date.parse(item.startsAt) > now
    )
    .sort(
      (left, right) => Date.parse(left.startsAt) - Date.parse(right.startsAt)
    )[0];

const awayText = (start, now) => {
  const minutes = Math.ceil((start - now) / 60_000);
  if (minutes <= 0) return '現在';
  if (minutes < 60) return `${minutes} 分鐘後`;
  return `${Math.floor(minutes / 60)} 小時${minutes % 60 === 0 ? '' : ` ${minutes % 60} 分鐘`}後`;
};

/**
 * 沒有事情要處理的畫面：診所那棵樹、一句大字、一行小字（樣子在 clear-banner.css，
 * 日曆審核頁同一套）。`title` 是寫死的文字，可以放 <wbr>；`notes` 放不下時整段換行。
 */
export const clearHtml = (title, ...notes) =>
  `<div data-clear><strong>${title}</strong><span>${notes
    .filter(Boolean)
    .map((note) => `<span>${phraseBreaks(escapeHtml(note))}</span>`)
    .join('')}</span></div>`;

export function renderNextUp(state, now = Date.now()) {
  const next = nextUpAppointment(state, now);
  if (next === undefined || taipeiDate(next.startsAt) !== taipeiDate(now)) {
    const today = taipeiDate(now);
    if (!nothingToday(state, today))
      return '<p class="next-up-empty">今天沒有下一位了。</p>';
    const { available } = todaySummary(state, today);
    return clearHtml(
      `今天<wbr>沒有${hasClinic(state, today) ? '預約' : '門診'}`,
      dayLabel(new Date(now).toISOString()),
      available > 0 ? `可約 ${available} 個時段` : ''
    );
  }
  const record = patient(state, next.patientId);
  const [, tint, period] = periodOf(next.startsAt);
  // 清單只帶諮詢師編號時，名字從名單找（同 consultant-ui.js）。
  const consultant =
    next.consultant?.displayName ??
    state.consultants?.find(
      (item) => item.consultantId === next.consultant?.consultantId
    )?.displayName;
  // 電話是一整串號碼，放大字時也不從中間斷開。
  const meta = [
    [whatLine(next)],
    [record?.phone, ' class="next-up-tel"'],
    [consultant && `諮詢師 ${consultant}`]
  ]
    .filter(([text]) => Boolean(text))
    .map(([text, attrs = '']) => `<span${attrs}>${escapeHtml(text)}</span>`)
    .join('');
  return `<button class="next-up-open is-${tint}" type="button" data-appointment-open="${escapeHtml(next.id)}" data-next-up-open="${escapeHtml(next.id)}"><span class="next-up-time"><strong><span class="visually-hidden">${period} </span>${escapeHtml(formatTime(next.startsAt))}</strong></span><span class="next-up-body"><span class="next-up-lead">下一位會到的，<span class="cut"></span><span class="nowrap">${awayText(Date.parse(next.startsAt), now)}</span></span><span class="next-up-name">${escapeHtml(patientLabel(state, next.patientId))}</span></span><span class="next-up-meta">${meta}</span></button>`;
}

/**
 * 「今日工作」口徑（T2-WB-02）：與櫃台清單「當日」篩選同一個定義——
 * 效期（回診版用回診目標日）落在台北今天。overview 摘要卡連結的清單預設
 * 就是當日，卡片數字必須是同一個數字，否則標題寫今日、內容是全量存量。
 */
export function isTodayWork(state, appointment, today = taipeiTodayDate()) {
  const entry = queueEntry(state, appointment);
  return entry !== undefined && taipeiDate(entry.effectiveStart) === today;
}

export function summaryCounts(state, today = taipeiTodayDate()) {
  const isToday = (iso) => taipeiDate(iso) === today;
  return {
    available: state.slots.filter(
      (slot) => slot.reservationId === undefined && isToday(slot.startsAt)
    ).length,
    pending: state.appointments.filter(
      (item) =>
        ACTIVE_BOOKING_STATUSES.includes(item.status) &&
        isTodayWork(state, item, today)
    ).length,
    completed: state.appointments.filter(
      (item) => item.status === 'completed' && isTodayWork(state, item, today)
    ).length
  };
}

/**
 * 備註標籤的勾選清單。
 *
 * `scope` 決定送出方式：建立預約的表單以 `data-booking-tag` 由 bootstrap
 * 逐一讀取；卡片內的修改備註表單走原生 FormData，因此需要 `name`。
 */
export function renderTagPicker(selected = [], scope = 'booking') {
  return renderTagOptions(
    BOOKING_NOTE_TAGS,
    selected,
    scope === 'notes' ? { name: 'noteTags' } : { data: 'data-booking-tag' }
  );
}

// 備註可改的狀態，與 updateAppointmentNotes 的規則一致：已取消或爽約的
// 預約是已經發生的事實，不再修改。
export function notesEditable(appointment) {
  return (
    ACTIVE_BOOKING_STATUSES.includes(appointment.status) ||
    appointment.status === 'completed'
  );
}

/** 可預約的時段（尚未被約走、還沒開始、指定的掛號別）；月曆與改期共用。 */
export function bookableSlots(state, kind) {
  return state.slots.filter(
    (slot) =>
      slot.reservationId === undefined &&
      slot.kind === kind &&
      isUpcomingSlot(slot)
  );
}

/**
 * 選單「回診」旁的件數：還沒處理完的回診——醫師指示還沒登錄，或指示是要回診
 * 但還沒約。與「回診」頁和找預約清單的回診版是同一個口徑。
 */
export function followUpCount(state) {
  return state.appointments.filter((item) => {
    if (item.status !== 'completed') return false;
    const decision = state.followUps.find(
      (entry) => entry.appointmentId === item.id
    );
    return (
      needsInstruction(item, decision) ||
      (decision.status === 'required' &&
        decision.scheduledAppointmentId === undefined &&
        (!state.online || decision.current === true))
    );
  }).length;
}

// 把每筆預約整理成「佇列項目」，把回診決定的影響一次算好：
//   - 已完成到診 ＋ 需要回診（尚未正式預約）→ 回診版（模式 followup）
//   - 其餘 → 一般（效期＝看診時間）
//
// 「已完成到診＋不需要回診」先前是**整筆排除**的，理由是「後續無動作」。但那讓
// 一筆真實發生過的看診從清單上完全消失——連切到「全部狀態」都找不回來，管理者
// 也就沒有辦法再刪除誤建的紀錄。現在它留在清單上（顯示為「已完成到診」），只是
// 預設的「當日」「待處理」篩選本來就不會列出已完成的預約，所以日常畫面不受影響。
function queueEntry(state, appointment) {
  const decision = state.followUps.find(
    (item) => item.appointmentId === appointment.id
  );
  if (
    !state.online &&
    appointment.status === 'completed' &&
    decision?.status === 'required' &&
    decision.scheduledAppointmentId !== undefined
  )
    return undefined;
  if (
    appointment.status === 'completed' &&
    decision?.status === 'required' &&
    (!state.online || decision.current === true) &&
    decision.scheduledAppointmentId === undefined
  ) {
    const hasTarget = decision.dueDate && decision.dueTime;
    return {
      appointment,
      decision,
      mode: 'followup',
      effectiveStart: hasTarget
        ? taipeiIso(decision.dueDate, decision.dueTime)
        : appointment.startsAt
    };
  }
  return {
    appointment,
    decision,
    mode: 'normal',
    effectiveStart: appointment.startsAt
  };
}

export const DEFAULT_APPOINTMENT_SORT = {
  column: 'time',
  direction: 'ascending'
};

// 固定每頁 20 筆，讓櫃台不用再多做一次「每頁筆數」選擇；同時保留 pageSize
// 參數給純函式測試與未來真正有需求時擴充。清單本身只分頁呈現，不改 state，
// 也不改任何預約資料合約。
export const DEFAULT_APPOINTMENT_PAGE_SIZE = 20;

// 每一種排序鍵怎麼從佇列項目取出可比較的值。回診版（mode === 'followup'）的
// 掛號別固定是「回診」、時間用回診目標日，與篩選那邊的規則保持一致。
const SORT_VALUES = {
  time: (state, entry) => String(entry.effectiveStart),
  patient: (state, entry) =>
    patientLabel(state, entry.appointment.patientId) ?? '',
  kind: (state, entry) =>
    entry.mode === 'followup'
      ? '回診'
      : (BOOKING_KIND_LABELS[entry.appointment.bookingKind] ?? ''),
  item: (state, entry) => itemText(entry.appointment.itemLabel),
  status: (state, entry) => STATUS_ROW[entryKey(state, entry, Date.now())][0]
};

function compareEntries(state, sort) {
  const read = SORT_VALUES[sort.column] ?? SORT_VALUES.time;
  const sign = sort.direction === 'descending' ? -1 : 1;
  return (left, right) => {
    const result = read(state, left).localeCompare(
      read(state, right),
      'zh-Hant'
    );
    // 同值時一律回到時間先後，排序才是穩定的：否則每次重畫，同分的列可能換位。
    if (result !== 0) return sign * result;
    return String(left.effectiveStart).localeCompare(
      String(right.effectiveStart)
    );
  };
}

// 全形的字、數字與括號都當成半形比，要找的字和被找的資料用同一個轉法。
const searchText = (value) =>
  String(value).normalize('NFKC').toLocaleLowerCase('zh-Hant');

function appointmentEntries(
  state,
  filters,
  sort = DEFAULT_APPOINTMENT_SORT,
  now = Date.now()
) {
  // 整串都像電話時，另外只比數字（連字號、空格不算）。
  const query = searchText(filters.query).trim();
  const digits = /^[\d\s()+-]+$/.test(query) ? query.replace(/\D/g, '') : '';
  const today = taipeiTodayDate();
  return (
    state.appointments
      .map((appointment) => queueEntry(state, appointment))
      .filter((entry) => entry !== undefined)
      .filter((entry) => {
        const { appointment, mode, effectiveStart } = entry;
        const record = patient(state, appointment.patientId);
        const unstarted = isUnstarted(appointment.status);
        const statusMatches =
          filters.status === 'all' ||
          appointment.status === filters.status ||
          // 「要求取消」不再是一種狀態，舊資料算已約。
          (filters.status === 'confirmed' && unstarted) ||
          (filters.status === 'active' && unstarted) ||
          (filters.status === 'moved' &&
            patientRescheduled(appointment, now)) ||
          (filters.status === 'self' && patientCancelled(appointment, now)) ||
          (filters.status === 'overdue' &&
            unstarted &&
            Date.parse(appointment.startsAt) < now - OVERDUE_MS) ||
          // 「今天」＝效期落在今天，初診與回診都算（回診版用回診目標日）。
          (filters.status === 'today' && taipeiDate(effectiveStart) === today);
        const kindMatches =
          filters.kind === 'all' ||
          // 回診版一律視為「回診」掛號別。
          (mode === 'followup'
            ? filters.kind === 'follow_up'
            : appointment.bookingKind === filters.kind);
        const queryMatches =
          query === '' ||
          (digits.length >= 3 &&
            searchText(record?.phone ?? '')
              .replace(/\D/g, '')
              .includes(digits)) ||
          [
            record?.name,
            record?.phone,
            // W4（業主 2026-07-27）：櫃台常常拿著紙本病歷來找那一筆預約，
            // 所以病歷號碼要能直接搜。
            record?.medicalRecordNumber,
            appointment.id,
            appointment.itemLabel,
            BOOKING_KIND_LABELS[appointment.bookingKind]
          ]
            .filter((value) => value !== undefined)
            .some((value) => searchText(value).includes(query));
        // 預設從今天往後看；選了狀態或打了搜尋字，就不限日期（找舊的預約）。
        const fromToday =
          filters.upcoming !== true ||
          filters.status !== 'all' ||
          query !== '' ||
          taipeiDate(effectiveStart) >= today;
        return statusMatches && kindMatches && queryMatches && fromToday;
      })
      // 預設依效期（回診版用回診日）由近到遠；使用者可改排序欄位與方向。
      .sort(compareEntries(state, sort))
  );
}

/**
 * 櫃台清單的純分頁模型。
 *
 * `allIds` 讓週檢視可以算出目標預約在哪一頁，不需要先把整張表畫進字串再用
 * 正規表示式反查。頁碼與 pageSize 都在這裡校正，資料被批次處理後即使最後一頁
 * 消失，呼叫端重畫時也會安全回到仍存在的最後一頁。
 */
export function appointmentPage(
  state,
  filters,
  sort = DEFAULT_APPOINTMENT_SORT,
  { page = 1, pageSize = DEFAULT_APPOINTMENT_PAGE_SIZE } = {},
  now = Date.now()
) {
  const allEntries = appointmentEntries(state, filters, sort, now);
  const safePageSize =
    Number.isSafeInteger(pageSize) && pageSize > 0
      ? pageSize
      : DEFAULT_APPOINTMENT_PAGE_SIZE;
  const totalCount = allEntries.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / safePageSize));
  const requestedPage = Number.isSafeInteger(page) ? page : 1;
  const currentPage = Math.min(Math.max(requestedPage, 1), totalPages);
  const startIndex = (currentPage - 1) * safePageSize;
  const entries = allEntries.slice(startIndex, startIndex + safePageSize);

  return {
    entries,
    ids: entries.map((entry) => entry.appointment.id),
    allIds: allEntries.map((entry) => entry.appointment.id),
    page: currentPage,
    pageSize: safePageSize,
    totalCount,
    totalPages
  };
}

// 只列最近的兩種狀態（case-management.js 的 72 小時）：寫在件數旁邊，手機上也看得到。
const RECENT_ONLY = {
  moved: '只列近 3 天內改期的。',
  self: '只列近 3 天內取消的，更早的請選「已取消」。'
};

/** 沒選狀態、沒打字時只列今天以後的：寫出來，才知道以前的怎麼找。 */
const FROM_TODAY = '從今天列起，打字可找過去一週的。';

/** 清單只列得出一部分時，說清楚是哪些；選了「今天」的不用說。 */
export const searchLimit = (state, filters) =>
  RECENT_ONLY[filters.status] ??
  (filters.upcoming === true &&
  filters.status === 'all' &&
  filters.query.trim() === ''
    ? FROM_TODAY
    : state.online === true && filters.status !== 'today'
      ? `一週前的只列還沒處理完的。${sentence(backlogGap(state, filters.status === 'overdue'))}`
      : '');

export function appointmentPageLabels(page, truncated = false) {
  const status = truncated
    ? `第 ${page.page} 頁，已載入 ${page.totalPages} 頁`
    : `第 ${page.page} 頁，共 ${page.totalPages} 頁`;
  return {
    status,
    summary: `${truncated ? '至少找到' : '找到'} ${page.totalCount} 筆${truncated ? '；資料還沒全部讀到，只找了讀到的這些。' : ''}`
  };
}

/**
 * 找預約的清單：勾選、日期時間、姓名、電話、掛號別＋療程、狀態、「打開」。
 * 打開＝同一張卡片在原地展開（appointment-card.js）。
 * @param {any} state
 * @param {any} filters
 * @param {any} [sort]
 * @param {Set<string>} [selectedIds]
 * @param {any} [pagination]
 * @param {{ cell?: (appointment: any) => string, now?: number }} [options]
 */
export function renderAppointments(
  state,
  filters,
  sort = DEFAULT_APPOINTMENT_SORT,
  selectedIds = new Set(),
  pagination = {},
  { cell, now = Date.now() } = {}
) {
  const page = appointmentPage(state, filters, sort, pagination, now);

  if (page.totalCount === 0 && state.appointmentsTruncated === true)
    return emptyState(
      '讀到的資料裡沒有符合條件的預約',
      '資料還沒全部讀到，只找了讀到的這些。'
    );
  if (page.totalCount === 0)
    return emptyState('沒有符合條件的預約', searchLimit(state, filters));

  // session 可能還沒建立（測試夾具、登入前的初始畫面）：缺 session 一律視為沒有任何權限。
  const canManageFollowUp = canManageFollowUpOf(state);
  const rows = page.entries
    .map((entry) =>
      appointmentRow(state, entry, {
        find: true,
        now,
        cell,
        canManageFollowUp,
        selected: selectedIds.has(entry.appointment.id)
      })
    )
    .join('');
  const heads = [
    '',
    '日期時間',
    '客人',
    '電話',
    '看診',
    '狀態',
    ...(cell === undefined ? [] : ['諮詢師']),
    ''
  ]
    .map((name) => `<span>${name}</span>`)
    .join('');
  return `<div class="appt-head is-find" aria-hidden="true">${heads}</div><ul class="appt-list is-find${cell === undefined ? '' : ' has-consultant'}">${rows}</ul>`;
}

// 逐筆回診確認只列「尚未決定」的已完成到診——存檔後即從這裡消失。已決定者
// 若要再改，透過櫃台清單回診版的「調整回診」把它放回 editingIds 暫時顯示。
export function renderFollowUps(state, editingIds = new Set()) {
  const completed = state.appointments.filter(
    (item) =>
      item.status === 'completed' &&
      (editingIds.has(item.id) ||
        !state.followUps.some((entry) => entry.appointmentId === item.id))
  );
  if (completed.length === 0)
    return emptyState(
      '沒有待確認的回診',
      '看診完成後會在此逐筆確認；已決定者可從清單的回診版「調整回診」再改。'
    );
  return completed
    .map((appointment) => {
      const decision = state.followUps.find(
        (item) => item.appointmentId === appointment.id
      );
      const recordedBy =
        decision === undefined
          ? '尚未登錄'
          : (state.workspace.accounts.find(
              (account) =>
                account.id ===
                (decision.followUpRecordedBy ?? decision.decidedBy)
            )?.label ??
            (decision.followUpRecordedByRole === undefined
              ? '合成帳號'
              : roleLabel(decision.followUpRecordedByRole)));
      const context = `<div data-client-form class="decision-card follow-up-decision-card" data-follow-up-form="${escapeHtml(appointment.id)}"><div class="follow-up-context"><span class="status-chip ${decision ? 'is-available' : 'is-reserved'}">${decision ? (decision.status === 'required' ? '要回診' : '不用回診') : '還沒登錄醫師指示'}</span><strong>${escapeHtml(patientLabel(state, appointment.patientId))}</strong><span>${escapeHtml(appointment.itemLabel ?? '')}</span><span class="field-hint">回診決定者：醫師 · 資料登錄者：${escapeHtml(recordedBy)}</span></div>`;
      // 尚未登錄時不預選（D10、N4）：沒動這欄就儲存，會寫入一筆醫師沒下過的指示。
      // 會漏填的欄位包在欄位容器裡：錯誤說明排在 label 外、同一容器的欄位正下方（N-b）。
      const statusField = `<div class="follow-up-field follow-up-status"><label>醫師指示<select name="status" required>${decision ? '' : '<option value="">請選擇醫師指示</option>'}<option value="required" ${decision?.status === 'required' ? 'selected' : ''}>要回診</option><option value="not_required" ${decision?.status === 'not_required' ? 'selected' : ''}>不用回診</option></select></label></div>`;
      const slotField = '<div data-follow-up-slot hidden></div>';
      if (state.online)
        return `${context}<div class="follow-up-row follow-up-row-primary">${statusField}</div>${slotField}<button class="button button-primary follow-up-submit" type="submit">儲存回診指示</button></div>`;
      const tags = FOLLOW_UP_NOTE_TAGS.map(
        (tag) =>
          `<label class="tag-option"><input type="checkbox" name="tags" value="${escapeHtml(tag.id)}" ${decision?.tags?.includes(tag.id) ? 'checked' : ''} />${escapeHtml(tag.label)}</label>`
      ).join('');
      let managerField = '';
      if (!state.online && isWorkbenchCapabilityEnabled('CASE_MANAGEMENT')) {
        const assignment = state.caseAssignments.find(
          (item) =>
            item.appointmentId === appointment.id && item.status === 'active'
        );
        const managerOptions = state.caseManagers
          .filter((item) => item.status === 'active')
          .map(
            (manager) =>
              `<option value="${escapeHtml(manager.id)}" ${assignment?.managerId === manager.id ? 'selected' : ''}>${escapeHtml(manager.label)}</option>`
          )
          .join('');
        const permissions = state.session?.permissions ?? [];
        const canAssign = permissions.includes(PERMISSIONS.ASSIGN_CASE);
        const canReassign = permissions.includes(PERMISSIONS.REASSIGN_CASE);
        const canEditManager =
          (assignment === undefined && canAssign) ||
          (assignment !== undefined && canReassign);
        managerField = canEditManager
          ? `<label class="follow-up-field follow-up-manager">個管師<select name="managerId"><option value="">${assignment ? '維持目前指派' : '暫不指派'}</option>${managerOptions}</select><span class="field-hint">${assignment ? `目前個管師：${escapeHtml(managerLabel(state, assignment.managerId))}` : '之後要換人，只有主管能改'}</span></label>`
          : `<div class="read-only-field follow-up-field follow-up-manager"><span>目前個管師</span><strong>${escapeHtml(assignment ? managerLabel(state, assignment.managerId) : '還沒指派')}</strong></div>`;
      }
      // W4（業主 2026-07-27）：病歷號碼填在這裡。這是櫃台第一次真的拿得到號碼的
      // 時機——患者已經到診、病歷已經開出來了。號碼掛在**患者**身上（回診時是
      // 同一個），所以欄位的預設值讀的是患者紀錄，不是這一筆預約。
      const chartNumber = patient(
        state,
        appointment.patientId
      )?.medicalRecordNumber;
      return `${context}<div class="follow-up-row follow-up-row-primary"><label class="follow-up-field follow-up-medical">病歷號碼<input name="medicalRecordNumber" type="text" maxlength="20" autocomplete="off" value="${escapeHtml(chartNumber ?? '')}"><span class="field-hint">照病歷上的號碼填，之後可以用它找預約。</span></label>${statusField}</div>${slotField}<div class="follow-up-row follow-up-row-secondary">${managerField}<div class="follow-up-field follow-up-certificate"><label>診斷書份數<input name="certificateCopies" type="number" min="0" max="10" value="${escapeHtml(String(decision?.certificateCopies ?? 0))}"></label></div><fieldset class="tag-picker follow-up-tags"><legend>回診項目<span class="phrase">（可複選）</span></legend>${tags}</fieldset></div><div class="follow-up-row follow-up-row-notes"><label class="follow-up-field follow-up-note">自填備註<input name="noteText" type="text" maxlength="120" value="${escapeHtml(decision?.noteText ?? '')}"></label><button class="button button-primary follow-up-submit" type="submit">儲存回診指示</button></div></div>`;
    })
    .join('');
}

// 個管指派同樣是掃描工作：管理者要一眼看出「誰還沒指派」。表格把狀態與患者
// 對齊成兩欄，比一疊卡片快得多。
//
// 每一列的指派表單放在最後一格裡——`<form>` 不能包住 `<tr>`（HTML 剖析器會把它
// 丟出表格外），但放進 `<td>` 完全合法。此 preserved renderer 現僅依 owner 核准的
// synthetic workbench scope 接線；這不代表 Case 已取得 production authority。
export function renderCaseAssignments(state) {
  if (!isWorkbenchCapabilityEnabled('CASE_MANAGEMENT')) return '';
  const completed = state.appointments.filter(
    (item) => item.status === 'completed'
  );
  if (completed.length === 0)
    return emptyState('尚無待指派個案', '看診完成後才會出現個管指派工作。');
  // 還沒指派的排前面：這一頁要做的就是它們。日期後面一定要有時間：線上清單不帶
  // 姓名時，同一天的幾列只靠時間分得出是誰。
  const rows = completed
    .map((appointment) => ({
      appointment,
      assignment: state.caseAssignments.find(
        (item) =>
          item.appointmentId === appointment.id && item.status === 'active'
      )
    }))
    .sort(
      (a, b) =>
        Number(a.assignment !== undefined) - Number(b.assignment !== undefined)
    )
    .map(({ appointment, assignment }) => {
      // 每一列的控制項都需要自己的名稱：螢幕閱讀器可以逐一跳過表單控制項，
      // 那時候看不到左邊的姓名，所以名稱裡帶上患者，才知道改的是誰。
      const who = patientLabel(state, appointment.patientId);
      const permissions = state.session?.permissions ?? [];
      const canEdit = permissions.includes(
        assignment === undefined
          ? PERMISSIONS.ASSIGN_CASE
          : PERMISSIONS.REASSIGN_CASE
      );
      // data-current：還是原來那一位時不顯示按鈕（workbench.css）。選單本身不送出，
      // 用鍵盤滑過選項才不會誤派。
      const options = state.caseManagers
        .filter((item) => item.status === 'active')
        .map(
          (manager) =>
            `<option value="${escapeHtml(manager.id)}"${assignment?.managerId === manager.id ? ' selected data-current' : ''}>${escapeHtml(manager.label)}</option>`
        )
        .join('');
      const verb = assignment ? '改派' : '指派';
      const manager = canEdit
        ? `<div data-client-form class="case-form" data-case-form="${escapeHtml(appointment.id)}"><select name="managerId" required aria-label="${escapeHtml(`${who} 的個管師`)}">${assignment ? '' : '<option value="" selected data-current>還沒指派</option>'}${options}</select><button class="button button-primary" type="submit" aria-label="${escapeHtml(`${verb}${who} 的個管師`)}">${verb}</button></div>`
        : `<span>${escapeHtml(assignment ? managerLabel(state, assignment.managerId) : '還沒指派')}</span>`;
      return `<li class="case-row" data-case-row="${escapeHtml(appointment.id)}"><span class="case-who"><strong>${escapeHtml(who)}</strong><span>${[
        // 日期和時間中間不空格；放不下時從這裡換行。
        keep(datedLabel(appointment.startsAt)) +
          keep(formatTime(appointment.startsAt)),
        keep(escapeHtml(BOOKING_KIND_LABELS[appointment.bookingKind] ?? '')),
        keep(escapeHtml(appointment.itemLabel ?? ''))
      ]
        .filter(Boolean)
        .join(' ')}</span></span>${manager}</li>`;
    })
    .join('');
  return `<ul class="case-list">${rows}</ul>`;
}

// 月度統計本來就是數字表：同一欄的數字要能上下比對（誰帶的患者多、哪一期
// 到診次數掉下來），卡片做不到這件事。數字欄靠右對齊、用等寬字，讓位數對齊。
export function renderWorkload(state) {
  if (!isWorkbenchCapabilityEnabled('PAYROLL_WORKLOAD')) return '';
  if (state.workload.length === 0)
    return emptyState('尚無月度工作量', '完成到診並指派個管師後才會產生統計。');
  const rows = state.workload
    .map(
      (entry) =>
        `<tr role="row" class="workload-row" data-workload-row="${escapeHtml(`${entry.managerId}:${entry.payrollPeriod}`)}"><td role="cell" data-label="個管師"><strong>${escapeHtml(managerLabel(state, entry.managerId))}</strong></td><td role="cell" data-label="期間"><span class="code">${escapeHtml(entry.payrollPeriod)}</span></td><td role="cell" data-label="不重複患者" class="numeric">${entry.uniquePatientCount}</td><td role="cell" data-label="完成到診" class="numeric">${entry.visitCount}</td><td role="cell" data-label="Credit" class="numeric">${entry.creditCount}</td></tr>`
    )
    .join('');
  const columns = [
    ['個管師', ''],
    ['期間', ''],
    ['不重複患者', ' class="numeric"'],
    ['完成到診', ' class="numeric"'],
    ['Credit', ' class="numeric"']
  ]
    .map(
      ([label, cls]) =>
        `<th scope="col" role="columnheader"${cls}>${label}</th>`
    )
    .join('');
  return `<table class="data-table workload-table" role="table"><caption>個管師月度工作量：不重複患者、完成到診次數與 credit（計算規則 completed_unique_patient / synthetic-v1）</caption><thead role="rowgroup"><tr role="row">${columns}</tr></thead><tbody role="rowgroup">${rows}</tbody></table>`;
}
