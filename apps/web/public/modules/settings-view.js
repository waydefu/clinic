import {
  APPOINTMENT_STATUS_LABELS,
  DELETE_APPOINTMENT_REASONS,
  WEEKDAY_LABELS
} from './constants.js';
import { SCHEDULE_CLOSURE_REASON_BY_LABEL } from '../vendor/domain/schedule.js';
import { appointmentTarget, emptyState, roleLabel } from './admin-view.js';
import { escapeHtml, formatDateTime } from './ui-format.js';

// 營業時間、員工權限、公告與稽核頁的畫面。只在打開這幾頁時才載入，不佔工作臺首次傳輸量。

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
