// 線上（伺服器）模式專用：只改本機瀏覽器、伺服器沒有對應 API 的功能在這裡收斂。
// 只在線上模式動態載入，不進入 index.html 的初始 script 預算。

import { PERMISSIONS } from './constants.js';
import { initialState } from './state-schema.js';
import { taipeiDate, taipeiMinutes } from './taipei-time.js';

const OPEN_STATUSES = ['confirmed', 'arrived', 'cancellation_requested'];

// 同一患者在來源就診之後、仍未完成的回診預約；已完成的不算（名額已用掉）。
export function scheduledFollowUp(state, sourceId) {
  const source = state.appointments.find((item) => item.id === sourceId);
  if (source === undefined || source.patientId === undefined) return undefined;
  const after = Date.parse(source.startsAt);
  return state.appointments
    .filter(
      (item) =>
        item.patientId === source.patientId &&
        item.bookingKind === 'follow_up' &&
        OPEN_STATUSES.includes(item.status) &&
        Date.parse(item.startsAt) > after
    )
    .sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt))[0];
}

// 伺服器回來的狀態疊上本機 store 的資料：公告、維護狀態、授權碼都是本機的，
// 線上一律不採用；回診「已安排」由預約清單推算。
export function applyOnlineStateLimits(state) {
  for (const decision of state.followUps ?? []) {
    const next =
      decision.status === 'required'
        ? scheduledFollowUp(state, decision.appointmentId)
        : undefined;
    if (next === undefined) delete decision.scheduledAppointmentId;
    else decision.scheduledAppointmentId = next.id;
  }
  const defaults = initialState().workspace;
  const session = state.session;
  return {
    ...state,
    online: true,
    maintenanceActive: false,
    workspace: {
      ...state.workspace,
      announcement: defaults.announcement,
      maintenance: defaults.maintenance
    },
    // 伺服器只准主管刪除；櫃台不能憑授權碼刪。
    ...(session === undefined
      ? {}
      : {
          session: {
            ...session,
            delegatable: (session.delegatable ?? []).filter(
              (permission) => permission !== PERMISSIONS.DELETE_APPOINTMENT
            )
          }
        })
  };
}

// 「取消回診」其實只是登錄不需回診；講清楚，並提醒另外取消已預約的回診。
export function notRequiredPrompt(state, sourceId) {
  const next = scheduledFollowUp(state, sourceId);
  const base =
    '確定改為不需回診？這只會把回診決定改成「不需回診」，已完成的到診紀錄仍會保留。';
  if (next === undefined) return base;
  const clock = (minutes) =>
    `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
  const when = `${taipeiDate(next.startsAt).slice(5).replace('-', '/')} ${clock(taipeiMinutes(next.startsAt))}`;
  return `${base}這位患者還有一筆回診預約（${when}），請另外取消。`;
}

const SETTLED_BY_ADMIN = '線上版由系統管理者設定。';

export function limitOnlinePanels(doc = document) {
  doc.documentElement.dataset.online = '';
  const hide = (selector) =>
    doc
      .querySelectorAll(selector)
      .forEach((el) => el.setAttribute('data-online-hide', ''));
  const describe = (selector, text) => {
    const el = doc.querySelector(selector);
    if (el !== null) el.textContent = text;
  };
  hide('#accounts-section .governance-grid');
  describe(
    '#accounts-section .section-description',
    `員工帳號停用與刪除授權碼：${SETTLED_BY_ADMIN}`
  );
  hide('#announcement-form, #maintenance-form');
  describe(
    '#communications-section .section-description',
    `患者公告與維護模式：${SETTLED_BY_ADMIN}`
  );
  describe(
    '#audit-section .section-description',
    '只含這個瀏覽器的操作；伺服器稽核紀錄請洽系統管理者。'
  );
}
