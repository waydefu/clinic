import { datedLabel, needsInstruction } from './admin-view.js';
import { OVERDUE_MINUTES } from './case-management.js';
import { BOOKABLE_ITEMS } from './constants.js';
import { followUpDueTimes } from './schedule-engine.js';
import { taipeiDate, taipeiMinutes } from './taipei-time.js';

// 回診頁「要聯絡的客人」與回診件數的純函式：沒有 DOM，單元測試直接驗。
// 規則見登記簿 CONTACT-TASKS-2026-12-17；列的形狀見 packages/contracts/src/contacts.ts。

export const OUTCOME_LABELS = Object.freeze({
  reached: '聯絡到了',
  no_answer: '沒接',
  call_later: '之後再打',
  do_not_contact: '不要再聯絡'
});

/**
 * 撥號連結。外國電話填了國碼卻沒打「+」時補上，手機才會照國際電話撥；0 開頭的是
 * 台灣的號碼，太短的看不出有沒有國碼，都照原樣。畫面上的號碼不改。
 */
export function telHref(phone) {
  const dial = String(phone).replace(/[^\d+]/g, '');
  return `tel:${/^[1-9]\d{9,}$/.test(dial) ? '+' : ''}${dial}`;
}

const parts = (date) => date.split('-').map(Number);

/** 台北日期 YYYY-MM-DD → 「12月18日（五）」；不是今年的寫出年份。 */
export const dayText = (date) => datedLabel(`${date}T12:00:00+08:00`);

/** UTC 時刻 → 「12月18日（五）14:00」。 */
export function whenText(iso) {
  const minutes = taipeiMinutes(iso);
  const clock = `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
  return `${dayText(taipeiDate(iso))}${clock}`;
}

/** 療程 id → 中文名稱；查不到的不寫（絕不顯示代碼）。 */
export const itemNames = (ids = []) =>
  ids
    .map((id) => BOOKABLE_ITEMS.find((item) => item.id === id)?.label)
    .filter(Boolean)
    .join('、');

/**
 * 「過了時間」的列裡，哪些和今天頁一樣叫「未到」。伺服器從預約開始就列進來，也列到了卻沒按
 * 完成的（isOverdueAppointment）；那兩種寫「過了時間還沒處理」。
 */
export const isNotHere = (row, now = Date.now()) =>
  row.reason === 'overdue' &&
  row.status !== 'arrived' &&
  Date.parse(row.startsAt) < now - OVERDUE_MINUTES * 60_000;

/**
 * 為什麼要聯絡：分段資料，`strong` 的段落（日期時間）由畫面加粗。
 * 舊時間與新時間都寫明；沒有療程名稱的就不寫。
 */
export function contactReasonParts(row, now) {
  const day = (text) => ({ text, strong: true });
  const items = itemNames(row.serviceIds);
  const tail = (lead) => (items === '' ? [] : [{ text: `${lead}${items}` }]);
  switch (row.reason) {
    case 'rescheduled':
      return row.previousStartsAt === undefined
        ? [{ text: '診所改期：改到 ' }, day(whenText(row.startsAt))]
        : [
            { text: '診所改期：' },
            day(whenText(row.previousStartsAt)),
            { text: ' 改到 ' },
            day(whenText(row.startsAt))
          ];
    case 'cancelled':
      return [
        { text: '診所取消：' },
        day(whenText(row.previousStartsAt ?? row.startsAt))
      ];
    case 'follow_up_unbooked':
      return row.dueAt === undefined
        ? [{ text: '需要回診，還沒約' }, ...tail('：')]
        : [
            { text: '需要回診，還沒約：醫師希望 ' },
            day(dayText(taipeiDate(row.dueAt))),
            ...tail('，')
          ];
    default: {
      const why = isNotHere(row, now) ? '未到' : '過了時間還沒處理';
      return row.startsAt === undefined
        ? [{ text: why }, ...tail('：')]
        : [{ text: `${why}：` }, day(whenText(row.startsAt)), ...tail('，')];
    }
  }
}

/** 同一句的純文字（給測試與朗讀）。 */
export const contactReason = (row, now) =>
  contactReasonParts(row, now)
    .map((part) => part.text)
    .join('');

/** 上次結果；還沒打過就明說。 */
export function lastResultText(row) {
  if (row.lastOutcome === undefined) return '還沒打過';
  const day =
    row.lastOutcomeAt === undefined ? '' : taipeiDate(row.lastOutcomeAt);
  const [, month, date] = day === '' ? [] : parts(day);
  return `${OUTCOME_LABELS[row.lastOutcome]}${day === '' ? '' : `（${month}月${date}日）`}`;
}

/** 到了「下次哪天打」（含今天）。 */
export const isCallToday = (row, today) =>
  row.nextCallOn !== undefined && row.nextCallOn <= today;

/**
 * 伺服器已把等最久的排在前面。這裡只做兩件事：到了下次日期的移到最前面（其餘次序不動），
 * 還沒到日期的分到「之後再打」。
 */
export function splitContacts(rows, today) {
  const later = rows.filter(
    (row) => row.nextCallOn !== undefined && row.nextCallOn > today
  );
  const now = rows.filter((row) => !later.includes(row));
  return {
    now: [
      ...now.filter((row) => isCallToday(row, today)),
      ...now.filter((row) => !isCallToday(row, today))
    ],
    later
  };
}

/**
 * 要打電話的件數：「要聯絡的客人」現在列出來的每一位。延後的等日期到，過了時間的在今天頁
 * 處理，都不算。
 */
export const callCount = (rows, today) =>
  rows.filter(
    (row) =>
      row.reason !== 'overdue' &&
      !(row.nextCallOn !== undefined && row.nextCallOn > today)
  ).length;

/** 回診頁兩份清單：還沒登錄醫師指示的看診（等最久的在最前）、醫師要他回診還沒約的看診。 */
export function followUpQueues(state) {
  const unregistered = [];
  const unbooked = [];
  for (const appointment of state.appointments) {
    if (appointment.status !== 'completed') continue;
    const decision = state.followUps.find(
      (entry) => entry.appointmentId === appointment.id
    );
    if (needsInstruction(appointment, decision)) unregistered.push(appointment);
    else if (
      decision.status === 'required' &&
      decision.scheduledAppointmentId === undefined &&
      (!state.online || decision.current === true)
    )
      unbooked.push({ appointment, decision });
  }
  unregistered.sort(
    (left, right) => Date.parse(left.startsAt) - Date.parse(right.startsAt)
  );
  return { unregistered, unbooked };
}

/**
 * 回診頁各區的件數。同一位客人又在「要聯絡的客人」（含之後再打）、又在「還沒約」時只算
 * 前者，加起來才等於畫面上看得到的件數。離線或沒有那份清單（rows 為 undefined）時，
 * calls 是 undefined。
 * alsoListed：需要回診還沒約、列在打電話名單裡的人數（不管「還沒約」有沒有列到他）。
 */
export function followUpCounts(state, rows, today) {
  const { unregistered, unbooked } = followUpQueues(state);
  const listed = new Set(
    (rows ?? [])
      .filter((row) => row.target.kind === 'follow_up')
      .map((row) => row.target.id)
  );
  const rest = unbooked.filter(
    ({ appointment }) => !listed.has(appointment.patientId)
  ).length;
  const calls = rows === undefined ? undefined : callCount(rows, today);
  return {
    calls,
    unregistered: unregistered.length,
    unbooked: rest,
    alsoListed: listed.size,
    total: (calls ?? 0) + unregistered.length + rest
  };
}

/** 側欄「回診」的件數，和回診頁寫的同一個數字。 */
export const followUpBadge = (state, rows, today) =>
  followUpCounts(state, rows, today).total;

/** 之後最早要打的那一天；沒有就是 undefined。 */
export const nextCallDay = (rows, today) =>
  splitContacts(rows, today)
    .later.map((row) => row.nextCallOn)
    .sort()[0];

/** 約回診時記下的告知方式，同一位客人下次帶入（伺服器的回應不帶這個欄位）。 */
export const noticeMemory = new Map();

// 「大概多久以後」的天數；custom 是自己選日期，空白是不填。
export const WAIT_CHOICES = Object.freeze([
  ['', '不填'],
  ['7', '一週'],
  ['14', '兩週'],
  ['30', '一個月'],
  ['90', '三個月'],
  ['180', '半年'],
  ['custom', '自己選日期']
]);

const addDays = (date, days) => {
  const next = new Date(`${date}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + days);
  return next.toISOString().slice(0, 10);
};

/**
 * 回診目標：伺服器只收「有門診的那一天＋那天可掛的回診時間」，沒有「大概」這種值。
 * 所以大概多久以後換成那之後第一個有門診的日子；時間取當天第一格，畫面只顯示日期。
 * 不填就不送日期（P07）。回傳 {} 表示不帶目標，{ error } 是要請櫃台改的原因。
 */
export function followUpTarget({ schedule, wait, customDate, today }) {
  if (wait === '' || wait === undefined) return {};
  const open = (date) => followUpDueTimes(schedule, date)[0];
  if (wait === 'custom') {
    if (!customDate) return { error: '請選一個日期。' };
    if (customDate < today) return { error: '請選今天以後的日期。' };
    return open(customDate) === undefined
      ? { error: '那天沒有門診，請改選別天。' }
      : { dueDate: customDate, dueTime: open(customDate) };
  }
  for (let step = 0; step < 14; step += 1) {
    const dueDate = addDays(today, Number(wait) + step);
    if (open(dueDate) !== undefined) return { dueDate, dueTime: open(dueDate) };
  }
  return { error: '那段時間沒有門診，請改選日期。' };
}
