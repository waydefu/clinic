import { prepareBusinessReauthentication } from './business-reauth.js';

/** 重新登入的程式和商務頁共用：舊模式要用到才下載。 */
async function loadReauthentication() {
  try {
    const [shared] = await Promise.all([
      import('./business-view.js'),
      prepareBusinessReauthentication()
    ]);
    return shared;
  } catch (error) {
    throw new Error('現在開不了重新登入的畫面，請稍後再試。', {
      cause: error
    });
  }
}

/**
 * 刪除預約怎麼確認是本人（STAFF-STEP-UP-2026-12-17）。打開確認框時呼叫：先問伺服器現在
 * 是哪一種，舊模式順便把重新登入準備好。
 *
 * 回傳的函式在按下確認的當下呼叫，準備好了就會在同一口氣要求開 Google 視窗，晚一步瀏覽器
 * 會擋。`remove(token)` 送出刪除；新模式沒有 token，要不要驗證碼由伺服器回答。
 * 查不到是哪一種就不送出。`say(text)` 換狀態列的字，不帶字就是換回「正在刪除」。
 */
export function prepareDeletion(
  readStatus,
  { target = globalThis.window, prepare = loadReauthentication } = {}
) {
  let mode;
  let reauthentication;
  const ready = (async () => {
    const status = await readStatus().catch(() => undefined);
    if (status?.mode === 'firebase') reauthentication = await prepare();
    else if (status?.mode !== 'server')
      throw new Error('現在查不到要怎麼確認是你本人。請稍後再試一次。');
    mode = status.mode;
  })();
  // 按了「返回」就沒有人等它。
  ready.catch(() => {});
  return async (remove, say) => {
    if (mode === undefined) await ready;
    if (mode === 'server') return remove();
    const { REAUTH_PENDING, REAUTH_REFUSED, requestFreshIdToken } =
      reauthentication;
    say(REAUTH_PENDING);
    const token = await requestFreshIdToken({ target });
    say();
    return remove(token).catch((error) => {
      if (error?.code !== 'AUTHORIZATION_DENIED') throw error;
      // 沿用中的那一份伺服器不收，下次要真的重新登入。
      target.dispatchEvent(new CustomEvent('beauessence:reauth-discard'));
      throw new Error(REAUTH_REFUSED, { cause: error });
    });
  };
}
