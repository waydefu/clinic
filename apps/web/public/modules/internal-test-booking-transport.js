import { calendarPilotAuthenticationGeneration } from './calendar-pilot-authority.js';
async function clearCalendarPilotClientAuthState(storage) {
  const session = await import('./pilot-google-totp-session.js');
  session.clearCalendarPilotClientAuthState(storage);
}
import {
  forgetSend,
  rememberSend,
  RETRY_WINDOW_MS
} from './booking-retry-store.js';
export { forgetAllSends } from './booking-retry-store.js';
import { BOOKABLE_ITEMS } from './constants.js';
import { taipeiDate, taipeiMinutes } from './taipei-time.js';
import { schedulesEqual, validateSchedule } from './schedule-engine.js';
import { overdueAppointments } from './case-management.js';
import { applyOnlineStateLimits } from './online-panels.js';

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

export function clearInternalTestReturnSession() {
  returnContextGeneration += 1;
  resetReturnHeldKeys();
  globalThis.sessionStorage?.removeItem('itrs');
}

function publicBookingLocation() {
  const path = String(globalThis.location?.pathname ?? '');
  return path === '/booking' || path.endsWith('/patient.html');
}

function storedReturnSession() {
  return globalThis.sessionStorage?.getItem('itrs') ?? undefined;
}

function rememberReturnSession(sessionId) {
  if (typeof sessionId === 'string' && sessionId !== '')
    globalThis.sessionStorage?.setItem('itrs', sessionId);
}

function returnContext() {
  return {
    generation: returnContextGeneration,
    session: storedReturnSession()
  };
}

function sameReturnContext(context) {
  return (
    publicBookingLocation() &&
    context.generation === returnContextGeneration &&
    context.session === storedReturnSession()
  );
}

function returnSessionForRequest(mapped, context) {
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

function overlayListedSlots(state, listed) {
  const listedSlots = Array.isArray(listed?.slots) ? listed.slots : [];
  return {
    ...state,
    // 這個角色沒有預約上限時，記下已讀到哪幾個月，月曆翻到其他月份才去讀。
    ...(listed?.lastMonth === null ? { slotMonths: listed.months } : {}),
    slots: listedSlots.map((slot) => ({
      id: slot.slotId,
      kind: slot.kind,
      startsAt: slot.startsAt,
      ...(slot.available === true ? {} : { reservationId: 'reserved' })
    }))
  };
}

/**
 * Re-apply published occupancy onto the in-memory snapshot after a contract
 * write. A failed list must not leave the pre-write grid bookable.
 */
export async function refreshPublishedOccupancy(request, currentState) {
  try {
    const next = overlayListedSlots(currentState, await request('/slots'));
    delete next.slotsUnread;
    return next;
  } catch {
    // 空清單有兩種意思：真的沒有時段，或沒讀到。沒讀到時多帶一個記號。
    return { ...currentState, slots: [], slotsUnread: true };
  }
}

// 只把剛讀到的時段（和跟著它的兩個記號）併進目前的資料。
function withSlots(current, { slots, slotsUnread, slotMonths }) {
  const next = { ...current, slots };
  if (slotMonths !== undefined) next.slotMonths = slotMonths;
  if (slotsUnread === true) next.slotsUnread = true;
  else delete next.slotsUnread;
  return next;
}

function overlayPublishedSchedule(state, published, ownPublishPending) {
  if (typeof published?.publishedVersion !== 'number') return state;
  const meta = state.scheduleMeta ?? {};
  const hasSchedule =
    published.schedule !== null && published.schedule !== undefined;
  if (hasSchedule) validateSchedule(published.schedule);
  // 本機的 draftDirty 是跟瀏覽器預設比的：刪掉最後一個日期例外時草稿恰好等於
  // 預設，會被誤判成沒改而讓伺服器版本蓋回來（F-1201-17）。線上改看「編輯過」
  // 且「與已發布版本不同」。舊資料沒有 draftEdited 時沿用 draftDirty。
  const edited = meta.draftEdited ?? meta.draftDirty === true;
  // 草稿根據的版本已被別人的發布取代：以新版本為準，不可拿新版本號送出舊草稿。
  // 自己的發布還在路上時，伺服器版本前進可能就是它，先不判衝突。
  const draftConflict =
    !ownPublishPending &&
    hasSchedule &&
    edited &&
    // 修補前存下、沒有根據版本的舊草稿，以本機記錄的版本為根據（主代理決定）。
    published.publishedVersion >
      (meta.draftBaseVersion ?? meta.publishedVersion);
  const draftDirty = hasSchedule
    ? edited &&
      !draftConflict &&
      !schedulesEqual(published.schedule, state.scheduleDraft)
    : meta.draftDirty === true;
  const next = {
    ...state,
    scheduleMeta: {
      ...meta,
      publishedVersion: published.publishedVersion,
      publishedAt: published.publishedAt,
      draftDirty,
      // 晶片直接顯示這句（工作臺首屏預算很緊，文案放在延後載入的這裡）。
      ...(draftConflict ? { draftConflict: '已改為其他主管發布的新版' } : {})
    }
  };
  if (hasSchedule) {
    next.schedule = published.schedule;
    if (!draftDirty) next.scheduleDraft = published.schedule;
  }
  return next;
}

function parseBody(options) {
  if (typeof options.body !== 'string') return {};
  try {
    const parsed = JSON.parse(options.body);
    return parsed !== null && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function idempotencyKey() {
  return `idem_${crypto.randomUUID().replaceAll('-', '')}`;
}

// 櫃台取消、改期要寫明是誰要改的（客人或診所）；客人自己改的路徑不帶這一欄。
function staffChange(path, body) {
  return path.startsWith('/bookings/') &&
    /^(?:patient|clinic)$/.test(body.changeRequestedBy)
    ? { changeRequestedBy: body.changeRequestedBy }
    : {};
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

function stickyKey({ method, url, body }, returnSession) {
  const key = body?.idempotencyKey;
  if (!['POST', 'PATCH'].includes(method) || !key) return;
  // Scope only actual return-authenticated requests. Anonymous intake clears
  // the previous return context on every attempt; its retry key must survive.
  const keys = heldKeysFor(returnSession);
  const fp = JSON.stringify([url, { ...body, idempotencyKey: 0 }]);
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

function releaseStickyKey(request) {
  // A definitive response releases only its own entry, not a newer key that
  // replaced the old one after five minutes (nor another identity's map).
  if (request === undefined) return;
  if (request.keys.get(request.fp) === request.held)
    request.keys.delete(request.fp);
  if (request.stored) forgetSend(request.held.key);
}

// 客人自己約、沒有回診身分的那一種才跨重新整理；回診要重新確認身分，照舊是新請求。
const outlivesReload = ({ method, url }, returnSession) =>
  method === 'POST' &&
  url === '/v1/bookings' &&
  returnSession === undefined &&
  publicBookingLocation();

async function keepAcrossReload(mapped, request) {
  const { key, settles } = await rememberSend(mapped, request.held.key);
  request.held.key = key;
  mapped.body.idempotencyKey = key;
  Object.assign(request, { stored: true, settles });
}

// 預約已經建好之後的補做步驟只能用剩下的時間：整件事超過 api-client.js 的 30 秒
// 上限，畫面就會把已建好的說成失敗。讀一週前的看診也一樣：不回應時不能拖垮今天的。
const FOLLOW_ON_DEADLINE_MS = 27_000;
const FOLLOW_ON_LIMIT_MS = 8_000;
async function withinTimeLeft(startedAt, run) {
  const stop = new AbortController();
  let timer;
  const left = startedAt + FOLLOW_ON_DEADLINE_MS - Date.now();
  try {
    return await Promise.race([
      run(stop.signal),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => {
            stop.abort();
            reject(new DOMException('Follow-on step timed out.', 'AbortError'));
          },
          Math.max(1, Math.min(FOLLOW_ON_LIMIT_MS, left))
        );
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function firstServiceId(body) {
  if (typeof body.serviceId === 'string') return body.serviceId;
  if (Array.isArray(body.itemIds) && typeof body.itemIds[0] === 'string') {
    return body.itemIds[0];
  }
  return undefined;
}

// 工作台代建新病患：不能把瀏覽器本機產生的 id 當 onBehalfPatientId 送出
// （伺服器的 patients 沒有那筆）。改送 intake，由伺服器建立或對應病患並回傳 id。
// 告知方式另由 noticeChannel 送出，伺服器記錄；這裡不再送 privacyConsent。
function staffIntake(body) {
  if (body.intake !== undefined && body.intake !== null)
    return { intake: body.intake };
  const patient = body.patient;
  // 回診身分只認伺服器患者 id，送 intake 會被拒絕；只有系統上線前來過、要補登的
  // 客人才帶基本資料（OWNER-ANSWERS-2026-12-17）。
  if (body.bookingKind === 'follow_up' && body.preLaunchPatient !== true)
    return undefined;
  if (body.origin !== 'staff' || patient === undefined || patient === null)
    return undefined;
  if (typeof patient !== 'object') return undefined;
  return {
    intake: {
      name: patient.name,
      phone: patient.phone,
      birthDate: patient.birthDate,
      nationality: patient.nationality
    }
  };
}

export function mapInternalTestBookingRequest(path, method, body = {}) {
  const verb = String(method ?? 'GET').toUpperCase();
  if (verb === 'POST' && path === '/bookings') {
    return {
      url: '/v1/bookings',
      method: 'POST',
      body: {
        idempotencyKey: idempotencyKey(),
        slotId: body.slotId,
        serviceId: firstServiceId(body),
        ...(Array.isArray(body.itemIds) && body.itemIds.length > 1
          ? { serviceIds: body.itemIds }
          : {}),
        bookingKind: body.bookingKind,
        ...(staffIntake(body) ?? {}),
        ...(body.preLaunchPatient === true ? { preLaunchPatient: true } : {}),
        ...(body.intake === undefined &&
        staffIntake(body) === undefined &&
        typeof body.onBehalfPatientId === 'string'
          ? { onBehalfPatientId: body.onBehalfPatientId }
          : {}),
        ...(typeof body.patientNote === 'string' &&
        body.patientNote.trim() !== ''
          ? { patientNote: body.patientNote.trim() }
          : {}),
        ...(typeof body.consultantId === 'string' && body.consultantId !== ''
          ? { consultantId: body.consultantId }
          : {}),
        ...(typeof body.noticeChannel === 'string' && body.noticeChannel !== ''
          ? { noticeChannel: body.noticeChannel }
          : {}),
        // 接手日曆上手打的事件：只送候選編號，事件編號與版本由伺服器自己讀。
        ...(typeof body.calendarCandidateId === 'string' &&
        body.calendarCandidateId !== ''
          ? { calendarCandidateId: body.calendarCandidateId }
          : {})
      }
    };
  }
  // 諮詢師與注意標記（DEMO-FOLLOWUP-2026-12-15）：名單另有一條，指派與標記掛在預約下。
  const consultant = /^\/bookings\/([A-Za-z0-9_-]+)\/consultant$/.exec(path);
  if (verb === 'POST' && consultant !== null) {
    return {
      url: `/v1/bookings/${consultant[1]}/consultant`,
      method: 'POST',
      body: {
        idempotencyKey: idempotencyKey(),
        consultantId: body.consultantId ?? null
      }
    };
  }
  // 到診改回已約（按錯人）：只有主管與維護者、預約當天。
  const revert = /^\/bookings\/([A-Za-z0-9_-]+)\/arrival-correction$/.exec(
    path
  );
  if (verb === 'POST' && revert !== null) {
    return {
      url: `/v1/bookings/${revert[1]}/arrival-correction`,
      method: 'POST',
      body: {
        idempotencyKey: idempotencyKey(),
        reasonCode: body.reasonCode
      }
    };
  }
  // 「待櫃台確認」：不是同一人，或舊資料已刪除。
  const review = /^\/bookings\/([A-Za-z0-9_-]+)\/identity-review$/.exec(path);
  if (verb === 'POST' && review !== null) {
    return {
      url: `/v1/bookings/${review[1]}/identity-review`,
      method: 'POST',
      body: {
        idempotencyKey: idempotencyKey(),
        outcome: body.outcome,
        reasonCode: body.reasonCode
      }
    };
  }
  const flag = /^\/bookings\/([A-Za-z0-9_-]+)\/patient-flag$/.exec(path);
  if (verb === 'POST' && flag !== null) {
    return {
      url: `/v1/bookings/${flag[1]}/patient-flag`,
      method: 'POST',
      body: {
        idempotencyKey: idempotencyKey(),
        flagged: body.flagged === true,
        ...(body.flagged === true ? { reason: body.reason } : {})
      }
    };
  }
  if (verb === 'POST' && path === '/consultants') {
    return {
      url: '/v1/consultants',
      method: 'POST',
      body: { idempotencyKey: idempotencyKey(), displayName: body.displayName }
    };
  }
  const roster = /^\/consultants\/([A-Za-z0-9_-]+)$/.exec(path);
  if (verb === 'POST' && roster !== null) {
    return {
      url: `/v1/consultants/${roster[1]}`,
      method: 'PATCH',
      body: {
        idempotencyKey: idempotencyKey(),
        ...(typeof body.displayName === 'string'
          ? { displayName: body.displayName }
          : {}),
        ...(typeof body.active === 'boolean' ? { active: body.active } : {})
      }
    };
  }
  // 要聯絡的客人（CONTACT-TASKS-2026-12-17）：清單與兩個寫入。
  if (verb === 'GET' && path === '/contacts')
    return { url: '/v1/contacts', method: 'GET' };
  if (verb === 'POST' && /^\/contacts\/(outcome|owner)$/.test(path))
    return {
      url: `/v1${path}`,
      method: 'POST',
      body: { idempotencyKey: idempotencyKey(), ...body }
    };
  if (verb === 'POST' && path === '/patient/bookings/lookup') {
    if (typeof body.phone !== 'string' || typeof body.birthDate !== 'string') {
      return undefined;
    }
    return {
      url: '/v1/return-lookup',
      method: 'POST',
      body: {
        phone: body.phone,
        birthDate: body.birthDate
      }
    };
  }
  const cancel =
    /^\/patient\/bookings\/([A-Za-z0-9_-]+)\/self-cancel$/.exec(path) ??
    /^\/bookings\/([A-Za-z0-9_-]+)\/cancel$/.exec(path);
  if (verb === 'POST' && cancel !== null) {
    return {
      url: `/v1/bookings/${cancel[1]}/cancel`,
      method: 'POST',
      body: {
        idempotencyKey: idempotencyKey(),
        ...staffChange(path, body)
      }
    };
  }
  const reschedule =
    /^\/patient\/bookings\/([A-Za-z0-9_-]+)\/self-reschedule$/.exec(path) ??
    /^\/bookings\/([A-Za-z0-9_-]+)\/reschedule$/.exec(path);
  if (verb === 'POST' && reschedule !== null) {
    const targetSlotId =
      typeof body.targetSlotId === 'string' ? body.targetSlotId : body.slotId;
    return {
      url: `/v1/bookings/${reschedule[1]}/reschedule`,
      method: 'POST',
      body: {
        idempotencyKey: idempotencyKey(),
        targetSlotId,
        ...staffChange(path, body)
      }
    };
  }
  const step =
    /^\/bookings\/([A-Za-z0-9_-]+)\/(complete|complete-without-card|arrive|no-show|correct-no-show)$/.exec(
      path
    );
  if (verb === 'POST' && step !== null) {
    return {
      url: `/v1/bookings/${step[1]}/${step[2]}`,
      method: 'POST',
      body: {
        idempotencyKey: idempotencyKey(),
        ...(step[2] === 'correct-no-show' && {
          restoreTo: body.restoreTo,
          reasonCode: body.reasonCode
        })
      }
    };
  }
  const notes = /^\/bookings\/([A-Za-z0-9_-]+)\/notes$/.exec(path);
  if (verb === 'POST' && notes !== null) {
    return {
      url: `/v1/bookings/${notes[1]}/notes`,
      method: 'POST',
      body: {
        idempotencyKey: idempotencyKey(),
        noteTags: [...new Set(body.noteTags ?? [])],
        noteText: String(body.noteText ?? '').trim(),
        // 填的時候看到的備註，原樣送：伺服器拿它看有沒有人先改過。
        ...(body.seenNotes === undefined ? {} : { seenNotes: body.seenNotes })
      }
    };
  }
  const card = /^\/bookings\/([A-Za-z0-9_-]+)\/nhi-card$/.exec(path);
  if (verb === 'POST' && card !== null) {
    return {
      url: `/v1/bookings/${card[1]}/nhi-card`,
      method: 'POST',
      body: {
        idempotencyKey: idempotencyKey(),
        nhiCardMissing: body.nhiCardMissing === true
      }
    };
  }
  const deletion = /^\/bookings\/([A-Za-z0-9_-]+)\/delete$/.exec(path);
  if (verb === 'POST' && deletion !== null) {
    return {
      url: `/v1/bookings/${deletion[1]}/delete`,
      method: 'POST',
      body: {
        idempotencyKey: idempotencyKey(),
        reasonCode: body.reasonCode
      }
    };
  }
  const query = /^\/bookings\/([A-Za-z0-9_-]+)$/.exec(path);
  if (verb === 'GET' && query !== null) {
    return { url: `/v1/bookings/${query[1]}`, method: 'GET' };
  }
  if (verb === 'GET' && path === '/slots') {
    const kind =
      typeof body.kind === 'string' && body.kind !== ''
        ? `?kind=${encodeURIComponent(body.kind)}`
        : '';
    return { url: `/v1/slots${kind}`, method: 'GET' };
  }
  if (verb === 'GET' && path === '/schedule') {
    return { url: '/v1/schedule', method: 'GET' };
  }
  if (verb === 'POST' && path === '/schedule/publish') {
    return {
      url: '/v1/schedule/publish',
      method: 'POST',
      body: {
        idempotencyKey: idempotencyKey(),
        expectedVersion: body.expectedVersion,
        schedule: body.schedule
      }
    };
  }
  const followUp = /^\/follow-ups\/([A-Za-z0-9_-]+)$/.exec(path);
  if (verb === 'POST' && followUp !== null) {
    const decision =
      typeof body.decision === 'string' ? body.decision : body.status;
    return {
      url: `/v1/bookings/${followUp[1]}/follow-up`,
      method: 'POST',
      body: {
        idempotencyKey: idempotencyKey(),
        decision,
        ...(decision === 'required' &&
        typeof body.dueDate === 'string' &&
        body.dueDate !== '' &&
        typeof body.dueTime === 'string' &&
        body.dueTime !== ''
          ? { dueDate: body.dueDate, dueTime: body.dueTime }
          : {})
      }
    };
  }
  return undefined;
}

let noteSaveFailed = false;

/** 取走並清除「建立預約後備註補存失敗」旗標，給畫面接在成功訊息後提示。 */
export function consumeNoteSaveFailure() {
  const failed = noteSaveFailed;
  noteSaveFailed = false;
  return failed;
}

function taipeiClock(iso) {
  const minutes = taipeiMinutes(iso);
  const pad = (value) => String(value).padStart(2, '0');
  return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

// 線上回診決定及現役來源一律由伺服器清單提供；不疊加本機臨床資料。
export function mergeServerFollowUps(_local, listed) {
  return listed.flatMap((item) => {
    const decision = item.followUp;
    if (decision === undefined) return [];
    return [
      {
        appointmentId: item.appointmentId,
        ...(item.patientId === undefined ? {} : { patientId: item.patientId }),
        status: decision.decision,
        current: decision.current === true,
        ...(typeof decision.scheduledAppointmentId === 'string'
          ? { scheduledAppointmentId: decision.scheduledAppointmentId }
          : {}),
        followUpDecisionBy: 'doctor_instruction',
        ...(decision.recordedByRole === undefined
          ? {}
          : { followUpRecordedByRole: decision.recordedByRole }),
        ...(decision.decision === 'required' && decision.dueAt != null
          ? {
              dueDate: taipeiDate(decision.dueAt),
              dueTime: taipeiClock(decision.dueAt)
            }
          : {})
      }
    ];
  });
}

export function applyFollowUpContractWrite(state, path, body, result) {
  const followUp = /^\/follow-ups\/([^/]+)$/.exec(path);
  if (followUp === null) return state;
  const decision = result?.decision;
  if (decision !== 'required' && decision !== 'not_required') return state;
  const appointmentId = followUp[1];
  const appointment = Array.isArray(state?.appointments)
    ? state.appointments.find((item) => item.id === appointmentId)
    : undefined;
  const now = new Date().toISOString();
  const next = {
    appointmentId,
    ...(appointment === undefined ? {} : { patientId: appointment.patientId }),
    status: decision,
    followUpDecisionBy: 'doctor_instruction',
    decidedAt: now,
    followUpRecordedAt: now,
    ...(decision === 'required' &&
    typeof body?.dueDate === 'string' &&
    body.dueDate !== '' &&
    typeof body?.dueTime === 'string' &&
    body.dueTime !== ''
      ? { dueDate: body.dueDate, dueTime: body.dueTime }
      : {})
  };
  const followUps = Array.isArray(state.followUps) ? state.followUps : [];
  const existing = followUps.find(
    (item) => item.appointmentId === appointmentId
  );
  if (state.online) {
    // The mutation response has no current source/active pointer. Keep the
    // affected patient's historical decisions, but do not offer a guessed
    // entitlement while the authoritative list refresh is pending.
    for (const entry of followUps) {
      if (
        entry.appointmentId === appointmentId ||
        (appointment?.patientId !== undefined &&
          entry.patientId === appointment.patientId)
      ) {
        entry.current = false;
        delete entry.scheduledAppointmentId;
      }
    }
    next.current = false;
  }

  if (existing === undefined) followUps.push(next);
  else {
    Object.assign(existing, next);
    if (decision === 'not_required' || next.dueDate === undefined) {
      delete existing.dueDate;
      delete existing.dueTime;
    }
  }
  state.followUps = followUps;
  return state;
}

export function applyDeleteContractWrite(state, path, result) {
  const deletion = /^\/bookings\/([^/]+)\/delete$/.exec(path);
  if (deletion === null || result?.deleted !== true) return state;
  const appointmentId = deletion[1];
  if (Array.isArray(state?.appointments)) {
    state.appointments = state.appointments.filter(
      (item) => item.id !== appointmentId
    );
  }
  return state;
}

const RECOVERABLE_BOOKING_TRANSITION =
  /^\/bookings\/([A-Za-z0-9_-]+)\/(cancel|arrive|complete|no-show|reschedule)$/;

function isOccupancyWritePath(path) {
  return (
    path === '/bookings' ||
    /\/bookings\/.+\/(cancel|reschedule|no-show|delete|correct-no-show)$/.test(
      path
    )
  );
}

function isRetryableServiceUnavailable(error) {
  return (
    error !== null &&
    typeof error === 'object' &&
    error.name === 'ApiClientError' &&
    error.code === 'SERVICE_UNAVAILABLE' &&
    error.retryable === true
  );
}

function matchesRecoveredBookingTransition(
  action,
  body,
  latest,
  previousAppointment
) {
  if (latest === null || typeof latest !== 'object') return false;
  switch (action) {
    case 'cancel':
      return latest.status === 'cancelled';
    case 'arrive':
      return latest.status === 'arrived';
    case 'complete':
      return latest.status === 'completed';
    case 'no-show':
      return latest.status === 'no_show';
    case 'reschedule': {
      if (latest.status !== 'confirmed') return false;
      const targetSlotId =
        typeof body?.targetSlotId === 'string'
          ? body.targetSlotId
          : body?.slotId;
      if (
        typeof targetSlotId === 'string' &&
        typeof latest.slotId === 'string'
      ) {
        return latest.slotId === targetSlotId;
      }
      return (
        typeof latest.startsAt === 'string' &&
        typeof previousAppointment?.startsAt === 'string' &&
        latest.startsAt !== previousAppointment.startsAt
      );
    }
    default:
      return false;
  }
}

async function recoverBookingTransitionAfterUnavailable({
  path,
  body,
  state,
  request,
  error
}) {
  if (!isRetryableServiceUnavailable(error)) return undefined;
  const match = RECOVERABLE_BOOKING_TRANSITION.exec(path);
  if (match === null) return undefined;
  const [, appointmentId, action] = match;
  const previousAppointment = Array.isArray(state?.appointments)
    ? state.appointments.find((item) => item.id === appointmentId)
    : undefined;
  try {
    const latest = await request(`/bookings/${appointmentId}`);
    if (
      latest?.appointmentId === appointmentId &&
      matchesRecoveredBookingTransition(
        action,
        body,
        latest,
        previousAppointment
      )
    ) {
      return latest;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Executes a staff write against `/v1` with two resilience boundaries:
 * 1. If a known booking transition fails with a retryable SERVICE_UNAVAILABLE
 *    (such as a cold-start timeout after the server committed), read back
 *    `GET /bookings/:id` once and converge if the target state is persisted.
 * 2. Once the primary write is applied locally, secondary occupancy refresh
 *    failures degrade without losing the applied booking state or skipping
 *    the caller's render hook.
 */
export async function commitInternalTestBookingWrite({
  path,
  body = {},
  state,
  request,
  applyContractWrite,
  refreshOccupancy = refreshPublishedOccupancy,
  onCommitted,
  // 畫面現在的資料：等待途中背景更新可能已換上較新的一份，不能拿等待前的蓋回去。
  currentState
}) {
  let result;
  try {
    result = await request(path, {
      method: 'POST',
      body: JSON.stringify(body)
    });
  } catch (error) {
    const recovered = await recoverBookingTransitionAfterUnavailable({
      path,
      body,
      state,
      request,
      error
    });
    if (recovered === undefined) throw error;
    result = recovered;
    // 已經確認寫入，這一次結束了；下次同樣的動作要用新的 key。
    for (const keys of [heldKeys, returnHeldKeys])
      forgetHeldKeys(keys, `/v1${path}`);
  }

  if (Array.isArray(result?.appointments)) {
    onCommitted?.(result);
    return result;
  }
  if (path === '/schedule/publish') {
    let refreshed;
    try {
      refreshed = await request('/state');
    } catch {
      // 發布已被伺服器接受；之後的重讀失敗不可回報成「未發布」。先把送出並已被接受的
      // 已發布版本套到畫面，其餘交給工作臺寫入後的背景重讀（N3-1）。
      const latest = currentState?.() ?? state;
      const schedule = body.schedule ?? latest.schedule;
      refreshed =
        latest.scheduleMeta?.publishedVersion >= result?.publishedVersion
          ? latest
          : {
              ...latest,
              schedule,
              scheduleDraft: schedule,
              scheduleMeta: {
                ...latest.scheduleMeta,
                publishedVersion: result?.publishedVersion,
                publishedAt: result?.publishedAt,
                draftDirty: false
              }
            };
    }
    onCommitted?.(refreshed);
    return refreshed;
  }

  let nextState = state;
  let applied = false;
  try {
    // 送出途中背景更新可能已換上新的 state；要接著用真正被改到的那一份，否則
    // 畫面會退回送出前的樣子（#863 web-workbench-2）。
    nextState = applyContractWrite?.(path, body, result) ?? state;
    applied = true;
    if (typeof result?.appointmentId === 'string') {
      if (isOccupancyWritePath(path)) {
        applyDeleteContractWrite(nextState, path, result);
        let read;
        try {
          read = await refreshOccupancy(
            (nextPath) => request(nextPath),
            nextState
          );
        } catch {
          read = { slots: [], slotsUnread: true };
        }
        nextState = withSlots(currentState?.() ?? nextState, read);
        // 櫃台代建：本機患者 id 與伺服器不同，改用伺服器清單的 id，
        // 之後從這筆看診按「約回診」才找得到患者。讀不到就維持原狀。
        if (path === '/bookings' && body.origin === 'staff') {
          const listed = await request('/state').catch(() => undefined);
          nextState = withSlots(currentState?.() ?? nextState, read);
          const row = listed?.appointments?.find(
            (item) => item.id === result.appointmentId
          );
          const own = nextState.appointments?.find(
            (item) => item.id === result.appointmentId
          );
          if (typeof row?.patientId === 'string' && own !== undefined) {
            own.patientId = row.patientId;
            const patient = listed.patients?.find(
              (item) => item.id === row.patientId
            );
            if (
              patient !== undefined &&
              !nextState.patients?.some((item) => item.id === patient.id)
            )
              nextState.patients = [...(nextState.patients ?? []), patient];
          }
        }
      } else if (/^\/follow-ups\/[A-Za-z0-9_-]+$/.test(path)) {
        applyFollowUpContractWrite(nextState, path, body, result);
      }
    }
    return nextState;
  } finally {
    if (applied) onCommitted?.(nextState);
  }
}

// 線上寫入成功後，本機只套用能從回應推得出的欄位：備註、未帶健保卡。
export function applyEditWrite(state, path, body, result, now) {
  // 名單由 /state 帶回；指派只改這一筆，標記與「待櫃台確認」是整個人，同一位患者的預約一起改。
  if (/^\/consultants(\/|$)/.test(path)) return true;
  const mark =
    /^\/bookings\/([^/]+)\/(consultant|patient-flag|identity-review)$/.exec(
      path
    );
  if (mark !== null) {
    const row = state.appointments.find((item) => item.id === mark[1]);
    if (mark[2] === 'consultant') {
      if (row === undefined) return true;
      if (result.consultantId === null) delete row.consultant;
      else row.consultant = { consultantId: result.consultantId };
    } else if (mark[2] === 'identity-review') {
      for (const item of state.appointments)
        if (item.patientId === row?.patientId)
          delete item.identityReviewRequired;
    } else {
      for (const item of state.appointments)
        if (item.patientId === row?.patientId) {
          if (result.flagged) item.patientFlagged = true;
          else delete item.patientFlagged;
          if (result.flagged) item.patientFlagReason = body.reason;
          else delete item.patientFlagReason;
        }
    }
    return true;
  }
  const edit =
    /^\/bookings\/([^/]+)\/(notes|complete-without-card|arrival-correction|nhi-card)$/.exec(
      path
    );
  if (edit === null) return false;
  const appointment = state.appointments.find((item) => item.id === edit[1]);
  if (appointment === undefined) return true;
  if (edit[2] === 'arrival-correction') {
    appointment.status = 'confirmed';
    appointment.updatedAt = now;
    return true;
  }
  if (edit[2] === 'nhi-card') {
    if (result.nhiCardMissing) appointment.nhiCardMissing = true;
    else delete appointment.nhiCardMissing;
  } else if (edit[2] === 'notes') {
    appointment.noteTags = result.noteTags ?? body.noteTags ?? [];
    appointment.noteText = result.noteText ?? String(body.noteText ?? '');
  } else {
    appointment.status = result.status ?? 'completed';
    appointment.nhiCardMissing = true;
  }
  appointment.updatedAt = now;
  return true;
}

async function requestV1(
  fetchImpl,
  mapped,
  {
    signal,
    csrfToken,
    accessToken,
    toError,
    credentials,
    returnSession,
    returnContext: context,
    onResponse
  }
) {
  const generation = calendarPilotAuthenticationGeneration();
  const isPublic = publicBookingLocation();
  const headers = {
    Accept: 'application/json'
  };
  if (mapped.body !== undefined) headers['Content-Type'] = 'application/json';
  if (!isPublic && typeof csrfToken === 'string' && csrfToken !== '') {
    headers['X-CSRF-Token'] = csrfToken;
  }
  if (!isPublic && typeof accessToken === 'string' && accessToken !== '') {
    headers.Authorization = `Bearer ${accessToken}`;
  }
  if (typeof returnSession === 'string' && returnSession !== '') {
    headers['x-return-session'] = returnSession;
  }
  const response = await fetchImpl(mapped.url, {
    method: mapped.method,
    headers,
    credentials: isPublic ? 'omit' : (credentials ?? 'same-origin'),
    signal,
    ...(mapped.body === undefined ? {} : { body: JSON.stringify(mapped.body) })
  });
  const payload = await response.json().catch(() => undefined);
  if (!response.ok) {
    if (
      !isPublic &&
      generation === calendarPilotAuthenticationGeneration() &&
      (response.status === 401 || payload?.error?.code === 'ACCOUNT_DISABLED')
    ) {
      // 工作臺據此顯示「請重新登入」；登入頁在線上模式是隱藏的，不通知就整頁空白。
      // 要在清掉登入狀態之前通知：清除會同步把工作臺改成未登入，之後就分不出
      // 是「用到一半失效」還是「還沒登入」。
      globalThis.dispatchEvent?.(new Event('workbench:session-ended'));
      await clearCalendarPilotClientAuthState(globalThis.sessionStorage);
    }
    const error =
      payload !== null && typeof payload === 'object'
        ? payload.error
        : undefined;
    const failure = toError({
      status: response.status,
      code: typeof error?.code === 'string' ? error.code : undefined,
      correlationId:
        typeof error?.correlationId === 'string'
          ? error.correlationId
          : undefined,
      message: typeof error?.message === 'string' ? error.message : undefined,
      reason: error?.reason
    });
    if (
      response.status === 401 &&
      headers['x-return-session'] !== undefined &&
      context !== undefined &&
      sameReturnContext(context)
    ) {
      clearInternalTestReturnSession();
      failure.returnSessionExpired = true;
    }
    throw failure;
  }
  onResponse?.(response);
  return payload;
}

// Today onward and the week before are listed apart so past rows never crowd out
// upcoming ones. Past the page caps the list says so (appointmentsTruncated).
const MAX_BOOKING_PAGES = { upcoming: 5, past: 3, overdue: 2, undecided: 2 };
// 一週前沒登錄指示的看診，伺服器要往回翻很多筆才找得到；背景每兩分鐘更新一次不必每次都翻。
const UNDECIDED_KEEP_MS = 5 * 60_000;
// 不會改到那份清單的寫入：不動「完成」、醫師指示，也不動回診約了沒。沒列在這裡的一律當作會。
const LEAVES_UNDECIDED =
  /^\/v1\/(?:bookings\/[^/]+\/(?:arrive|arrival-correction|reschedule)|contacts\/.+|consultants|schedule\/publish)$/;

/** `kept` 是手上那份清單；沒有（或正在重讀）就不知道有誰，一律當作會改到。 */
function changesUndecided(url, bookingKind, kept) {
  if (url === '/v1/bookings') return bookingKind !== 'initial';
  const row = /^\/v1\/bookings\/([^/]+)\/(?:notes|consultant|nhi-card)$/.exec(
    url
  );
  if (row !== null && kept !== undefined)
    return kept.pages.appointments.some(
      (item) => item.appointmentId === row[1]
    );
  return !LEAVES_UNDECIDED.test(url);
}

async function listBookingPages(v1, range, signal) {
  const appointments = [];
  let cursor;
  for (let page = 0; page < MAX_BOOKING_PAGES[range]; page += 1) {
    let next;
    const body = await v1(
      {
        url:
          `/v1/bookings?range=${range}` +
          (cursor === undefined ? '' : `&cursor=${encodeURIComponent(cursor)}`),
        method: 'GET'
      },
      (response) => {
        const header = response?.headers?.get?.('x-next-cursor');
        if (typeof header === 'string' && header !== '') next = header;
      },
      undefined,
      signal
    );
    appointments.push(...(body?.appointments ?? []));
    if (next === undefined) return { appointments, truncated: false };
    cursor = next;
  }
  return { appointments, truncated: true };
}

async function listBookingRanges(v1) {
  const [upcoming, past] = await Promise.all(
    ['upcoming', 'past'].map((range) => listBookingPages(v1, range))
  );
  const truncatedRanges = [
    ...(upcoming.truncated ? ['upcoming'] : []),
    ...(past.truncated ? ['past'] : [])
  ];
  return {
    appointments: [...past.appointments, ...upcoming.appointments],
    truncated: truncatedRanges.length > 0,
    truncatedRanges
  };
}

/**
 * 一週前還沒處理完的（只給員工）：沒標結果的，與看完診還沒登錄醫師指示的。
 * 讀不到不能拖垮整次更新，只記下來讓畫面說（unread）；沒列完的記 more。
 */
async function withBacklog(ranges, overdue, undecided) {
  const kinds = ['overdue', 'undecided'];
  const pending = Promise.allSettled([overdue, undecided]);
  const listed = await ranges;
  const reads = await pending;
  const backlog = {};
  const seen = new Set(listed.appointments.map((item) => item.appointmentId));
  const older = [];
  for (const [index, read] of reads.entries()) {
    if (read.status === 'rejected') {
      backlog[kinds[index]] = 'unread';
      continue;
    }
    if (read.value.truncated) backlog[kinds[index]] = 'more';
    for (const item of read.value.appointments)
      if (!seen.has(item.appointmentId)) {
        seen.add(item.appointmentId);
        older.push(item);
      }
  }
  return {
    ...listed,
    appointments: [...older, ...listed.appointments],
    backlog
  };
}

// 清單只回療程 id；中文標籤由病患服務表與工作台療程表還原，不認得的顯示「其他項目」。
function listedItems(item) {
  const ids = item.serviceIds ?? (item.serviceId ? [item.serviceId] : []);
  return {
    itemIds: ids,
    itemLabel: ids
      .map(
        (id) =>
          BOOKABLE_ITEMS.find((item) => item.id === id)?.label ?? '其他項目'
      )
      .join('、')
  };
}

/**
 * Hybrid transport: booking writes/query go to fail-closed `/v1/bookings`.
 * Slot list and schedule publish join that gate. `/state` keeps local UI
 * chrome, then overlays published occupancy and server appointment rows.
 * Local appointment lists are not the source of truth in this mode.
 */
export function createInternalTestBookingTransport({
  local,
  toError,
  fetchImpl = globalThis.fetch.bind(globalThis),
  credentials,
  csrfToken,
  accessToken
} = {}) {
  if (typeof local !== 'function')
    throw new TypeError('local transport is required.');
  if (typeof toError !== 'function')
    throw new TypeError('toError mapper is required.');
  const publicBooking = publicBookingLocation();
  if (!publicBooking) clearInternalTestReturnSession();
  const resolvedCredentials =
    credentials ?? (publicBooking ? 'omit' : 'same-origin');
  const resolvedCsrf =
    csrfToken ??
    (() =>
      publicBooking
        ? undefined
        : (globalThis.sessionStorage?.getItem('calPilotCsrf') ?? undefined));
  globalThis.sessionStorage?.removeItem('internalTestIdToken');
  const resolvedAccess = accessToken ?? (() => undefined);
  // 這個分頁最後看到的已發布版本；存草稿時記成草稿的根據（draftBaseVersion）。
  let seenPublishedVersion;
  let publishing = 0;
  // 這個分頁最後存的草稿。共用的本機草稿若不是它，就是別的分頁存的（B-1）。
  let ownDraft;
  // 櫃台翻過的遠期月份（最近 3 個）：之後每次重讀都一起帶回來，月曆才不會在
  // 背景更新後少掉正在看的那個月。
  let farMonths = [];
  // 上次讀到的「一週前看完還沒處理好」，只給背景更新重用。這台送出會改到它的寫入就作廢，
  // 寫入途中送出的讀取也不收；不成功也算，可能就是別人先改過了。
  let undecidedSeen;
  let staffWrites = 0;
  // 上一次列著的：最近的一份與沒標結果的一份。沒標結果的讀不到時留著舊的，讀到了再比。
  let recentIds = [];
  let overdueIds = [];
  const readUndecided = async (startedAt) => {
    if (
      undecidedSeen !== undefined &&
      Date.now() - undecidedSeen.at < UNDECIDED_KEEP_MS
    )
      return undecidedSeen.pages;
    undecidedSeen = undefined;
    const at = Date.now();
    const writes = staffWrites;
    const pages = await withinTimeLeft(startedAt, (signal) =>
      listBookingPages(v1, 'undecided', signal)
    );
    if (writes === staffWrites) undecidedSeen = { at, pages };
    return pages;
  };
  const dropUndecided = () => {
    staffWrites += 1;
    undecidedSeen = undefined;
  };
  const listForStaff = async (read, fresh, startedAt) => {
    // 自己按「重新整理資料」：全部重讀，不用舊的。
    if (fresh?.() === true) dropUndecided();
    const readOverdue = () =>
      withinTimeLeft(startedAt, (signal) =>
        listBookingPages(read, 'overdue', signal)
      );
    const idsOf = ({ appointments }) =>
      appointments.map((item) => item.appointmentId);
    const ranges = listBookingRanges(read);
    const reused = undecidedSeen;
    let overdue = readOverdue();
    let listed = await withBacklog(ranges, overdue, readUndecided(startedAt));
    const missing = (ids) => {
      const now = new Set(idsOf(listed));
      return ids.filter((id) => !now.has(id));
    };
    const overdueRead = () => listed.backlog.overdue !== 'unread';
    // 讀的途中自己按了更新；或有一筆從清單上不見了：可能剛滿一週，或別台剛標了完成，
    // 而重用的那份還沒有它。沒標結果的這次沒讀到，少掉的那些不算。
    if (reused !== undefined && reused === undecidedSeen) {
      const pressed = fresh?.() === true;
      if (
        pressed ||
        missing([...recentIds, ...(overdueRead() ? overdueIds : [])]).length > 0
      ) {
        dropUndecided();
        if (pressed) overdue = readOverdue();
        listed = await withBacklog(ranges, overdue, readUndecided(startedAt));
      }
    }
    overdueIds = overdueRead()
      ? idsOf(await overdue)
      : [...overdueIds, ...missing(recentIds)];
    recentIds = idsOf(await ranges);
    return listed;
  };
  const readSlots = async () => {
    const read = (query) => v1({ url: `/v1/slots${query}`, method: 'GET' });
    const [near, ...far] = await Promise.all([
      read(''),
      // 遠期月份讀不到就先略過，月曆看到少了會自己再讀；不能拖垮整次更新。
      ...farMonths.map((month) => read(`?month=${month}`).catch(() => null))
    ]);
    const added = far.filter(
      (month) => month !== null && !near.months.includes(month.months[0])
    );
    return added.length === 0
      ? near
      : {
          ...near,
          slots: [near, ...added].flatMap(({ slots }) => slots),
          months: [near, ...added].flatMap(({ months }) => months)
        };
  };
  const v1 = async (
    mapped,
    onResponse,
    context = returnContext(),
    signal = undefined
  ) => {
    const isPublic = publicBookingLocation();
    const session = returnSessionForRequest(mapped, context);
    if (session !== undefined && !sameReturnContext(context))
      throw new DOMException('Booking context changed.', 'AbortError');
    return requestV1(fetchImpl, mapped, {
      signal,
      csrfToken: isPublic ? undefined : resolvedCsrf(),
      accessToken: isPublic ? undefined : resolvedAccess(),
      toError,
      credentials: isPublic ? 'omit' : resolvedCredentials,
      returnSession: session,
      returnContext: context,
      onResponse
    });
  };

  return async function internalTestBookingTransport(path, options = {}) {
    const startedAt = Date.now();
    const body = parseBody(options);
    const isPost = String(options.method ?? 'GET').toUpperCase() === 'POST';
    const isReturnLookup = isPost && path === '/patient/bookings/lookup';
    const isNewIntake =
      isPost &&
      path === '/bookings' &&
      (body.bookingKind === 'initial' || body.intake !== undefined);
    if (isReturnLookup || isNewIntake) clearInternalTestReturnSession();
    const context = returnContext();
    const lookupGeneration = context.generation;
    // 送出草稿所根據的已發布版本，而不是畫面最後看到的版本：別人已發布新版時
    // 讓伺服器擋下，不可用新版本號送出舊草稿（SF-B）。本機草稿與其他分頁共用，
    // 它的根據版本可能屬於別的分頁的草稿，所以只能把版本往舊的方向收，不可
    // 拿來放行這個分頁畫面上的草稿（B-1）。
    if (isPost && path === '/schedule/publish') {
      const meta = (await local('/state'))?.scheduleMeta;
      if (
        meta?.draftEdited === true &&
        typeof meta.draftBaseVersion === 'number'
      )
        body.expectedVersion = Math.min(
          body.expectedVersion ?? Infinity,
          meta.draftBaseVersion
        );
    }
    if (!isPost && path === '/slots') {
      if (body.month !== undefined) {
        const month = String(body.month);
        const listed = await v1({
          url: `/v1/slots?month=${encodeURIComponent(month)}`,
          method: 'GET'
        });
        const others = farMonths.filter((seen) => seen !== month);
        farMonths = [
          ...others.filter((seen) => seen !== body.keep),
          ...others.filter((seen) => seen === body.keep),
          month
        ].slice(-3);
        return overlayListedSlots({}, listed);
      }
      if (farMonths.length > 0) return readSlots();
    }
    const mapped = mapInternalTestBookingRequest(path, options.method, body);
    if (mapped === undefined) {
      if (
        String(options.method ?? 'GET').toUpperCase() === 'POST' &&
        (path === '/case-assignments' ||
          path === '/outbox/simulate' ||
          path === '/outbox/requeue')
      ) {
        throw toError({
          status: 503,
          code: 'SERVICE_UNAVAILABLE'
        });
      }
      let localOptions = options;
      if (isPost && path === '/schedule/draft') {
        // 工作臺會一併送畫面草稿所根據的版本；背景重讀可能已看到更新的版本、
        // 畫面卻因編輯中延後套用，兩者取較舊的（N-d）。
        ownDraft = body.draft ?? body;
        const baseVersion = Math.min(
          body.baseVersion ?? Infinity,
          seenPublishedVersion ?? Infinity
        );
        localOptions = {
          ...options,
          body: JSON.stringify({
            draft: ownDraft,
            ...(baseVersion === Infinity ? {} : { baseVersion })
          })
        };
      }
      const localResult = await local(path, localOptions);
      const overlay =
        (path === '/state' &&
          String(options.method ?? 'GET').toUpperCase() === 'GET') ||
        (Array.isArray(localResult?.appointments) &&
          Array.isArray(localResult?.slots));
      if (!overlay) return localResult;
      const next = overlayListedSlots(localResult, await readSlots());
      const published = await v1({
        url: '/v1/schedule',
        method: 'GET'
      });
      // 匿名可讀 slots/schedule；過期的回診 session 不應封鎖匿名預約。
      const patientRead = publicBookingLocation();
      let returnSessionExpired = false;
      let listed = { appointments: [], truncated: false };
      if (
        !patientRead ||
        (context.session !== undefined && sameReturnContext(context))
      ) {
        try {
          const read = (mapped, onResponse, _context, signal) =>
            v1(mapped, onResponse, context, signal);
          listed = await (patientRead
            ? listBookingRanges(read)
            : listForStaff(read, options.fresh, startedAt));
        } catch (error) {
          if (!patientRead || sameReturnContext(context)) throw error;
          // Only this confirmed expiry may reset the current UI, not an older
          // request that was superseded by a new lookup.
          returnSessionExpired =
            error?.returnSessionExpired === true &&
            returnContextGeneration === context.generation + 1 &&
            storedReturnSession() === undefined;
        }
        if (patientRead && !sameReturnContext(context))
          listed = { appointments: [], truncated: false };
      }
      let withSchedule =
        published === undefined
          ? next
          : overlayPublishedSchedule(next, published, publishing > 0);
      if (typeof published?.publishedVersion === 'number')
        seenPublishedVersion = published.publishedVersion;
      if (withSchedule.scheduleMeta?.draftConflict) {
        // 請求開頭的本機快照可能早於一次已完成的自己的發布（那時已改記新的根據
        // 版本）。以最新的本機草稿再判一次，仍衝突才丟棄或回 409（SF-A）。
        const latest = await local('/state');
        withSchedule = overlayPublishedSchedule(
          {
            ...next,
            scheduleDraft: latest?.scheduleDraft,
            scheduleMeta: latest?.scheduleMeta
          },
          published,
          publishing > 0
        );
      }
      if (withSchedule.scheduleMeta?.draftConflict) {
        // 舊草稿作廢、改以新版本為準；存草稿當下撞到就讓呼叫端看到衝突。
        await local('/schedule/discard', { method: 'POST' }).catch(
          () => undefined
        );
        if (isPost && path === '/schedule/draft')
          throw toError({
            status: 409,
            code: 'CONFLICT',
            message:
              '營業時間已被其他主管發布新版本，草稿已改為最新版本，請重新編輯。'
          });
      }
      // 員工清單隨預約帶回患者全名與手機（STAFF-LIST-PATIENT-DISPLAY-2026-11-23）。
      const listedPatients = new Map();
      for (const item of listed.appointments) {
        if (item.patient !== undefined && item.patientId !== undefined)
          listedPatients.set(item.patientId, {
            id: item.patientId,
            name: item.patient.name,
            phone: item.patient.phone
          });
      }
      // 諮詢師名單只給員工；讀不到就不帶，畫面改成唯讀（不猜名單）。
      const consultants = patientRead
        ? undefined
        : (
            await v1(
              { url: '/v1/consultants', method: 'GET' },
              undefined,
              context
            ).catch(() => undefined)
          )?.consultants;
      const followUps = mergeServerFollowUps(
        withSchedule.followUps,
        listed.appointments
      );
      const decided = new Set(followUps.map((entry) => entry.appointmentId));
      return applyOnlineStateLimits({
        ...withSchedule,
        followUps,
        ...(returnSessionExpired ? { returnSessionExpired: true } : {}),
        // 首頁待辦也以伺服器清單為準（本機 store 在線上模式沒有這些預約）。
        tasks: {
          ...withSchedule.tasks,
          overdueArrivals: overdueAppointments({
            appointments: listed.appointments.map((item) => ({
              id: item.appointmentId,
              startsAt: item.startsAt,
              status: item.status
            }))
          }),
          pendingFollowUps: listed.appointments
            .filter(
              (item) =>
                item.status === 'completed' && !decided.has(item.appointmentId)
            )
            .map((item) => item.appointmentId)
        },
        ...(consultants === undefined ? {} : { consultants }),
        ...(patientRead || listedPatients.size > 0
          ? { patients: [...listedPatients.values()] }
          : {}),
        ...(listed.truncated
          ? {
              appointmentsTruncated: true,
              appointmentsTruncatedRanges: listed.truncatedRanges
            }
          : {}),
        ...(listed.backlog === undefined
          ? {}
          : { appointmentsBacklog: listed.backlog }),
        appointments: listed.appointments.map((item) => ({
          id: item.appointmentId,
          slotId: item.slotId ?? item.appointmentId,
          startsAt: item.startsAt,
          ...listedItems(item),
          patientId: item.patientId,
          bookingKind: item.bookingKind,
          status: item.status,
          intakeNationality: item.intakeNationality,
          ...(item.identityReviewRequired === true
            ? { identityReviewRequired: true }
            : {}),
          // 患者在預約表單自填的備註（BOOKING-NOTE-STORAGE-2026-09-29）：
          // 伺服器只在櫃台清單回傳；這裡不帶，工作臺就永遠看不到它。
          ...(typeof item.patientNote === 'string' && item.patientNote !== ''
            ? { patientNote: item.patientNote }
            : {}),
          // 櫃台營運備註（STAFF-NOTE-2026-11-28）：同樣只在櫃台清單回傳。
          ...(Array.isArray(item.noteTags) ? { noteTags: item.noteTags } : {}),
          ...(item.nhiCardMissing === true ? { nhiCardMissing: true } : {}),
          // 只在櫃台清單；病人端清單不會帶，這裡也不收。
          ...(item.bookedOnline === true ? { bookedOnline: true } : {}),
          ...(!patientRead && item.consultant !== undefined
            ? { consultant: item.consultant }
            : {}),
          ...(!patientRead && item.patientFlagged === true
            ? { patientFlagged: true }
            : {}),
          ...(!patientRead && typeof item.patientFlagReason === 'string'
            ? { patientFlagReason: item.patientFlagReason }
            : {}),
          ...(typeof item.patientCancelledAt === 'string' &&
          item.patientCancelledAt !== ''
            ? { patientCancelledAt: item.patientCancelledAt }
            : {}),
          ...(!patientRead && typeof item.patientRescheduledAt === 'string'
            ? { patientRescheduledAt: item.patientRescheduledAt }
            : {}),
          ...(typeof item.noteText === 'string'
            ? { noteText: item.noteText }
            : {})
        }))
      });
    }
    const session = returnSessionForRequest(mapped, context);
    const held = stickyKey(mapped, session);
    if (outlivesReload(mapped, session)) await keepAcrossReload(mapped, held);
    let payload;
    const isPublish = path === '/schedule/publish';
    if (isPublish) publishing += 1;
    const dropIfChanged = () => {
      if (
        isPost &&
        changesUndecided(mapped.url, body.bookingKind, undecidedSeen)
      )
        dropUndecided();
    };
    dropIfChanged();
    try {
      payload = await requestV1(fetchImpl, mapped, {
        signal: options.signal,
        csrfToken: resolvedCsrf(),
        accessToken: resolvedAccess(),
        toError,
        credentials: resolvedCredentials,
        returnSession: session,
        returnContext: context
      });
      releaseStickyKey(held);
      if (
        mapped.method === 'GET' &&
        session !== undefined &&
        !sameReturnContext(context)
      )
        throw new DOMException('Booking context changed.', 'AbortError');
    } catch (error) {
      // 逾時、斷線、5xx、429 結果不明，保留 key；其餘 4xx 是明確答覆，換新 key。
      if (error?.retryable === false) {
        releaseStickyKey(held);
        // 重新整理前那一次也跟著有結果了，畫面不必再說「還不確定」。
        if (held?.settles) error.settlesEarlier = true;
      }
      if (isPublish) publishing -= 1;
      throw error;
    } finally {
      dropIfChanged();
    }
    if (isPublish && payload === undefined) publishing -= 1;
    if (isReturnLookup) {
      if (
        lookupGeneration !== returnContextGeneration ||
        !publicBookingLocation()
      ) {
        throw new DOMException('Booking context changed.', 'AbortError');
      }
      rememberReturnSession(payload?.sessionId);
    }
    // 櫃台建立時填的備註：預約建好後補存。補存失敗不回報整筆失敗（預約已存在，
    // 重送只會重複建立），改記下失敗，讓畫面提示櫃台到卡片上補備註。
    const noteTags = [...new Set(body.noteTags ?? [])];
    const noteText = String(body.noteText ?? '').trim();
    if (
      isPost &&
      path === '/bookings' &&
      typeof payload?.appointmentId === 'string' &&
      (noteTags.length > 0 || noteText !== '')
    ) {
      await withinTimeLeft(startedAt, (signal) =>
        v1(
          {
            url: `/v1/bookings/${payload.appointmentId}/notes`,
            method: 'POST',
            body: {
              idempotencyKey: idempotencyKey(),
              noteTags,
              noteText,
              // 剛建好的預約還沒有備註；別人搶先寫了就不蓋掉，照下面提示去補。
              seenNotes: { noteTags: [], noteText: '' }
            }
          },
          undefined,
          undefined,
          signal
        )
      ).catch(() => {
        noteSaveFailed = true;
      });
    }
    if (path === '/schedule/publish' && payload !== undefined) {
      // 已發布：清掉本機草稿的「編輯過」旗標，之後的 /state 才會以伺服器版本為
      // 草稿，晶片也回到「一致」（web-workbench-3-2）。清不掉只是晶片多亮一次。
      // 只有本機草稿仍是剛發布的那份才清掉；這個分頁在發布途中又存的草稿
      // （SF-1）要保留，並改記成以這次發布的版本為根據。別的分頁存的草稿維持
      // 原本的根據版本，讓那個分頁看到衝突（B-1）。
      seenPublishedVersion = payload.publishedVersion;
      try {
        const current = await local('/state');
        if (schedulesEqual(current?.scheduleDraft, body.schedule))
          await local('/schedule/discard', { method: 'POST' });
        else if (
          current?.scheduleMeta?.draftEdited === true &&
          schedulesEqual(current.scheduleDraft, ownDraft)
        )
          await local('/schedule/draft', {
            method: 'POST',
            body: JSON.stringify({
              draft: current.scheduleDraft,
              baseVersion: payload.publishedVersion
            })
          });
      } catch {
        // 本機草稿清不掉不影響已完成的發布。
      } finally {
        publishing -= 1;
      }
      try {
        payload.slots = (await withinTimeLeft(startedAt, readSlots)).slots;
      } catch {
        payload.slots = [];
        return payload;
      }
    }
    return payload;
  };
}
