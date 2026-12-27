import {
  createBooking,
  deleteAppointment,
  recordFollowUp,
  rescheduleAppointment,
  requeueOutboxJob,
  simulateCalendarSync,
  sortedAppointments,
  transitionAppointment,
  updateAppointmentNotes
} from './modules/appointment-domain.js';
import {
  assignCaseManager,
  buildOperationalTasks,
  buildWorkload
} from './modules/case-management.js';
import { PERMISSIONS } from './modules/constants.js';
import {
  canUseDelegation,
  currentAccount,
  permissionsFor,
  requirePermission,
  requirePermissionOrDelegation
} from './modules/permissions.js';
import {
  assertWithinSyntheticBookingWindow,
  cloneSchedule,
  ensureScheduleVersion,
  generateSlots,
  scheduleImpact,
  validateSchedule
} from './modules/schedule-engine.js';
import {
  initialState,
  loadState,
  resetState,
  saveState,
  storageKey
} from './modules/state-schema.js';
import {
  addRelease,
  authenticateAccount,
  createAccount,
  isMaintenanceActive,
  logout,
  saveAnnouncement,
  saveDelegationAuthorization,
  saveMaintenance,
  toggleAccount,
  toggleDelegation,
  toggleDelegationAuthorization
} from './modules/workspace-domain.js';

export { storageKey };

const PATIENT_ACTOR_ID = 'actor_test_patient_001';

// The synthetic patient page and the staff workbench share this in-browser
// store, so `origin` only records which UI initiated the action. It is declared
// by the caller and therefore proves nothing about who is acting. The real
// service must derive its actor from an authenticated session: do not port this
// branch into apps/api. See ADR-0001.
function resolveActor(state, body, permission) {
  if (body.origin === 'patient') return PATIENT_ACTOR_ID;
  return requirePermission(state, permission).id;
}

function appendWorkspaceAudit(state, action, actorId) {
  state.auditEvents.push({
    id: `audit_workspace_${action}_${Date.now()}`,
    action,
    appointmentId: 'workspace',
    actorId,
    occurredAt: new Date().toISOString()
  });
}

function snapshotState(state) {
  return structuredClone({
    ...state,
    appointments: sortedAppointments(state),
    workload: buildWorkload(state),
    tasks: buildOperationalTasks(state),
    maintenanceActive: isMaintenanceActive(state.workspace.maintenance),
    session: {
      account: currentAccount(state),
      permissions: permissionsFor(state),
      // 這個角色天生沒有、但目前可以憑授權碼取得的權限。介面靠它決定要不要
      // 顯示入口與要不要問授權碼；**它不是授權本身**，真正的把關在
      // requirePermissionOrDelegation，繞過畫面直接送出仍然會被擋。
      delegatable: Object.values(PERMISSIONS).filter((permission) =>
        canUseDelegation(state, permission)
      ),
      authenticated: state.workspace.authenticated === true
    }
  });
}

function workspaceState(state) {
  return structuredClone({
    ...state.workspace,
    maintenanceActive: isMaintenanceActive(state.workspace.maintenance),
    currentAccount: currentAccount(state),
    permissions: permissionsFor(state)
  });
}

function publishSchedule(state, actorId, expectedVersion) {
  validateSchedule(state.scheduleDraft);
  // 發布者以為自己接在哪一版之後。不符即代表另一個分頁先發布了，擋下而不是
  // 覆蓋——排班是所有可預約時段的來源，靜默覆蓋會讓對方的變更消失無蹤。
  if (expectedVersion !== undefined)
    ensureScheduleVersion(expectedVersion, state.scheduleMeta);
  const candidate = generateSlots(state.scheduleDraft, state.slots);
  const impacted = scheduleImpact(state.appointments, state.scheduleDraft);
  if (impacted.length > 0) {
    throw new Error(
      `營業時間發布會影響 ${impacted.length} 筆尚未結束的合成預約，請先處理預約。`
    );
  }
  state.schedule = cloneSchedule(state.scheduleDraft);
  state.slots = candidate;
  state.scheduleMeta = {
    publishedVersion: state.scheduleMeta.publishedVersion + 1,
    draftDirty: false,
    publishedAt: new Date().toISOString(),
    publishedBy: actorId
  };
  appendWorkspaceAudit(state, 'schedule_published', actorId);
}

// 本機 store 也守到診、爽約的時間規則（VISIT-TRANSITION-TIMING-2026-12-02），與伺服器同一個
// 判斷；只在這兩條路徑動態載入，患者頁首屏不多帶它。模組在 loadState 之前載入，
// 讀狀態到寫回之間不再 await（與患者自助路徑相同）。
function assertVisitDue(timing, state, id, transition) {
  const { isVisitTransitionDue } = timing;
  const item = state.appointments.find((entry) => entry.id === id);
  // 找不到的預約交給 transitionAppointment 回「找不到這筆預約」。
  if (
    item !== undefined &&
    !isVisitTransitionDue(transition, item.startsAt, Date.now())
  )
    throw new Error(
      transition === 'arrive'
        ? '看診當天才能記到診。'
        : '預約開始後才能標記爽約。'
    );
}

function parseBody(options) {
  return options.body === undefined ? {} : JSON.parse(options.body);
}

function requestedCaseManagerId(body, { required = false } = {}) {
  if (typeof body.managerId !== 'string') {
    if (required) throw new Error('請選擇可用的合成個管師。');
    return undefined;
  }
  if (body.managerId === '') {
    if (required) throw new Error('請選擇可用的合成個管師。');
    return undefined;
  }
  const managerId = body.managerId.trim();
  if (managerId === '') throw new Error('個管師不可只填空白。');
  return managerId;
}

function authorizeCaseAssignment(state, appointmentId) {
  const hasActiveAssignment = state.caseAssignments.some(
    (item) => item.appointmentId === appointmentId && item.status === 'active'
  );
  return requirePermission(
    state,
    hasActiveAssignment ? PERMISSIONS.REASSIGN_CASE : PERMISSIONS.ASSIGN_CASE
  );
}

export async function stagingRequest(path, options = {}) {
  const method = options.method ?? 'GET';
  if (method === 'GET' && path === '/state') return snapshotState(loadState());
  if (method === 'GET' && path === '/workspace')
    return workspaceState(loadState());
  if (method !== 'POST') throw new Error('線上合成預覽只允許 GET 與 POST。');

  const selfManage =
    /^\/patient\/bookings\/([A-Za-z0-9_-]+)\/self-(cancel|reschedule)$/.exec(
      path
    );
  if (path === '/patient/bookings/lookup' || selfManage !== null) {
    const {
      cancelPatientAppointment,
      lookupPatientAppointments,
      managedAppointmentSummary,
      reschedulePatientAppointment
    } = await import('./modules/patient-booking-management.js');
    const state = loadState();
    const body = parseBody(options);
    // Read-only lookup keeps verification in the body and never saves state.
    if (selfManage === null)
      return {
        appointments: lookupPatientAppointments(state, body).map(
          managedAppointmentSummary
        )
      };
    const appointment =
      selfManage[2] === 'cancel'
        ? cancelPatientAppointment(
            state,
            selfManage[1],
            body,
            PATIENT_ACTOR_ID,
            Date.now()
          )
        : reschedulePatientAppointment(
            state,
            selfManage[1],
            body.targetSlotId,
            body,
            PATIENT_ACTOR_ID,
            Date.now()
          );
    saveState(state);
    return {
      appointment: managedAppointmentSummary(appointment),
      state: snapshotState(state)
    };
  }

  const timing = /^\/bookings\/[A-Za-z0-9_-]+\/(?:arrive|no-show)$/.test(path)
    ? await import('./vendor/domain/appointment-visit-timing.js')
    : undefined;
  const state = loadState();
  const body = parseBody(options);
  if (path === '/schedule/draft' || path === '/schedule/discard') {
    const { editDraft } = await import('./modules/schedule-draft.js');
    return editDraft(state, path, body, snapshotState);
  }

  if (path === '/reset') {
    const actor = requirePermission(state, PERMISSIONS.MANAGE_SYSTEM);
    const fresh = resetState();
    appendWorkspaceAudit(fresh, 'local_state_reset', actor.id);
    saveState(fresh);
    return snapshotState(fresh);
  } else if (path === '/workspace/login') {
    // 登入是進入工作臺的閘門，因此本身不要求權限（尚未有身分）。這是合成
    // 原型、非安全邊界：驗證只比對這台裝置上的明碼帳密。
    const account = authenticateAccount(state, body.username, body.password);
    appendWorkspaceAudit(state, 'session_authenticated', account.id);
  } else if (path === '/workspace/logout') {
    const actor = currentAccount(state);
    logout(state);
    if (actor !== undefined)
      appendWorkspaceAudit(state, 'session_logged_out', actor.id);
  } else if (path === '/workspace/accounts') {
    const actor = requirePermission(state, PERMISSIONS.MANAGE_ACCOUNTS);
    createAccount(state, body);
    appendWorkspaceAudit(state, 'account_created', actor.id);
  } else if (/^\/workspace\/accounts\/[A-Za-z0-9_-]+\/toggle$/.test(path)) {
    const actor = requirePermission(state, PERMISSIONS.MANAGE_ACCOUNTS);
    toggleAccount(state, path.split('/')[3]);
    appendWorkspaceAudit(state, 'account_status_changed', actor.id);
  } else if (path === '/workspace/delegations') {
    // 委派設定屬於帳號與權限管理，因此沿用 MANAGE_ACCOUNTS：能決定誰有帳號的
    // 人，才有資格決定要不要把刪除授權出去。
    const actor = requirePermission(state, PERMISSIONS.MANAGE_ACCOUNTS);
    saveDelegationAuthorization(state, body);
    appendWorkspaceAudit(state, 'delegation_authorization_added', actor.id);
  } else if (/^\/workspace\/delegations\/[A-Za-z0-9_-]+\/toggle$/.test(path)) {
    const actor = requirePermission(state, PERMISSIONS.MANAGE_ACCOUNTS);
    toggleDelegation(state, path.split('/')[3]);
    appendWorkspaceAudit(state, 'delegation_toggled', actor.id);
  } else if (
    /^\/workspace\/delegations\/[A-Za-z0-9_-]+\/authorizations\/[A-Za-z0-9_-]+\/toggle$/.test(
      path
    )
  ) {
    const actor = requirePermission(state, PERMISSIONS.MANAGE_ACCOUNTS);
    const parts = path.split('/');
    toggleDelegationAuthorization(state, parts[3], parts[5]);
    appendWorkspaceAudit(state, 'delegation_authorization_toggled', actor.id);
  } else if (path === '/workspace/announcement') {
    const actor = requirePermission(state, PERMISSIONS.MANAGE_COMMUNICATIONS);
    saveAnnouncement(state, body);
    appendWorkspaceAudit(state, 'announcement_saved', actor.id);
  } else if (path === '/workspace/maintenance') {
    const actor = requirePermission(state, PERMISSIONS.MANAGE_COMMUNICATIONS);
    saveMaintenance(state, body);
    appendWorkspaceAudit(state, 'maintenance_saved', actor.id);
  } else if (path === '/workspace/releases') {
    const actor = requirePermission(state, PERMISSIONS.MANAGE_COMMUNICATIONS);
    addRelease(state, body);
    appendWorkspaceAudit(state, 'release_recorded', actor.id);
  } else if (path === '/schedule/publish') {
    const actor = requirePermission(state, PERMISSIONS.MANAGE_SCHEDULE);
    publishSchedule(state, actor.id, body.expectedVersion);
  } else if (path === '/bookings') {
    if (
      body.origin === 'patient' &&
      isMaintenanceActive(state.workspace.maintenance)
    )
      throw new Error('預約系統維護中，目前無法送出預約。');
    const selectedSlot = state.slots.find((slot) => slot.id === body.slotId);
    if (selectedSlot !== undefined)
      assertWithinSyntheticBookingWindow(selectedSlot);
    createBooking(
      state,
      body,
      resolveActor(state, body, PERMISSIONS.CREATE_BOOKING)
    );
  } else if (/^\/bookings\/[A-Za-z0-9_-]+\/cancellation$/.test(path)) {
    const actorId = resolveActor(state, body, PERMISSIONS.CANCEL_BOOKING);
    transitionAppointment(
      state,
      path.split('/')[2],
      'request_cancellation',
      actorId
    );
  } else if (/^\/bookings\/[A-Za-z0-9_-]+\/cancel$/.test(path)) {
    const actor = requirePermission(state, PERMISSIONS.CANCEL_BOOKING);
    transitionAppointment(state, path.split('/')[2], 'cancel', actor.id);
  } else if (/^\/bookings\/[A-Za-z0-9_-]+\/arrive$/.test(path)) {
    const actor = requirePermission(state, PERMISSIONS.COMPLETE_VISIT);
    assertVisitDue(timing, state, path.split('/')[2], 'arrive');
    transitionAppointment(state, path.split('/')[2], 'arrive', actor.id);
  } else if (/^\/bookings\/[A-Za-z0-9_-]+\/complete$/.test(path)) {
    const actor = requirePermission(state, PERMISSIONS.COMPLETE_VISIT);
    transitionAppointment(state, path.split('/')[2], 'complete', actor.id);
    // 到診但忘了帶健保卡（W3）。與一般到診同一個權限、同一個狀態轉換，只多記
    // 一個這一次的事實；獨立的路徑是為了讓稽核分得出兩者。
  } else if (/^\/bookings\/[A-Za-z0-9_-]+\/complete-without-card$/.test(path)) {
    const actor = requirePermission(state, PERMISSIONS.COMPLETE_VISIT);
    transitionAppointment(
      state,
      path.split('/')[2],
      'complete_without_card',
      actor.id
    );
  } else if (/^\/bookings\/[A-Za-z0-9_-]+\/no-show$/.test(path)) {
    const actor = requirePermission(state, PERMISSIONS.COMPLETE_VISIT);
    assertVisitDue(timing, state, path.split('/')[2], 'no_show');
    transitionAppointment(state, path.split('/')[2], 'no_show', actor.id);
  } else if (/^\/bookings\/[A-Za-z0-9_-]+\/delete$/.test(path)) {
    // 刪除天生只認管理者；櫃台要走委派並帶授權碼（2026-07-27 負責人方向）。
    // 不接受 origin=patient 的旁路：患者端沒有刪除入口，而 origin 是呼叫端
    // 自稱的，本來就不能當作授權依據（見 resolveActor）。
    const { actor, delegation } = requirePermissionOrDelegation(
      state,
      PERMISSIONS.DELETE_APPOINTMENT,
      body.authorizationSecret
    );
    deleteAppointment(
      state,
      path.split('/')[2],
      body.reasonCode,
      actor.id,
      delegation
    );
  } else if (/^\/bookings\/[A-Za-z0-9_-]+\/reschedule$/.test(path)) {
    const actor = requirePermission(state, PERMISSIONS.CREATE_BOOKING);
    const selectedSlot = state.slots.find((slot) => slot.id === body.slotId);
    if (selectedSlot !== undefined)
      assertWithinSyntheticBookingWindow(selectedSlot);
    rescheduleAppointment(state, path.split('/')[2], body.slotId, actor.id);
  } else if (/^\/bookings\/[A-Za-z0-9_-]+\/notes$/.test(path)) {
    // 備註是櫃台的營運註記，沿用建立預約的權限，不需要管理者。
    const actor = requirePermission(state, PERMISSIONS.CREATE_BOOKING);
    updateAppointmentNotes(state, path.split('/')[2], body, actor.id);
  } else if (/^\/follow-ups\/[A-Za-z0-9_-]+$/.test(path)) {
    const appointmentId = path.split('/')[2];
    const managerId = requestedCaseManagerId(body);
    // Case authorization must complete before recordFollowUp mutates request-
    // local state. A denied reassignment therefore cannot leave a partial
    // follow-up, audit event, outbox job, or persisted save behind.
    const caseActor =
      managerId === undefined
        ? undefined
        : authorizeCaseAssignment(state, appointmentId);
    const actor = requirePermission(state, PERMISSIONS.MANAGE_FOLLOW_UP);
    recordFollowUp(state, appointmentId, body, actor.id);
    if (managerId !== undefined)
      assignCaseManager(state, appointmentId, managerId, caseActor.id);
  } else if (path === '/case-assignments') {
    const managerId = requestedCaseManagerId(body, { required: true });
    const actor = authorizeCaseAssignment(state, body.appointmentId);
    assignCaseManager(state, body.appointmentId, managerId, actor.id);
  } else if (path === '/outbox/simulate') {
    const actor = requirePermission(state, PERMISSIONS.MANAGE_COMMUNICATIONS);
    simulateCalendarSync(state, body.fail === true, actor.id);
  } else if (path === '/outbox/requeue') {
    const actor = requirePermission(state, PERMISSIONS.MANAGE_COMMUNICATIONS);
    requeueOutboxJob(state, body.jobId, actor.id);
  } else {
    throw new Error('找不到合成測試動作。');
  }

  saveState(state);
  return snapshotState(state);
}

export { initialState };
