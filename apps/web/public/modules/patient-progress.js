// 離開預約頁（社群連結、政策頁）再回來時，手機可能已經把分頁收掉重載。patient-app.js
// 只在這個分頁留下「看診項目 時段」，有留下時才載入本模組接回去（U1e）。
// 姓名、電話、生日與備註不存。
import { PATIENT_SERVICES } from './constants.js';

/**
 * @param {string} saved 例如 `service_id slot_id`
 * @param {{ key: string, slots: { id: string }[] }[]} groups 目前還能約的時段，依日期分組
 * @returns {{ serviceId: string, slotId?: string, date?: string, text: string } | undefined}
 */
export function resumeProgress(saved, groups) {
  const [serviceId, slotId] = saved.split(' ');
  if (!PATIENT_SERVICES.some(({ id }) => id === serviceId)) return undefined;
  const date = groups.find(({ slots }) =>
    slots.some(({ id }) => id === slotId)
  )?.key;
  return date === undefined
    ? { serviceId, text: '剛才選的時段已不能預約，請重新選擇。' }
    : {
        serviceId,
        slotId,
        date,
        text: '已帶回剛才選的項目與時段，請填寫資料。'
      };
}
