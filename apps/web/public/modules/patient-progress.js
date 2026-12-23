// 離開預約頁（社群連結、政策頁）再回來時，手機可能已經把分頁收掉重載。patient-app.js
// 只在這個分頁留下「看診項目 時段」（送出過的多記送出時間），有留下時才載入本模組接回去（U1e）。
// 姓名、電話、生日與備註不存。
import { RETRY_WINDOW_MS } from './booking-retry-store.js';
import { PATIENT_SERVICES } from './constants.js';

/**
 * @param {string} saved `項目 時段`；有結果不明的送出時多一個數字：這一格送出的
 *   時間，或 0（不明的是別的時段）
 * @param {(all?: boolean) => { key: string, slots: { id: string }[] }[]} grouped
 *   依日期分組的時段：預設只有還能約的，`true` 連已被約走的也給
 * @param {string} earlierSend 前一次送出結果不明的那句話
 * @returns {{ serviceId: string, slotId?: string, date?: string, unsure: boolean,
 *   message: string[] } | undefined}
 */
export function resumeProgress(saved, grouped, earlierSend) {
  const [serviceId, slotId, sentAt] = saved.split(' ');
  if (!PATIENT_SERVICES.some(({ id }) => id === serviceId)) return undefined;
  const unsure = Boolean(sentAt);
  // 剛送出的那一格可能就是自己佔住的：還能用同一把 key 重送時照樣接回去。
  const date = grouped(
    unsure && Date.now() - Number(sentAt) < RETRY_WINDOW_MS
  ).find(({ slots }) => slots.some(({ id }) => id === slotId))?.key;
  const before = unsure ? earlierSend : '';
  return date === undefined
    ? {
        serviceId,
        unsure,
        message: [
          `${before}剛才選的時段已不能預約，請重新選擇。`,
          'error',
          'patient-read-status'
        ]
      }
    : {
        serviceId,
        slotId,
        date,
        unsure,
        message: [
          `${before}已帶回剛才選的項目與時段，請填寫資料。`,
          ...(unsure ? ['error', 'patient-submit-status'] : ['info'])
        ]
      };
}
