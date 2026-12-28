import {
  APPOINTMENT_STATUS_LABELS,
  DELETE_APPOINTMENT_REASONS,
  WEEKDAY_LABELS
} from './constants.js';
import { appointmentTarget, PERIODS, roleLabel } from './admin-view.js';
import { icon } from './icons.js';
import { CLOSURE_REASON_LABELS, chineseDate } from './schedule-draft-diff.js';
import { taipeiDate, taipeiMinutes } from './taipei-time.js';
import { escapeHtml, formatDateTime } from './ui-format.js';

// 營業時間、員工權限、公告與稽核頁的畫面。只在打開這幾頁時才載入，不佔工作臺首次傳輸量。

export const auditLabels = {
  appointment_confirmed: '建立預約',
  appointment_notes_updated: '修改備註',
  appointment_nhi_card_missing_recorded: '補記未帶健保卡',
  appointment_nhi_card_missing_cleared: '拿掉未帶健保卡註記',
  cancellation_requested: '提出取消',
  appointment_cancelled: '確認取消',
  appointment_arrived: '標記到診',
  appointment_completed: '完成到診',
  appointment_completed_without_nhi_card: '完成到診（未帶健保卡）',
  appointment_no_show: '標記爽約',
  appointment_no_show_corrected: '更正爽約',
  appointment_arrival_corrected: '改回還沒到診',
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
  release_recorded: '新增更新紀錄',
  session_authenticated: '登入工作臺',
  session_logged_out: '登出工作臺',
  delegation_toggled: '開關櫃台刪除預約',
  delegation_authorization_added: '新增授權碼',
  delegation_authorization_toggled: '啟用或停用授權碼',
  calendar_projection_synced: '日曆同步成功',
  calendar_projection_dead_lettered: '日曆同步失敗（死信）',
  calendar_projection_requeued: '死信重新排入'
};

const appointmentActions = new Set([
  'appointment_confirmed',
  'appointment_notes_updated',
  'appointment_nhi_card_missing_recorded',
  'appointment_nhi_card_missing_cleared',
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

// 手動加的與 Google 日曆帶進來的各算各的：時間一樣也不能刪一段、少兩段。
export const sameClosure = (a, b) =>
  a.calendarBlockId === b.calendarBlockId &&
  a.date === b.date &&
  a.startLocalTime === b.startLocalTime &&
  a.endLocalTime === b.endLocalTime;

// 垃圾桶：叉叉看起來像「關掉」。
const removeButton = (attribute, value, label) =>
  `<button class="st-x" type="button" ${attribute}="${escapeHtml(value)}" aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}">${icon('bin')}</button>`;

const minutes = (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
// 一週橫條的時間軸：至少 9:00–21:00，有更早或更晚的時段就往外擴到整點。
const AXIS_FROM = 9 * 60;
const AXIS_TO = 21 * 60;

// 橫條按了就在下面的表單改時間，不做拖拉。位置與寬度放在 data-from、data-to（百分比），由
// settings-page 在畫完後寫成 CSS 變數：CSP 不允許 style 屬性。
// 每段是一顆按鈕，名稱寫完整：報讀器讀「改週三 12:00–20:00」。
export function renderWeekly(schedule) {
  const entries = schedule.weeklyAvailability ?? [];
  const all = entries.flatMap((entry) => entry.intervals);
  const from = Math.min(
    AXIS_FROM,
    ...all.map((item) => Math.floor(minutes(item.startLocalTime) / 60) * 60)
  );
  const to = Math.max(
    AXIS_TO,
    ...all.map((item) => Math.ceil(minutes(item.endLocalTime) / 60) * 60)
  );
  const place = (minute) => (((minute - from) / (to - from)) * 100).toFixed(2);
  const percent = (time) => place(minutes(time));
  // 橫條照鐘點上色：上午、下午、晚上從哪裡換色，和今天頁、本週頁同一套分界。
  const [[noon], [dusk]] = PERIODS;
  // 雙數的鐘點標在格線上；時間寫在每一段的名稱裡，報讀不用再唸一次。
  const hours = [];
  const step = to - from > 900 ? 240 : 120;
  for (let at = Math.ceil(from / step) * step; at <= to; at += step)
    hours.push(`<span data-from="${place(at)}">${at / 60}</span>`);
  return `<div class="st-week" data-hours="${(to - from) / 60}" data-noon="${place(noon)}" data-dusk="${place(dusk)}"><div class="st-hours" aria-hidden="true">${hours.join('')}</div>${[
    1, 2, 3, 4, 5, 6, 0
  ]
    .map((weekday) => {
      const day = WEEKDAY_LABELS[weekday];
      const intervals =
        entries.find((entry) => entry.weekday === weekday)?.intervals ?? [];
      // 一段一行：自己的橫條和自己的刪除鍵放在一起。
      const line = (bar, remove = '') =>
        `<div class="st-line"><div class="st-track">${bar}</div><span class="st-xs">${remove}</span></div>`;
      const lines =
        intervals.length === 0
          ? line(
              `<span class="st-off" role="img" aria-label="${day} 休診">休診</span>`
            )
          : intervals
              .map((item, index) => {
                const span = `${item.startLocalTime}–${item.endLocalTime}`;
                return line(
                  `<button class="st-seg" type="button" aria-label="改${day} ${span}" data-weekly-row="${weekday}:${index}" data-from="${percent(item.startLocalTime)}" data-to="${percent(item.endLocalTime)}">${span}</button>`,
                  removeButton(
                    'data-remove-weekly',
                    `${weekday}:${index}`,
                    `刪除${day} ${span}`
                  )
                );
              })
              .join('');
      return `<div class="st-day" role="group" aria-label="${day}"><b aria-hidden="true">${day.slice(1)}</b><div class="st-lines">${lines}</div></div>`;
    })
    .join('')}</div>`;
}

const listRow = (attributes, main, remove) =>
  `<li class="st-item" ${attributes}><span>${main}</span>${remove}</li>`;

export function renderExceptions(schedule) {
  const rows = (schedule.dateExceptions ?? [])
    .map((entry) => {
      const date = chineseDate(entry.date);
      const what =
        entry.kind === 'closed'
          ? '休診'
          : `加開 ${entry.intervals.map((item) => `<span class="nowrap">${escapeHtml(item.startLocalTime)}–${escapeHtml(item.endLocalTime)}</span>`).join('、')}`;
      return listRow(
        `data-exception-row="${escapeHtml(entry.date)}"`,
        `<b class="nowrap">${date}</b> ${what}`,
        removeButton('data-remove-exception', entry.date, `刪除${date}`)
      );
    })
    .join('');
  return rows === '' ? '<li class="st-empty">沒有。</li>' : rows;
}

export function renderClosures(schedule) {
  const rows = (schedule.closures ?? [])
    .map((entry, index) => {
      const date = chineseDate(entry.date);
      const span = `${entry.startLocalTime}–${entry.endLocalTime}`;
      return listRow(
        `data-closure-row="${index}"`,
        `<b class="nowrap">${date}</b> <span class="nowrap">${escapeHtml(span)}</span> <span class="nowrap">${escapeHtml(CLOSURE_REASON_LABELS[entry.reason] ?? '其他')}</span>${entry.calendarBlockId === undefined ? '' : ' <span class="nowrap">Google 日曆</span>'}`,
        removeButton(
          'data-remove-closure',
          String(index),
          `刪除${date} ${span}`
        )
      );
    })
    .join('');
  return rows === '' ? '<li class="st-empty">沒有。</li>' : rows;
}

const BLOCKED_KINDS = { initial: '初診', follow_up: '回診' };

/** 初診或回診不開放的時間，一個時間一顆膠囊，旁邊有刪除。 */
export function renderBlocked(schedule, kind) {
  const times = schedule.blockedTimes?.[kind] ?? [];
  if (times.length === 0) return '<span class="st-empty">沒有。</span>';
  return times
    .map(
      (time) =>
        `<span class="st-tag" data-blocked-row="${kind}:${escapeHtml(time)}">${escapeHtml(time)}${removeButton('data-remove-blocked', `${kind}:${time}`, `開放${BLOCKED_KINDS[kind]} ${time}`)}</span>`
    )
    .join('');
}

/** 發布前「看差異」展開的清單：新增什麼、拿掉什麼。 */
export function renderDiff({ added, removed }) {
  const part = (title, lines) =>
    lines.length === 0
      ? ''
      : `<p class="st-diff-title">${title}</p><ul>${lines.map((line) => `<li>${escapeHtml(line)}</li>`).join('')}</ul>`;
  return part('新增', added) + part('拿掉', removed);
}

const row = (attributes, main, action) =>
  `<div class="st-item" ${attributes}><span>${main}</span>${action}</div>`;

// 員工與委派都是「一人一列」：名字、角色、狀態、動作。識別放在 data-account-row，
// 事件仍掛在按鈕的 data-account-toggle。
export function renderAccounts(workspace) {
  return workspace.accounts
    .map((account) => {
      const active = account.status === 'active';
      return row(
        `data-account-row="${escapeHtml(account.id)}"`,
        `<b>${escapeHtml(account.label)}</b> <span class="st-mute">${escapeHtml(roleLabel(account.role))}${active ? '' : '，已停用'}</span>`,
        `<button class="button button-${active ? 'danger-outline' : 'secondary'}" type="button" data-account-toggle="${escapeHtml(account.id)}">${active ? '停用' : '恢復'}</button>`
      );
    })
    .join('');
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
    return '<p class="st-hint">目前沒有可委派的動作。</p>';
  return delegations
    .map((delegation) => {
      const on = delegation.enabled === true;
      const rows =
        delegation.authorizations.length === 0
          ? '<p class="st-hint">還沒有授權碼。新增之前，即使開啟，櫃台也不能刪除。</p>'
          : delegation.authorizations
              .map((authorization) => {
                const enabled = authorization.enabled === true;
                return row(
                  `data-authorization-row="${escapeHtml(authorization.id)}"`,
                  `<b>${escapeHtml(authorization.label)}</b> <span class="st-mute">${enabled ? '啟用中' : '已停用'}</span>`,
                  `<button class="button button-${enabled ? 'danger-outline' : 'secondary'}" type="button" data-authorization-toggle="${escapeHtml(authorization.id)}" data-delegation="${escapeHtml(delegation.permission)}">${enabled ? '停用' : '啟用'}</button>`
                );
              })
              .join('');
      return `<div class="delegation-block">${row('', `<b>${on ? '已開放' : '沒有開放'}</b>`, `<button class="button button-secondary" type="button" data-delegation-toggle="${escapeHtml(delegation.permission)}">${on ? '關閉' : '開放'}</button>`)}${rows}</div>`;
    })
    .join('');
}

export function renderReleases(workspace) {
  if (workspace.releases.length === 0)
    return '<p class="st-hint">還沒有紀錄。</p>';
  return workspace.releases
    .map(
      (release) =>
        `<div class="st-item release-row"><span><b>${escapeHtml(release.summary)}</b></span><span class="st-mute">${escapeHtml(formatDateTime(release.publishedAt))}</span></div>`
    )
    .join('');
}

const dayHeading = (iso) => chineseDate(taipeiDate(iso));
const clock = (iso) => {
  const minutes = taipeiMinutes(iso);
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
};

// 一列＝時間、做了什麼、誰做的；同一天的列放在同一個日期標題下，最新的在最上面。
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
  if (events.length === 0) return '<p class="st-hint">沒有符合的紀錄。</p>';
  const accounts = state.workspace?.accounts ?? [];
  let day;
  return [...events]
    .reverse()
    .map((event) => {
      // 刪除的紀錄已經不在清單上了，這一行就是它存在過的唯一證據，因此理由與
      // 刪除前狀態要直接看得到，不能只留在資料裡。
      const reason = DELETE_APPOINTMENT_REASONS.find(
        (item) => item.id === event.reasonCode
      );
      const detail =
        reason === undefined
          ? ''
          : `<span class="st-mute">${escapeHtml(reason.label)}，刪除前是${escapeHtml(APPOINTMENT_STATUS_LABELS[event.previousStatus] ?? event.previousStatus ?? '未知')}</span>`;
      const who = accounts.find((account) => account.id === event.actorId);
      const heading = dayHeading(event.occurredAt);
      const title =
        heading === day ? '' : `<h3 class="st-day-title">${heading}</h3>`;
      day = heading;
      return `${title}<div class="st-item audit-row" data-audit-row="${escapeHtml(event.appointmentId)}"><span><span class="st-time">${escapeHtml(clock(event.occurredAt))}</span><strong>${escapeHtml(auditLabels[event.action] ?? '其他操作')}</strong> ${targetHtml(state, event.appointmentId)} ${detail}</span><span class="st-mute">${who === undefined ? '' : escapeHtml(who.label)}</span></div>`;
    })
    .join('');
}

// 對象那一段：「姓名 日期 時間」的日期時間放不下就整段換行；登入、改設定沒有對象。
function targetHtml(state, id) {
  if (id === 'workspace') return '';
  return escapeHtml(appointmentTarget(state, id)).replace(
    /\S+$/,
    (when) => `<span class="st-when">${when}</span>`
  );
}

// 日曆投影工作的狀態呈現。這是**合成示範**：工作臺不真的呼叫 Google，
// 權威的重試／退避／死信邏輯在 apps/worker（Emulator 已驗證）。這裡只把
// 「操作者的死信補回入口」畫出來——列出工作、死信可一鍵重新排入。
const OUTBOX_STATUS = {
  pending: '待同步',
  completed: '已同步',
  dead_letter: '同步失敗，要人處理'
};

export function renderOutbox(state) {
  if (state.outboxJobs.length === 0)
    return '<p class="st-hint">都同步好了。</p>';
  return [...state.outboxJobs]
    .reverse()
    .map((job) => {
      // 刪除沒有對應的預約狀態（那筆已經不存在），因此單獨命名。worker 對任何
      // 非 upsert 狀態都是 cancel，所以這筆走的是移除事件。
      const kind =
        job.followUpSourceId !== undefined
          ? job.appointmentStatus === 'follow_up_required'
            ? '建立或更新回診提醒'
            : '移除回診提醒'
          : job.appointmentStatus === 'deleted'
            ? '刪除紀錄並移除日曆事件'
            : (APPOINTMENT_STATUS_LABELS[job.appointmentStatus] ??
              job.appointmentStatus);
      const requeued = job.requeuedBy
        ? ` 已由 ${escapeHtml(job.requeuedBy)} 重新排入`
        : '';
      const action =
        job.status === 'dead_letter'
          ? `<button class="button button-tertiary" type="button" data-outbox-requeue="${escapeHtml(job.id)}">重新排入</button>`
          : '';
      const error = job.lastError
        ? `<span class="st-mute">${escapeHtml(job.lastError)}</span>`
        : '';
      return `<div class="st-item outbox-row"><span><b>${escapeHtml(kind)}</b> ${escapeHtml(appointmentTarget(state, job.appointmentId))} <span class="st-mute">${OUTBOX_STATUS[job.status] ?? OUTBOX_STATUS.pending}${requeued}</span> ${error}</span>${action}</div>`;
    })
    .join('');
}
