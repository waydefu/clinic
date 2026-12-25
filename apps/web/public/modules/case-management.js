import { TIME_ZONE } from './constants.js';
import { taipeiDate } from './taipei-time.js';

function payrollPeriod(value) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit'
  }).formatToParts(new Date(value));
  return `${parts.find((part) => part.type === 'year')?.value}-${parts.find((part) => part.type === 'month')?.value}`;
}

export function assignCaseManager(state, appointmentId, managerId, actorId) {
  const appointment = state.appointments.find(
    (item) => item.id === appointmentId
  );
  if (appointment === undefined || appointment.status !== 'completed')
    throw new Error('只有已完成到診的合成預約可指派個管師。');
  const manager = state.caseManagers.find(
    (item) => item.id === managerId && item.status === 'active'
  );
  if (manager === undefined) throw new Error('找不到可用的合成個管師。');
  const now = new Date().toISOString();
  const existing = state.caseAssignments.find(
    (item) => item.appointmentId === appointmentId && item.status === 'active'
  );
  if (existing === undefined)
    state.caseAssignments.push({
      id: `case_assignment_${appointmentId}`,
      appointmentId,
      patientId: appointment.patientId,
      managerId,
      status: 'active',
      assignedAt: now,
      assignedBy: actorId,
      ruleVersion: 'synthetic-v1'
    });
  else {
    // 權限層會把首次指派與改派分開；domain helper 仍負責維持單一 active
    // assignment，避免任何呼叫端自行改陣列。
    existing.managerId = managerId;
    existing.assignedAt = now;
    existing.assignedBy = actorId;
  }
  state.auditEvents.push({
    id: `audit_${appointmentId}_case_${Date.now()}`,
    action:
      existing === undefined
        ? 'case_manager_assigned'
        : 'case_manager_reassigned',
    appointmentId,
    actorId,
    occurredAt: now
  });
}

export function buildWorkload(state) {
  const groups = new Map();
  for (const assignment of state.caseAssignments.filter(
    (item) => item.status === 'active'
  )) {
    const appointment = state.appointments.find(
      (item) =>
        item.id === assignment.appointmentId && item.status === 'completed'
    );
    if (appointment === undefined) continue;
    const period = payrollPeriod(
      appointment.completedAt ?? appointment.updatedAt
    );
    const key = `${assignment.managerId}:${period}`;
    const group = groups.get(key) ?? {
      managerId: assignment.managerId,
      payrollPeriod: period,
      patientIds: new Set(),
      visitCount: 0,
      ruleVersion: assignment.ruleVersion
    };
    group.patientIds.add(appointment.patientId);
    group.visitCount += 1;
    groups.set(key, group);
  }
  return [...groups.values()].map((group) => ({
    managerId: group.managerId,
    payrollPeriod: group.payrollPeriod,
    creditCount: group.patientIds.size,
    uniquePatientCount: group.patientIds.size,
    visitCount: group.visitCount,
    ruleBreakdown: [
      {
        metricCode: 'completed_unique_patient',
        ruleVersion: group.ruleVersion,
        creditCount: group.patientIds.size,
        uniquePatientCount: group.patientIds.size
      }
    ]
  }));
}

/**
 * 未到：過了預約時間卻還沒到診的預約（W2；字與門檻見登記簿 NO-SHOW-SPLIT-2026-12-23）。
 *
 * 判準：看診時間已經過去超過 `OVERDUE_MINUTES` 分鐘，狀態卻還停在「預約成立」
 * ——櫃台既沒按到診、也沒標爽約。這種列會在清單裡一路往下沉（排序是依時間），
 * 於是安靜地被忘掉，而它代表的是一個站在門口或根本沒出現的人。
 *
 * 只是顯示：不寫入資料、不放出時段，客人晚到照常按「到診」。爽約（no_show）要櫃台確認。
 * 三十分鐘是負責人給的數字，不是規則推導出來的；門檻只有這一個來源。
 *
 * `now` 是參數而不是 `Date.now()`：這是一個**會隨時間改變答案**的函式，
 * 呼叫端（store 的快照）必須能在測試裡釘住它。
 */
export const OVERDUE_MINUTES = 30;

export function overdueAppointments(state, now = Date.now()) {
  const threshold = now - OVERDUE_MINUTES * 60_000;
  return state.appointments
    .filter(
      (item) =>
        item.status === 'confirmed' && Date.parse(item.startsAt) < threshold
    )
    .map((item) => item.id);
}

/**
 * 患者自行取消（C-07；規則見登記簿 W12-FIX-DEFAULTS-2026-12-11）：時段已經空出來，櫃台只需要知道
 * 有這件事，不需要按「已知悉」。原預約那天（台北）過完，或取消滿 72 小時，先到者
 * 為準就自動消失；全由這個函式依 `now` 判斷，不寫本機資料，所以不會累積。
 * `patientCancelledAt` 由伺服器只在患者本人取消時寫入，缺漏就不算。
 */
const PATIENT_CHANGE_VISIBLE_MS = 72 * 3_600_000;

// 缺漏或壞掉的時間戳解析成 NaN，比較為假，不算。
export const patientCancelled = (item, now = Date.now()) =>
  item.status === 'cancelled' &&
  now - Date.parse(item.patientCancelledAt) <= PATIENT_CHANGE_VISIBLE_MS &&
  taipeiDate(item.startsAt) >= taipeiDate(now);

export const patientCancelledAppointments = (state, now = Date.now()) =>
  state.appointments
    .filter((item) => patientCancelled(item, now))
    .map((item) => item.id);

/**
 * 客人自己改期（P25）：規則同上。`patientRescheduledAt` 由伺服器只在客人本人改期時
 * 寫入，診所改的沒有這個欄位。
 */
export const movedByPatient = (item, now = Date.now()) =>
  item.status === 'confirmed' &&
  now - Date.parse(item.patientRescheduledAt) <= PATIENT_CHANGE_VISIBLE_MS &&
  taipeiDate(item.startsAt) >= taipeiDate(now);

/** 提醒的件數與清單的「客人自己改期」：過了門檻的只算在「未到」那一類。 */
export const patientRescheduled = (item, now = Date.now()) =>
  movedByPatient(item, now) &&
  Date.parse(item.startsAt) >= now - OVERDUE_MINUTES * 60_000;

export const patientRescheduledAppointments = (state, now = Date.now()) =>
  state.appointments
    .filter((item) => patientRescheduled(item, now))
    .map((item) => item.id);

export function buildOperationalTasks(state, now = Date.now()) {
  const assigned = new Set(
    state.caseAssignments
      .filter((item) => item.status === 'active')
      .map((item) => item.appointmentId)
  );
  const decided = new Set(state.followUps.map((item) => item.appointmentId));
  return {
    overdueArrivals: overdueAppointments(state, now),
    pendingCaseAssignments: state.appointments
      .filter((item) => item.status === 'completed' && !assigned.has(item.id))
      .map((item) => item.id),
    pendingFollowUps: state.appointments
      .filter((item) => item.status === 'completed' && !decided.has(item.id))
      .map((item) => item.id),
    cancellationRequests: state.appointments
      .filter((item) => item.status === 'cancellation_requested')
      .map((item) => item.id),
    outboxPending: state.outboxJobs.filter((item) => item.status === 'pending')
      .length
  };
}
