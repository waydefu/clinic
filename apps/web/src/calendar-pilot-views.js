// 日曆頁有兩個畫面（MAINTAINER-ROLE-2026-12-15）：
// - 審核頁：同步摘要與待審清單，manager、front_desk、system_admin 都能用。
// - 維護者頁：日曆來源與合成預約工具，只有 system_admin（維護者）。
// 這裡只決定「要看哪一頁、要讀哪些資料」；權限仍由伺服器檢查，畫面不算權限。

export const REVIEW_HREF = '/staff?calendarPilot=1';
export const MAINTAINER_HREF = '/staff?calendarPilot=1&view=maintainer';

import { CALENDAR_DELIVERY_FAILURE_ROLES } from '../public/vendor/domain/roles.js';
import { CALENDAR_REVIEW_ROLES } from '../public/vendor/domain/calendar-inbound-review.js';

const MAINTAINER_ROLE = 'system_admin';

const STATUS = '/calendar/status';
const CANDIDATES = '/calendar/candidates';
const AVAILABILITY = '/calendar/availability';
const PATIENTS = '/calendar/synthetic-patients';
const SOURCES = '/calendar/sources';
const APPOINTMENTS = '/calendar/synthetic-appointments';

/**
 * 依網址、登入者角色與是否病患頁，決定畫面與要送出的讀取。
 * 審核頁的修正對話框要合成患者代碼與可預約時段，所以讀 availability 與
 * synthetic-patients；日曆來源與合成預約只在維護者頁讀。
 * 非維護者開維護者頁：denied，什麼都不讀。
 */
export function planCalendarScreen({ search = '', role, isPatient = false }) {
  if (isPatient)
    return {
      view: 'review',
      denied: false,
      showMaintainerLink: false,
      requests: [STATUS]
    };
  const maintainer = role === MAINTAINER_ROLE;
  if (new URLSearchParams(String(search)).get('view') !== 'maintainer')
    return {
      view: 'review',
      denied: false,
      showMaintainerLink: maintainer,
      // 伺服器權限 read_calendar_delivery_failures：主管與維護者，櫃檯不發請求。
      showDeliveryFailures: CALENDAR_DELIVERY_FAILURE_ROLES.includes(role),
      // 伺服器權限同日曆審核：櫃檯也看得到，也能按「知道了」；其他角色不發請求。
      showTakeoverNotices: CALENDAR_REVIEW_ROLES.includes(role),
      // 能審核日曆的角色都能建立預約（和 modules/permissions.js 的一致由測試對齊）。
      mayBook: CALENDAR_REVIEW_ROLES.includes(role),
      requests: [STATUS, CANDIDATES, AVAILABILITY, PATIENTS]
    };
  return maintainer
    ? {
        view: 'maintainer',
        denied: false,
        showMaintainerLink: false,
        requests: [STATUS, SOURCES, AVAILABILITY, APPOINTMENTS, PATIENTS]
      }
    : {
        view: 'maintainer',
        denied: true,
        showMaintainerLink: false,
        requests: []
      };
}
