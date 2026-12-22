import { SCHEDULE_CLOSURE_REASON_BY_LABEL } from '../vendor/domain/schedule.js';
import { WEEKDAY_LABELS } from './constants.js';

/** 不開放的原因代碼 → 中文；只有員工看得到（SCHEDULE-CLOSURE-2026-12-17）。 */
export const CLOSURE_REASON_LABELS = Object.fromEntries(
  Object.entries(SCHEDULE_CLOSURE_REASON_BY_LABEL).map(([label, code]) => [
    code,
    label
  ])
);

// 營業時間頁的「改了什麼」：拿草稿和已發布版比，列出新增與拿掉的項目。
// 每一項是一句白話，同一句在兩邊都有就不算改動。

/** 「12月31日（四）」；日期一律這樣寫。 */
export function chineseDate(date) {
  const [, month, day] = date.split('-').map(Number);
  const weekday = WEEKDAY_LABELS[new Date(`${date}T00:00:00Z`).getUTCDay()];
  return `${month}月${day}日（${weekday.slice(1)}）`;
}

const span = (item) => `${item.startLocalTime}–${item.endLocalTime}`;

/** 某一天的特別安排：「休診」或「加開 10:00–12:00」。 */
export const exceptionText = (entry) =>
  entry.kind === 'closed'
    ? '休診'
    : `加開 ${entry.intervals.map(span).join('、')}`;

function lines(schedule) {
  const out = [];
  for (const entry of schedule?.weeklyAvailability ?? [])
    for (const item of entry.intervals)
      out.push(`${WEEKDAY_LABELS[entry.weekday]} ${span(item)}`);
  for (const entry of schedule?.dateExceptions ?? [])
    if (entry.kind === 'closed') out.push(`${chineseDate(entry.date)} 休診`);
    else
      for (const item of entry.intervals)
        out.push(`${chineseDate(entry.date)} 加開 ${span(item)}`);
  for (const entry of schedule?.closures ?? [])
    out.push(
      `${chineseDate(entry.date)} ${span(entry)} 不開放（${CLOSURE_REASON_LABELS[entry.reason] ?? '其他'}）`
    );
  const blocked = schedule?.blockedTimes ?? {};
  for (const [key, label] of [
    ['initial', '初診'],
    ['follow_up', '回診']
  ])
    for (const time of blocked[key] ?? []) out.push(`${label} ${time} 不開放`);
  return out;
}

/** @returns {{ added: string[]; removed: string[] }} */
export function scheduleDraftDiff(published, draft) {
  const before = new Set(lines(published));
  const after = new Set(lines(draft));
  return {
    added: [...after].filter((line) => !before.has(line)),
    removed: [...before].filter((line) => !after.has(line))
  };
}
