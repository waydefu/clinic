// 工作臺的通知鈴：分組、清單、紅點。
import { state, elements } from './shared.js';
import { assertRenderable } from '../trusted-html.js';
import { phraseHtml } from '../ui-format.js';
import { backlogGap, isTodayWork } from '../admin-view.js';
import { icon } from '../icons.js';
import {
  overdueAppointments,
  patientCancelledAppointments,
  patientRescheduledAppointments
} from '../case-management.js';

/** 更早還沒處理的這次沒讀到：件數會少算，要說出來，不能像是都處理好了。 */
const overdueUnread = () =>
  state.appointmentsBacklog?.overdue === 'unread'
    ? `${backlogGap(state)}。`
    : '';

// 今日提醒（側欄與手機頂列的鈴鐺）：每種提醒一列，顏色與圖示不同；按一列換到對的清單。
// 清單是一般 popover，不掛 aria-live、不使用 modal dialog。
//
// D-f（業主 2026-07-27）：未到**併入現有鈴鐺**，不新增第二個彈窗。
// C-07：患者自行取消。時段已經空出來，只是讓櫃台知道，到期自動消失（見 case-management）。
// 「要求取消」這個狀態負責人 2026-12-17 決定拿掉（只改畫面；網域與 API 的
// cancellation_requested 不動），所以提醒只剩三種。順序即急迫性。
const BELL_ROWS = [
  {
    kind: 'overdue',
    tone: 'is-overdue',
    icon: 'late',
    text: '未到',
    status: 'overdue'
  },
  {
    kind: 'today',
    tone: 'is-today',
    icon: 'day',
    text: '今天還在等的客人',
    status: 'today'
  },
  {
    kind: 'self',
    tone: 'is-self',
    icon: 'can',
    text: '客人自己取消了',
    status: 'self'
  },
  {
    kind: 'moved',
    tone: 'is-self',
    icon: 'day',
    text: '客人自己改期了',
    status: 'moved'
  }
];
// 首頁待辦卡（data-task-key）點進清單時套用的篩選。
const TASK_KIND = {
  overdueArrivals: 'overdue',
  patientCancellations: 'self',
  patientReschedules: 'moved'
};

/** 各類提醒的預約，每類依時間由早到晚。 */
function bellGroups() {
  const overdue = new Set(overdueAppointments(state));
  const self = new Set(patientCancelledAppointments(state));
  const moved = new Set(patientRescheduledAppointments(state));
  const groups = { overdue: [], today: [], self: [], moved: [] };
  for (const item of [...state.appointments].sort((left, right) =>
    String(left.startsAt).localeCompare(String(right.startsAt))
  )) {
    if (overdue.has(item.id)) groups.overdue.push(item);
    else if (self.has(item.id)) groups.self.push(item);
    else if (moved.has(item.id)) groups.moved.push(item);
    else if (item.status === 'confirmed' && isTodayWork(state, item))
      groups.today.push(item);
  }
  return groups;
}

function setNotificationOpen(open, { returnFocus = false } = {}) {
  elements['notification-popover'].hidden = !open;
  elements['nav-bell'].setAttribute('aria-expanded', String(open));
  if (!open && returnFocus) elements['nav-bell'].focus();
}

// 每分鐘算一次；沒變就不重寫，鍵盤焦點與按到一半的那一下才不會掉。
let bellHtml;
function syncBell() {
  const groups = bellGroups();
  const rows = BELL_ROWS.filter(({ kind }) => groups[kind].length > 0);
  // 鈴鐺上的件數只算要人處理的（未到、客人自己取消或改期）；「今天還在等的」只是看一眼。
  const unread =
    groups.overdue.length + groups.self.length + groups.moved.length;
  const dot = elements['nav-bell-dot'];
  dot.hidden = unread === 0;
  dot.textContent = String(unread);
  elements['nav-bell'].classList.toggle('has-alert', unread > 0);
  elements['nav-bell'].setAttribute(
    'aria-label',
    unread === 0 ? '今日提醒，沒有未讀' : `今日提醒，${unread} 筆未讀`
  );
  elements['notification-summary'].innerHTML = assertRenderable(
    phraseHtml(
      rows.length === 0
        ? overdueUnread() || '目前沒有待處理的通知。'
        : `${overdueUnread()}${rows.map(({ kind, text }) => `${groups[kind].length} 筆${text}`).join('；')}。`
    )
  );
  const html = rows
    .map(
      ({ kind, tone, icon: name, text }) =>
        `<li><button type="button" class="bell-kind ${tone}" data-bell-kind="${kind}"><span aria-hidden="true">${icon(name)}</span><b>${groups[kind].length}</b><span>${text}</span><span aria-hidden="true">${icon('chevronRight')}</span></button></li>`
    )
    .join('');
  if (html !== bellHtml)
    elements['notification-list'].innerHTML = assertRenderable(html);
  bellHtml = html;
  elements['notification-goto'].hidden = rows.length === 0;
  if (rows.length === 0) setNotificationOpen(false);
}

export {
  overdueUnread,
  syncBell,
  setNotificationOpen,
  BELL_ROWS,
  bellGroups,
  TASK_KIND
};
