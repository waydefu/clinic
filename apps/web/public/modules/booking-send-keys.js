// 回診身分（世代與 sessionStorage「itrs」）和重送要沿用的冪等鍵；兩者共用同一份模組狀態。

import {
  forgetSend,
  rememberSend,
  RETRY_WINDOW_MS
} from './booking-retry-store.js';

let returnContextGeneration = 0;
// Return-session retry keys are memory-only and exist only for the current
// identity context. Do not put the credential itself into fingerprints.
let returnHeldKeys = new Map();
let returnHeldKeySession;

function resetReturnHeldKeys() {
  returnHeldKeys.clear();
  returnHeldKeys = new Map();
  returnHeldKeySession = undefined;
}

// 給外面讀目前的身分世代。
export function returnGeneration() {
  return returnContextGeneration;
}

export function clearInternalTestReturnSession() {
  returnContextGeneration += 1;
  resetReturnHeldKeys();
  globalThis.sessionStorage?.removeItem('itrs');
}

export function publicBookingLocation() {
  const path = String(globalThis.location?.pathname ?? '');
  return path === '/booking' || path.endsWith('/patient.html');
}

export function storedReturnSession() {
  return globalThis.sessionStorage?.getItem('itrs') ?? undefined;
}

export function rememberReturnSession(sessionId) {
  if (typeof sessionId === 'string' && sessionId !== '')
    globalThis.sessionStorage?.setItem('itrs', sessionId);
}

export function returnContext() {
  return {
    generation: returnContextGeneration,
    session: storedReturnSession()
  };
}

export function sameReturnContext(context) {
  return (
    publicBookingLocation() &&
    context.generation === returnContextGeneration &&
    context.session === storedReturnSession()
  );
}

export function returnSessionForRequest(mapped, context) {
  if (!publicBookingLocation()) return undefined;
  const patientRead =
    mapped.method === 'GET' &&
    /^\/v1\/bookings(?:\/[A-Za-z0-9_-]+|\?(?:cursor=[A-Za-z0-9_-]+|range=(?:upcoming|past)(?:&cursor=[A-Za-z0-9_%=-]+)?))?$/.test(
      mapped.url
    );
  const patientWrite =
    mapped.method === 'POST' &&
    /^\/v1\/bookings\/[A-Za-z0-9_-]+\/(cancel|reschedule)$/.test(mapped.url);
  const returnBooking =
    mapped.url === '/v1/bookings' &&
    mapped.method === 'POST' &&
    mapped.body?.bookingKind === 'follow_up' &&
    mapped.body?.intake === undefined;
  return patientRead || patientWrite || returnBooking
    ? context.session
    : undefined;
}

// 逾時後重送要沿用同一把 key，伺服器才會回放原結果，而不是當成新請求撞到自己。
// 記在本頁記憶體，距上一次重送 5 分鐘內有效。客人自己約的初診另外由
// booking-retry-store.js 接住重新整理；其他寫入重新整理後就是新請求。
const heldKeys = new Map();

function heldKeysFor(returnSession) {
  if (typeof returnSession !== 'string' || returnSession === '')
    return heldKeys;
  if (returnHeldKeySession !== returnSession) {
    resetReturnHeldKeys();
    returnHeldKeySession = returnSession;
  }
  return returnHeldKeys;
}

// 同一筆預約（或同一位諮詢師）的網址；建立預約沒有對象，回 undefined。
const writeTarget = (url) =>
  /^\/v1\/(?:bookings|consultants)\/[^/?]+/.exec(url)?.[0];

// 對同一個對象做了別的動作，之前那次就過去了：再做一次是新的動作，沿用舊 key
// 伺服器只會回放舊結果，畫面說成功但實際沒有做（#863 web-other-modules-1）。
// 例外：備註、諮詢師、健保卡註記、「注意」、「待櫃台確認」不改預約狀態，只讓同一種的舊 key 過去；還沒有結果的
// 到診要沿用原本的 key，否則伺服器會當成重複到診而拒絕。「注意」屬於客人，不分是從
// 哪一筆預約改的。
const sideAction = (url) =>
  /^\/v1\/bookings\/[^/]+\/(notes|consultant|patient-flag|identity-review|nhi-card)$/.exec(
    url
  )?.[1];
function forgetHeldKeys(keys, url, keep) {
  const target = writeTarget(url);
  if (target === undefined) return;
  const side = sideAction(url);
  const past = (heldUrl) =>
    side === 'patient-flag'
      ? sideAction(heldUrl) === side
      : writeTarget(heldUrl) === target &&
        (side === undefined || sideAction(heldUrl) === side);
  for (const [fp, { url: heldUrl }] of keys)
    if (fp !== keep && past(heldUrl)) keys.delete(fp);
}

// 已經確認寫入的那個對象，兩份 key（匿名與回診身分）都讓它過去。
export function forgetSettledKeys(url) {
  for (const keys of [heldKeys, returnHeldKeys]) forgetHeldKeys(keys, url);
}

export function stickyKey({ method, url, body }, returnSession) {
  const key = body?.idempotencyKey;
  if (!['POST', 'PATCH'].includes(method) || !key) return;
  // Scope only actual return-authenticated requests. Anonymous intake clears
  // the previous return context on every attempt; its retry key must survive.
  const keys = heldKeysFor(returnSession);
  // 畫面在中間重讀過、「看到的」換了，要做的還是同一件事：伺服器先回原本的結果。
  const fp = JSON.stringify([
    url,
    {
      ...body,
      idempotencyKey: 0,
      seen: undefined,
      seenFollowUp: undefined,
      seenConsultantId: undefined
    }
  ]);
  forgetHeldKeys(keys, url, fp);
  let held = keys.get(fp);
  if (held && Date.now() - held.at < RETRY_WINDOW_MS) {
    body.idempotencyKey = held.key;
    // 從上一次重送起算：連續重送超過 5 分鐘也不換 key，否則前一次若其實成功會重複預約。
    held.at = Date.now();
  } else {
    held = { key, url, at: Date.now() };
    keys.set(fp, held);
  }
  return { keys, fp, held };
}

/**
 * 登入過期後同一個人接著填（session-hold.js）：過期當時（since）還有效的 key，從現在起
 * 重新算 5 分鐘，再按一次才是同一筆。更早的不動。
 */
export function renewHeldKeys(since) {
  for (const held of heldKeys.values())
    if (since - held.at < RETRY_WINDOW_MS) held.at = Date.now();
}

export function releaseStickyKey(request) {
  // A definitive response releases only its own entry, not a newer key that
  // replaced the old one after five minutes (nor another identity's map).
  if (request === undefined) return;
  if (request.keys.get(request.fp) === request.held)
    request.keys.delete(request.fp);
  if (request.stored) forgetSend(request.held.key);
}

// 客人自己約、沒有回診身分的那一種才跨重新整理；回診要重新確認身分，照舊是新請求。
export const outlivesReload = ({ method, url }, returnSession) =>
  method === 'POST' &&
  url === '/v1/bookings' &&
  returnSession === undefined &&
  publicBookingLocation();

export async function keepAcrossReload(mapped, request) {
  const { key, settles } = await rememberSend(mapped, request.held.key);
  request.held.key = key;
  mapped.body.idempotencyKey = key;
  Object.assign(request, { stored: true, settles });
}
