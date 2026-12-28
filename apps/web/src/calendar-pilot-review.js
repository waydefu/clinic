// 日曆審核頁的時間寫法、兩邊逐欄比對、同步指標與時段分組（CAL-UI-2）。
// DOM 只用 createElement／textContent：HTML 字串只允許在受審的進入點。

import { calendarBlockTakesSlot } from '../public/vendor/domain/calendar-slot-occupancy.js';
import {
  SLOT_DURATION_MINUTES,
  SLOT_MINUTE_MARKS,
  TAIPEI_TIME_ZONE
} from '../public/vendor/domain/schedule.js';

const SLOT_MS = SLOT_DURATION_MINUTES * 60_000;

const DAY_FORMAT = new Intl.DateTimeFormat('zh-TW', {
  timeZone: TAIPEI_TIME_ZONE,
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  weekday: 'narrow'
});
// h23 而不是 hour12: false：後者在部分引擎把午夜寫成 24:00。
const CLOCK_FORMAT = new Intl.DateTimeFormat('zh-TW', {
  timeZone: TAIPEI_TIME_ZONE,
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23'
});

function parts(format, iso) {
  return Object.fromEntries(
    format.formatToParts(new Date(iso)).map((part) => [part.type, part.value])
  );
}

/** 台北日期：key 比較是否同一天，label 是畫面寫法「12月9日（三）」。 */
export function taipeiDay(iso) {
  const p = parts(DAY_FORMAT, iso);
  return {
    key: `${p.year}-${p.month}-${p.day}`,
    month: p.month,
    label: `${p.month}月${p.day}日（${p.weekday}）`
  };
}

export function taipeiClock(iso) {
  const p = parts(CLOCK_FORMAT, iso);
  return `${p.hour}:${p.minute}`;
}

/** 整頁唯一的日期時間寫法：「12月9日（三）10:00」；拆成日期與時間兩段。 */
export function timeParts(iso) {
  return [taipeiDay(iso).label, taipeiClock(iso)];
}

export function displayTime(iso) {
  return timeParts(iso).join('');
}

/** 預約一律 30 分鐘，只寫開始；忙碌或長度不同時才寫到幾點結束。 */
export const isOneSlot = (item) =>
  !item?.startsAt ||
  Date.parse(item.endsAt) - Date.parse(item.startsAt) === SLOT_MS;

/**
 * 時間範圍拆成不可斷開的片段，片段之間才可換行。同一天不重複日期：
 * 「12月9日（三）」「10:00–10:30」；跨日各帶自己的日期。
 */
export function rangeParts(startsAt, endsAt) {
  const start = taipeiDay(startsAt);
  const end = taipeiDay(endsAt);
  if (start.key === end.key)
    return [start.label, `${taipeiClock(startsAt)}–${taipeiClock(endsAt)}`];
  return [
    start.label,
    `${taipeiClock(startsAt)}–`,
    end.label,
    taipeiClock(endsAt)
  ];
}

/** 從 startsAt 開始、一個預約長的範圍（採用後診所與 Google 都是這樣）。 */
export const slotParts = (startsAt) =>
  rangeParts(startsAt, Date.parse(startsAt) + SLOT_MS);

/** 台北那一天的 00:00。日期沒有時區，先帶上台北的時差，才不會差一天。 */
const dayStart = (date) => `${date}T00:00:00+08:00`;

/** 事件從哪一刻開始；整天的沒有幾點，用第一天的 00:00。排順序和開日曆那一天用。 */
export const eventStart = ({ startsAt, allDay }) =>
  startsAt || (allDay && dayStart(allDay.startDate));

/**
 * 整天的事件：「12月27日（日）」「整天」，跨多天寫第一天與最後一天。Google 的結束日
 * 不含當天，前一天才是最後一天。
 */
export function allDayParts({ startDate, endDate }) {
  const first = taipeiDay(dayStart(startDate)).label;
  if (endDate === undefined) return [first, '整天'];
  const last = taipeiDay(Date.parse(dayStart(endDate)) - 1).label;
  return [`${first}–${last}`, '整天'];
}

export const CLINIC_SOURCE = '診所';
export const GOOGLE_SOURCE = 'Google 日曆';
export const NO_CLINIC = '診所沒有這筆';
const TIME_FIELD = '時間';

/** 一邊的日期與時間：有幾點的寫幾點，整天的寫日期；讀不到就是 null。 */
export function timed(item, startOnly) {
  if (!item?.startsAt || !item?.endsAt)
    return item?.allDay ? allDayParts(item.allDay) : null;
  return startOnly
    ? timeParts(item.startsAt)
    : rangeParts(item.startsAt, item.endsAt);
}

/**
 * 逐欄比對：每列一個欄位，診所與 Google 的值各標來源；兩邊相同時只列一次。
 * 時間一定列出；內容（標題）只在兩邊不同時列出，相同時卡片標題已經寫了。
 * 值是時間片段陣列，或一般文字（一般文字可以照常換行）。
 */
export function compareRows(candidate) {
  const startOnly =
    !isBusy(candidate) && isOneSlot(candidate.before) && isOneSlot(candidate);
  const clinic =
    timed(candidate.before, startOnly) ??
    (lacksClinicTime(candidate) ? '現在讀不到時間' : NO_CLINIC);
  const google =
    timed(candidate, startOnly) ??
    (candidate.kind === 'cancel_appointment' ||
    candidate.kind === 'release_block' ||
    isGone(candidate)
      ? '已刪除'
      : '讀不到時間');
  /** @type {{ field: string, clinic: string | string[], google: string | string[], source?: string, same: boolean }[]} */
  const rows = [
    {
      field: TIME_FIELD,
      clinic,
      google,
      // 事件已經刪掉了：寫的是它原本的時間。
      source:
        neverClosed(candidate) && candidate.startsAt
          ? `${GOOGLE_SOURCE}原本`
          : undefined,
      same:
        // 比時間本身，不比畫面字串：字串沒有年份，跨年同月日會被當成相同。
        Array.isArray(clinic) && Array.isArray(google)
          ? ['startsAt', 'endsAt'].every(
              (edge) =>
                Date.parse(candidate.before[edge]) ===
                Date.parse(candidate[edge])
            )
          : clinic === google
    }
  ];
  if (
    candidate.before &&
    candidate.before.displayLabel !== candidate.displayLabel
  )
    rows.push({
      field: '內容',
      clinic: readableLabel(candidate.before.displayLabel),
      google: readableLabel(candidate.displayLabel),
      same: false
    });
  return rows;
}

/**
 * 卡片標題與確認文字裡的「哪一筆」。連到診所預約時寫患者姓名；沒有姓名時，
 * 通用的「診所預約」改寫「這筆預約」，不會出現「「診所預約」的預約」。
 * 測試日曆自己的標題照原樣，只把開頭的代碼換掉（「測試患者 17 初診 止鼾」）。
 */
export function candidateSubject({
  appointmentPatientName: name,
  displayLabel: label
}) {
  // 伺服器不留標題的事件（可能有個資）只有代稱，不當成名字寫出來。
  const generic =
    label === '診所預約'
      ? '這筆預約'
      : /^(格式需修正|未對應事件)$/.test(label) && '這個事件';
  if (!name && generic) return { who: generic, booking: generic };
  const who = `「${name || readableLabel(label)}」`;
  return { who, booking: `${who}的預約` };
}

/** 測試患者代碼「A01」不給員工看，寫成「測試患者 1」；送出的值仍是代碼。 */
export function patientLabel(patientCode) {
  const number = Number(String(patientCode).replace(/\D/g, ''));
  return Number.isInteger(number) && number > 0
    ? `測試患者 ${number}`
    : '測試患者';
}

/**
 * 標題開頭的測試患者代碼（「A17，初診，止鼾」）換成「測試患者 17，初診，止鼾」。
 * 只改顯示；存的資料與送出的值不變。
 */
export function readableLabel(label) {
  return String(label).replace(/^A(?:0[1-9]|[12]\d|30)(?=，| |$)/, (code) =>
    patientLabel(code)
  );
}

export function candidateCategory(candidate) {
  if (candidate.kind === 'unmatched' || candidate.status === 'unmatched')
    return 'unmatched';
  if (candidate.kind === 'invalid_format') return 'invalid';
  if (candidate.kind === 'conflict' || candidate.status === 'conflict')
    return 'conflict';
  if (candidate.kind.includes('appointment')) return 'appointment';
  return 'busy';
}

export function candidateGroup(candidate) {
  // 標題讀得出是誰：和標題一樣算「預約」，不算「要看一下」。
  if (candidate.titlePrefill !== undefined) return 'appointment';
  const category = candidateCategory(candidate);
  // 兩邊都改過、被刪除的預約也是預約（UI-RESCORE-FIXES-2026-12-25）。
  if (category === 'conflict')
    return isBusy(candidate) ? 'busy' : 'appointment';
  return category === 'appointment' || category === 'busy' ? category : 'look';
}

/**
 * 伺服器的候選換成畫面要說的樣子（送出的編號與版本不變）。
 * - 還沒採用過的忙碌事件在 Google 上又改了一次，伺服器記成 update_block，before 是
 *   上一次的 Google 時間。診所從來沒有這一段，所以照新的忙碌時段說。
 *   還沒採用就在 Google 上刪掉的（neverClosed）也一樣，診所那一欄不寫時間；
 *   刪掉的事件常常不帶時間，寫的是 before 那個它原本的時間。
 * - 清單沒帶診所的時間：用單筆預約讀到的補上；已取消、爽約的不補，那不是現在的時間。
 * - visit：診所這筆已到診或看完，時間不能再改（伺服器一定拒絕採用）。
 * - 診所自己的預約、紀錄讀不到（isUnreadBooking）：標題讀出來的人與建議的客人都不用，
 *   照那個新增會多一筆，伺服器也不收。
 */
export function shownCandidate(candidate, booking) {
  if (isUnreadBooking(candidate))
    return {
      ...candidate,
      titlePrefill: undefined,
      suggestedPatientId: undefined,
      suggestedPatientName: undefined
    };
  if (candidate.kind === 'update_block' && !candidate.appointmentId)
    return { ...candidate, kind: 'create_block', before: null };
  if (neverClosed(candidate))
    return {
      ...candidate,
      ...candidate.before,
      kind: candidate.kind,
      before: null
    };
  if (
    lacksClinicTime(candidate) &&
    booking?.startsAt &&
    !/cancelled|no_show/.test(booking.status)
  )
    candidate = {
      ...candidate,
      before: { ...booking, displayLabel: candidate.displayLabel }
    };
  return VISIT_WORDS[booking?.status] && isPendingMove(candidate)
    ? { ...candidate, visit: booking.status }
    : candidate;
}
/** 對不到客人，卻連著診所的一筆預約：那筆是診所自己的，只是現在讀不到。 */
export const isUnreadBooking = (candidate) =>
  candidate.kind === 'unmatched' && typeof candidate.appointmentId === 'string';
/** 員工在 Google 日曆手打的事件，診所還沒有：可以直接新增成預約。 */
export const isHandmade = (candidate) =>
  candidate.kind === 'unmatched' &&
  candidate.status === 'unmatched' &&
  candidate.suggestedPatientId === undefined &&
  !isUnreadBooking(candidate) &&
  !isGone(candidate);
/** Google 上的忙碌還沒加進診所就刪掉了：客人一直約得到那段時間。 */
export const neverClosed = (candidate) =>
  candidate.kind === 'release_block' && !candidate.appointmentId;
const VISIT_WORDS = { arrived: '到診', completed: '看完' };

const isPendingMove = (candidate) =>
  candidate.kind === 'update_appointment' && candidate.status === 'pending';

/**
 * 依預約日期由近到遠排（兩邊不同時看較早的那一個）；整天的排在那一天有時間的前面，
 * 跨多天看第一天。讀不到日期的留在最後，照原本的先後。只影響畫面：清單由伺服器一次
 * 給完，沒有分頁。
 */
export const byDate = (candidates) => {
  const day = (candidate) =>
    Math.min(
      ...[candidate.before?.startsAt, eventStart(candidate)].map(
        (at) => Date.parse(at) || Infinity
      )
    );
  return candidates.sort((a, b) => day(a) - day(b) || 0);
};

/** 連到診所預約的變更，診所一定有這筆；沒有時間是讀不到，不能說「沒有」。 */
export const lacksClinicTime = (candidate) =>
  !candidate.before &&
  (typeof candidate.appointmentId === 'string' ||
    candidate.kind === 'update_appointment' ||
    candidate.kind === 'cancel_appointment');

/** Google 上被改成整天或讀不到幾點：伺服器沒有時間可以照著改，一定拒絕採用。 */
export const lacksGoogleTime = (candidate) =>
  !isBusy(candidate) && !Date.parse(candidate.startsAt);

/** 要不要另外讀診所這一筆：清單沒帶時間的，或可能已到診的（看診時間已到或快到）。 */
export const needsBooking = (candidate, now = Date.now()) =>
  candidate.displayLabel === '診所預約' &&
  Boolean(candidate.appointmentId) &&
  (lacksClinicTime(candidate) ||
    (isPendingMove(candidate) &&
      Date.parse(candidate.before.startsAt) < now + 86_400_000));

/** Google 日曆上的那一天；讀不到是哪一天的只打開日曆。 */
export const googleDayUrl = (iso) =>
  `https://calendar.google.com/calendar/r${iso ? `/day/${taipeiDay(iso).key.replaceAll('-', '/')}` : ''}`;

/** 對不到客人、Google 上又已經刪掉的事件：伺服器只留這個標題。 */
export const isGone = (candidate) =>
  candidate.displayLabel === 'Google 上已刪除的事件';

function isBusy(candidate) {
  return (
    candidate.kind.includes('block') ||
    String(candidate.displayLabel).startsWith('忙碌')
  );
}

/** 一句話標題：[前（{}＝誰）, 重點, 刪除？]。 */
const HEADLINES = {
  unread: ['診所自己的一筆預約', '現在讀不到'],
  unmatched: ['這個事件', '找不到是哪位客人'],
  invalid: ['這個事件', '要看一下'],
  conflict: ['{}的時間', '兩邊都改過'],
  update_appointment: ['{}的時間', '被改了'],
  update_block: ['{}的時間', '被改了'],
  cancel_appointment: ['{}的預約在 Google 日曆', '被刪除了', true],
  release_block: ['忙碌時段', '被刪了', true],
  create_appointment: ['日曆上多了', '一筆預約'],
  create_block: ['日曆上多了', '忙碌時段'],
  gone: ['日曆上有一筆', '被刪掉了', true]
};

function headlineKey(candidate) {
  if (isUnreadBooking(candidate)) return 'unread';
  // 標題讀得出是誰，或找到可能的客人：就是日曆上多了一筆預約，不說找不到客人。
  if (candidate.titlePrefill || candidate.suggestedPatientId)
    return 'create_appointment';
  if (isGone(candidate)) return 'gone';
  const category = candidateCategory(candidate);
  // 被刪掉的預約不管診所有沒有改過，都說被刪了，不說「兩邊都改過」。
  return candidate.kind !== 'cancel_appointment' && HEADLINES[category]
    ? category
    : candidate.kind;
}

export function candidateHeadline(candidate, block) {
  // 不能直接新增、標題也讀不出是誰：標題就寫為什麼，不說「找不到客人」又在下面講別的。
  if (block !== undefined && candidate.titlePrefill === undefined)
    return {
      before: '',
      mark: block.reason.replace(/。$/, ''),
      deleted: false
    };
  const [before, mark, deleted = false] = HEADLINES[headlineKey(candidate)] ?? [
    '日曆上有一筆',
    '變更要確認'
  ];
  const who =
    candidate.appointmentPatientName ||
    (isBusy(candidate) ? '忙碌時段' : candidateSubject(candidate).who);
  return {
    before: before.replace('{}', () => who).replace('預約的預約', '預約'),
    mark,
    deleted
  };
}

/** 跨好幾天的忙碌（例如休假三天）。結束在半夜 00:00 的，那一天不算。 */
function isManyDays(item) {
  const start = item && eventStart(item);
  const end =
    item?.endsAt || (item?.allDay?.endDate && dayStart(item.allDay.endDate));
  return (
    Boolean(start && end) &&
    taipeiDay(start).key !== taipeiDay(Date.parse(end) - 1).key
  );
}

/** 忙碌的卡片按下去，客人約得到的時間會怎麼變。 */
function busyEffect(candidate) {
  const many = isManyDays(candidate) || isManyDays(candidate.before);
  return {
    create_block: `新增後，客人約不到這${many ? '幾' : '一'}天的這段時間`,
    update_block: many
      ? '採用後，客人約不到的時間只改這幾天；每週重複的話，其他週各有一張卡片'
      : '採用後，客人約不到的時間只改這一天；每週重複的話，其他天各有一張卡片',
    release_block: '解除後，客人約得到這段時間'
  }[candidate.kind];
}

const KIND_WORDS = { initial: '初診', follow_up: '回診' };

const VALIDATION_LABELS = {
  title_missing: '這一格沒有寫標題',
  title_format_invalid: '系統看不懂這個標題',
  patient_code_unknown: '標題上的客人代碼找不到',
  time_missing: '沒有開始或結束時間',
  time_invalid: '開始或結束時間不對',
  appointment_all_day: '預約不能設成整天',
  appointment_duration_invalid: '預約要剛好 30 分鐘',
  appointment_off_grid: '時間沒有對到時段',
  appointment_outside_hours: '那個時間沒有開放預約',
  busy_reason_unknown: '忙碌的原因看不懂'
};

/** 每一句都以句號結束。 */
const sentences = (parts) =>
  parts
    .filter(Boolean)
    .map((part) => `${part}。`)
    .join('');

/**
 * takeable：卡片上有「新增這筆預約」可以按，下一步就是按它。
 */
export function candidateDetail(candidate, takeable = false) {
  const label = readableLabel(candidate.displayLabel);
  const prefill = candidate.titlePrefill;
  if (prefill !== undefined)
    return `標題寫的是${prefill.name}，${KIND_WORDS[prefill.bookingKind]}。`;
  if (isBusy(candidate))
    return sentences([
      // 伺服器寫「忙碌：會議」（packages/domain 的 parseCalendarEntry）。
      label.startsWith('忙碌：') && `原因：${label.slice('忙碌：'.length)}`,
      candidate.status !== 'conflict' &&
        (neverClosed(candidate)
          ? '診所本來就沒有這段忙碌，不會變動'
          : busyEffect(candidate))
    ]);
  if (isUnreadBooking(candidate))
    return '這是診所自己的預約，現在讀不到它的資料。請先通知維護者，再按「標記已處理」。';
  if (isGone(candidate)) return '診所這邊沒有這筆預約，不用另外處理。';
  // 對不到客人的事件，伺服器不留標題（可能有個資），要到日曆上看。
  if (candidate.displayLabel === '未對應事件')
    return candidate.suggestedPatientId
      ? ''
      : `請打開 Google 日曆，看這一筆寫的是誰，再${takeable ? '按「新增這筆預約」填上' : '到工作臺幫客人約'}。`;
  // 審核後變成衝突的門診預約只能照診所的：寫出要改時間或取消該去哪裡。
  // 回應沒有說這筆是不是已到診，所以不能改的情形也一起寫，不叫人白跑一趟。
  const clinicOnly = candidate.visit
    ? `已經${VISIT_WORDS[candidate.visit]}，時間不能再改`
    : candidate.status === 'conflict' && candidate.kind !== 'conflict'
      ? `以診所的為準，要${candidate.kind === 'cancel_appointment' ? '取消請到工作臺取消；已完成的不能取消' : '改時間請到工作臺改期；已到診或已完成的不能改'}`
      : /update|conflict/.test(candidate.kind) && lacksGoogleTime(candidate)
        ? 'Google 上沒有寫幾點。要改時間請到工作臺改期'
        : '';
  // 一句為什麼、一句接下來做什麼。標題整個看不懂的，就不再說看不懂忙碌的原因。
  if (candidate.displayLabel === '格式需修正') {
    const codes = candidate.validationErrors ?? [];
    const why = codes
      .filter(
        (code) =>
          code !== 'busy_reason_unknown' ||
          !codes.includes('title_format_invalid')
      )
      .map((code) => VALIDATION_LABELS[code] ?? '有一項內容看不懂')
      .join('，');
    return sentences([
      clinicOnly ||
        `${why || VALIDATION_LABELS.title_format_invalid}。先看 Google 上寫什麼，再選下面一項`
    ]);
  }
  const then = [
    clinicOnly,
    lacksClinicTime(candidate) && '請先按「重新讀取」，讀到時間再決定'
  ];
  if (candidate.appointmentPatientName) {
    // 標題已經寫了姓名；只有測試日曆的標題還有別的內容可以補，那不是一句話。
    const rest =
      label.split(/^測試患者 \d+[，\s]*/)[1]?.replaceAll('，', ' ') ?? '';
    return then.some(Boolean) ? sentences([rest, ...then]) : rest;
  }
  return sentences([
    // 標題已經寫了同一段字，不再寫一次。
    !HEADLINES[headlineKey(candidate)]?.[0].includes('{}') &&
      `日曆上寫的是「${label}」`,
    ...then
  ]);
}

const TAKEOVER_NEXT =
  '請到 Google 日曆改成 30 分鐘、只有一次的，或到工作臺按「建立預約」另外約。';
const TAKEOVER_OFF_GRID =
  '時間沒有對到時段（初診整點或半點，回診 15 分或 45 分）。';

/**
 * 手打的事件能不能直接變成預約。可以就回傳 undefined；不行就回傳原因與下一步，
 * 卡片上直接寫出來，不等員工填完才說。這裡只看事件自己的時間與診所已經占用的
 * 時段；有沒有營業與別人剛約走，建立預約時由伺服器判定。
 */
export function takeoverBlock(candidate, availability, now = Date.now()) {
  const { startsAt, endsAt, titlePrefill } = candidate;
  if (startsAt === null || endsAt === null)
    return {
      reason: '這一格是整天的，或會重複。',
      next: TAKEOVER_NEXT
    };
  const start = Date.parse(startsAt);
  const end = Date.parse(endsAt);
  if (Number.isNaN(start) || Number.isNaN(end))
    return { reason: '這一格的時間讀不出來。', next: TAKEOVER_NEXT };
  if (start <= now)
    return {
      past: true,
      reason: '這個時間已經過了。',
      next: `不用補登的話，請按「${titlePrefill ? '不新增預約' : '標記已處理'}」。`
    };
  if (end - start !== SLOT_DURATION_MINUTES * 60_000)
    return {
      reason: `這一格不是 ${SLOT_DURATION_MINUTES} 分鐘。`,
      next: TAKEOVER_NEXT
    };
  const minute = new Date(start).getUTCMinutes();
  if (minute % 15 !== 0)
    return { reason: TAKEOVER_OFF_GRID, next: TAKEOVER_NEXT };
  const kind = titlePrefill?.bookingKind;
  if (kind !== undefined && !SLOT_MINUTE_MARKS[kind].includes(minute))
    return {
      reason: `標題寫${KIND_WORDS[kind]}，但${TAKEOVER_OFF_GRID}`,
      next: '請到 Google 日曆改時間或標題，或改用「建立預約」另外約。'
    };
  // 讀不到已約的時段：不能當成沒有人約。
  if (availability === undefined)
    return {
      unread: true,
      reason: '現在讀不到哪些時段已經約了。',
      next: '請重新整理。'
    };
  // 開始的分鐘數就決定是初診還是回診，標題沒寫也一樣。
  const bookingKind = SLOT_MINUTE_MARKS.initial.includes(minute)
    ? 'initial'
    : 'follow_up';
  const used = availability.blocks.find((block) =>
    calendarBlockTakesSlot(block, { ...candidate, bookingKind })
  );
  if (!used) return undefined;
  return used.kind === 'busy'
    ? {
        reason: '這段時間已經設成不開放。',
        next: '請先解除不開放的設定，再回來新增；或改用「建立預約」約別的時間。'
      }
    : {
        reason: '這個時段已經有人約了。',
        next: '請改用「建立預約」約別的時段，或到 Google 日曆改成別的時間。'
      };
}

/** 卡片與確認框裡常用的短詞、「30 分鐘」這種數字和單位：放大文字時整組換行，不從中間拆開。 */
const WORDS =
  /(寫什麼|寫的是誰|這段時間|(?:不給)?客人約(?:不到|得到)?|工作臺|改時間|改期|取消|(?:已)?(?:到診|完成)|已經|不能改?|不開放|不一樣|這個標題|設定|主管|(?:請先?通知)?維護者|\d+ (?:分鐘|小時|[筆天分]))/;

/**
 * 一段話切成一句一句，每一句連著自己的「。」；最後一句沒有「。」也留著。不用 `(?<=`：
 * Safari 16.4 以前讀到就是語法錯誤，整頁打不開。
 */
export const sentencesOf = (text) =>
  String(text).match(/[^。]*。|[^。]+$/g) ?? [''];

/** 逗號、頓號後面放 <wbr>：Safari 27.2 的 keep-all 連標點後面也不換行，句子會從詞中間拆開。 */
const afterMarks = (words) =>
  (words.match(/[^，、]*[，、]|[^，、]+$/g) ?? []).flatMap((piece) =>
    /[，、]$/.test(piece) ? [piece, document.createElement('wbr')] : piece
  );

export function textNode(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  // 「Google 日曆」、「1月9日（六）14:30」（含到幾點）與引號裡的字，連後面的逗號、句號，
  // 整塊換行，不從中間拆開；一塊比整行還寬時才在塊內換行。
  // 好幾句的：一句一塊，放不下就在句號後面換行。
  const sentences = sentencesOf(text);
  if (tag !== 'p') node.textContent = text;
  else if (sentences.length > 1)
    for (const sentence of sentences) {
      const line = textNode('span', 'cp-line', '');
      line.append(...textNode('p', '', sentence).childNodes);
      node.append(line);
    }
  else
    node.append(
      ...String(text)
        .split(
          /(「[^」]+」[，。]?|Google 日曆[，。]?|\d+月\d+日（.）[\d:–]+[，。]?)/
        )
        .flatMap((part, index) =>
          index % 2
            ? textNode('span', 'cp-when', part)
            : part
                .split(WORDS)
                .flatMap((word, at) =>
                  at % 2
                    ? textNode('span', 'cp-nowrap', word)
                    : afterMarks(word)
                )
        )
    );
  return node;
}

/** 一句話切好的小塊，放進已經有的節點用：Safari 會把「9月4日（三）」拆成兩行。 */
export const phrases = (text) => [...textNode('p', '', text).childNodes];

/**
 * 一段日期或時間再切成更小、不可斷開的塊：「9月4日」「（三）」、「09:00」「–09:30」。
 * 放大字級連整段都放不下時，只在這些塊之間換行，「09:」「9月」這種斷法不會出現。
 */
export function whenChunks(piece) {
  return piece.split(/(?=（)|(?=–.)/);
}

/** 每一段之間放一個換行點。 */
const withBreaks = (nodes, make) =>
  nodes.flatMap((node, index) => (index === 0 ? [node] : [make(), node]));

/**
 * 每段日期或時間一個整塊的 span（.cp-when），塊與塊之間放 <wbr>（keep-all 下
 * 仍可在此換行）；塊裡再分成不斷行的小塊，中間用 `.cut`（styles.css）：<wbr> 會讓選時間的
 * 按鈕唸成「9月4日 （三）」。一般文字原樣，放大字級時仍可換行。
 */
export function whenSpans(value) {
  if (!Array.isArray(value)) return [value];
  return withBreaks(
    value.map((piece) => {
      const block = textNode('span', 'cp-when', '');
      block.append(
        ...withBreaks(
          whenChunks(piece).map((chunk) => textNode('span', '', chunk)),
          () => textNode('span', 'cut', '')
        )
      );
      return block;
    }),
    () => document.createElement('wbr')
  );
}

/**
 * 把 compareRows 畫進 <dl>：每一邊的時間是一塊，寫來源、日期與時間。choices 有這一邊
 * 的決定時，整塊就是那顆按鈕（最後一個元素是動作文字），時間不用再寫第二次。
 */
export function renderComparison(list, rows, choices = []) {
  for (const row of rows) {
    const isTime = row.field === TIME_FIELD;
    const group = textNode('div', isTime ? 'cp-time' : 'cp-wrote', '');
    // 診所沒有這一筆就沒有「兩邊」：只寫欄名。
    const alone = row.same || row.clinic === NO_CLINIC;
    group.append(
      textNode('dt', 'cp-sr', alone ? row.field : `${row.field} 兩邊不同`)
    );
    const sides = row.same
      ? [['兩邊相同', row.google]]
      : [
          [CLINIC_SOURCE, row.clinic],
          [row.source ?? GOOGLE_SOURCE, row.google]
        ];
    // 換了一天：兩邊的日期加重，不會只看到時間不同。
    if (isTime && Array.isArray(row.clinic) && Array.isArray(row.google))
      group.classList.toggle('cp-moved', row.clinic[0] !== row.google[0]);
    for (const [index, [source, text]] of sides.entries()) {
      if (text === NO_CLINIC) continue;
      const detail = document.createElement('dd');
      if (isTime) {
        const block = choices[index] ?? textNode('div', '', '');
        const value = textNode(
          'span',
          Array.isArray(text) ? 'cp-value' : 'cp-note',
          ''
        );
        value.append(...whenSpans(text));
        block.classList.add('cp-side');
        block.prepend(textNode('span', '', source), ' ', value, ' ');
        detail.append(block);
      } else detail.append(...phrases(`${source}寫「${text}」`));
      group.append(detail);
    }
    list.append(group);
  }
}

/** 待審清單一次最多列出的筆數（與伺服器的 CANDIDATE_LIST_LIMIT 一致）。 */
const CANDIDATE_LIST_LIMIT = 100;

/**
 * 清單少列了東西就說出來：比對同步狀態的筆數（待審＋衝突），或清單已滿。
 * 「未對應」不在狀態筆數裡，所以只有清單滿了才知道後面可能還有。
 */
export function incompleteListNotice(sync, candidates) {
  const listed = candidates.filter(
    ({ status }) => status === 'pending' || status === 'conflict'
  ).length;
  const missing = sync.pendingCandidateCount + sync.conflictCount - listed;
  if (candidates.length >= CANDIDATE_LIST_LIMIT)
    return `這裡一次最多列出 ${CANDIDATE_LIST_LIMIT} 筆，可能還有其他變更。處理後重新整理，會接著顯示。`;
  if (missing > 0)
    return `還有 ${missing} 筆沒有列出來。請重新整理；如果還是一樣，請通知維護者。`;
  return '';
}

/** 每 5 分鐘同步一次；超過 10 分鐘沒成功就當作停了（和 worker 的警報同一個門檻）。 */
const SYNC_STALE_AFTER_MS = 10 * 60_000;

function elapsed(ms) {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes} 分鐘`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours} 小時` : `${Math.floor(hours / 24)} 天`;
}

/**
 * 同步停了就直接說（P26）：清單空的不代表 Google 上沒有新變更。
 * 測試已結束時另有說明，這裡不重複。
 */
export function staleSyncNotice(sync, now = Date.now()) {
  if (sync.health === 'expired') return '';
  // 剛換來源、第一次同步還沒完成：伺服器清掉時間並標成同步中。過了排定時間還沒
  // 完成就是停了（worker 的警報也是看排定的時間）。
  if (!sync.lastSuccessfulSyncAt) {
    if (sync.health === 'healthy') return '';
    return now - Date.parse(sync.nextScheduledSyncAt) > SYNC_STALE_AFTER_MS
      ? 'Google 日曆一直沒有同步完成，清單可能不完整。請通知維護者。'
      : 'Google 日曆還沒有同步完成，目前看到的清單可能不完整。';
  }
  const age = now - Date.parse(sync.lastSuccessfulSyncAt);
  return age > SYNC_STALE_AFTER_MS
    ? `Google 日曆已經 ${elapsed(age)}沒有同步，之後的變更還看不到。請通知維護者。`
    : '';
}

/** 清單空了，而且同步正常、沒有漏列：真的都處理完了，才畫成完成的樣子。 */
export const allClear = (sync, now = Date.now()) =>
  !['degraded', 'expired'].includes(sync.health) &&
  staleSyncNotice(sync, now) === '' &&
  incompleteListNotice(sync, []) === '';

/** 清單是空的時候說什麼：還沒讀過或已經停了，就不能說「沒有待審」。 */
export function emptyListText(sync, now = Date.now()) {
  if (staleSyncNotice(sync, now) === '') return '目前沒有要確認的。';
  return sync.lastSuccessfulSyncAt
    ? '已經讀進來的變更都處理完了。上次同步之後的變更還沒讀進來。'
    : '還在等第一次同步，完成後才會列出變更。';
}

/** 待審最久的那一筆放了幾天；不到一天不說。 */
export function oldestWait(candidates, now = Date.now()) {
  const days = Math.floor(
    (now -
      Math.min(...candidates.map(({ createdAt }) => Date.parse(createdAt)))) /
      86_400_000
  );
  return days >= 1 && Number.isFinite(days)
    ? `，最早的一筆已經放了 ${days} 天`
    : '';
}

/** 同步指標：API 回的上次與下次同步時間也要看得到。 */
export function syncMetrics(sync, healthLabel) {
  return [
    ['同步狀態', healthLabel],
    ['待確認', String(sync.pendingCandidateCount)],
    ['兩邊都改過', String(sync.conflictCount)],
    [
      '上次同步',
      sync.lastSuccessfulSyncAt
        ? timeParts(sync.lastSuccessfulSyncAt)
        : '尚未同步'
    ],
    [
      '下次同步',
      sync.nextScheduledSyncAt
        ? timeParts(sync.nextScheduledSyncAt)
        : '尚未排定'
    ],
    ['測試結束', timeParts(sync.expiresAt)]
  ];
}

const CONFLICT_TAIL =
  '這筆已改列為「兩邊都改過」；請按「保留診所的時間」，要改期請到工作臺選';
/** 伺服器沒有照按鈕的意思完成時，說出實際結果與原因（原因只在按下當時回傳）。 */
const REFUSAL_MESSAGES = {
  wrong_minute: `沒有採用：Google 日曆上的開始時間不能預約。初診只能約整點或半點，回診只能約 15 分或 45 分。${CONFLICT_TAIL}時段。`,
  slot_closed: `沒有採用：診所這個時段沒有開放預約（可能是休診、營業時間外，或固定不開放的時段）。${CONFLICT_TAIL}時段。`,
  slot_occupied: `沒有採用：這個時段已經有其他預約。${CONFLICT_TAIL}其他時段。`,
  appointment_changed:
    '沒有採用：這筆預約在診所這邊後來又改過時間或狀態。請到工作臺看現在的預約。'
};
const STATUS_MESSAGES = {
  conflict:
    '沒有採用：這個時間不能約、已經有人約，或這筆已到診或已完成，已改列為「兩邊都改過」。請按「保留診所的時間」。',
  superseded: '這筆預約後來又改過，日曆上的變更已失效，不會寫入。'
};

export function outcomeMessage(response) {
  return (
    REFUSAL_MESSAGES[response?.refusalReason] ??
    STATUS_MESSAGES[response?.candidate?.status]
  );
}
