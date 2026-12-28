import type {
  ApiErrorCode,
  ApiErrorResponse,
  ApiErrorReason,
  BusinessTerminationMissingStep
} from '@beauessence/contracts';
import {
  DomainError,
  earliestBookingLeadMsFor,
  type DomainErrorCode
} from '@beauessence/domain';
import { HttpException } from '@nestjs/common';
import { ZodError } from 'zod';

/**
 * The single place a failure becomes an HTTP status and a safe body.
 *
 * Nothing here reads an error message to decide a status: a message can carry a
 * patient's name, a slot id or an SDK stack, so the mapper classifies by type
 * and code only and emits a fixed, generic message per API code. The domain
 * message, the stack, any SDK error and any identifier stay on the server.
 *
 * CAL-PILOT controllers and Nest's own route errors both use this mapper, so a
 * framework-generated 404 cannot accidentally become a 500 or echo a raw SDK
 * message.
 */

/**
 * A failure the application layer raises before or instead of a domain error,
 * carrying the API code directly so the mapper never has to guess it. Auth,
 * rate-limit and maintenance are not domain concerns, so they are not
 * DomainErrors.
 */
export abstract class PlatformError extends Error {
  public abstract readonly apiCode: ApiErrorCode;
}

export class AuthenticationRequiredError extends PlatformError {
  public readonly apiCode = 'AUTHENTICATION_REQUIRED' as const;
  public constructor() {
    super('Authentication is required.');
    this.name = 'AuthenticationRequiredError';
  }
}

export class DisabledAccountError extends AuthenticationRequiredError {
  public constructor() {
    super();
    this.name = 'DisabledAccountError';
  }
}

export class AuthorizationDeniedError extends PlatformError {
  public readonly apiCode = 'AUTHORIZATION_DENIED' as const;
  public constructor() {
    super('Authorization was denied.');
    this.name = 'AuthorizationDeniedError';
  }
}

export class CrossPatientDeniedError extends AuthorizationDeniedError {
  public constructor() {
    super();
    this.name = 'CrossPatientDeniedError';
  }
}

export class PolicyAcceptanceRequiredError extends PlatformError {
  public readonly apiCode = 'POLICY_ACCEPTANCE_REQUIRED' as const;
  public constructor() {
    super('An approved privacy-notice flow is required.');
    this.name = 'PolicyAcceptanceRequiredError';
  }
}

/**
 * Carries how long the caller should wait, so the 429 can answer the question
 * it raises. A response that says "too fast" without saying "for how long"
 * leaves the client guessing, and a guessing client retries too early — which
 * is exactly the load the limit exists to prevent.
 *
 * The limiter knows this: a fixed window closes at a known instant.
 */
export class RateLimitedError extends PlatformError {
  public readonly apiCode = 'RATE_LIMITED' as const;
  public constructor(public readonly retryAfterSeconds?: number) {
    super('The request was rate limited.');
    this.name = 'RateLimitedError';
  }
}

/** A step-up failure; the code is fixed and the message never says more. */
export class StepUpError extends PlatformError {
  public constructor(
    public readonly apiCode:
      | 'STEP_UP_REQUIRED'
      | 'STEP_UP_NOT_ENROLLED'
      | 'STEP_UP_LOCKED'
      | 'STEP_UP_INVALID'
  ) {
    super('Step-up verification was refused.');
    this.name = 'StepUpError';
  }
}

export class ServiceUnavailableError extends PlatformError {
  public readonly apiCode = 'SERVICE_UNAVAILABLE' as const;
  /** `cause` is for the log only; no response is ever built from it. */
  public constructor(
    public readonly retryAfterSeconds?: number,
    options?: ErrorOptions
  ) {
    super('A required dependency is temporarily unavailable.', options);
    this.name = 'ServiceUnavailableError';
  }
}

/** The booking page was paused on purpose: nothing was done. */
export class BookingPausedError extends ServiceUnavailableError {}

export class ConflictError extends PlatformError {
  public readonly apiCode = 'CONFLICT' as const;
  public constructor(
    public readonly missingSteps?: readonly BusinessTerminationMissingStep[],
    public readonly reason?: ApiErrorReason,
    /** Replaces the reason's fixed sentence; only text safe for the caller. */
    public readonly detail?: string
  ) {
    super('The requested state transition conflicts with current state.');
    this.name = 'ConflictError';
  }
}

/**
 * A DomainError that also names the specific, client-explainable reason, for
 * the places that know more than the code alone says (which slot rule failed,
 * why a follow-up intake was refused). `detail` is a ready-made safe message
 * built only from counts and times, never from a name, phone or id.
 */
export class DomainReasonError extends DomainError {
  public constructor(
    code: DomainErrorCode,
    message: string,
    public readonly reason: ApiErrorReason,
    public readonly detail?: string
  ) {
    super(code, message);
  }
}

/** A day off, extra hours or a closed time added on a day already over. */
export class PastScheduleDateError extends DomainError {
  public constructor() {
    super('INVALID_VALUE', 'A newly added date has already passed.');
  }
}

/**
 * Runs a booking decision and, when it refuses the slot, says whether the slot
 * is merely too close or already past (the slot's start is under the 2-hour
 * lead) instead of "taken". Judged from the slot, not from the error message.
 */
export function withSlotReason<T>(
  slot: { readonly startsAt: string } | undefined,
  requestedAt: string,
  run: () => T,
  actorRole?: string
): T {
  try {
    return run();
  } catch (error) {
    if (
      error instanceof DomainError &&
      error.code === 'SLOT_UNAVAILABLE' &&
      slot !== undefined &&
      Date.parse(slot.startsAt) <
        Date.parse(requestedAt) + earliestBookingLeadMsFor(actorRole)
    ) {
      throw new DomainReasonError(error.code, error.message, 'SLOT_TOO_SOON');
    }
    throw error;
  }
}

const MESSAGE_BY_REASON: Record<ApiErrorReason, string> = {
  PATIENT_HAS_UPCOMING_APPOINTMENT:
    '這位患者還有未來的預約，請先取消或完成預約再封存。',
  SLOT_TAKEN: '這個時段剛被預約走或已無法預約，請另選時段。',
  SLOT_TOO_SOON: '這個時段已過或距現在不足 2 小時，請另選時段。',
  SLOT_KIND_MISMATCH: '這個時段與掛號別不符，請改選對應的時段。',
  FOLLOW_UP_NEEDS_PATIENT_LIST: '回診要從患者清單選取患者，不能直接填寫資料。',
  ACTIVE_BOOKING_LIMIT:
    '這位患者已有 2 筆尚未完成的預約，請先完成或取消其中一筆。',
  PHONE_ACTIVE_BOOKING_LIMIT: '這支手機已有一筆尚未到診的預約。',
  PATIENT_IDENTITY_AMBIGUOUS:
    '已有相同電話與生日的患者，但姓名不同，請確認姓名是否打錯。',
  FOLLOW_UP_ALREADY_SCHEDULED: '這位患者已有一筆未完成的回診預約。',
  FOLLOW_UP_NOT_ENTITLED: '這位患者目前沒有回診資格（醫師尚未登錄需要回診）。',
  SCHEDULE_ORPHANS_APPOINTMENTS: '有預約落在要關閉的時段，請先改期或取消。',
  SCHEDULE_INTERVALS_OVERLAP: '營業時間裡有同一天的時段重疊，請調整後再發布。',
  NO_SHOW_CORRECTION_NOT_SAME_DAY: '只能更正今天（台北時間）的爽約。',
  SLOT_NOT_ON_GRID: '原時段已不在可約時段內，無法恢復這筆預約。',
  // Permanent deletion and identity confirmation; the hold may also sit on a
  // record already joined with this one.
  PATIENT_LEGAL_HOLD:
    '這位患者設有法律保全（也可能設在合併過的紀錄上），不能永久刪除，也不能確認身分。請先由診所負責人確認並解除法律保全。',
  PATIENT_NOT_ARCHIVED:
    '這位患者還沒有封存，不能復原或永久刪除。要永久刪除請先封存。',
  PATIENT_RETENTION_PERIOD_ACTIVE:
    '封存後的保留期還沒過，現在不能永久刪除。期滿後這位患者會出現在「待永久刪除清單」。',
  PATIENT_ALREADY_ARCHIVED: '這位患者已經封存了，不需要再封存一次。',
  PATIENT_ARCHIVED: '這位客人已封存，請主管先復原。',
  SYNTHETIC_PATIENT_ALREADY_BOOKED:
    '這位測試患者已經有一筆有效預約，同時只能有一筆。請先取消那一筆，或改選其他測試患者。',
  CONSULTANT_UNAVAILABLE: '這位諮詢師已停用或不在名單上，請重新選擇。',
  CONSULTANT_LIST_FULL: '諮詢師名單已滿（最多 100 位），不能再新增。',
  APPOINTMENT_NOTES_CHANGED:
    '備註剛被別人改過，這次的沒有存。請先看最新的備註再決定。',
  APPOINTMENT_CHANGED: '這筆預約剛改過，請重新整理，看過再決定。',
  FOLLOW_UP_CHANGED: '這次看診的回診指示剛被別人改過。請看過再決定要不要改。',
  CONSULTANT_CHANGED: '諮詢師剛被別人改過。要換的話請再選一次。',
  CALENDAR_TAKEOVER_NOTICE_CHANGED: '這一筆剛有新的情況，請看過再按。',
  CALENDAR_SCHEDULE_NOT_PUBLISHED:
    '還沒發布營業時間，先到「營業時間」發布再採用。',
  SCHEDULE_CLOSURES_FULL:
    '不開放的時段太多了，先到「營業時間」刪掉舊的再採用。',
  CALENDAR_TAKEOVER_TIME_DIFFERS:
    '日曆上這一格的開始與結束時間，要和選的時段完全一樣（30 分鐘）才能接手。',
  CALENDAR_TAKEOVER_EVENT_CHANGED:
    '這一格在日曆上剛被改過，請重新整理後再核准。',
  CALENDAR_TAKEOVER_EVENT_IN_USE:
    '這一格已經被用作其他用途（例如不開放時段），請先解除再接手。',
  CALENDAR_TAKEOVER_NOT_AVAILABLE: '日曆上這一格已無法接手，請重新整理後再試。',
  LAUNCH_DATE_FINAL_PAYMENT_CONFIRMED:
    '尾款已確認，上線日不能在這裡更正，請人工處理。',
  TERMINATION_ALREADY_OPEN: '已有進行中的終止通知，請先處理或取消那一張。',
  TERMINATION_NOT_CANCELLABLE: '資料返還已經開始，這張終止通知不能取消。',
  PATIENT_ACTIVE_RECORD_EXISTS:
    '這支電話和生日已經有一筆使用中的資料，不能復原這一筆。請到「待確認的新紀錄」確認身分；沒列出的話，請交給維護者。',
  PATIENT_MERGE_BOOKING_LIMIT:
    '兩筆資料合起來，尚未完成的預約會超過 2 筆。請先完成或取消其中一筆預約，再確認身分。回診指示先不要登錄，確認身分後再登錄。',
  PATIENT_MERGE_FOLLOW_UPS_CONFLICT:
    '兩筆資料都有回診紀錄，系統不能決定要留哪一筆。請交給維護者處理，不要重複送出。',
  PATIENT_MERGE_OTHER_ACTIVE_RECORD:
    '除了這兩筆，同一支電話和生日還有另一筆使用中的資料，現在不能確認身分。請交給維護者處理，不要重複送出。',
  PATIENT_RECORD_MERGED:
    '這一筆已經併入同一人的另一筆資料，不能單獨復原。請用「找患者」改選合併後的那一筆。',
  PATIENT_RECORD_UNREADABLE:
    '這位患者的資料有讀不懂或前後對不上的地方，系統不能自動處理。請交給維護者，不要重複送出。',
  TERMINATION_EXPORT_NOT_FOUND:
    '找不到這份匯出的紀錄，不能登記簽收。請重新選一份；清單裡沒有的話，請重新匯出一份，下載並交給對方後再登記。',
  TERMINATION_EXPORT_NOT_DOWNLOADED:
    '這份匯出還沒有下載過，不能登記簽收。請先下載並交給對方，再回來登記；已經不能下載的話，請重新匯出一份。',
  TERMINATION_EXPORT_REVOKED:
    '這份匯出已經撤銷，不能登記簽收。請重新匯出一份，下載並交給對方後再登記。',
  TERMINATION_EXPORT_PURGED:
    '這份匯出的檔案已經過了清除時間，不能登記簽收。請重新匯出一份，下載並交給對方後再登記。',
  TERMINATION_EXPORT_MISMATCH:
    '這份匯出和之前登記簽收的內容對不上，系統不能自動處理。請交給維護者，不要重複送出。',
  // On this case or on another one; the message never says which.
  TERMINATION_EXPORT_ALREADY_SIGNED:
    '這份匯出已經登記簽收過了，不能再登記一次。如果是登記在另一案，這一案請重新匯出一份，下載並交給對方後再登記。',
  TERMINATION_EXPORT_UNREADABLE:
    '這份匯出的紀錄讀不懂，不能登記簽收。請找維護者，不要重複送出。',
  // The repository adds the date and how long an export can be signed for.
  TERMINATION_NOTICE_NOT_DUE:
    '通知期還沒滿，現在不能登記。請看畫面上的「通知期限」，期滿後再登記。',
  TERMINATION_RETURN_REQUIRED:
    '要先登記「資料返還」，才能登記這一項。請在「確認項目」改選「資料返還」，登記好再回來登記這一項。',
  TERMINATION_RECEIPT_EXISTS:
    '這一項已經登記過了，不能再登記，也不能更正。內容要改的話，請找維護者。',
  // Sent for review or cancelled; the case on screen shows which.
  TERMINATION_CASE_CLOSED:
    '這一案已經送交結案審查或取消，不再收登記。請按「重新整理清單」，再打開這一案看目前的狀態。',
  IDENTITY_REVIEW_OLD_RECORD_EXISTS:
    '還有以前封存的資料沒刪除，不能選「舊資料已刪除」。確定是不同的人，請按「不是同一人」；其他情況請找主管處理。',
  IDENTITY_REVIEW_RECORD_LIMIT:
    '這位客人要核對的舊資料超過 50 筆，系統記不下，現在不能處理。請交給維護者，不要重複送出。',
  FOLLOW_UP_NEWER_VISIT:
    '這位患者的回診已經以較新的一次看診為準，這一次不用再登錄。要登錄或修改，請改用較新的那一次。'
};

/**
 * Reasons that reveal something about a patient (that they exist, how many
 * bookings they hold, their follow-up state). Only a signed-in staff member
 * gets them; anonymous and patient callers keep the generic message, so "no
 * such patient" and "no follow-up needed" stay indistinguishable to them.
 */
const STAFF_ONLY_REASONS: ReadonlySet<ApiErrorReason> = new Set([
  'ACTIVE_BOOKING_LIMIT',
  'PHONE_ACTIVE_BOOKING_LIMIT',
  'PATIENT_IDENTITY_AMBIGUOUS',
  'FOLLOW_UP_ALREADY_SCHEDULED',
  'FOLLOW_UP_NOT_ENTITLED',
  'FOLLOW_UP_NEEDS_PATIENT_LIST',
  'PATIENT_LEGAL_HOLD',
  'PATIENT_NOT_ARCHIVED',
  'PATIENT_RETENTION_PERIOD_ACTIVE',
  'PATIENT_ALREADY_ARCHIVED',
  'PATIENT_ARCHIVED',
  'SYNTHETIC_PATIENT_ALREADY_BOOKED',
  'CALENDAR_TAKEOVER_TIME_DIFFERS',
  'CALENDAR_TAKEOVER_EVENT_CHANGED',
  'CALENDAR_TAKEOVER_EVENT_IN_USE',
  'CALENDAR_TAKEOVER_NOT_AVAILABLE',
  'PATIENT_ACTIVE_RECORD_EXISTS',
  'PATIENT_MERGE_BOOKING_LIMIT',
  'PATIENT_MERGE_FOLLOW_UPS_CONFLICT',
  'PATIENT_MERGE_OTHER_ACTIVE_RECORD',
  'PATIENT_RECORD_MERGED',
  'PATIENT_RECORD_UNREADABLE',
  'IDENTITY_REVIEW_OLD_RECORD_EXISTS',
  'IDENTITY_REVIEW_RECORD_LIMIT',
  'FOLLOW_UP_NEWER_VISIT',
  'FOLLOW_UP_CHANGED',
  'CONSULTANT_CHANGED',
  'CALENDAR_TAKEOVER_NOTICE_CHANGED'
]);

const DEFAULT_REASON_BY_DOMAIN_CODE: Partial<
  Record<DomainErrorCode, ApiErrorReason>
> = {
  SLOT_UNAVAILABLE: 'SLOT_TAKEN',
  BOOKING_KIND_MISMATCH: 'SLOT_KIND_MISMATCH',
  DUPLICATE_ACTIVE_BOOKING: 'ACTIVE_BOOKING_LIMIT',
  PATIENT_IDENTITY_AMBIGUOUS: 'PATIENT_IDENTITY_AMBIGUOUS',
  FOLLOW_UP_ALREADY_SCHEDULED: 'FOLLOW_UP_ALREADY_SCHEDULED',
  FOLLOW_UP_NOT_ENTITLED: 'FOLLOW_UP_NOT_ENTITLED',
  SCHEDULE_INTERVALS_OVERLAP: 'SCHEDULE_INTERVALS_OVERLAP',
  SCHEDULE_ORPHANS_APPOINTMENTS: 'SCHEDULE_ORPHANS_APPOINTMENTS',
  NO_SHOW_CORRECTION_NOT_SAME_DAY: 'NO_SHOW_CORRECTION_NOT_SAME_DAY'
};

export interface MapErrorOptions {
  /** True only for a signed-in manager or front-desk caller. */
  readonly staff?: boolean;
}

const BUSINESS_TERMINATION_MISSING_STEP_LABELS: Record<
  BusinessTerminationMissingStep,
  string
> = {
  data_return: '資料返還簽收',
  controlled_copy_retention: '受控副本保存期',
  backup_disposition: '備份處置說明',
  audit_disposition: '稽核處置證據',
  access_revocation: '員工與開發者權限撤銷證據'
};

/**
 * Every domain code has an explicit transport home. The `Record` is exhaustive
 * over `DomainErrorCode`, so a new domain error will not compile until it is
 * classified here rather than silently defaulting to a 500.
 */
export const DOMAIN_TO_API_CODE: Record<DomainErrorCode, ApiErrorCode> = {
  APPOINTMENT_NOT_CONFIRMABLE: 'CONFLICT',
  APPOINTMENT_NOT_CANCELLABLE: 'CONFLICT',
  APPOINTMENT_NOT_FOUND: 'NOT_FOUND',
  BOOKING_KIND_MISMATCH: 'CONFLICT',
  CANCELLATION_WINDOW_CLOSED: 'CONFLICT',
  COMPLETION_NOT_AUTHORIZED: 'AUTHORIZATION_DENIED',
  DELEGATION_NOT_AUTHORIZED: 'AUTHORIZATION_DENIED',
  DUPLICATE_ACTIVE_BOOKING: 'CONFLICT',
  IDEMPOTENCY_KEY_REUSED: 'IDEMPOTENCY_MISMATCH',
  INVALID_ASSIGNMENT: 'CONFLICT',
  INVALID_TIMESTAMP: 'VALIDATION_FAILED',
  INVALID_VALUE: 'VALIDATION_FAILED',
  PATIENT_BOOKING_GUARD_MISMATCH: 'CONFLICT',
  PATIENT_IDENTITY_AMBIGUOUS: 'CONFLICT',
  PAYROLL_DUPLICATE_CREDIT: 'CONFLICT',
  PAYROLL_NOT_ELIGIBLE: 'CONFLICT',
  PAYROLL_PERIOD_ALREADY_CLOSED: 'CONFLICT',
  PAYROLL_PERIOD_NOT_CLOSED: 'CONFLICT',
  BLOCKED_TIME_OFF_GRID: 'VALIDATION_FAILED',
  FOLLOW_UP_ALREADY_SCHEDULED: 'CONFLICT',
  FOLLOW_UP_DAY_CLOSED: 'VALIDATION_FAILED',
  FOLLOW_UP_NOT_DECIDABLE: 'CONFLICT',
  FOLLOW_UP_NOT_ENTITLED: 'NOT_FOUND',
  FOLLOW_UP_TIME_OFF_GRID: 'VALIDATION_FAILED',
  SCHEDULE_EXCEPTION_DUPLICATED: 'VALIDATION_FAILED',
  SCHEDULE_INTERVALS_OVERLAP: 'VALIDATION_FAILED',
  SCHEDULE_ORPHANS_APPOINTMENTS: 'CONFLICT',
  SCHEDULE_VERSION_CONFLICT: 'CONFLICT',
  SCHEDULE_WEEKDAY_DUPLICATED: 'VALIDATION_FAILED',
  NO_SHOW_CORRECTION_NOT_SAME_DAY: 'CONFLICT',
  SLOT_NOT_FOUND: 'NOT_FOUND',
  SLOT_UNAVAILABLE: 'CONFLICT',
  TRANSITION_NOT_ALLOWED: 'CONFLICT'
};

export const HTTP_STATUS_BY_API_CODE: Record<ApiErrorCode, number> = {
  VALIDATION_FAILED: 400,
  AUTHENTICATION_REQUIRED: 401,
  AUTHORIZATION_DENIED: 403,
  NOT_FOUND: 404,
  POLICY_ACCEPTANCE_REQUIRED: 428,
  CONFLICT: 409,
  IDEMPOTENCY_MISMATCH: 409,
  RATE_LIMITED: 429,
  INTERNAL_ERROR: 500,
  SERVICE_UNAVAILABLE: 503,
  STEP_UP_REQUIRED: 403,
  STEP_UP_NOT_ENROLLED: 403,
  STEP_UP_LOCKED: 403,
  STEP_UP_INVALID: 403
};

/**
 * Fixed, generic messages. They never name a resource, so they cannot leak who
 * or what the request was about, and they never widen with a domain string.
 */
export const SAFE_MESSAGE_BY_API_CODE: Record<ApiErrorCode, string> = {
  VALIDATION_FAILED: '輸入內容不正確，請檢查後再試。',
  AUTHENTICATION_REQUIRED: '請先登入後再操作。',
  AUTHORIZATION_DENIED: '您沒有執行這項操作的權限。',
  NOT_FOUND: '找不到指定的資料。',
  POLICY_ACCEPTANCE_REQUIRED: '需要先完成經核准的隱私告知流程才能繼續。',
  CONFLICT: '資料狀態已變更，請重新整理後再試。',
  IDEMPOTENCY_MISMATCH: '這個請求代碼已用於不同的內容，請以新的請求重試。',
  RATE_LIMITED: '操作過於頻繁，請稍後再試。',
  INTERNAL_ERROR: '系統發生非預期錯誤，請稍後再試。',
  SERVICE_UNAVAILABLE: '服務暫時無法使用，請稍後再試。',
  STEP_UP_REQUIRED: '這項操作需要先輸入驗證碼。',
  STEP_UP_NOT_ENROLLED: '您還沒有設定驗證器，請洽負責人。',
  STEP_UP_LOCKED: '驗證已暫時鎖定，請稍後再試。',
  STEP_UP_INVALID: '驗證碼不正確，或這組已經用過，請輸入新的一組。'
};

const OPAQUE_CORRELATION = /^[A-Za-z0-9_-]{1,128}$/;

export interface MappedApiError {
  readonly status: number;
  readonly body: ApiErrorResponse;
  /**
   * Response headers this failure requires. Kept beside the status rather than
   * left to each controller: `Retry-After` is part of what a 429 or 503 *means*,
   * so a controller that forgets it produces a technically valid but unusable
   * response, and nothing would catch that.
   */
  readonly headers: Readonly<Record<string, string>>;
}

/**
 * RFC 9110 allows Retry-After as either a delay in seconds or an HTTP date.
 * Seconds is the right choice here: it needs no clock agreement between server
 * and client, and the limiter already computes a duration rather than a moment.
 */
function retryAfterHeader(error: unknown): Record<string, string> {
  const seconds =
    error instanceof RateLimitedError ||
    error instanceof ServiceUnavailableError
      ? error.retryAfterSeconds
      : undefined;
  if (seconds === undefined || !Number.isFinite(seconds)) return {};
  // 至少 1 秒：Retry-After: 0 等於邀請客戶端立刻重打，那就不是退避。
  return { 'Retry-After': String(Math.max(1, Math.ceil(seconds))) };
}

const BOOKING_PAUSED_MESSAGE = '目前暫停線上預約，請來電 02-2577-1314。';

/**
 * What the caller can do about it (OWNER-ANSWERS-2026-12-28): the clinic's
 * number during a pause, and the time really left once a limit is used up.
 * `undefined` keeps the fixed sentence of the code.
 */
function nextStepOf(error: unknown): string | undefined {
  if (error instanceof BookingPausedError) return BOOKING_PAUSED_MESSAGE;
  if (error instanceof PastScheduleDateError)
    return '這一天已經過了，請檢查年份。';
  if (!(error instanceof RateLimitedError)) return undefined;
  const seconds = error.retryAfterSeconds;
  return seconds === undefined || !Number.isFinite(seconds)
    ? undefined
    : `操作過於頻繁，請 ${Math.max(1, Math.ceil(seconds / 60))} 分鐘後再試。`;
}

function classify(error: unknown): ApiErrorCode {
  if (error instanceof ZodError) return 'VALIDATION_FAILED';
  if (error instanceof PlatformError) return error.apiCode;
  if (error instanceof HttpException) {
    const codeByStatus: Readonly<Record<number, ApiErrorCode>> = {
      400: 'VALIDATION_FAILED',
      401: 'AUTHENTICATION_REQUIRED',
      403: 'AUTHORIZATION_DENIED',
      404: 'NOT_FOUND',
      409: 'CONFLICT',
      429: 'RATE_LIMITED',
      503: 'SERVICE_UNAVAILABLE'
    };
    const status = error.getStatus();
    return (
      codeByStatus[status] ??
      (status >= 400 && status < 500 ? 'VALIDATION_FAILED' : 'INTERNAL_ERROR')
    );
  }
  if (error instanceof DomainError) {
    return DOMAIN_TO_API_CODE[error.code] ?? 'INTERNAL_ERROR';
  }
  return 'INTERNAL_ERROR';
}

/**
 * A correlation id is server-generated and opaque by construction. This guards
 * the boundary anyway: if a malformed value ever reached here it must not be
 * echoed, because the response body is shown to the client.
 */
function safeCorrelationId(value: string): string {
  return OPAQUE_CORRELATION.test(value) ? value : 'unknown';
}

function reasonOf(
  error: unknown,
  staff: boolean
): { reason?: ApiErrorReason; detail?: string } {
  let reason: ApiErrorReason | undefined;
  let detail: string | undefined;
  if (error instanceof ConflictError || error instanceof DomainReasonError) {
    reason = error.reason;
    detail = error.detail;
  } else if (error instanceof DomainError)
    reason = DEFAULT_REASON_BY_DOMAIN_CODE[error.code];
  if (reason === undefined) return {};
  if (!staff && STAFF_ONLY_REASONS.has(reason)) return {};
  return detail === undefined ? { reason } : { reason, detail };
}

export function mapErrorToApiResponse(
  error: unknown,
  correlationId: string,
  options: MapErrorOptions = {}
): MappedApiError {
  const code = classify(error);
  const missingSteps =
    error instanceof ConflictError ? error.missingSteps : undefined;
  const { reason, detail } = reasonOf(error, options.staff === true);
  const safeMessage =
    reason !== undefined
      ? (detail ?? MESSAGE_BY_REASON[reason])
      : missingSteps === undefined || missingSteps.length === 0
        ? (nextStepOf(error) ??
          SAFE_MESSAGE_BY_API_CODE[code] ??
          SAFE_MESSAGE_BY_API_CODE.INTERNAL_ERROR)
        : `結案條件尚未完成：${missingSteps
            .map((step) => BUSINESS_TERMINATION_MISSING_STEP_LABELS[step])
            .filter((step) => step !== undefined)
            .join('、')}`;
  return {
    status: HTTP_STATUS_BY_API_CODE[code] ?? 500,
    headers: retryAfterHeader(error),
    body: {
      error: {
        code,
        message: safeMessage,
        ...(reason === undefined ? {} : { reason }),
        correlationId: safeCorrelationId(correlationId)
      }
    }
  };
}
