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
      // 預設公告寫的是本機模式「資料只留在這台裝置」，線上版不實（F-1201-12）；
      // 字句與患者頁 API 模式的公告相同。
      announcement: {
        ...defaults.announcement,
        body: '目前為測試版本，輸入的資料會送到診所的測試伺服器。'
      },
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

// 「不用回診」只是登錄回診決定；講清楚，並提醒另外取消已預約的回診。
export function notRequiredPrompt(state, sourceId) {
  const next = scheduledFollowUp(state, sourceId);
  const base =
    // 確認框的標題已經問「改為不用回診？」，內文不再問一次。
    '這只會把回診決定改成「不用回診」，已完成的到診紀錄仍會保留。';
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
  // 公告線上由主管自己存（announcement-transport）；維護時間線上仍由系統管理者設定。
  hide('#maintenance-block');
  describe(
    '#communications-section .section-description',
    `維護時間：${SETTLED_BY_ADMIN}`
  );
  hide('#audit-filter, #audit-events');
  describe(
    '#audit-section .section-description',
    '線上版的稽核紀錄由伺服器保存，不在這裡列出；需要查詢請洽系統管理者。'
  );
  // 日曆同步由伺服器在背景處理；這裡的模擬同步與重新排入只對本機資料有用，按了只會
  // 看到失敗，讓人誤以為同步故障（WS-4）。
  doc
    .getElementById('outbox-jobs')
    ?.closest('details')
    ?.setAttribute('data-online-hide', '');
  // 首頁「測試環境」清單原本描述本機模式（F-1201-12）。
  const notes = [
    '資料存在診所的測試伺服器，不在這台裝置',
    '只限核准的員工帳號登入',
    '只用測試資料，勿填真實患者資料'
  ];
  doc
    .querySelectorAll('[aria-label="測試安全界線"] li')
    .forEach((item, index) => {
      item.textContent = notes[index];
    });
}
