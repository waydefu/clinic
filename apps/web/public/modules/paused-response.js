// 診所暫停線上預約時的 503。自成一檔：工作臺三個送出請求的地方都用，不拖進別的模組。

/** 伺服器在開始做之前就擋下，什麼都沒改；讀不到開關的 503 沒有這個標頭。 */
export const isPausedResponse = (response) =>
  response.status === 503 &&
  response.headers?.get?.('X-Clinic-Maintenance') === 'on';

/** 員工看到的那一句；伺服器寫的是給客人看的，會叫人打給自己的診所。 */
export const PAUSED_FOR_STAFF = '預約頁暫停中，現在只能看、不能改。';
