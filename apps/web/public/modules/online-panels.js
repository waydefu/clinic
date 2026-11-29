// 線上（伺服器）模式專用：只改本機瀏覽器、伺服器沒有對應 API 的功能在這裡收斂。
// 只在線上模式動態載入，不進入 index.html 的初始 script 預算。

import { PERMISSIONS } from './constants.js';
import { initialState } from './state-schema.js';
import { taipeiDate, taipeiMinutes } from './taipei-time.js';

// 既有回診必須是伺服器指向的有效來源，不可依患者與日期推測。
export function scheduledFollowUp(state, sourceId) {
  const decision = state.followUps?.find(
    (entry) => entry.appointmentId === sourceId && entry.current === true
  );
  return state.appointments.find(
    (item) => item.id === decision?.scheduledAppointmentId
  );
}

// 線上公告、維護、授權碼不採本機 store；回診來源及已安排指標由 API 提供。
export function applyOnlineStateLimits(state) {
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
  const decision = state.followUps?.find(
    (entry) => entry.appointmentId === sourceId && entry.current === true
  );
  if (next === undefined) {
    return decision?.scheduledAppointmentId === undefined
      ? base
      : `${base}這位患者還有一筆回診預約，請另外取消。`;
  }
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
