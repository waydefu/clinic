// 把伺服器清單（時段、營業時間、回診決定、預約列）變成畫面資料。

import { BOOKABLE_ITEMS } from './constants.js';
import { taipeiDate, taipeiMinutes } from './taipei-time.js';
import { schedulesEqual, validateSchedule } from './schedule-engine.js';

export function overlayListedSlots(state, listed) {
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

// 只把剛讀到的時段（和跟著它的兩個記號）併進目前的資料。
export function withSlots(current, { slots, slotsUnread, slotMonths }) {
  const next = { ...current, slots };
  if (slotMonths !== undefined) next.slotMonths = slotMonths;
  if (slotsUnread === true) next.slotsUnread = true;
  else delete next.slotsUnread;
  return next;
}

export function overlayPublishedSchedule(state, published, ownPublishPending) {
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

// 清單只回療程 id；中文標籤由病患服務表與工作台療程表還原，不認得的顯示「其他項目」。
export function listedItems(item) {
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

export function listedAppointment(item, { patientRead }) {
  return {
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
    ...(typeof item.noteText === 'string' ? { noteText: item.noteText } : {})
  };
}
