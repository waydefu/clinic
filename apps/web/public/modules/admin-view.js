import {
  APPOINTMENT_STATUS_LABELS,
  BOOKING_KIND_LABELS,
  BOOKING_NOTE_TAGS,
  DELETE_APPOINTMENT_REASONS,
  FOLLOW_UP_NOTE_TAGS,
  PATIENT_REQUEST_TAGS,
  PERMISSIONS,
  ROLE_LABELS,
  WEEKDAY_LABELS,
  ACTIVE_BOOKING_STATUSES
} from './constants.js';
import { SCHEDULE_CLOSURE_REASON_BY_LABEL } from '../vendor/domain/schedule.js';
import { icon } from './icons.js';
import { birthDateHasYear, maskIdentityDocument } from './patient-registry.js';
import { renderTagOptions } from './tag-picker.js';
import { isUpcomingSlot } from './schedule-engine.js';
import { taipeiDate, taipeiIso, taipeiTodayDate } from './taipei-time.js';
import {
  emptyState as renderEmptyState,
  escapeHtml,
  formatDateTime,
  formatFullDate,
  formatTime
} from './ui-format.js';
import {
  activeOperationalTasks,
  isWorkbenchCapabilityEnabled
} from './workbench-scope-policy.js';

// 工作臺的空狀態用線稿日曆圖示（患者頁沿用文字圓圈，見 ui-format.js）。
const emptyState = (title, description) =>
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

// 處置清單放這裡而不在 constants.js：constants.js 在患者頁的靜態載入鏈上。
// 櫃台對一筆預約可執行的處置。帶 permission 的項目只對具備該權限的帳號顯示。
const APPOINTMENT_ACTIONS = Object.freeze([
  { id: 'follow_up_confirm', label: '回診確認' },
  { id: 'reschedule', label: '改期' },
  { id: 'no_show', label: '未到' },
  { id: 'complete', label: '完成看診' },
  { id: 'complete_without_card', label: '完成看診（未帶卡）' },
  // W7（業主 2026-07-27）：把線上填過的資料印在紙本初診表的大框裡，其餘欄位
  // 留白讓患者到診時手寫。這是一張**排版頁**，不是電子病歷——不儲存任何病歷內容。
  { id: 'print_intake', label: '列印初診基本資料' },
  // 危險處置排最後、自成一組（workbench-A5）；文字寫全「取消預約」，不和確認框的關閉鍵混淆。
  { id: 'cancel', label: '取消預約' },
  {
    id: 'delete',
    label: '刪除紀錄',
    permission: PERMISSIONS.DELETE_APPOINTMENT
  },
  {
    id: 'correct_no_show',
    label: '更正爽約',
    permission: PERMISSIONS.CORRECT_NO_SHOW
  }
]);

export const auditLabels = {
  appointment_confirmed: '建立預約',
  appointment_notes_updated: '修改備註',
  cancellation_requested: '提出取消',
  appointment_cancelled: '確認取消',
  appointment_arrived: '標記到診',
  appointment_completed: '完成到診',
  appointment_completed_without_nhi_card: '完成到診（未帶健保卡）',
  appointment_no_show: '標記未到',
  appointment_no_show_corrected: '更正爽約',
  appointment_arrival_corrected: '更正到診',
  appointment_rescheduled: '改期',
  appointment_deleted: '刪除預約紀錄',
  follow_up_decided: '登錄回診指示',
  case_manager_assigned: '指派個管師',
  case_manager_reassigned: '改派個管師',
  schedule_published: '發布營業時間',
  account_created: '建立帳號',
  account_status_changed: '變更帳號狀態',
  announcement_saved: '儲存公告',
  maintenance_saved: '儲存維護設定',
  release_recorded: '新增發布紀錄',
  calendar_projection_synced: '日曆同步成功',
  calendar_projection_dead_lettered: '日曆同步失敗（死信）',
  calendar_projection_requeued: '死信重新排入'
};

const appointmentActions = new Set([
  'appointment_confirmed',
  'appointment_notes_updated',
  'cancellation_requested',
  'appointment_cancelled',
  'appointment_arrived',
  'appointment_completed',
  'appointment_completed_without_nhi_card',
  'appointment_no_show',
  'appointment_no_show_corrected',
  'appointment_arrival_corrected',
  'appointment_rescheduled',
  'appointment_deleted'
]);

// 未到用 ✕：實心圓點在空心圈裡看起來像單選鈕（F-W12-08）。
const statusIcons = {
  confirmed: icon('check'),
  cancellation_requested: icon('alert'),
  completed: icon('check'),
  cancelled: icon('minus'),
  no_show: icon('x')
};

function patient(state, id) {
  return state.patients.find((item) => item.id === id);
}

// 確認句、稽核與日曆列寫「哪一位、哪個時段」，不露內部 id（workbench-5、workbench-8）。
export function appointmentTarget(state, id) {
  const item = state.appointments.find((entry) => entry.id === id);
  if (item === undefined)
    return id === 'workspace' ? '工作臺設定' : '已刪除的預約';
  return `${patientLabel(state, item.patientId)} ${formatFullDate(item.startsAt)} ${formatTime(item.startsAt)}`;
}

// 清單只顯示遮罩後的身分證字號，避免在櫃台螢幕上完整外露。
// C1 伺服器清單不帶病患資料（ADR-0007），沒有姓名時顯示「（未留姓名）」，不印任何編號。
function patientLabel(state, id) {
  const record = patient(state, id);
  return record?.name ?? '（未留姓名）';
}
// 日期、星期、療程名稱與短值各自不斷行（ART-D3、ART-T7）：欄寬不夠時只在片段之間
// 換行，不會變成「2026年12月3⏎日」「本⏎國」。
const keep = (html) => html && `<span class="nowrap">${html}</span>`;
const keepEach = (text, separator) =>
  text
    .split(separator)
    .map((part) => keep(escapeHtml(part)))
    .join(separator);
// 「2026年12月31日」整段不斷行，只在日期與星期之間換行：桌機清單排成「日期／星期
// 時間」兩行（ART-D3，W2；欄寬由 workbench.css 收窄的表格內距讓出來）。
const keepDate = (value) => keepEach(formatFullDate(value), ' ');
// 段與段之間看得見的「·」由 workbench.css 畫，換行時落在行首的那一個被裁掉，所以
// 「·」不會出現在行首或行尾（W2）；文字裡另留一個視覺隱藏的「 · 」，複製與搜尋時
// 段落仍分得開。
const pieces = (list) =>
  list
    .filter(Boolean)
    .map(keep)
    .join('<span class="visually-hidden"> · </span>');

function patientDetail(state, appointment) {
  const record = patient(state, appointment.patientId);
  // 國籍先看預約上的 `intakeNationality`（ADR-0007，這次到診的事實）：C1 的伺服器
  // 清單只帶它、不帶病患資料，所以沒有病患紀錄時也要顯示。
  const nationality =
    NATIONALITY_LABELS[appointment.intakeNationality ?? record?.nationality];
  const shownNationality = nationality && `國籍：${nationality}`;
  const identityReview =
    appointment.identityReviewRequired === true ? '待櫃台確認' : undefined;
  // API 不帶舊病患資料；只顯示注意旗標，不讓工作臺自動取用封存身分。
  if (record === undefined) return pieces([shownNationality, identityReview]);
  // 新預約的生日只有月日（`--05-20`，BOOKING-MINIMIZATION-2026-09-22）。直接印
  // 出來櫃台會看到兩個減號，像是資料壞掉；換成「生日 5/20」；沒有標籤會被看成預約日期。舊紀錄可能帶年份。
  const birth = !record.birthDate
    ? ''
    : birthDateHasYear(record.birthDate)
      ? record.birthDate
      : record.birthDate.slice(2).split('-').map(Number).join('/');
  // 沒有值的段落整段不出現（filter 掉 falsy），而不是印一個空欄位。
  return pieces([
    // 員工清單顯示完整手機（STAFF-LIST-PATIENT-DISPLAY-2026-11-23）。
    record.phone && escapeHtml(record.phone),
    // C1 伺服器清單不帶生日，沒有就整段不出現。
    birth && `生日 ${escapeHtml(birth)}`,
    shownNationality,
    identityReview,
    // 證件與「預計攜帶健保卡」只存在於舊紀錄；新資料不再收集。
    (record.nationalId || record.passportNumber) &&
      escapeHtml(maskIdentityDocument(record)),
    // 病歷號碼是診所自編的流水號，不是敏感識別碼，所以**不遮罩**。沒有號碼時
    // 櫃台看到的是「還沒開病歷」。
    record.medicalRecordNumber &&
      `病歷 ${escapeHtml(record.medicalRecordNumber)}`,
    typeof record.hasNhiCard === 'boolean' &&
      `健保卡：${record.hasNhiCard ? '預計攜帶' : '未登記攜帶'}`
  ]);
}

// 固定字串，不含使用者輸入，所以輸出時不必再跳脫。模組內部常數，沒有匯出，
// 所以不另外 freeze（工作臺傳輸預算很緊）。
const NATIONALITY_LABELS = { domestic: '本國', foreign: '外國' };

function detailRow(state, appointment) {
  return `<span class="code detail-line">${patientDetail(state, appointment)}</span>`;
}

// 哪些處置在什麼狀態下可用，集中在這裡，避免選單與 domain 規則各說各話。
function actionEnabled(actionId, appointment, online) {
  const active = ACTIVE_BOOKING_STATUSES.includes(appointment.status);
  switch (actionId) {
    case 'follow_up_confirm':
      return appointment.status === 'completed';
    // 已到診不能改期：改期會把狀態寫回「預約成立」。
    case 'reschedule':
      return active && appointment.status !== 'arrived';
    case 'complete':
    case 'complete_without_card':
      return appointment.status === 'arrived';
    // 列印不改變任何狀態，只是把已有的資料排版印出來。
    // 只在**看診發生之前**可用：那是一張初診資料表，用途是患者到診時拿著它把
    // 其餘欄位手寫補齊。看診結束之後那張紙早就填完了，再印一張空的沒有意義
    // ——而且會讓「已完成到診」那一列多出一個次要動作，把原本直接可按的
    // 「刪除紀錄」推進下拉選單裡（那是刻意不要的，見 workbench-lifecycle 的斷言）。
    case 'print_intake':
      return ['confirmed', 'cancellation_requested'].includes(
        appointment.status
      );
    // 刪除不是生命週期的一步，而是清掉本來就不該存在的紀錄，因此任何狀態
    // 都可以刪；能不能刪由權限決定，不由狀態決定。
    case 'delete':
      return true;
    case 'correct_no_show':
      // The local demo store has no correction route, so offer it online only.
      return (
        online === true &&
        appointment.status === 'no_show' &&
        taipeiDate(appointment.startsAt) === taipeiTodayDate()
      );
    default:
      return active;
  }
}

function primaryAction(appointment, decided, canManageFollowUp) {
  let action;
  if (appointment.status === 'confirmed' || appointment.status === 'arrived')
    action = {
      id: appointment.status === 'confirmed' ? 'arrive' : 'complete',
      label: appointment.status === 'confirmed' ? '到診' : '完成看診',
      icon: icon('check'),
      className: 'appointment-arrival-button'
    };
  else if (appointment.status === 'cancellation_requested')
    action = {
      id: 'cancel',
      label: '確認取消',
      icon: icon('x'),
      className: 'appointment-cancel-button'
    };
  else if (appointment.status === 'completed' && canManageFollowUp)
    action = {
      id: 'follow_up_confirm',
      label: decided ? '查看回診指示' : '登錄回診指示',
      icon: icon('refresh'),
      className: 'appointment-follow-up-button'
    };
  if (action === undefined) return { id: undefined, html: '' };
  return {
    id: action.id,
    html: `<button class="button appointment-primary-action ${action.className}" type="button" data-appointment-action="${escapeHtml(action.id)}" data-appointment-id="${escapeHtml(appointment.id)}"><span aria-hidden="true">${action.icon}</span>${escapeHtml(action.label)}</button>`
  };
}

function actionMenu(appointment, primaryActionId, permissions, online) {
  const items = APPOINTMENT_ACTIONS.filter(
    (action) =>
      action.id !== primaryActionId &&
      action.id !== 'follow_up_confirm' &&
      // 沒有權限的處置根本不出現在選單裡。這只是介面：store 每條路徑仍各自
      // requirePermission，隱藏按鈕從來不是授權。
      (action.permission === undefined ||
        permissions.includes(action.permission)) &&
      actionEnabled(action.id, appointment, online)
  );
  if (items.length === 0) return '';
  // 只剩一個選項時不要包成下拉選單：把一個動作藏在「更多處置」後面，等於多一次
  // 點擊卻沒有換到任何整理效果，使用者也看不出裡面有什麼。直接攤平成按鈕。
  const danger = (action) => action.id === 'cancel' || action.id === 'delete';
  if (items.length === 1) {
    const action = items[0];
    return `<button class="button button-tertiary${danger(action) ? ' danger-text' : ''}" type="button" data-appointment-action="${escapeHtml(action.id)}" data-appointment-id="${escapeHtml(appointment.id)}">${escapeHtml(action.label)}</button>`;
  }
  const buttons = (group) =>
    group
      .map(
        (action) =>
          `<button type="button"${danger(action) ? ' class="danger-text"' : ''} data-appointment-action="${escapeHtml(action.id)}" data-appointment-id="${escapeHtml(appointment.id)}">${escapeHtml(action.label)}</button>`
      )
      .join('');
  const risky = items.filter(danger);
  return `<details class="action-menu"><summary><span class="action-menu-icon" aria-hidden="true">${icon('dots')}</span><span>更多處置</span><span class="action-menu-chevron" aria-hidden="true">${icon('chevronDown')}</span></summary><div class="action-menu-list">${buttons(items.filter((action) => !danger(action)))}${risky.length === 0 ? '' : `<div class="action-menu-danger">${buttons(risky)}</div>`}</div></details>`;
}
function managerLabel(state, id) {
  return state.caseManagers.find((item) => item.id === id)?.label ?? id;
}

function tagLabels(ids, catalogue) {
  return (ids ?? [])
    .map((id) => catalogue.find((tag) => tag.id === id)?.label)
    .filter((label) => label !== undefined);
}

/**
 * 每一列的選取方塊。
 *
 * 名稱必須逐列不同：螢幕閱讀器可以只在表單控制項之間跳，那時候看不到同一列的
 * 其他格，一整排都叫「選取」的話根本分不出在勾誰。所以名稱帶上患者與時間。
 * 「全選」則刻意放在表格**外面**的工具列，不放在這一欄的表頭——放進表頭會讓
 * 它變成底下每一個選取方塊的欄位名，把每一列的名稱都汙染成「全選」。
 */
function selectCell(state, entry, selectedIds) {
  const { appointment, effectiveStart } = entry;
  const who = patientLabel(state, appointment.patientId);
  const when = `${formatFullDate(effectiveStart)} ${formatTime(effectiveStart)}`;
  const checked = selectedIds.has(appointment.id) ? ' checked' : '';
  // 方塊包在 `<label>` 裡，讓整格都是點擊區——20px 的方塊在一整片列裡仍然不好
  // 命中，而 padding 對 checkbox 這種取代元素不可靠。`aria-label` 仍決定可及
  // 名稱，label 只負責把可點面積撐大。
  return `<td role="cell" data-label="選取"><label class="row-select-hit"><input type="checkbox" class="row-select" data-appointment-select="${escapeHtml(appointment.id)}" aria-label="${escapeHtml(`選取 ${who} ${when}`)}"${checked}></label></td>`;
}

/**
 * 首頁的待辦，依**急迫性**排序。
 *
 * 急迫性的定義是「多久沒處理會造成傷害」，不是「哪個功能比較重要」：
 *
 *  1. 取消待確認——沒處理就一直佔著時段，別的患者訂不到。傷害每分鐘都在累積。
 *  2. 回診尚未決定——患者離開診所前應該確認是否需要回診，不必當場排期。
 *  3. 個管尚未指派——影響的是月度統計與後續追蹤，可以晚一點。
 *  4. 日曆投影待處理——只影響提醒事件，患者的預約本身不受影響，排最後。
 *
 * 三條原則（見設計文件 §8）：數量為零的待辦**不出現**；最急的那一張放大；
 * 全部為零時保持安靜，而不是顯示四個綠色的零。
 */
const OPERATIONAL_TASKS = [
  // Frozen descriptors remain beside their renderer implementation for a
  // future reviewed reactivation. activeOperationalTasks() removes them from
  // the Phase 1 projection before counts or links are rendered.
  // W2（業主 2026-07-27）：已過看診時間十分鐘、狀態仍停在「預約成立」。
  // 排在最前面：那一列代表的是一個現在正站在門口、或根本沒出現的人，而清單
  // 依時間排序會讓它一路往下沉、安靜地被忘掉。取消待確認雖然也在累積傷害，
  // 但那是「時段被佔住」，比不上「有人在現場沒被處理」。
  {
    key: 'overdueArrivals',
    title: '已過時未處理',
    why: '已過看診時間十分鐘仍未按到診或未到',
    href: '#appointments-section',
    tone: 'danger'
  },
  {
    key: 'cancellationRequests',
    title: '取消待確認',
    why: '未確認前時段仍被佔用，其他患者訂不到',
    href: '#appointments-section',
    tone: 'danger'
  },
  {
    key: 'patientCancellations',
    title: '患者已自行取消',
    why: '時段已經空出來；需要時可聯絡患者另約',
    href: '#appointments-section',
    tone: 'warning'
  },
  {
    key: 'pendingFollowUps',
    title: '回診尚未決定',
    why: '患者離開前應確認是否需要回診',
    href: '#appointments-section',
    tone: 'warning'
  },
  {
    key: 'pendingCaseAssignments',
    title: '個管尚未指派',
    why: '影響月度統計與後續追蹤',
    href: '#case-section',
    tone: 'warning'
  },
  {
    key: 'outboxPending',
    title: '日曆投影待處理',
    why: '只影響提醒事件，預約本身不受影響',
    href: '#audit-section',
    tone: 'neutral'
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
  const pending = activeOperationalTasks(OPERATIONAL_TASKS)
    .map((task) => ({
      ...task,
      count: taskCount(state.tasks, task.key)
    }))
    .filter(
      (task) =>
        task.count > 0 && (task.key !== 'outboxPending' || canViewGovernance)
    );

  // 一切正常時保持安靜。四個綠色的零跟三筆待辦佔一樣大的版面，等於什麼都
  // 沒說；這裡改成一句話講完，把注意力留給真的需要處理的事。
  if (pending.length === 0)
    return `<p class="tasks-clear"><span class="tasks-clear-icon" aria-hidden="true">${icon('check')}</span>目前沒有待辦事項。</p>`;

  return pending
    .map(
      (task, index) =>
        `<a class="task-card task-${task.tone}${index === 0 ? ' task-lead' : ''}" data-task-key="${task.key}" href="${task.href}"><strong>${task.count}</strong><span class="task-title">${escapeHtml(task.title)}</span><span class="task-why">${escapeHtml(task.why)}</span></a>`
    )
    .join('');
}

/**
 * 「下一位」。
 *
 * 這是櫃台整天問最多次的問題，而先前首頁完全沒有。取的是**還沒到的、已確認**
 * 的最早一筆；時間字串自帶 +08:00 偏移，所以直接用毫秒比較就好（與
 * `isUpcomingSlot` 同一個做法），不必自己拆時區。
 */
export const nextUpAppointment = (state, now = Date.now()) =>
  state.appointments
    .filter(
      (item) => item.status === 'confirmed' && Date.parse(item.startsAt) > now
    )
    .sort(
      (left, right) => Date.parse(left.startsAt) - Date.parse(right.startsAt)
    )[0];

export function renderNextUp(state, now = Date.now()) {
  const next = nextUpAppointment(state, now);
  if (next === undefined)
    return '<p class="next-up-empty">目前沒有已確認的後續預約。</p>';

  const record = patient(state, next.patientId);
  const phone =
    record?.phone === undefined
      ? ''
      : `<span class="code">${escapeHtml(record.phone)}</span>`;
  return `<p class="eyebrow">下一位</p><p class="next-up-time"><strong>${escapeHtml(formatTime(next.startsAt))}</strong><span>${escapeHtml(formatFullDate(next.startsAt))}</span></p><p class="next-up-patient"><strong>${escapeHtml(patientLabel(state, next.patientId))}</strong><span>${escapeHtml(BOOKING_KIND_LABELS[next.bookingKind] ?? '')}${next.itemLabel ? ` · ${escapeHtml(next.itemLabel)}` : ''}</span>${phone}</p><a class="summary-action" href="#appointments-section"><span class="summary-action-icon" aria-hidden="true">${icon('arrowRight')}</span>前往處理清單</a>`;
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

// 備註可改的狀態，與 updateAppointmentNotes 的規則一致：已取消或未到的
// 預約是已經發生的事實，不再修改。
function notesEditable(appointment) {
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

function followUpQueueCard(state, entry, permissions, selectedIds) {
  const { appointment, decision, effectiveStart } = entry;
  const hasTarget = decision.dueDate && decision.dueTime;
  const timeCell = hasTarget
    ? `<span class="cell-date">${keepDate(effectiveStart)}</span> <strong class="cell-time">${escapeHtml(formatTime(effectiveStart))}</strong>`
    : `<span class="cell-date">稍後再排期</span> <strong class="cell-time">稍後再排期</strong>`;
  const notes = tagLabels(decision.tags, FOLLOW_UP_NOTE_TAGS);
  if (decision.noteText) notes.push(decision.noteText);
  const noteRow =
    notes.length === 0
      ? ''
      : `<p class="note-row">${notes.map((note) => `<span class="note-chip">${escapeHtml(note)}</span>`).join('')}</p>`;
  // 確認回診＝從已發布時段建 follow_up；調整＝再改指示；取消＝not_required。
  const canManage = permissions.includes(PERMISSIONS.MANAGE_FOLLOW_UP);
  // 缺 session 時（測試夾具、登入前）不顯示這些動作，而非拋錯。
  const adjust = canManage
    ? `<button class="button appointment-primary-action appointment-follow-up-button" type="button" data-follow-up-edit="${escapeHtml(appointment.id)}"><span aria-hidden="true">${icon('refresh')}</span>調整回診</button>`
    : '';
  const confirmFollowUp = canManage
    ? `<button class="button button-primary appointment-primary-action" type="button" data-follow-up-book="${escapeHtml(appointment.id)}"><span aria-hidden="true">${icon('check')}</span>確認回診</button>`
    : '';
  const cancelFollowUp = canManage
    ? `<button class="button button-danger-outline appointment-primary-action" type="button" data-follow-up-cancel="${escapeHtml(appointment.id)}"><span aria-hidden="true">${icon('x')}</span>${state.online ? '改為不需回診' : '取消回診'}</button>`
    : '';
  return `<tr role="row" class="appointment-row follow-up-pending" data-appointment-card="${escapeHtml(appointment.id)}" data-follow-up-pending="${escapeHtml(appointment.id)}">${selectCell(state, entry, selectedIds)}<td role="cell" data-label="時間">${timeCell}</td><td role="cell" data-label="患者"><strong>${escapeHtml(patientLabel(state, appointment.patientId))}</strong>${detailRow(state, appointment)}</td><td role="cell" data-label="掛號別"><span class="appointment-kind">回診</span></td><td role="cell" data-label="療程">回診</td><td role="cell" data-label="狀態"><span class="status-chip is-reserved"><span class="status-icon" aria-hidden="true">${icon('refresh')}</span>待安排回診</span>${noteRow}</td><td role="cell" data-label="處置"><div class="appointment-controls">${confirmFollowUp}${adjust}${cancelFollowUp}</div></td></tr>`;
}

// 櫃台清單的欄位定義。`sortKey` 有值的才可排序——「處置」是一堆按鈕，排它沒有
// 意義。排序鍵回傳的字串一律用 zh-Hant 定序比較，中文才會照筆劃／注音排而不是
// 照 UTF-16 碼位。
const APPOINTMENT_COLUMNS = [
  { label: '選取' },
  { label: '時間', sortKey: 'time' },
  { label: '患者', sortKey: 'patient' },
  { label: '掛號別', sortKey: 'kind' },
  { label: '療程', sortKey: 'item' },
  { label: '狀態', sortKey: 'status' },
  { label: '處置' }
];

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
  item: (state, entry) => entry.appointment.itemLabel ?? '',
  status: (state, entry) =>
    entry.mode === 'followup'
      ? '待安排回診'
      : (APPOINTMENT_STATUS_LABELS[entry.appointment.status] ??
        entry.appointment.status ??
        '')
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

function appointmentEntries(state, filters, sort = DEFAULT_APPOINTMENT_SORT) {
  const query = filters.query.trim().toLocaleLowerCase('zh-Hant');
  const today = taipeiTodayDate();
  return (
    state.appointments
      .map((appointment) => queueEntry(state, appointment))
      .filter((entry) => entry !== undefined)
      .filter((entry) => {
        const { appointment, mode, effectiveStart } = entry;
        const record = patient(state, appointment.patientId);
        const statusMatches =
          filters.status === 'all' ||
          appointment.status === filters.status ||
          (filters.status === 'active' &&
            ['confirmed', 'cancellation_requested'].includes(
              appointment.status
            )) ||
          // 「當日」＝效期落在今天，初診與回診都算（回診版用回診目標日）。
          (filters.status === 'today' && taipeiDate(effectiveStart) === today);
        const kindMatches =
          filters.kind === 'all' ||
          // 回診版一律視為「回診」掛號別。
          (mode === 'followup'
            ? filters.kind === 'follow_up'
            : appointment.bookingKind === filters.kind);
        const queryMatches =
          query === '' ||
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
            .some((value) =>
              String(value).toLocaleLowerCase('zh-Hant').includes(query)
            );
        return statusMatches && kindMatches && queryMatches;
      })
      // 預設依效期（回診版用回診日）由近到遠；使用者點欄位標題可改。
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
  { page = 1, pageSize = DEFAULT_APPOINTMENT_PAGE_SIZE } = {}
) {
  const allEntries = appointmentEntries(state, filters, sort);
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

export function appointmentPageLabels(page, truncated = false) {
  const status = truncated
    ? `第 ${page.page} 頁，已載入 ${page.totalPages} 頁`
    : `第 ${page.page} 頁，共 ${page.totalPages} 頁`;
  const count = `${truncated ? '至少' : '共'} ${page.totalCount} 筆結果，本頁顯示 ${page.ids.length} 筆`;
  return {
    status,
    summary: `${count}（${status}）${truncated ? '；尚有資料未載入，篩選與搜尋僅涵蓋已載入資料。' : ''}`
  };
}

export function renderAppointments(
  state,
  filters,
  sort = DEFAULT_APPOINTMENT_SORT,
  selectedIds = new Set(),
  pagination = {}
) {
  const page = appointmentPage(state, filters, sort, pagination);
  const entries = page.entries;

  if (page.totalCount === 0 && state.appointmentsTruncated === true)
    return emptyState(
      '已載入的資料沒有符合條件的預約',
      '尚有資料未載入；篩選與搜尋僅涵蓋已載入資料。'
    );
  if (page.totalCount === 0)
    return emptyState(
      filters.status === 'today' ? '今日尚無預約' : '沒有符合條件的預約',
      filters.status === 'today'
        ? '今日以外的預約可改看「全部狀態」瀏覽。'
        : '可調整篩選，或展開下方「建立新預約」。'
    );

  // session 可能還沒建立（測試夾具、登入前的初始畫面）。缺 session 時一律
  // 視為沒有任何權限：隱藏管理控制項，而不是整個清單拋錯。
  // 被委派的權限也要讓入口出現，否則櫃台連「出示授權碼」的機會都沒有。入口
  // 出現不等於授權：送出時仍要通過 requirePermissionOrDelegation。
  const permissions = [
    ...(state.session?.permissions ?? []),
    ...(state.session?.delegatable ?? [])
  ];
  const canManageFollowUp = permissions.includes(PERMISSIONS.MANAGE_FOLLOW_UP);
  const rows = entries
    .map((entry) => {
      if (entry.mode === 'followup')
        return followUpQueueCard(state, entry, permissions, selectedIds);
      const appointment = entry.appointment;
      const notes = tagLabels(appointment.noteTags, BOOKING_NOTE_TAGS);
      // W3：這一次忘了帶健保卡。它是預約層級的事實，與患者的「預計攜帶」分開，
      // 所以顯示在這一列的備註區，而不是改寫患者那一行。
      if (appointment.nhiCardMissing === true) notes.push('本次未帶健保卡');
      if (appointment.patientCancelledAt && appointment.status === 'cancelled')
        notes.push('患者自行取消');
      // 患者自己在預約時寫的話與勾的標籤（P7／P9）。它們與櫃台的營運備註分開存，
      // 但在同一個地方顯示——櫃台要看的是「這一筆有什麼要注意的」，不是誰寫的。
      for (const label of tagLabels(
        appointment.requestTags,
        LEGACY_REQUEST_TAGS
      ))
        notes.push(label);
      if (appointment.patientNote)
        notes.push(`患者：${appointment.patientNote}`);
      if (appointment.noteText) notes.push(appointment.noteText);
      const noteRow =
        notes.length === 0
          ? ''
          : `<p class="note-row">${notes.map((note) => `<span class="note-chip">${escapeHtml(note)}</span>`).join('')}</p>`;
      const decided = state.followUps.some(
        (item) => item.appointmentId === appointment.id
      );
      // 改期表單只在還能改期的狀態出現，與 actionEnabled 的閘門一致；
      // 否則按「確認改期」只會被 domain 拒絕，看起來像沒反應。
      const rescheduleForm = actionEnabled('reschedule', appointment)
        ? `<div data-client-form class="reschedule-form" data-reschedule-form="${escapeHtml(appointment.id)}" hidden><div class="slot-host" data-slot-host="reschedule" role="group" aria-label="改期至"></div><input type="hidden" name="slotId"><button class="button button-primary" type="submit">確認改期</button></div>`
        : '';
      // 備註是營運註記（當天到、國外客…），與臨床決定無關，因此放在處置
      // 選單外面直接可按；已取消／未到的預約不再開放修改。
      const editable = notesEditable(appointment);
      const notesControl = editable
        ? `<button class="text-button appointment-note-button" type="button" data-notes-toggle="${escapeHtml(appointment.id)}" aria-expanded="false"><span aria-hidden="true">${icon('pencil')}</span>修改備註</button>`
        : '';
      const primary = primaryAction(appointment, decided, canManageFollowUp);
      const notesForm = editable
        ? `<div data-client-form class="notes-form" data-notes-form="${escapeHtml(appointment.id)}" hidden><fieldset class="tag-picker"><legend>備註（可複選）</legend>${renderTagPicker(appointment.noteTags ?? [], 'notes')}</fieldset><label>自填備註<input name="noteText" type="text" maxlength="120" value="${escapeHtml(appointment.noteText ?? '')}"></label><div class="notes-form-actions"><button class="button button-primary" type="submit">儲存備註</button><button class="text-button" type="button" data-notes-cancel="${escapeHtml(appointment.id)}">取消</button></div></div>`
        : '';
      // 展開式的表單放在跨欄的第二列。只有真的有表單時才產生那一列——空的
      // <tr> 在表格裡仍是一列，會在每筆預約之間留下一道看不出原因的縫。
      const forms =
        rescheduleForm === '' && notesForm === ''
          ? ''
          : `<tr role="row" class="appointment-forms" data-appointment-forms="${escapeHtml(appointment.id)}"><td role="cell" colspan="7">${rescheduleForm}${notesForm}</td></tr>`;
      return `<tr role="row" class="appointment-row" data-appointment-card="${escapeHtml(appointment.id)}">${selectCell(state, entry, selectedIds)}<td role="cell" data-label="時間"><span class="cell-date">${keepDate(appointment.startsAt)}</span> <strong class="cell-time">${escapeHtml(formatTime(appointment.startsAt))}</strong></td><td role="cell" data-label="患者"><strong>${escapeHtml(patientLabel(state, appointment.patientId))}</strong>${detailRow(state, appointment)}</td><td role="cell" data-label="掛號別"><span class="appointment-kind">${escapeHtml(BOOKING_KIND_LABELS[appointment.bookingKind] ?? '')}</span></td><td role="cell" data-label="療程"><span>${keepEach(appointment.itemLabel ?? '', '、')}</span></td><td role="cell" data-label="狀態"><span class="status-chip status-${escapeHtml(appointment.status)}"><span class="status-icon" aria-hidden="true">${statusIcons[appointment.status] ?? ''}</span>${escapeHtml(APPOINTMENT_STATUS_LABELS[appointment.status] ?? appointment.status)}</span>${noteRow}</td><td role="cell" data-label="處置"><div class="appointment-controls">${primary.html}${notesControl}${actionMenu(appointment, primary.id, permissions, state.online)}</div></td></tr>${forms}`;
    })
    .join('');

  // 真正的表格，不是一疊卡片。櫃台在這裡做的事是掃描與比對——同一欄的時間、
  // 姓名與狀態要能垂直對齊才快；卡片把每一筆都包成一個獨立區塊，一屏看得到的
  // 筆數少，欄位也對不齊。
  //
  // `<caption>` 給螢幕閱讀器交代這張表是什麼；視覺上的標題已經在表格外面，
  // 所以它只在無障礙樹裡存在。
  // ARIA role 看起來多餘，但它們是必要的：手機版把 table/tr/td 改成
  // `display: block` 來堆疊，而**改變 display 會讓瀏覽器把表格語意從無障礙樹上
  // 拿掉**（Adrian Roselli 記錄過，Firefox 至今仍會）。螢幕閱讀器因此不再把它
  // 當表格，欄位與表頭的關聯整個消失。明確標上 role 就把語意釘回去。
  // 對照表出自〈Tables, CSS Display Properties, and ARIA〉：table / rowgroup /
  // row / columnheader / cell。
  // 可排序的欄位照 WAI-ARIA APG 的 sortable table 做：`aria-sort` 掛在 `th` 上、
  // 值只有 ascending／descending，**同一時間只有一欄**帶值（其餘不寫這個屬性）；
  // 欄名包成 `<button>`，鍵盤操作就交給瀏覽器原生的按鈕行為，不必自己接鍵盤。
  // 方向箭頭是純裝飾，設 aria-hidden 免得被讀進按鈕的可及名稱。
  const columns = APPOINTMENT_COLUMNS.map(({ label, sortKey }) => {
    if (sortKey === undefined)
      return `<th scope="col" role="columnheader">${label}</th>`;
    const active = sort.column === sortKey;
    const ariaSort = active ? ` aria-sort="${sort.direction}"` : '';
    const arrow = active
      ? `<span class="sort-arrow" aria-hidden="true">${icon(sort.direction === 'ascending' ? 'chevronUp' : 'chevronDown')}</span>`
      : '';
    return `<th scope="col" role="columnheader"${ariaSort}><button class="sort-button" type="button" data-sort-column="${escapeHtml(sortKey)}">${label}${arrow}</button></th>`;
  }).join('');
  // caption 在視覺上是隱藏的，所以順便在這裡把「怎麼改排序」講給螢幕閱讀器聽，
  // 不必在每一顆欄名按鈕上重複一次。
  const sorted = APPOINTMENT_COLUMNS.find(
    (column) => column.sortKey === sort.column
  );
  const direction = sort.direction === 'ascending' ? '遞增' : '遞減';
  return `<table class="data-table appointment-table" role="table"><caption>櫃台處理清單，目前依${escapeHtml(sorted?.label ?? '時間')}${direction}排序。點欄位標題可變更排序。</caption><thead role="rowgroup"><tr role="row">${columns}</tr></thead><tbody role="rowgroup">${rows}</tbody></table>`;
}

// 排班的三段各自是一張小表。它們的欄位不同（星期／日期／掛號別），硬併成一張
// 會逼出一堆空格，所以維持三張，共用 .data-table 的樣式與手機堆疊。
//
// 已發布版與草稿版用的是同一個函式，差別只有 `editable`：草稿才有刪除按鈕。
// 因此「操作」欄只在可編輯時才存在——不可編輯時留一欄空白會讓兩邊看起來像
// 少了東西。
function scheduleTable(caption, columns, rows, emptyText) {
  const head = columns
    .map((label) => `<th scope="col" role="columnheader">${label}</th>`)
    .join('');
  const body =
    rows === ''
      ? `<tr role="row"><td role="cell" colspan="${columns.length}" class="empty-cell">${escapeHtml(emptyText)}</td></tr>`
      : rows;
  return `<table class="data-table schedule-table" role="table"><caption>${escapeHtml(caption)}</caption><thead role="rowgroup"><tr role="row">${head}</tr></thead><tbody role="rowgroup">${body}</tbody></table>`;
}

// 原因代碼 → 中文；只有員工看得到（SCHEDULE-CLOSURE-2026-12-17）。
const CLOSURE_REASON_LABELS = Object.fromEntries(
  Object.entries(SCHEDULE_CLOSURE_REASON_BY_LABEL).map(([label, code]) => [
    code,
    label
  ])
);

// 「2026-12-30 週三」：日期與星期各自不斷行，欄位窄時只在兩者之間換行。
const scheduleDate = (date) =>
  `<strong><span class="nowrap">${escapeHtml(date)}</span> <span class="nowrap">${WEEKDAY_LABELS[new Date(`${date}T00:00:00Z`).getUTCDay()]}</span></strong>`;

// 手動加的與 Google 日曆帶進來的各算各的：時間一樣也不能刪一段、少兩段。
export const sameClosure = (a, b) =>
  a.calendarBlockId === b.calendarBlockId &&
  a.date === b.date &&
  a.startLocalTime === b.startLocalTime &&
  a.endLocalTime === b.endLocalTime;

export function renderSchedule(schedule, editable) {
  const label = editable ? '草稿' : '已發布';
  const actionColumn = editable ? ['操作'] : [];
  const weekly = schedule.weeklyAvailability
    .flatMap((entry) =>
      entry.intervals.map(
        (interval, index) =>
          `<tr role="row" data-weekly-row="${entry.weekday}:${index}"><td role="cell" data-label="星期"><strong>${WEEKDAY_LABELS[entry.weekday]}</strong></td><td role="cell" data-label="時段"><span class="code">${escapeHtml(interval.startLocalTime)}–${escapeHtml(interval.endLocalTime)}</span></td>${editable ? `<td role="cell" data-label="操作"><button class="text-button danger-text" type="button" data-remove-weekly="${entry.weekday}:${index}">刪除時段</button></td>` : ''}</tr>`
      )
    )
    .join('');
  const exceptions = schedule.dateExceptions
    .map(
      (entry) =>
        `<tr role="row" data-exception-row="${escapeHtml(entry.date)}"><td role="cell" data-label="日期">${scheduleDate(entry.date)}</td><td role="cell" data-label="內容">${entry.kind === 'closed' ? '休診' : `<span>加開 ${entry.intervals.map((item) => `<span class="code nowrap">${escapeHtml(item.startLocalTime)}–${escapeHtml(item.endLocalTime)}</span>`).join('、')}</span>`}</td>${editable ? `<td role="cell" data-label="操作"><button class="text-button danger-text" type="button" data-remove-exception="${escapeHtml(entry.date)}">刪除例外</button></td>` : ''}</tr>`
    )
    .join('');
  const closures = (schedule.closures ?? [])
    .map(
      (entry, index) =>
        `<tr role="row" data-closure-row="${index}"><td role="cell" data-label="日期">${scheduleDate(entry.date)}</td><td role="cell" data-label="內容"><span><span class="code nowrap">${escapeHtml(entry.startLocalTime)}–${escapeHtml(entry.endLocalTime)}</span> <span class="nowrap">${escapeHtml(CLOSURE_REASON_LABELS[entry.reason] ?? '其他')}</span>${entry.calendarBlockId === undefined ? '' : ' <span class="nowrap">Google 日曆</span>'}</span></td>${editable ? `<td role="cell" data-label="操作"><button class="text-button danger-text" type="button" data-remove-closure="${index}">刪除</button></td>` : ''}</tr>`
    )
    .join('');
  const blocked = schedule.blockedTimes ?? { initial: [], follow_up: [] };
  const blockedRows = [
    ['初診', blocked.initial ?? []],
    ['回診', blocked.follow_up ?? []]
  ]
    .map(
      ([kind, times]) =>
        `<tr role="row"><td role="cell" data-label="掛號別"><strong>${kind}</strong></td><td role="cell" data-label="不開放時間"><span class="code">${escapeHtml(times.join('、') || '無')}</span></td></tr>`
    )
    .join('');
  return `<div class="schedule-display"><p class="section-description">時間以台北時間為準</p><div><h4>每週時段</h4>${scheduleTable(`${label}的每週固定看診時段`, ['星期', '時段', ...actionColumn], weekly, '尚未設定每週時段。')}</div><div><h4>日期例外</h4>${scheduleTable(`${label}的日期例外：休診與加開`, ['日期', '內容', ...actionColumn], exceptions, '尚無日期例外。')}</div><div><h4>某天某段不開放</h4>${scheduleTable(`${label}的某天某段不開放`, ['日期', '內容', ...actionColumn], closures, '尚無不開放的時段。')}</div><div><h4>固定不開放</h4>${scheduleTable(`${label}的固定不開放時間`, ['掛號別', '不開放時間'], blockedRows, '無')}</div></div>`;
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
      '完成到診後會在此逐筆確認；已決定者可從清單的回診版「調整回診」再改。'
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
      const context = `<div data-client-form class="decision-card follow-up-decision-card" data-follow-up-form="${escapeHtml(appointment.id)}"><div class="follow-up-context"><span class="status-chip ${decision ? 'is-available' : 'is-reserved'}">${decision ? (decision.status === 'required' ? '依醫師指示需回診' : '依醫師指示目前無需回診') : '待登錄醫師指示'}</span><strong>${escapeHtml(patientLabel(state, appointment.patientId))}</strong><span>${escapeHtml(appointment.itemLabel ?? '')}</span><span class="field-hint">回診決定者：醫師 · 資料登錄者：${escapeHtml(recordedBy)}</span></div>`;
      // 尚未登錄時不預選（D10、N4）：沒動這欄就儲存，會寫入一筆醫師沒下過的指示。
      // 會漏填的欄位包在欄位容器裡：錯誤說明排在 label 外、同一容器的欄位正下方（N-b）。
      const statusField = `<div class="follow-up-field follow-up-status"><label>醫師指示<select name="status" required>${decision ? '' : '<option value="">請選擇醫師指示</option>'}<option value="required" ${decision?.status === 'required' ? 'selected' : ''}>依醫師指示需要回診</option><option value="not_required" ${decision?.status === 'not_required' ? 'selected' : ''}>依醫師指示目前無需回診</option></select></label></div>`;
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
          ? `<label class="follow-up-field follow-up-manager">個管師<select name="managerId"><option value="">${assignment ? '維持目前指派' : '暫不指派'}</option>${managerOptions}</select><span class="field-hint">${assignment ? `目前個管師：${escapeHtml(managerLabel(state, assignment.managerId))}` : '可在此首次指派，後續改派限主管'}</span></label>`
          : `<div class="read-only-field follow-up-field follow-up-manager"><span>目前個管師</span><strong>${escapeHtml(assignment ? managerLabel(state, assignment.managerId) : '尚未指派')}</strong></div>`;
      }
      // W4（業主 2026-07-27）：病歷號碼填在這裡。這是櫃台第一次真的拿得到號碼的
      // 時機——患者已經到診、病歷已經開出來了。號碼掛在**患者**身上（回診時是
      // 同一個），所以欄位的預設值讀的是患者紀錄，不是這一筆預約。
      const chartNumber = patient(
        state,
        appointment.patientId
      )?.medicalRecordNumber;
      return `${context}<div class="follow-up-row follow-up-row-primary"><label class="follow-up-field follow-up-medical">病歷號碼<input name="medicalRecordNumber" type="text" maxlength="20" autocomplete="off" value="${escapeHtml(chartNumber ?? '')}"><span class="field-hint">診所自編的號碼，可用它搜尋預約。沒有固定格式，照病歷上的填。</span></label>${statusField}</div>${slotField}<div class="follow-up-row follow-up-row-secondary">${managerField}<fieldset class="tag-picker follow-up-tags"><legend>回診項目（可複選）</legend>${tags}</fieldset><div class="follow-up-field follow-up-certificate"><label>診斷書份數<input name="certificateCopies" type="number" min="0" max="10" value="${escapeHtml(String(decision?.certificateCopies ?? 0))}"></label></div></div><div class="follow-up-row follow-up-row-notes"><label class="follow-up-field follow-up-note">自填備註<input name="noteText" type="text" maxlength="120" value="${escapeHtml(decision?.noteText ?? '')}"></label><button class="button button-primary follow-up-submit" type="submit">儲存回診指示</button></div></div>`;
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
    return emptyState('尚無待指派個案', '完成到診後才會出現個管指派工作。');
  const rows = completed
    .map((appointment) => {
      const assignment = state.caseAssignments.find(
        (item) =>
          item.appointmentId === appointment.id && item.status === 'active'
      );
      const managers = state.caseManagers
        .filter((item) => item.status === 'active')
        .map(
          (manager) =>
            `<option value="${escapeHtml(manager.id)}" ${assignment?.managerId === manager.id ? 'selected' : ''}>${escapeHtml(manager.label)}</option>`
        )
        .join('');
      // 每一列的控制項都需要自己的名稱：螢幕閱讀器可以逐一跳過表單控制項，
      // 那時候看不到欄位表頭，所以名稱裡帶上患者，才知道改的是誰。
      const who = patientLabel(state, appointment.patientId);
      const formId = `case-form-${appointment.id}`;
      const permissions = state.session?.permissions ?? [];
      const canEdit =
        (assignment === undefined &&
          permissions.includes(PERMISSIONS.ASSIGN_CASE)) ||
        (assignment !== undefined &&
          permissions.includes(PERMISSIONS.REASSIGN_CASE));
      const managerCell = canEdit
        ? `<div data-client-form class="case-form" id="${escapeHtml(formId)}" data-case-form="${escapeHtml(appointment.id)}"><select name="managerId" aria-label="${escapeHtml(`${who} 的個管師`)}">${managers}</select></div>`
        : `<strong>${escapeHtml(assignment ? managerLabel(state, assignment.managerId) : '尚未指派')}</strong>`;
      const actionCell = canEdit
        ? `<button class="button button-primary" type="submit" form="${escapeHtml(formId)}">${assignment ? '改派個管師' : '指派個管師'}</button>`
        : '<span class="field-hint">改派限主管</span>';
      return `<tr role="row" class="case-row" data-case-row="${escapeHtml(appointment.id)}"><td role="cell" data-label="狀態"><span class="status-chip ${assignment ? 'is-available' : 'is-reserved'}">${assignment ? '已指派' : '待指派'}</span></td><td role="cell" data-label="患者"><strong>${escapeHtml(who)}</strong><span class="code detail-line">${escapeHtml([`${formatFullDate(appointment.startsAt)} ${formatTime(appointment.startsAt)}`, BOOKING_KIND_LABELS[appointment.bookingKind], appointment.itemLabel].filter(Boolean).join(' · '))}</span></td><td role="cell" data-label="個管師">${managerCell}</td><td role="cell" data-label="操作">${actionCell}</td></tr>`;
    })
    .join('');
  const columns = ['狀態', '患者', '個管師', '操作']
    .map((label) => `<th scope="col" role="columnheader">${label}</th>`)
    .join('');
  return `<table class="data-table case-table" role="table"><caption>完成到診的患者與個管師指派狀態；首次指派可由櫃台處理，改派限主管</caption><thead role="rowgroup"><tr role="row">${columns}</tr></thead><tbody role="rowgroup">${rows}</tbody></table>`;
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

// 員工權限清單也是一張資料表，不是一疊卡片：管理者在這裡掃描「誰是管理者、
// 誰被停用」，同一欄要垂直對齊才快。識別放在 data-account-row 上，事件仍掛在
// 按鈕的 data-account-toggle——測試與事件委派都不去選 tr/td。
export function renderAccounts(workspace) {
  const columns = ['帳號', '角色', '狀態', '操作']
    .map((label) => `<th scope="col" role="columnheader">${label}</th>`)
    .join('');
  const rows = workspace.accounts
    .map((account) => {
      const active = account.status === 'active';
      return `<tr role="row" class="account-row" data-account-row="${escapeHtml(account.id)}"><td role="cell" data-label="帳號"><strong>${escapeHtml(account.label)}</strong><span class="code detail-line">${escapeHtml(account.id)}</span></td><td role="cell" data-label="角色">${escapeHtml(roleLabel(account.role))}</td><td role="cell" data-label="狀態"><span class="status-chip ${active ? 'is-available' : 'is-reserved'}">${active ? '啟用' : '停用'}</span></td><td role="cell" data-label="操作"><button class="button button-tertiary" type="button" data-account-toggle="${escapeHtml(account.id)}">${active ? '停用' : '恢復'}</button></td></tr>`;
    })
    .join('');
  return `<table class="data-table account-table" role="table"><caption>員工帳號與權限，含啟用狀態</caption><thead role="rowgroup"><tr role="row">${columns}</tr></thead><tbody role="rowgroup">${rows}</tbody></table>`;
}

/**
 * 權限委派與授權碼清單。
 *
 * **授權碼本身永遠不出現在畫面上**，連管理者也一樣：這台機器旁邊會站著患者，
 * 而且畫面會被截圖與投影。管理者需要的是「有哪幾組、還開著嗎」，不是把密碼
 * 重看一次；忘記了就停用舊的、新增一組。
 */
export function renderDelegations(workspace) {
  const delegations = workspace.delegations ?? [];
  if (delegations.length === 0)
    return emptyState('沒有可委派的動作', '目前沒有設定任何權限委派。');

  return delegations
    .map((delegation) => {
      const rows =
        delegation.authorizations.length === 0
          ? `<tr role="row"><td role="cell" colspan="3">尚未新增授權碼。未新增之前，即使開啟委派，櫃台仍然無法刪除。</td></tr>`
          : delegation.authorizations
              .map((authorization) => {
                const enabled = authorization.enabled === true;
                return `<tr role="row" data-authorization-row="${escapeHtml(authorization.id)}"><td role="cell" data-label="名稱">${escapeHtml(authorization.label)}</td><td role="cell" data-label="狀態"><span class="status-chip ${enabled ? 'status-completed' : 'status-cancelled'}">${enabled ? '啟用中' : '已停用'}</span></td><td role="cell" data-label="操作"><button class="button button-tertiary" type="button" data-authorization-toggle="${escapeHtml(authorization.id)}" data-delegation="${escapeHtml(delegation.permission)}">${enabled ? '停用' : '啟用'}</button></td></tr>`;
              })
              .join('');
      const on = delegation.enabled === true;
      const columns = ['名稱', '狀態', '操作']
        .map((label) => `<th scope="col" role="columnheader">${label}</th>`)
        .join('');
      return `<div class="delegation-block"><p class="result-summary"><span class="status-chip ${on ? 'status-completed' : 'status-cancelled'}">${on ? '委派已開啟' : '委派已關閉'}</span> 共 ${delegation.authorizations.length} 組授權碼</p><button class="button button-secondary" type="button" data-delegation-toggle="${escapeHtml(delegation.permission)}">${on ? '關閉委派' : '開啟委派'}</button><table class="data-table authorization-table" role="table"><caption>刪除預約的授權碼與啟用狀態；授權碼本身不顯示</caption><thead role="rowgroup"><tr role="row">${columns}</tr></thead><tbody role="rowgroup">${rows}</tbody></table></div>`;
    })
    .join('');
}

export function renderReleases(workspace) {
  return workspace.releases
    .map(
      (release) =>
        `<article class="release-row"><div><strong>${escapeHtml(release.summary)}</strong><span>${escapeHtml(formatDateTime(release.publishedAt))}</span></div></article>`
    )
    .join('');
}

export function renderAudit(state, filter) {
  const events = state.auditEvents.filter((event) => {
    if (filter === 'all') return true;
    if (filter === 'appointment') return appointmentActions.has(event.action);
    if (filter === 'schedule') return event.action === 'schedule_published';
    return (
      !appointmentActions.has(event.action) &&
      event.action !== 'schedule_published'
    );
  });
  if (events.length === 0)
    return '<p class="empty-event">尚無符合條件的稽核事件。</p>';
  // 稽核是「查證」用的：讀的人要沿著同一欄比對時間、找出某個對象的所有動作。
  // 時間軸把三種資訊擠在一行，對不齊也篩不動，所以這裡也是資料表。最新的在
  // 最上面（reverse），與先前的時間軸一致。
  const rows = [...events]
    .reverse()
    .map((event) => {
      // 刪除的紀錄已經不在清單上了，稽核這一行就是它存在過的唯一證據，
      // 因此理由與刪除前狀態要直接看得到，不能只留在資料裡。
      const reason = DELETE_APPOINTMENT_REASONS.find(
        (item) => item.id === event.reasonCode
      );
      const detail =
        reason === undefined
          ? ''
          : `${escapeHtml(reason.label)}<span class="code detail-line">刪除前狀態 ${escapeHtml(APPOINTMENT_STATUS_LABELS[event.previousStatus] ?? event.previousStatus ?? '未知')}</span>`;
      return `<tr role="row" class="audit-row" data-audit-row="${escapeHtml(event.appointmentId)}"><td role="cell" data-label="事件"><span class="event-dot" aria-hidden="true"></span><strong>${escapeHtml(auditLabels[event.action] ?? event.action)}</strong></td><td role="cell" data-label="對象">${escapeHtml(appointmentTarget(state, event.appointmentId))}</td><td role="cell" data-label="時間">${escapeHtml(formatDateTime(event.occurredAt))}</td><td role="cell" data-label="詳情">${detail}</td></tr>`;
    })
    .join('');
  const columns = ['事件', '對象', '時間', '詳情']
    .map((label) => `<th scope="col" role="columnheader">${label}</th>`)
    .join('');
  return `<table class="data-table audit-table" role="table"><caption>稽核事件，最新的在最前面</caption><thead role="rowgroup"><tr role="row">${columns}</tr></thead><tbody role="rowgroup">${rows}</tbody></table>`;
}

// 日曆投影工作的狀態呈現。這是**合成示範**：工作臺不真的呼叫 Google，
// 權威的重試／退避／死信邏輯在 apps/worker（Emulator 已驗證）。這裡只把
// 「操作者的死信補回入口」畫出來——列出工作、死信可一鍵重新排入。
const OUTBOX_STATUS = {
  pending: { label: '待同步', chip: 'is-reserved', dot: 'event-dot-neutral' },
  completed: { label: '已同步', chip: 'is-available', dot: '' },
  dead_letter: {
    label: '同步失敗 · 需人工',
    chip: 'status-cancellation_requested',
    dot: 'event-dot-neutral'
  }
};

export function renderOutbox(state) {
  if (state.outboxJobs.length === 0)
    return '<li class="empty-event">尚無日曆投影意圖。</li>';
  return [...state.outboxJobs]
    .reverse()
    .map((job) => {
      const status = OUTBOX_STATUS[job.status] ?? OUTBOX_STATUS.pending;
      // 刪除沒有對應的預約狀態（那筆已經不存在），因此單獨命名。worker 對任何
      // 非 upsert 狀態都是 cancel，所以這筆走的是移除事件。
      const kind =
        job.followUpSourceId !== undefined
          ? job.appointmentStatus === 'follow_up_required'
            ? '建立／更新回診提醒'
            : '移除回診提醒'
          : job.appointmentStatus === 'deleted'
            ? '刪除紀錄並移除日曆事件'
            : (APPOINTMENT_STATUS_LABELS[job.appointmentStatus] ??
              job.appointmentStatus);
      const requeued = job.requeuedBy
        ? `<span class="code">已由 ${escapeHtml(job.requeuedBy)} 重新排入</span>`
        : '';
      const action =
        job.status === 'dead_letter'
          ? `<button class="button button-tertiary" type="button" data-outbox-requeue="${escapeHtml(job.id)}">重新排入</button>`
          : '';
      const error = job.lastError
        ? `<span class="code detail-line">${escapeHtml(job.lastError)}</span>`
        : '';
      return `<li class="outbox-row"><span class="event-dot ${status.dot}"></span><div><strong>${escapeHtml(kind)}</strong><span class="status-chip ${status.chip}">${status.label}</span><span class="code">${escapeHtml(appointmentTarget(state, job.appointmentId))}</span>${error}${requeued}</div>${action}</li>`;
    })
    .join('');
}
