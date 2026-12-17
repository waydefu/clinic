import {
  planAuditEvent,
  type AuditContext,
  type AuditEventV2
} from './audit.js';
import { taipeiCalendarDate } from './booking-horizon.js';
import type { BookingKind, SlotSnapshot } from './booking-transaction.js';
import { DomainError } from './errors.js';
import {
  assertIdempotencyContext,
  planIdempotencyRecord,
  type IdempotencyContext,
  type PlannedIdempotencyRecord
} from './idempotency.js';
import { assertUtcTimestamp } from './timestamp.js';

/**
 * The clinic's booking grid, as pure rules.
 *
 * This used to live only in the browser (`modules/schedule-engine.js`), which
 * meant the availability rules the patient sees and the rules a future API
 * would enforce were two separate implementations of the same clinic policy.
 * They are one implementation now (ADR-0004); the browser module is a thin
 * localizing adapter over this file.
 *
 * Everything here is I/O-free and deterministic: the same schedule always
 * produces the same slots, which is what makes a publication reviewable before
 * it is applied.
 */

/**
 * 診所的掛號網格以台北時間定義。台灣自 1979 年起無日光節約時間，因此 +08:00
 * 是全年固定偏移，可以直接用在時間字串上而不需要時區資料庫。
 */
export const TAIPEI_TIME_ZONE = 'Asia/Taipei';
const CLINIC_UTC_OFFSET = '+08:00';

/** 一格掛號佔用的分鐘數。 */
export const SLOT_DURATION_MINUTES = 30;

/**
 * 初診走整點與半點，回診走 15 分與 45 分。
 *
 * 兩個網格在時鐘上刻意重疊（14:00 初診 vs 14:15 回診），2026-07-21 由診所確認：
 * 諮詢師與醫師分線並行，回診不會吃掉初診的一格。不要把兩個網格改成互斥——
 * 容量是以人力線計算，不是以時鐘分鐘計算。
 */
export const SLOT_MINUTE_MARKS: Readonly<
  Record<BookingKind, readonly number[]>
> = Object.freeze({
  initial: Object.freeze([0, 30]),
  follow_up: Object.freeze([15, 45])
});

const BOOKING_KINDS: readonly BookingKind[] = ['initial', 'follow_up'];
const TIME_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

export function isValidLocalDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match === null) return false;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [
    31,
    leapYear ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31
  ];

  return (
    month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth[month - 1]!
  );
}

export interface TimeInterval {
  readonly startLocalTime: string;
  readonly endLocalTime: string;
}

export interface WeeklyAvailability {
  readonly weekday: number;
  readonly intervals: readonly TimeInterval[];
}

export interface DateException {
  readonly date: string;
  readonly kind: 'closed' | 'extra_open';
  readonly intervals?: readonly TimeInterval[];
}

/**
 * SCHEDULE-CLOSURE-2026-12-17：某天某段不開放的原因代碼。只收封閉代碼、不收
 * 自由文字；同一組值也是日曆審核的忙碌原因（calendar-sync 引用這一份）。
 */
export const SCHEDULE_CLOSURE_REASON_BY_LABEL = Object.freeze({
  會議: 'meeting',
  休假: 'leave',
  教育訓練: 'training',
  其他: 'other'
} as const);

export type ScheduleClosureReason =
  (typeof SCHEDULE_CLOSURE_REASON_BY_LABEL)[keyof typeof SCHEDULE_CLOSURE_REASON_BY_LABEL];

/** 某天某段不開放；與任何一格有重疊就不開放，段與段可重疊（取聯集）。 */
export interface ScheduleClosure {
  readonly date: string;
  readonly startLocalTime: string;
  readonly endLocalTime: string;
  readonly reason: ScheduleClosureReason;
}

/** 醫師的固定行程；這些時鐘時間不開放掛號，各自屬於一個網格。 */
export type BlockedTimes = Readonly<Record<BookingKind, readonly string[]>>;

export interface Schedule {
  readonly timeZone: string;
  readonly weeklyAvailability: readonly WeeklyAvailability[];
  readonly dateExceptions: readonly DateException[];
  readonly blockedTimes?: Partial<BlockedTimes>;
  /** 缺欄位合法（舊資料）；`[]` 才是明確清空。 */
  readonly closures?: readonly ScheduleClosure[];
}

export interface SlotGenerationOptions {
  /** 產生時段的第一天（YYYY-MM-DD，台北時間）。 */
  readonly startDate: string;
  readonly dayCount: number;
  readonly durationMinutes?: number;
}

/** 已發布排班的版本狀態。發布時用來偵測「兩人同時發布」。 */
export interface SchedulePublicationState {
  readonly publishedVersion: number;
  readonly publishedAt: string | null;
  /**
   * 目前已發布的班表是否有非空 closures。舊網頁分頁不認得 closures、發布時會
   * 漏掉它；有的話 draft 必須明確帶 `closures`（`[]` 才是清空）。
   */
  readonly publishedHasClosures?: boolean;
}

/** 排班發布只需要知道預約壓在哪一格、是否還未結束。 */
export interface ScheduledAppointmentSnapshot {
  readonly id: string;
  readonly slotId: string;
  readonly status: string;
  readonly startsAt?: string;
}

export interface SchedulePublicationRequest {
  readonly draft: Schedule;
  /**
   * 發布者以為自己接在哪一版之後。與現況不符即代表有人先發布了，必須擋下
   * 而不是覆蓋——排班是所有可預約時段的來源，靜默覆蓋會讓另一位管理者的
   * 變更消失無蹤。
   */
  readonly expectedVersion: number;
  readonly slotGeneration: SlotGenerationOptions;
  readonly audit: AuditContext;
  readonly requestedAt: string;
  readonly idempotency: IdempotencyContext;
}

export interface SchedulePublicationPlan {
  readonly publishedVersion: number;
  readonly publishedAt: string;
  readonly schedule: Schedule;
  readonly slots: readonly SlotSnapshot[];
  readonly auditEvent: AuditEventV2;
  readonly idempotencyRecord: PlannedIdempotencyRecord;
}

/** 尚未結束、仍佔著時段的預約狀態。 */
const OPEN_APPOINTMENT_STATUSES = [
  'confirmed',
  'cancellation_requested',
  'arrived'
];

// A defensive array check that returns a plain boolean. `Array.isArray` is a
// `x is any[]` type guard, so using it on an already-typed `readonly T[]`
// narrows the element type to `any` and poisons everything downstream. These
// schedules arrive from untrusted browser state, so the runtime check is real;
// this just keeps it from erasing the types.
function isArrayShaped(value: unknown): boolean {
  return Array.isArray(value);
}

function minutesOf(time: string): number {
  const [hour, minute] = time.split(':').map(Number);
  return (hour ?? 0) * 60 + (minute ?? 0);
}

function clockText(totalMinutes: number): string {
  const hour = String(Math.floor(totalMinutes / 60)).padStart(2, '0');
  const minute = String(totalMinutes % 60).padStart(2, '0');
  return `${hour}:${minute}`;
}

function localIso(date: string, totalMinutes: number): string {
  return new Date(
    `${date}T${clockText(totalMinutes)}:00${CLINIC_UTC_OFFSET}`
  ).toISOString();
}

function addDays(date: string, amount: number): string {
  // 正午的 UTC 時間點：日期加減不會因為時區偏移而跨過午夜。
  const moment = new Date(`${date}T12:00:00Z`);
  moment.setUTCDate(moment.getUTCDate() + amount);
  return moment.toISOString().slice(0, 10);
}

function assertIntervals(intervals: readonly TimeInterval[] | undefined): void {
  // Not `Array.isArray`: on a `readonly T[]` it narrows to `any[]` and erases
  // the element type. The parameter type already guarantees an array here.
  if (intervals === undefined || intervals.length === 0) {
    throw new DomainError(
      'INVALID_VALUE',
      'A day needs at least one interval.'
    );
  }
  const sorted = [...intervals].sort((left, right) =>
    left.startLocalTime.localeCompare(right.startLocalTime)
  );
  for (const [index, interval] of sorted.entries()) {
    if (
      !TIME_PATTERN.test(interval.startLocalTime) ||
      !TIME_PATTERN.test(interval.endLocalTime) ||
      interval.startLocalTime >= interval.endLocalTime
    ) {
      throw new DomainError(
        'INVALID_VALUE',
        'An interval needs a valid start before its end.'
      );
    }
    const previous = sorted[index - 1];
    if (
      previous !== undefined &&
      previous.endLocalTime > interval.startLocalTime
    ) {
      throw new DomainError(
        'SCHEDULE_INTERVALS_OVERLAP',
        'Intervals on the same day must not overlap.'
      );
    }
  }
}

function assertBlockedTimes(schedule: Schedule): void {
  const blocked = schedule.blockedTimes;
  if (blocked === undefined) return;
  for (const kind of BOOKING_KINDS) {
    const list = blocked[kind];
    if (list === undefined) continue;
    if (!isArrayShaped(list)) {
      throw new DomainError('INVALID_VALUE', 'Blocked times must be a list.');
    }
    for (const value of list) {
      if (!TIME_PATTERN.test(value)) {
        throw new DomainError('INVALID_VALUE', 'A blocked time must be HH:MM.');
      }
      // 擋一個不在該網格上的時間點是無效設定，不是「剛好擋不到」：它永遠不會
      // 對應到任何一格，設定者會以為自己擋掉了某個時段。
      if (!SLOT_MINUTE_MARKS[kind].includes(minutesOf(value) % 60)) {
        throw new DomainError(
          'BLOCKED_TIME_OFF_GRID',
          `${value} is not on the ${kind} booking grid.`
        );
      }
    }
  }
}

function assertClosures(schedule: Schedule): void {
  const closures = schedule.closures;
  if (closures === undefined) return;
  if (!isArrayShaped(closures)) {
    throw new DomainError('INVALID_VALUE', 'Closures must be a list.');
  }
  const reasons: readonly string[] = Object.values(
    SCHEDULE_CLOSURE_REASON_BY_LABEL
  );
  for (const closure of closures) {
    if (
      !isValidLocalDate(closure.date) ||
      !TIME_PATTERN.test(closure.startLocalTime) ||
      !TIME_PATTERN.test(closure.endLocalTime) ||
      closure.startLocalTime >= closure.endLocalTime ||
      !reasons.includes(closure.reason)
    ) {
      throw new DomainError(
        'INVALID_VALUE',
        'A closure needs a real date, a start before its end and a known reason.'
      );
    }
  }
}

export function assertScheduleValid(
  schedule: Schedule | undefined
): asserts schedule is Schedule {
  if (
    schedule === undefined ||
    schedule.timeZone !== TAIPEI_TIME_ZONE ||
    !isArrayShaped(schedule.weeklyAvailability) ||
    !isArrayShaped(schedule.dateExceptions)
  ) {
    throw new DomainError('INVALID_VALUE', 'The schedule shape is invalid.');
  }

  const weekdays = new Set<number>();
  for (const entry of schedule.weeklyAvailability) {
    if (
      !Number.isInteger(entry.weekday) ||
      entry.weekday < 0 ||
      entry.weekday > 6 ||
      weekdays.has(entry.weekday)
    ) {
      throw new DomainError(
        'SCHEDULE_WEEKDAY_DUPLICATED',
        'A weekday is invalid or listed twice.'
      );
    }
    weekdays.add(entry.weekday);
    assertIntervals(entry.intervals);
  }

  const dates = new Set<string>();
  for (const entry of schedule.dateExceptions) {
    if (!isValidLocalDate(entry.date) || dates.has(entry.date)) {
      throw new DomainError(
        'SCHEDULE_EXCEPTION_DUPLICATED',
        'A date exception is invalid or listed twice.'
      );
    }
    dates.add(entry.date);
    if (entry.kind !== 'closed' && entry.kind !== 'extra_open') {
      throw new DomainError('INVALID_VALUE', 'Unknown date-exception kind.');
    }
    if (entry.kind === 'extra_open') assertIntervals(entry.intervals);
  }

  assertBlockedTimes(schedule);
  assertClosures(schedule);
}

function blockedSetsOf(schedule: Schedule): Record<BookingKind, Set<string>> {
  return {
    initial: new Set(schedule.blockedTimes?.initial ?? []),
    follow_up: new Set(schedule.blockedTimes?.follow_up ?? [])
  };
}

/** 某一天實際營業的時間段：休診例外清空該日，加開例外併入每週設定。 */
function effectiveIntervals(
  schedule: Schedule,
  date: string
): readonly TimeInterval[] {
  const exception = schedule.dateExceptions.find(
    (entry) => entry.date === date
  );
  if (exception?.kind === 'closed') return [];
  const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
  const weekly =
    schedule.weeklyAvailability.find((entry) => entry.weekday === weekday)
      ?.intervals ?? [];
  const combined =
    exception?.kind === 'extra_open'
      ? [...weekly, ...(exception.intervals ?? [])]
      : weekly;
  if (combined.length === 0) return [];
  assertIntervals(combined);
  return [...combined].sort((left, right) =>
    left.startLocalTime.localeCompare(right.startLocalTime)
  );
}

/** 某天的關閉時段（分鐘區間）。 */
function closedRangesOn(schedule: Schedule, date: string): [number, number][] {
  return (schedule.closures ?? [])
    .filter((closure) => closure.date === date)
    .map((closure) => [
      minutesOf(closure.startLocalTime),
      minutesOf(closure.endLocalTime)
    ]);
}

/** 一段營業時間內，某個網格上所有可掛號的起始分鐘。 */
function marksWithin(
  interval: TimeInterval,
  kind: BookingKind,
  blocked: Set<string>,
  duration: number,
  closed: readonly (readonly [number, number])[]
): number[] {
  const from = minutesOf(interval.startLocalTime);
  const to = minutesOf(interval.endLocalTime);
  const found: number[] = [];
  for (
    let hour = Math.floor(from / 60);
    hour <= Math.floor(to / 60);
    hour += 1
  ) {
    for (const mark of SLOT_MINUTE_MARKS[kind]) {
      const start = hour * 60 + mark;
      // 一格必須完整落在營業時間內，末尾不能被切斷。
      if (start < from || start + duration > to) continue;
      if (blocked.has(clockText(start))) continue;
      // SCHEDULE-CLOSURE-2026-12-17：與關閉時段有任何重疊就不開放。
      if (
        closed.some(([from, until]) => start < until && start + duration > from)
      )
        continue;
      found.push(start);
    }
  }
  return found;
}

/**
 * 依排班產生時段。既有時段的 `reservationId` 會被保留：發布排班不得把已經
 * 成立的預約從它的那一格上抹掉。
 */
export function planSlots(
  schedule: Schedule,
  existingSlots: readonly SlotSnapshot[],
  options: SlotGenerationOptions
): SlotSnapshot[] {
  assertScheduleValid(schedule);
  if (!isValidLocalDate(options.startDate)) {
    throw new DomainError(
      'INVALID_VALUE',
      'startDate must be a real YYYY-MM-DD calendar date.'
    );
  }
  if (!Number.isInteger(options.dayCount) || options.dayCount < 0) {
    throw new DomainError('INVALID_VALUE', 'dayCount must be a whole number.');
  }

  const duration = options.durationMinutes ?? SLOT_DURATION_MINUTES;
  const blocked = blockedSetsOf(schedule);
  const reservations = new Map(
    existingSlots.map((slot) => [slot.id, slot.reservationId])
  );
  const slots: SlotSnapshot[] = [];

  for (let offset = 0; offset < options.dayCount; offset += 1) {
    const date = addDays(options.startDate, offset);
    const closed = closedRangesOn(schedule, date);
    for (const interval of effectiveIntervals(schedule, date)) {
      for (const kind of BOOKING_KINDS) {
        for (const start of marksWithin(
          interval,
          kind,
          blocked[kind],
          duration,
          closed
        )) {
          const id = `slot_${date.replaceAll('-', '')}_${clockText(start).replace(':', '')}`;
          const reservationId = reservations.get(id);
          slots.push({
            id,
            kind,
            startsAt: localIso(date, start),
            ...(reservationId === undefined ? {} : { reservationId })
          });
        }
      }
    }
  }

  return slots.sort((left, right) =>
    left.startsAt.localeCompare(right.startsAt)
  );
}

/**
 * Closed hours, weekly rest days and blocked times are the same published
 * grid `planSlots` already owns. A fabricated slot document that is not on
 * that grid is unavailable — occupancy is a separate check.
 */
export function assertSlotOnPublishedSchedule(
  schedule: Schedule,
  slot: SlotSnapshot
): void {
  const published = planSlots(schedule, [], {
    startDate: taipeiCalendarDate(slot.startsAt),
    dayCount: 1
  });
  const onGrid = published.some(
    (candidate) =>
      candidate.id === slot.id &&
      candidate.startsAt === slot.startsAt &&
      candidate.kind === slot.kind
  );
  if (!onGrid) {
    throw new DomainError(
      'SLOT_UNAVAILABLE',
      'The slot does not exist or is already reserved.'
    );
  }
}

/**
 * 回診「目標日期」當天可掛號的時間點。語意與時段產生完全一致：每週設定、
 * 加開／休診例外、固定不開放與 :15/:45 網格。未營業日回傳空陣列，呼叫端
 * 以此判斷該日期不可選。
 */
export function followUpGridTimes(
  schedule: Schedule,
  date: string | undefined
): string[] {
  if (!isValidLocalDate(date ?? '')) return [];
  assertScheduleValid(schedule);
  const blocked = blockedSetsOf(schedule).follow_up;
  const times: string[] = [];
  const closed = closedRangesOn(schedule, date as string);
  for (const interval of effectiveIntervals(schedule, date as string)) {
    for (const start of marksWithin(
      interval,
      'follow_up',
      blocked,
      SLOT_DURATION_MINUTES,
      closed
    ))
      times.push(clockText(start));
  }
  return times;
}

/**
 * 哪些尚未結束的預約會被一份候選排班孤立——它們的那一格在新排班裡不存在。
 * 發布前必須先處理這些預約，否則患者手上有一筆約不到任何時段的預約。
 */
export function scheduleImpact<T extends ScheduledAppointmentSnapshot>(
  appointments: readonly T[],
  candidateSlots: readonly SlotSnapshot[],
  requestedAt: string
): T[] {
  const ids = new Set(candidateSlots.map((slot) => slot.id));
  const today = taipeiCalendarDate(requestedAt);
  return appointments.filter(
    (appointment) =>
      OPEN_APPOINTMENT_STATUSES.includes(appointment.status) &&
      (appointment.startsAt === undefined ||
        taipeiCalendarDate(appointment.startsAt) >= today) &&
      !ids.has(appointment.slotId)
  );
}

/**
 * 發布必須接在自己以為的那一版之後。
 *
 * 這是樂觀並行控制：兩位管理者同時編輯時，後發布的那一份若直接覆蓋，前一位
 * 的變更會消失且雙方都不會發現。擋下來，讓落後的一方重新讀取後自己決定。
 *
 * 與 `planSchedulePublication` 共用同一個判斷，因此瀏覽器原型（多分頁）與未來
 * 的 API 不會各有一套版本規則。
 */
export function assertScheduleVersionMatches(
  expectedVersion: number,
  current: SchedulePublicationState
): void {
  if (expectedVersion !== current.publishedVersion) {
    throw new DomainError(
      'SCHEDULE_VERSION_CONFLICT',
      `The schedule moved to version ${current.publishedVersion} while this draft targeted ${expectedVersion}.`
    );
  }
}

/**
 * Plans a schedule publication.
 *
 * Two things make this more than "regenerate the slots". First, publishing is
 * optimistically concurrent: the caller states which version it believes it is
 * replacing, and a mismatch is a conflict rather than a silent overwrite —
 * otherwise the second of two administrators editing at the same time would
 * erase the first one's work without either of them seeing it. Second, a
 * publication that would orphan a live appointment is refused, because the
 * patient would be holding a booking whose slot no longer exists.
 */
export function planSchedulePublication(
  request: SchedulePublicationRequest,
  current: SchedulePublicationState,
  existingSlots: readonly SlotSnapshot[],
  appointments: readonly ScheduledAppointmentSnapshot[]
): SchedulePublicationPlan {
  assertUtcTimestamp(request.requestedAt, 'requestedAt');
  assertIdempotencyContext(request.idempotency, request.audit.actorId);
  assertScheduleValid(request.draft);

  assertScheduleVersionMatches(request.expectedVersion, current);
  if (
    current.publishedHasClosures === true &&
    request.draft.closures === undefined
  ) {
    throw new DomainError(
      'SCHEDULE_VERSION_CONFLICT',
      'The published schedule has closures this draft does not carry; reload before publishing.'
    );
  }

  const slots = planSlots(request.draft, existingSlots, request.slotGeneration);
  const orphaned = scheduleImpact(appointments, slots, request.requestedAt);
  if (orphaned.length > 0) {
    throw new DomainError(
      'SCHEDULE_ORPHANS_APPOINTMENTS',
      `Publishing would leave ${orphaned.length} open appointment(s) without a slot.`
    );
  }

  const publishedVersion = current.publishedVersion + 1;
  return {
    publishedVersion,
    publishedAt: request.requestedAt,
    schedule: request.draft,
    slots,
    auditEvent: planAuditEvent({
      eventId: `audit_schedule_v${publishedVersion}`,
      occurredAt: request.requestedAt,
      action: 'schedule_published',
      resourceType: 'schedule',
      resourceId: 'schedule',
      before: {
        version: current.publishedVersion,
        slotCount: existingSlots.length
      },
      after: { version: publishedVersion, slotCount: slots.length },
      context: request.audit
    }),
    idempotencyRecord: planIdempotencyRecord(
      request.idempotency,
      `schedule_v${publishedVersion}`,
      request.requestedAt,
      'schedule'
    )
  };
}
