import { createPrivateKey, createSign } from 'node:crypto';

import {
  assertClinicCalendarPayloadAllowlist,
  buildClinicCalendarEventBody,
  buildClinicRescheduledEventBody,
  CALENDAR_LINK_PROPERTY,
  CALENDAR_PROJECTION_SOURCE,
  CALENDAR_ROLE_PROPERTY,
  CALENDAR_SOURCE_PROPERTY,
  CALENDAR_STATUS_PROPERTY
} from '@beauessence/domain';
import type { InvariantEvent } from '@beauessence/domain/calendar-invariants.node';

import {
  CalendarChangedError,
  CalendarError,
  type CalendarEventPage,
  type CalendarEventState,
  type CalendarPort,
  type CalendarReadPort,
  type CalendarProjectionOptions,
  type CalendarProjectionRequest,
  DEFAULT_CLINIC_ADDRESS,
  DEFAULT_CLINIC_NAME,
  type CalendarTakeoverPort,
  type TakeoverDeleteResult,
  type TakeoverGetResult,
  type TakeoverPatchResult
} from './calendar-port.js';
import { InMemoryCalendar } from './calendar-port.js';
import {
  OUTBOX_LEASE_SECONDS,
  OUTBOX_SETTLE_SAFETY_MARGIN_MS
} from './worker-timing.js';

/**
 * 真實 Google Calendar 用戶端：把假日曆換成打 Google REST API 的實作。
 *
 * ## 這個檔案做什麼、不做什麼
 *
 * 它**只**把 `CalendarProjectionRequest` 對映成 Calendar API 呼叫，行為與
 * `InMemoryCalendar` 逐條對齊（見該類別的四點語意）：worker 的重試、退避、
 * 死信與冪等完全不動——那些已在 Emulator 演練過。
 *
 * | action | Google 呼叫 | 已存在／已刪除 |
 * | --- | --- | --- |
 * | `upsert` | `events.insert`（帶自訂 ID）；回 409 改 `events.patch` | 409＝已存在 → 冪等成功 |
 * | `cancel` | `events.delete`（永久刪除、封存、回診提醒） | 410＝早就沒了 → 成功；404 要先列得到日曆，再刪一次還是 404 才算 |
 *
 * 送出工作會先讀事件，把讀到的放在 `expected`：有版本就直接 `events.patch`／
 * `events.delete` 帶 `If-Match`，沒有這個事件就只 `events.insert`。和讀到的不一樣時
 * 什麼都不寫，丟 `CalendarChangedError`。上表是沒有帶 `expected` 時的行為。
 *
 * 預約取消與未到不是 `cancel`：事件留著，改成 `upsert`（標題開頭寫狀態、
 * `transparency: 'transparent'`）。
 *
 * ## 安全界線（與 ADR-0002 一致）
 *
 * - **憑證只從 env 讀，絕不寫進原始碼、日誌或 Git。** Stage F 部署的 worker
 *   走 `GOOGLE_CALENDAR_AUTH=CLOUD_ADC`：Cloud Run 附加服務身分 → metadata
 *   server 短效 OAuth2 token → Calendar API。不得在 Cloud Run 掛私人金鑰
 *   JSON，也不得設 `GOOGLE_APPLICATION_CREDENTIALS`。本機／Emulator 測試
 *   仍可用 `GOOGLE_SERVICE_ACCOUNT_JSON`。日曆 ID 走 `GOOGLE_CALENDAR_ID`。
 * - **事件欄位最小化**：專用 C1 預約測試日曆可使用 ADR-0002 核准的預約標題欄位；
 *   身分證、完整生日、診斷、醫療紀錄與金流欄位永遠不得離開本系統。正式日曆
 *   仍須等 D-009 核准。
 * - **專用測試日曆**：這是測試整合（2026-07-23 專案負責人授權「測試不審核」），
 *   D-009 的正式核准與正式日曆仍為 pending。日曆 ID 必須指向專用測試日曆，
 *   不得指向任何醫師私人或正式日曆。
 *
 * ## 為什麼不加 googleapis 相依
 *
 * 用 Node 內建 `crypto`（服務帳號 JWT 的 RS256 簽章）加 `fetch`（REST）即可，
 * 不必為了一個小用戶端拖進一整包相依。token 交換與 HTTP 都可注入，單元測試
 * 因此不需網路也不需真實金鑰。
 */

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
/**
 * 這個用戶端唯一需要的 scope。
 *
 * 它只對 `/events` 發 POST／PATCH／DELETE——insert、409 後的 patch、cancel 的
 * delete，就這三件事。它從不建立或刪除日曆本身、不改 ACL、不改設定、不列舉其他
 * 日曆。`calendar.events`（「檢視及編輯你所有日曆上的活動」）剛好涵蓋這個範圍。
 *
 * 先前這裡是 `https://www.googleapis.com/auth/calendar`，Google 對它的定義是
 * 「**檢視、編輯、分享並永久刪除**你能存取的所有日曆」。那把權限遠超過本檔案
 * 用得到的範圍：多出來的是分享與整本刪除，而那正是誤用時損害最大的兩件事。
 * 服務帳戶在沒有 domain-wide delegation 時只能碰被明確分享給它的日曆，但那是
 * Google 端的 ACL 設定，repository 看不到也管不著——程式碼這一側該自己收斂。
 *
 * **這不代表 D-009 已核准。** D-009（日曆擁有者、授權模型、scope 與最小事件欄位）
 * 仍為 pending，正式 scope 由它決定；這裡只是把測試整合的預設值收到實際所需。
 * 下方的單元測試會解出 JWT claims 並比對這個字串，改動它就會讓測試轉紅——那是
 * 刻意的，scope 不該在沒人看到的情況下被放寬。
 */
export const CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar.events';
export const CALENDAR_AUTH_CLOUD_ADC = 'CLOUD_ADC';
export const CALENDAR_AUTH_SERVICE_ACCOUNT_JSON = 'SERVICE_ACCOUNT_JSON';
export const METADATA_TOKEN_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
/** A list of this day asks about the calendar only: it has no event of ours. */
const EMPTY_DAY = {
  timeMin: '2000-01-01T00:00:00.000Z',
  timeMax: '2000-01-02T00:00:00.000Z'
} as const;
const ETAG_PATTERN = /^"[\x21\x23-\x7e]*"$/u;
const API_BASE = 'https://www.googleapis.com/calendar/v3';
const DEFAULT_GOOGLE_HTTP_TIMEOUT_MS = 30_000;
const MAX_GOOGLE_HTTP_TIMEOUT_MS = 60_000;
const DEFAULT_CALENDAR_PROJECTION_TIMEOUT_MS = 90_000;
const MAX_CALENDAR_PROJECTION_TIMEOUT_MS =
  OUTBOX_LEASE_SECONDS * 1000 - OUTBOX_SETTLE_SAFETY_MARGIN_MS;
const MAX_ERROR_RESPONSE_BYTES = 65_536;
const RETRYABLE_CALENDAR_403_REASONS = new Set([
  'quotaExceeded',
  'rateLimitExceeded',
  'userRateLimitExceeded'
]);

type FetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  }
) => Promise<{
  status: number;
  text: () => Promise<string>;
}>;

export interface GoogleCalendarConfig {
  readonly calendarId: string;
  /**
   * 回傳有效的 OAuth access token；預設用服務帳號流程。可注入以利測試。
   * rejectedToken 是剛被 Google 以 401 拒絕的 token：不得再從快取回傳它。
   */
  readonly getAccessToken: (
    deadlineSignal?: AbortSignal,
    rejectedToken?: string
  ) => Promise<string>;
  /** 事件標題前綴與地址。 */
  readonly clinicName?: string;
  readonly clinicAddress?: string;
  /** 可注入的 HTTP，預設為全域 fetch。 */
  readonly fetchImpl?: FetchLike;
  /** 單一 HTTP 呼叫的 timeout；總投影時間另受 projectionTimeoutMs 約束。 */
  readonly requestTimeoutMs?: number;
  /**
   * token + insert + optional 409 patch 共用的總期限。最大值保留租約安全餘裕，
   * 避免第一個 worker 尚未完成時工作已被第二個 worker 重領。
   */
  readonly projectionTimeoutMs?: number;
}

function base64Url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

interface ServiceAccount {
  readonly client_email: string;
  readonly private_key: string;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validatedRequestTimeout(timeoutMs: number): number {
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > MAX_GOOGLE_HTTP_TIMEOUT_MS
  )
    throw new Error(
      `Google HTTP timeout must be an integer between 1 and ${MAX_GOOGLE_HTTP_TIMEOUT_MS} milliseconds.`
    );
  return timeoutMs;
}

function validatedProjectionTimeout(timeoutMs: number): number {
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > MAX_CALENDAR_PROJECTION_TIMEOUT_MS
  )
    throw new Error(
      `Calendar projection timeout must be an integer between 1 and ${MAX_CALENDAR_PROJECTION_TIMEOUT_MS} milliseconds so it stays below the worker lease.`
    );
  return timeoutMs;
}

function effectiveProjectionTimeout(
  configuredTimeoutMs: number,
  leaseTimeoutMs: number | undefined
): number {
  if (leaseTimeoutMs === undefined) return configuredTimeoutMs;
  if (!Number.isSafeInteger(leaseTimeoutMs) || leaseTimeoutMs < 1)
    throw new CalendarError(
      'Calendar projection skipped because the worker lease has no safe time remaining.',
      true
    );
  return Math.min(configuredTimeoutMs, leaseTimeoutMs);
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error('Operation aborted.');
}

/**
 * Passing a signal to an injected adapter is not enough to enforce a deadline:
 * a faulty adapter can ignore it. Race the operation as well, while retaining a
 * rejection handler so a late failure never becomes unhandled.
 */
function awaitWithAbort<T>(
  startOperation: () => Promise<T>,
  signal: AbortSignal
): Promise<T> {
  if (signal.aborted) return Promise.reject(abortReason(signal));
  let operation: Promise<T>;
  try {
    operation = startOperation();
  } catch (error) {
    return Promise.reject(
      error instanceof Error ? error : new Error('Operation failed.')
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    operation.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error('Operation failed.'));
      }
    );
  });
}

function requestSignal(
  timeoutMs: number,
  deadlineSignal?: AbortSignal
): AbortSignal {
  const requestTimeout = AbortSignal.timeout(timeoutMs);
  return deadlineSignal === undefined
    ? requestTimeout
    : AbortSignal.any([deadlineSignal, requestTimeout]);
}

function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status < 600);
}

function calendarErrorReason(raw: string): string | undefined {
  if (raw.length > MAX_ERROR_RESPONSE_BYTES) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    return undefined;
  const error = (parsed as { readonly error?: unknown }).error;
  if (typeof error !== 'object' || error === null || Array.isArray(error))
    return undefined;
  const errors = (error as { readonly errors?: unknown }).errors;
  if (!Array.isArray(errors)) return undefined;
  let firstReason: string | undefined;
  for (const detail of errors) {
    if (typeof detail !== 'object' || detail === null || Array.isArray(detail))
      continue;
    const reason = (detail as { readonly reason?: unknown }).reason;
    if (typeof reason !== 'string') continue;
    firstReason ??= reason;
    if (RETRYABLE_CALENDAR_403_REASONS.has(reason)) return reason;
  }
  return firstReason;
}

/** Whether the body of a 403 names a usage limit instead of a missing right. */
export function isCalendarUsageLimitBody(raw: string): boolean {
  return RETRYABLE_CALENDAR_403_REASONS.has(calendarErrorReason(raw) ?? '');
}

interface CalendarEventStatus {
  readonly present: boolean;
  readonly status?: string;
  /** Absent when the answer could not be read. */
  readonly repeats?: boolean;
  readonly etag?: string;
}

function hasRecurrence(event: Readonly<Record<string, unknown>>): boolean {
  const rules = event['recurrence'];
  return Array.isArray(rules) && rules.length > 0;
}

function calendarResponseEventStatus(raw: string): CalendarEventStatus {
  if (raw.trim() === '' || raw.length > MAX_ERROR_RESPONSE_BYTES) {
    return { present: false };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { present: false };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { present: false };
  }
  const record = parsed as Record<string, unknown>;
  const { etag } = record;
  const read = {
    repeats: hasRecurrence(record),
    ...(typeof etag === 'string' && ETAG_PATTERN.test(etag) ? { etag } : {})
  };
  if (!Object.hasOwn(record, 'status')) {
    return { present: false, ...read };
  }
  return typeof record['status'] === 'string'
    ? { present: true, status: record['status'], ...read }
    : { present: true, ...read };
}

function parseServiceAccount(serviceAccountJson: string): ServiceAccount {
  let parsed: unknown;
  try {
    parsed = JSON.parse(serviceAccountJson);
  } catch {
    throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON.');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON must be a JSON object.');

  const account = parsed as Partial<ServiceAccount> & {
    readonly type?: unknown;
    readonly token_uri?: unknown;
  };
  if (
    !isNonEmptyString(account.client_email) ||
    !/^[^@\s]+@[^@\s]+\.iam\.gserviceaccount\.com$/u.test(
      account.client_email.trim()
    )
  )
    throw new Error(
      'GOOGLE_SERVICE_ACCOUNT_JSON must contain a valid service-account client_email.'
    );
  if (
    !isNonEmptyString(account.private_key) ||
    !/^-----BEGIN PRIVATE KEY-----[\s\S]+-----END PRIVATE KEY-----\s*$/u.test(
      account.private_key
    )
  )
    throw new Error(
      'GOOGLE_SERVICE_ACCOUNT_JSON must contain a PKCS#8 private_key.'
    );
  try {
    if (createPrivateKey(account.private_key).asymmetricKeyType !== 'rsa')
      throw new Error('not-rsa');
  } catch {
    throw new Error(
      'GOOGLE_SERVICE_ACCOUNT_JSON private_key must be a valid RSA private key.'
    );
  }
  if (account.type !== undefined && account.type !== 'service_account')
    throw new Error(
      'GOOGLE_SERVICE_ACCOUNT_JSON type must be service_account when present.'
    );
  if (account.token_uri !== undefined && account.token_uri !== TOKEN_URL)
    throw new Error(
      'GOOGLE_SERVICE_ACCOUNT_JSON token_uri must use the official Google OAuth endpoint.'
    );

  return {
    client_email: account.client_email.trim(),
    private_key: account.private_key
  };
}

/**
 * 從服務帳號 JSON 建一個會快取 token 的取得器（RS256 JWT → OAuth token）。
 *
 * 金鑰只在記憶體中使用，簽出的 JWT 效期短（一小時），token 快取到過期前 60 秒。
 * 這裡刻意不把金鑰或 token 記進任何日誌。
 */
export function createServiceAccountTokenProvider(
  serviceAccountJson: string,
  fetchImpl: FetchLike = fetch,
  now: () => number = Date.now,
  requestTimeoutMs = DEFAULT_GOOGLE_HTTP_TIMEOUT_MS,
  /**
   * 要請求的 scope。預設是出站投影用的 `CALENDAR_SCOPE`。
   *
   * CAL-PILOT 的兩個身分需要各自不同的 scope——來源唯讀、目的地可寫——所以這裡
   * 必須可傳入。先前刻意不加這個參數（尚未有人需要），試辦工具接上來之後就需要了。
   */
  scope: string = CALENDAR_SCOPE
): (deadlineSignal?: AbortSignal) => Promise<string> {
  if (!isNonEmptyString(scope) || !scope.startsWith('https://'))
    throw new Error('OAuth scope must be an https Google scope URL.');
  const account = parseServiceAccount(serviceAccountJson);
  const timeoutMs = validatedRequestTimeout(requestTimeoutMs);

  let cached: { token: string; expiresAtMs: number } | undefined;

  return async (deadlineSignal?: AbortSignal, rejectedToken?: string) => {
    if (cached?.token === rejectedToken) cached = undefined;
    if (cached !== undefined && now() < cached.expiresAtMs) return cached.token;

    const issuedAt = Math.floor(now() / 1000);
    const expiresAt = issuedAt + 3600;
    const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = base64Url(
      JSON.stringify({
        iss: account.client_email,
        scope,
        aud: TOKEN_URL,
        iat: issuedAt,
        exp: expiresAt
      })
    );
    const signature = base64Url(
      createSign('RSA-SHA256')
        .update(`${header}.${claims}`)
        .sign(account.private_key)
    );
    const assertion = `${header}.${claims}.${signature}`;

    let response: Awaited<ReturnType<FetchLike>>;
    const signal = requestSignal(timeoutMs, deadlineSignal);
    try {
      response = await awaitWithAbort(
        () =>
          fetchImpl(TOKEN_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
              assertion
            }).toString(),
            signal
          }),
        signal
      );
    } catch {
      throw new CalendarError('Token exchange request failed.', true);
    }
    let raw: string;
    try {
      raw = await awaitWithAbort(() => response.text(), signal);
    } catch {
      throw new CalendarError('Token response could not be read.', true);
    }
    const parsed = parseOAuthTokenResponse(response.status, raw);
    cached = {
      token: parsed.token,
      expiresAtMs: now() + (parsed.expiresIn - 60) * 1000
    };
    return cached.token;
  };
}

function parseOAuthTokenResponse(
  status: number,
  raw: string
): { readonly token: string; readonly expiresIn: number } {
  if (status !== 200) {
    // 408／429／5xx 是暫時性；401／403 是登入或權限問題，修好後可重試；
    // 其餘 4xx 多半是 JWT、金鑰或 metadata 錯誤。
    const accessFault = status === 401 || status === 403;
    throw new CalendarError(
      `Token exchange failed (${status}).`,
      accessFault || isRetryableHttpStatus(status),
      accessFault
    );
  }
  if (raw.length > MAX_ERROR_RESPONSE_BYTES)
    throw new CalendarError('Token response was unexpectedly large.', false);
  let token: unknown;
  try {
    token = JSON.parse(raw);
  } catch {
    throw new CalendarError('Token response was not valid JSON.', false);
  }
  if (typeof token !== 'object' || token === null || Array.isArray(token))
    throw new CalendarError('Token response was not a JSON object.', false);
  const responseBody = token as {
    access_token?: unknown;
    expires_in?: unknown;
  };
  if (
    !isNonEmptyString(responseBody.access_token) ||
    responseBody.access_token.length > 16_384
  )
    throw new CalendarError(
      'Token response had an invalid access_token.',
      false
    );
  if (
    typeof responseBody.expires_in !== 'number' ||
    !Number.isInteger(responseBody.expires_in) ||
    responseBody.expires_in <= 60 ||
    responseBody.expires_in > 86_400
  )
    throw new CalendarError('Token response had invalid expires_in.', false);
  return {
    token: responseBody.access_token.trim(),
    expiresIn: responseBody.expires_in
  };
}

/**
 * A list response reduced to what the invariant check reads. An event with no
 * start time (all-day) keeps an empty one: it can never match a booking.
 */
export function parseCalendarEventPage(text: string): CalendarEventPage {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new CalendarError('Calendar list returned unreadable body.', false);
  }
  // A 200 that is not a list, or that carries an error, is never "no events".
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    Array.isArray(parsed) ||
    'error' in parsed
  )
    throw new CalendarError('Calendar list returned unreadable body.', false);
  const body = parsed as Record<string, unknown>;
  const items = body['items'] === undefined ? [] : body['items'];
  if (!Array.isArray(items))
    throw new CalendarError('Calendar list returned unreadable body.', false);
  const instant = (value: unknown): string => {
    const dateTime = (value as { dateTime?: unknown } | undefined)?.dateTime;
    const parsedMs = typeof dateTime === 'string' ? Date.parse(dateTime) : NaN;
    return Number.isFinite(parsedMs) ? new Date(parsedMs).toISOString() : '';
  };
  const events: InvariantEvent[] = items.map((item: unknown) => {
    const event = (item ?? {}) as Record<string, unknown>;
    const id = event['id'];
    if (typeof id !== 'string' || id === '')
      throw new CalendarError(
        'Calendar list returned an event with no id.',
        false
      );
    const markers = (
      event['extendedProperties'] as
        { private?: Record<string, unknown> } | undefined
    )?.private;
    const marker = (name: string): string | undefined => {
      const value = markers?.[name];
      return typeof value === 'string' && value !== '' ? value : undefined;
    };
    const linkId = marker(CALENDAR_LINK_PROPERTY);
    const role = marker(CALENDAR_ROLE_PROPERTY);
    const statusMarker = marker(CALENDAR_STATUS_PROPERTY);
    return {
      id,
      startsAt: instant(event['start']),
      endsAt: instant(event['end']),
      // Google leaves the field out for the default, which is busy.
      transparency:
        event['transparency'] === 'transparent' ? 'transparent' : 'opaque',
      ours: marker(CALENDAR_SOURCE_PROPERTY) === CALENDAR_PROJECTION_SOURCE,
      ...(linkId === undefined ? {} : { linkId }),
      ...(role === undefined ? {} : { role }),
      ...(statusMarker === undefined ? {} : { statusMarker })
    };
  });
  const next = body['nextPageToken'];
  return {
    events,
    ...(typeof next === 'string' && next !== '' ? { nextPageToken: next } : {})
  };
}

/**
 * Cloud Run / GCE metadata server ADC. No private-key JSON, no
 * GOOGLE_APPLICATION_CREDENTIALS file. Requests only CALENDAR_SCOPE.
 * Access tokens are never written to logs.
 */
export function createCloudAdcTokenProvider(
  fetchImpl: FetchLike = fetch,
  now: () => number = Date.now,
  requestTimeoutMs = DEFAULT_GOOGLE_HTTP_TIMEOUT_MS,
  scope: string = CALENDAR_SCOPE
): (deadlineSignal?: AbortSignal) => Promise<string> {
  if (!isNonEmptyString(scope) || !scope.startsWith('https://'))
    throw new Error('OAuth scope must be an https Google scope URL.');
  const timeoutMs = validatedRequestTimeout(requestTimeoutMs);
  const tokenUrl = `${METADATA_TOKEN_URL}?scopes=${encodeURIComponent(scope)}`;
  let cached: { token: string; expiresAtMs: number } | undefined;

  return async (deadlineSignal?: AbortSignal, rejectedToken?: string) => {
    if (cached?.token === rejectedToken) cached = undefined;
    if (cached !== undefined && now() < cached.expiresAtMs) return cached.token;

    let response: Awaited<ReturnType<FetchLike>>;
    const signal = requestSignal(timeoutMs, deadlineSignal);
    try {
      response = await awaitWithAbort(
        () =>
          fetchImpl(tokenUrl, {
            method: 'GET',
            headers: { 'Metadata-Flavor': 'Google' },
            signal
          }),
        signal
      );
    } catch {
      throw new CalendarError('Token exchange request failed.', true);
    }
    let raw: string;
    try {
      raw = await awaitWithAbort(() => response.text(), signal);
    } catch {
      throw new CalendarError('Token response could not be read.', true);
    }
    const parsed = parseOAuthTokenResponse(response.status, raw);
    cached = {
      token: parsed.token,
      expiresAtMs: now() + (parsed.expiresIn - 60) * 1000
    };
    return cached.token;
  };
}

export class GoogleCalendarClient
  implements CalendarPort, CalendarTakeoverPort, CalendarReadPort
{
  /** The one calendar this client writes to; takeover calls must name it. */
  public readonly calendarId: string;
  private readonly getAccessToken: GoogleCalendarConfig['getAccessToken'];
  private readonly clinicName: string;
  private readonly clinicAddress: string;
  private readonly fetchImpl: FetchLike;
  private readonly requestTimeoutMs: number;
  private readonly projectionTimeoutMs: number;

  public constructor(config: GoogleCalendarConfig) {
    this.calendarId = config.calendarId;
    this.getAccessToken = config.getAccessToken;
    this.clinicName = config.clinicName ?? DEFAULT_CLINIC_NAME;
    this.clinicAddress = config.clinicAddress ?? DEFAULT_CLINIC_ADDRESS;
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.requestTimeoutMs = validatedRequestTimeout(
      config.requestTimeoutMs ?? DEFAULT_GOOGLE_HTTP_TIMEOUT_MS
    );
    this.projectionTimeoutMs = validatedProjectionTimeout(
      config.projectionTimeoutMs ?? DEFAULT_CALENDAR_PROJECTION_TIMEOUT_MS
    );
  }

  public async ready(deadlineSignal?: AbortSignal): Promise<void> {
    const token = await this.getAccessToken(deadlineSignal);
    if (!isNonEmptyString(token))
      throw new CalendarError('Calendar access token was empty.', false);
  }

  public async project(
    request: CalendarProjectionRequest,
    options: CalendarProjectionOptions = {}
  ): Promise<void> {
    const timeoutMs = effectiveProjectionTimeout(
      this.projectionTimeoutMs,
      options.timeoutMs
    );
    const configuredSignal = AbortSignal.timeout(timeoutMs);
    const deadlineSignal =
      options.signal === undefined
        ? configuredSignal
        : AbortSignal.any([options.signal, configuredSignal]);
    let token: string;
    try {
      token = await awaitWithAbort(
        () => this.getAccessToken(deadlineSignal),
        deadlineSignal
      );
    } catch (error) {
      if (deadlineSignal.aborted && !(error instanceof CalendarError))
        throw new CalendarError('Calendar projection deadline exceeded.', true);
      throw error;
    }
    if (request.action === 'cancel')
      return this.cancel(request, token, deadlineSignal);
    return this.upsert(
      request,
      token,
      deadlineSignal,
      options.allowConflictFallback ?? true
    );
  }

  /**
   * Clinic projection body: operational allowlist plus loop-prevention
   * markers. The optional approved title is only wired by the dedicated C1
   * appointment test worker; sensitive fields outside ADR-0002 stay off-wire.
   */
  private eventBody(
    request: CalendarProjectionRequest,
    restore = false
  ): string {
    const body =
      request.role === 'history'
        ? buildClinicRescheduledEventBody({
            eventId: request.idempotencyKey,
            bookingKind: request.bookingKind,
            startsAt: request.startsAt,
            endsAt: request.endsAt,
            colorId: request.colorId,
            clinicName: this.clinicName,
            clinicAddress: this.clinicAddress,
            correlationId: request.correlationId,
            ...(request.title === undefined ? {} : { title: request.title })
          })
        : buildClinicCalendarEventBody({
            eventId: request.idempotencyKey,
            appointmentId: request.appointmentId,
            appointmentStatus: request.appointmentStatus,
            bookingKind: request.bookingKind,
            startsAt: request.startsAt,
            endsAt: request.endsAt,
            colorId: request.colorId,
            transparency: request.transparency,
            clinicName: this.clinicName,
            clinicAddress: this.clinicAddress,
            correlationId: request.correlationId,
            ...(request.title === undefined ? {} : { title: request.title })
          });
    assertClinicCalendarPayloadAllowlist(
      body as unknown as Record<string, unknown>
    );
    // The restore is a PATCH, which merges: clear a `date` left by an event
    // that staff turned into an all-day one.
    return restore
      ? JSON.stringify({
          ...body,
          start: { ...body.start, date: null },
          end: { ...body.end, date: null },
          status: 'confirmed'
        })
      : JSON.stringify(body);
  }

  /** The URL of a write. Google must never mail guests about our changes. */
  private writeUrl(...segments: string[]): string {
    return `${API_BASE}/calendars/${encodeURIComponent(this.calendarId)}/events${segments
      .map((segment) => `/${encodeURIComponent(segment)}`)
      .join('')}?sendUpdates=none`;
  }

  private async upsert(
    request: CalendarProjectionRequest,
    token: string,
    deadlineSignal: AbortSignal,
    allowConflictFallback = true
  ): Promise<void> {
    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    };
    const { expected } = request;
    // An event that is there is changed, not inserted. Google inserts only what
    // it does not have, which is all that can guard a new one.
    const insert =
      expected === undefined || expected === 'absent'
        ? await this.call(
            this.writeUrl(),
            {
              method: 'POST',
              headers,
              body: this.eventBody(request, false)
            },
            deadlineSignal,
            true
          )
        : undefined;
    if (insert?.ok) {
      if (
        insert.eventStatus?.present &&
        insert.eventStatus.status !== 'confirmed'
      ) {
        throw new CalendarError(
          'Calendar insert returned non-confirmed event status.',
          false
        );
      }
      return;
    }
    // 409＝事件已存在（Google 明說無法保證偵測 ID 衝突，故不得當失敗）：
    // 改為 patch 更新同一個事件並明確帶回 status=confirmed，避免殘留 cancelled。
    // Somebody made it since it was read. When Google still does not find it, it
    // is a deleted one, which only an update brings back.
    if (
      insert?.status === 409 &&
      expected === 'absent' &&
      (await this.fetchEvent(
        this.calendarId,
        request.idempotencyKey,
        { signal: deadlineSignal },
        true
      )) !== undefined
    )
      throw new CalendarChangedError();
    if (insert === undefined || insert.status === 409) {
      if (!allowConflictFallback) {
        throw new CalendarError(
          'Calendar insert conflicted with an existing or cancelled event (409).',
          false
        );
      }
      let version = typeof expected === 'object' ? expected.etag : undefined;
      const update = async (body: string) => {
        const response = await this.call(
          this.writeUrl(request.idempotencyKey),
          {
            method: 'PATCH',
            headers: {
              ...headers,
              ...(version === undefined ? {} : { 'If-Match': version })
            },
            body
          },
          deadlineSignal,
          true
        );
        if (
          response.status === 412 ||
          // It was there when it was read.
          (version !== undefined && [404, 410].includes(response.status))
        )
          throw new CalendarChangedError();
        // What a second update of the same event is about.
        if (version !== undefined) version = response.eventStatus?.etag;
        if (!response.ok || response.eventStatus?.repeats !== undefined)
          return response;
        // Google took it, but nothing says whether the event repeats. It is read
        // first: staff may have changed it since, and writing the same again
        // would undo that before anybody is asked. One that they deleted needs
        // no second write.
        const event = await this.findEvent(
          this.calendarId,
          request.idempotencyKey,
          { signal: deadlineSignal },
          true
        );
        if (event !== undefined && event['id'] !== request.idempotencyKey)
          throw new CalendarError(
            'Calendar patch response could not be read.',
            true
          );
        const etag = event?.['etag'];
        if (typeof expected === 'object' && typeof etag === 'string')
          version = etag;
        return {
          ...response,
          eventStatus: {
            present: false,
            repeats:
              event !== undefined &&
              event['status'] !== 'cancelled' &&
              hasRecurrence(event)
          }
        };
      };
      let patch = await update(this.eventBody(request, true));
      // It leaves the rule of an event that staff made repeat. Google does not
      // say what null does to one without a rule, so only such an event gets it.
      if (patch.ok && patch.eventStatus?.repeats === true) {
        if (typeof expected === 'object' && version === undefined)
          throw new CalendarChangedError();
        patch = await update(JSON.stringify({ recurrence: null }));
      }
      if (patch.ok) {
        if (
          patch.eventStatus?.present &&
          patch.eventStatus.status !== 'confirmed'
        ) {
          throw new CalendarError(
            'Calendar patch returned non-confirmed event status.',
            false
          );
        }
        if (patch.eventStatus?.repeats === true)
          throw new CalendarError(
            'Calendar patch left the event repeating.',
            false
          );
        return;
      }
      throw this.toError('patch', patch.status, patch.reason);
    }
    throw this.toError('insert', insert.status, insert.reason);
  }

  private async cancel(
    request: CalendarProjectionRequest,
    token: string,
    deadlineSignal: AbortSignal
  ): Promise<void> {
    const { expected } = request;
    const remove = () =>
      this.call(
        this.writeUrl(request.idempotencyKey),
        {
          method: 'DELETE',
          headers: {
            Authorization: `Bearer ${token}`,
            ...(typeof expected === 'object'
              ? { 'If-Match': expected.etag }
              : {})
          }
        },
        deadlineSignal
      );
    let response = expected === 'absent' ? undefined : await remove();
    // A removal that counts as done is never tried again, so one 404 is not enough.
    if (response === undefined || response.status === 404) {
      await this.assertCalendarFound({ signal: deadlineSignal });
      response = await remove();
    }
    if (response.status === 412) throw new CalendarChangedError();
    // 410，或列得到日曆之後仍是 404＝事件早就不在：目標狀態（該時段清空）已達成，視為成功。
    if (response.ok || response.status === 404 || response.status === 410)
      return;
    throw this.toError('delete', response.status, response.reason);
  }

  /**
   * A 404 names an event that is gone and a calendar that Google does not show
   * us alike (https://developers.google.com/workspace/calendar/api/guides/errors).
   * Throws while it is the calendar: the job is tried again and the batch stops.
   */
  private async assertCalendarFound(
    options: CalendarProjectionOptions
  ): Promise<void> {
    await this.listOurEvents({ ...EMPTY_DAY, maxResults: 1 }, options);
  }

  // --- Takeover of a hand-made event (see calendar-takeover.ts) ---

  /**
   * On `not_found` the booking gives the event up for good. An event deleted
   * lately is read as `cancelled` and costs no further read.
   */
  public async getEvent(
    calendarId: string,
    eventId: string,
    options: CalendarProjectionOptions = {}
  ): Promise<TakeoverGetResult> {
    const event = await this.findEvent(calendarId, eventId, options);
    if (event === undefined || event['status'] === 'cancelled')
      return { kind: 'not_found' };
    const etag = event['etag'];
    if (typeof etag !== 'string' || !ETAG_PATTERN.test(etag))
      throw new CalendarError('Calendar get returned no usable etag.', false);
    const start = event['start'] as { date?: unknown } | undefined;
    const privateRaw = (
      event['extendedProperties'] as { private?: unknown } | undefined
    )?.private;
    const privateMarkers: Record<string, string> = {};
    if (typeof privateRaw === 'object' && privateRaw !== null)
      for (const [key, value] of Object.entries(privateRaw))
        if (typeof value === 'string') privateMarkers[key] = value;
    return {
      kind: 'found',
      etag,
      recurring:
        event['recurrence'] !== undefined ||
        event['recurringEventId'] !== undefined,
      allDay: start?.date !== undefined,
      privateMarkers
    };
  }

  /**
   * One event as Google has it now, read only. A deleted event may come without
   * a version, and one that Google does not know counts as deleted. An answer
   * that says neither is worth another attempt, like any other failure.
   */
  public async readEventState(
    eventId: string,
    options: CalendarProjectionOptions = {}
  ): Promise<CalendarEventState> {
    const event = await this.fetchEvent(
      this.calendarId,
      eventId,
      options,
      true
    );
    return event === undefined
      ? { id: eventId, status: 'cancelled' }
      : this.eventState(event, eventId);
  }

  /**
   * As `readEventState`, but undefined when Google does not find the event.
   * That may still be about the calendar, unless it `mustBeGone`.
   */
  public async findEventState(
    eventId: string,
    options: CalendarProjectionOptions = {},
    mustBeGone = false
  ): Promise<CalendarEventState | undefined> {
    const event = await (mustBeGone
      ? this.findEvent(this.calendarId, eventId, options, true)
      : this.fetchEvent(this.calendarId, eventId, options, true));
    return event === undefined ? undefined : this.eventState(event, eventId);
  }

  private eventState(
    event: Readonly<Record<string, unknown>>,
    eventId: string
  ): CalendarEventState {
    const { id, status, etag, updated, start, end, extendedProperties } = event;
    const version =
      typeof etag === 'string' && etag.trim() !== '' ? etag : undefined;
    if (
      id !== eventId ||
      typeof status !== 'string' ||
      (version === undefined && status !== 'cancelled')
    )
      throw new CalendarError('Calendar get returned unreadable body.', true);
    return {
      id,
      status,
      ...(version === undefined ? {} : { etag: version }),
      ...(typeof updated === 'string' ? { updated } : {}),
      ...({ start, end, extendedProperties } as Pick<
        CalendarEventState,
        'start' | 'end' | 'extendedProperties'
      >)
    };
  }

  /**
   * As `fetchEvent`, but one 404 is not enough: only when Google finds the
   * calendar at that moment, and then still not the event, is that one gone.
   */
  private async findEvent(
    calendarId: string,
    eventId: string,
    options: CalendarProjectionOptions,
    retryUnreadable = false
  ): Promise<Readonly<Record<string, unknown>> | undefined> {
    const read = () =>
      this.fetchEvent(calendarId, eventId, options, retryUnreadable);
    const event = await read();
    if (event !== undefined) return event;
    await this.assertCalendarFound(options);
    return read();
  }

  /** The body of one event; undefined when Google does not know the event. */
  private async fetchEvent(
    calendarId: string,
    eventId: string,
    options: CalendarProjectionOptions,
    retryUnreadable = false
  ): Promise<Readonly<Record<string, unknown>> | undefined> {
    const response = await this.takeoverRequest(
      calendarId,
      eventId,
      { method: 'GET' },
      options
    );
    if (response.status === 404 || response.status === 410) return undefined;
    if (response.status < 200 || response.status >= 300)
      throw this.toError('get', response.status, response.reason);
    let parsed: unknown;
    try {
      parsed = JSON.parse(response.text);
    } catch {
      throw new CalendarError(
        'Calendar get returned unreadable body.',
        retryUnreadable
      );
    }
    return (
      typeof parsed === 'object' && parsed !== null ? parsed : {}
    ) as Record<string, unknown>;
  }

  /** For a write that got a 404: throws when the event is there all the same. */
  private async assertEventGone(
    calendarId: string,
    eventId: string,
    options: CalendarProjectionOptions
  ): Promise<void> {
    const { kind } = await this.getEvent(calendarId, eventId, options);
    if (kind === 'found')
      throw new CalendarError('Calendar did not find an event it has.', true);
  }

  /**
   * One page of the events that carry our source marker, read only. Titles and
   * guests are not asked for: only the time, the free flag and our markers.
   */
  public async listOurEvents(
    input: {
      readonly timeMin: string;
      readonly timeMax: string;
      readonly pageToken?: string;
      readonly maxResults: number;
    },
    options: CalendarProjectionOptions = {}
  ): Promise<CalendarEventPage> {
    const query = new URLSearchParams({
      singleEvents: 'true',
      showDeleted: 'false',
      maxResults: String(input.maxResults),
      timeMin: input.timeMin,
      timeMax: input.timeMax,
      privateExtendedProperty: `${CALENDAR_SOURCE_PROPERTY}=${CALENDAR_PROJECTION_SOURCE}`,
      fields:
        'nextPageToken,items(id,start,end,transparency,extendedProperties/private)'
    });
    if (input.pageToken !== undefined) query.set('pageToken', input.pageToken);
    const response = await this.request(
      `${API_BASE}/calendars/${encodeURIComponent(this.calendarId)}/events?${query.toString()}`,
      { method: 'GET' },
      options
    );
    if (response.status < 200 || response.status >= 300)
      throw this.toError('list', response.status, response.reason);
    return parseCalendarEventPage(response.text);
  }

  public async patchTakenOverEvent(
    calendarId: string,
    eventId: string,
    body: Readonly<Record<string, unknown>>,
    ifMatchEtag: string,
    options: CalendarProjectionOptions = {}
  ): Promise<TakeoverPatchResult> {
    // Taking an event over clears its files and its video call. The body may
    // say nothing else about them.
    const { attachments = [], conferenceData = null, ...rest } = body;
    try {
      if (
        !Array.isArray(attachments) ||
        attachments.length > 0 ||
        conferenceData !== null
      )
        throw new Error('Files and calls are not part of the allowlist.');
      assertClinicCalendarPayloadAllowlist(rest);
    } catch {
      throw new CalendarError(
        'Calendar patch body is outside the event allowlist.',
        false
      );
    }
    const response = await this.takeoverRequest(
      calendarId,
      eventId,
      { method: 'PATCH', ifMatchEtag, body: JSON.stringify(body) },
      options
    );
    if (response.status === 412) return { kind: 'precondition_failed' };
    if (response.status === 404)
      await this.assertEventGone(calendarId, eventId, options);
    if (response.status === 404 || response.status === 410)
      return { kind: 'not_found' };
    if (response.status === 403 && !this.isRetryable403(response.reason))
      return { kind: 'forbidden' };
    if (response.status < 200 || response.status >= 300)
      throw this.toError('patch', response.status, response.reason);
    let etag: unknown;
    try {
      etag = (JSON.parse(response.text) as { etag?: unknown }).etag;
    } catch {
      etag = undefined;
    }
    if (typeof etag !== 'string' || !ETAG_PATTERN.test(etag))
      throw new CalendarError('Calendar patch returned no usable etag.', false);
    return { kind: 'patched', etag };
  }

  /** Conditional delete. A 412 is never retried without If-Match. */
  public async deleteTakenOverEvent(
    calendarId: string,
    eventId: string,
    ifMatchEtag: string,
    options: CalendarProjectionOptions = {}
  ): Promise<TakeoverDeleteResult> {
    const response = await this.takeoverRequest(
      calendarId,
      eventId,
      { method: 'DELETE', ifMatchEtag },
      options
    );
    if (response.status === 412) return { kind: 'precondition_failed' };
    if (response.status === 404)
      await this.assertEventGone(calendarId, eventId, options);
    if (response.status === 404 || response.status === 410)
      return { kind: 'gone' };
    if (response.status === 403 && !this.isRetryable403(response.reason))
      return { kind: 'forbidden' };
    if (response.status < 200 || response.status >= 300)
      throw this.toError('delete', response.status, response.reason);
    return { kind: 'deleted' };
  }

  private isRetryable403(reason: string | undefined): boolean {
    return reason !== undefined && RETRYABLE_CALENDAR_403_REASONS.has(reason);
  }

  private async takeoverRequest(
    calendarId: string,
    eventId: string,
    init: { method: string; ifMatchEtag?: string; body?: string },
    options: CalendarProjectionOptions
  ): Promise<{ status: number; text: string; reason?: string }> {
    if (calendarId !== this.calendarId)
      throw new CalendarError('Calendar is not the configured one.', false);
    if (eventId.trim() === '')
      throw new CalendarError('Calendar event id is missing.', false);
    if (init.ifMatchEtag !== undefined && !ETAG_PATTERN.test(init.ifMatchEtag))
      throw new CalendarError('Calendar event version is unavailable.', false);
    // Never let Google mail guests about a change we make (a write only). It
    // ignores what an update says about files and calls unless told so:
    // https://developers.google.com/workspace/calendar/api/v3/reference/events/patch
    const url = `${API_BASE}/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}${
      init.method === 'GET'
        ? ''
        : `?sendUpdates=none${init.method === 'PATCH' ? '&conferenceDataVersion=1&supportsAttachments=true' : ''}`
    }`;
    return this.request(url, init, options);
  }

  /** One authorised call to the Calendar API with the shared timeouts. */
  private async request(
    url: string,
    init: { method: string; ifMatchEtag?: string; body?: string },
    options: CalendarProjectionOptions = {}
  ): Promise<{ status: number; text: string; reason?: string }> {
    // The outbox's own deadline (the worker lease) bounds every takeover call,
    // as it does the ordinary projection.
    const configuredSignal = AbortSignal.timeout(
      effectiveProjectionTimeout(this.projectionTimeoutMs, options.timeoutMs)
    );
    const deadlineSignal =
      options.signal === undefined
        ? configuredSignal
        : AbortSignal.any([options.signal, configuredSignal]);
    let token: string;
    try {
      token = await awaitWithAbort(
        () => this.getAccessToken(deadlineSignal),
        deadlineSignal
      );
    } catch (error) {
      if (deadlineSignal.aborted && !(error instanceof CalendarError))
        throw new CalendarError('Calendar request deadline exceeded.', true);
      throw error;
    }
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`
    };
    if (init.body !== undefined) headers['Content-Type'] = 'application/json';
    if (init.ifMatchEtag !== undefined) headers['If-Match'] = init.ifMatchEtag;
    const signal = requestSignal(this.requestTimeoutMs, deadlineSignal);
    try {
      const response = await this.send(
        url,
        {
          method: init.method,
          headers,
          ...(init.body === undefined ? {} : { body: init.body })
        },
        deadlineSignal,
        signal
      );
      const needsBody =
        response.status === 403 ||
        (response.status >= 200 && response.status < 300);
      const text = needsBody
        ? await awaitWithAbort(() => response.text(), signal)
        : '';
      const reason =
        response.status === 403 ? calendarErrorReason(text) : undefined;
      return {
        status: response.status,
        text,
        ...(reason === undefined ? {} : { reason })
      };
    } catch (error) {
      if (error instanceof CalendarError) throw error;
      // A failed PATCH/DELETE may or may not have been applied. Retrying is
      // safe: the worker reads the event first, recognises its own marker and
      // writes with the etag it just read, so a rerun is never a blind write.
      throw new CalendarError('Calendar request failed.', true);
    }
  }

  /** One request; a 401 drops the cached token and is retried once. */
  private async send(
    url: string,
    init: { method: string; headers: Record<string, string>; body?: string },
    deadlineSignal: AbortSignal,
    signal: AbortSignal
  ): ReturnType<FetchLike> {
    const attempt = (headers: Record<string, string>) =>
      awaitWithAbort(
        () => this.fetchImpl(url, { ...init, headers, signal }),
        signal
      );
    const response = await attempt(init.headers);
    if (response.status !== 401) return response;
    const rejected = init.headers['Authorization']?.slice('Bearer '.length);
    const token = await awaitWithAbort(
      () => this.getAccessToken(deadlineSignal, rejected),
      signal
    );
    return attempt({ ...init.headers, Authorization: `Bearer ${token}` });
  }

  private async call(
    url: string,
    init: { method: string; headers: Record<string, string>; body?: string },
    deadlineSignal: AbortSignal,
    inspectEventStatus = false
  ): Promise<{
    ok: boolean;
    status: number;
    reason?: string;
    eventStatus?: CalendarEventStatus;
  }> {
    const signal = requestSignal(this.requestTimeoutMs, deadlineSignal);
    try {
      const response = await this.send(url, init, deadlineSignal, signal);
      const ok = response.status >= 200 && response.status < 300;
      let reason: string | undefined;
      let eventStatus: CalendarEventStatus | undefined;
      if (response.status === 403) {
        reason = calendarErrorReason(
          await awaitWithAbort(() => response.text(), signal)
        );
      } else if (ok && inspectEventStatus) {
        eventStatus = calendarResponseEventStatus(
          await awaitWithAbort(() => response.text(), signal)
        );
      }
      return {
        ok,
        status: response.status,
        ...(reason === undefined ? {} : { reason }),
        ...(eventStatus === undefined ? {} : { eventStatus })
      };
    } catch (error) {
      // A token refresh failure keeps its own classification.
      if (error instanceof CalendarError) throw error;
      // 網路層錯誤（連線中斷、逾時）屬暫時性；不回傳底層訊息，避免 URL 或
      // adapter 細節進入 outbox 的 lastError。
      throw new CalendarError('Calendar request failed.', true);
    }
  }

  /**
   * HTTP 狀態碼 → 可重試與否。
   *
   * 可重試：408／429、5xx，以及 Google 在 403 本文中明確標成
   * userRateLimitExceeded／rateLimitExceeded／quotaExceeded 的配額錯誤。
   * 401 與一般 403（登入或權限）、新增與列表的 404（找不到整本日曆）也可重試，並標為
   * 整本日曆的問題。409 之後更新的 404 只算可重試：不知道不見的是事件還是日曆。
   * 不可重試：400／422（請求本身有問題）與其餘 4xx。逾時與連線錯誤在
   * `call` 已歸為可重試。
   */
  private toError(
    operation: string,
    status: number,
    reason?: string
  ): CalendarError {
    const transient =
      isRetryableHttpStatus(status) ||
      (status === 403 && this.isRetryable403(reason)) ||
      // Something is gone since the 409; the next attempt starts with the insert.
      (status === 404 && operation === 'patch');
    const accessFault =
      !transient &&
      (status === 401 ||
        status === 403 ||
        // An insert and a list name nothing but the calendar.
        (status === 404 && ['insert', 'list'].includes(operation)));
    return new CalendarError(
      `Calendar ${operation} failed (${status}).`,
      transient || accessFault,
      // This reason is about one event, not the whole calendar.
      accessFault && reason !== 'forbiddenForNonOrganizer'
    );
  }
}

export type GoogleCalendarAuthMode =
  typeof CALENDAR_AUTH_CLOUD_ADC | typeof CALENDAR_AUTH_SERVICE_ACCOUNT_JSON;

export function resolveGoogleCalendarAuthMode(
  env: Record<string, string | undefined>
): GoogleCalendarAuthMode | 'disabled' {
  const mode = env['GOOGLE_CALENDAR_INTEGRATION_MODE']?.trim();
  if (mode === undefined || mode === '' || mode === 'disabled')
    return 'disabled';
  const explicit = env['GOOGLE_CALENDAR_AUTH']?.trim();
  if (
    explicit === CALENDAR_AUTH_CLOUD_ADC ||
    explicit === CALENDAR_AUTH_SERVICE_ACCOUNT_JSON
  ) {
    return explicit;
  }
  if (explicit !== undefined && explicit !== '') {
    throw new Error(
      'GOOGLE_CALENDAR_AUTH must be CLOUD_ADC or SERVICE_ACCOUNT_JSON.'
    );
  }
  if (isNonEmptyString(env['GOOGLE_SERVICE_ACCOUNT_JSON']?.trim())) {
    return CALENDAR_AUTH_SERVICE_ACCOUNT_JSON;
  }
  throw new Error(
    'Google Calendar test integration requires GOOGLE_CALENDAR_AUTH=CLOUD_ADC or GOOGLE_SERVICE_ACCOUNT_JSON.'
  );
}

/**
 * 依環境選擇日曆用戶端。
 *
 * 完全沒有整合設定時才回傳 `InMemoryCalendar`，讓本機開發與測試不會意外對外
 * 呼叫。真實測試整合必須明確設為 `test`。Stage F Cloud Run 走 CLOUD_ADC；
 * 本機測試可走服務帳號 JSON。半套設定或未知模式一律啟動失敗。
 */
export function createCalendarPort(
  env: Record<string, string | undefined> = process.env
): CalendarPort {
  const mode = env['GOOGLE_CALENDAR_INTEGRATION_MODE']?.trim();
  const calendarId = env['GOOGLE_CALENDAR_ID']?.trim();
  const serviceAccountJson = env['GOOGLE_SERVICE_ACCOUNT_JSON']?.trim();
  const applicationCredentials = env['GOOGLE_APPLICATION_CREDENTIALS']?.trim();
  const hasCalendarId = isNonEmptyString(calendarId);
  const hasServiceAccount = isNonEmptyString(serviceAccountJson);
  const hasCredentials = hasCalendarId || hasServiceAccount;

  if (mode === undefined || mode === '' || mode === 'disabled') {
    if (hasCredentials)
      throw new Error(
        'Google Calendar credentials are set while GOOGLE_CALENDAR_INTEGRATION_MODE is disabled.'
      );
    return new InMemoryCalendar();
  }
  if (mode !== 'test')
    throw new Error(
      'GOOGLE_CALENDAR_INTEGRATION_MODE must be disabled or test.'
    );

  const authMode = resolveGoogleCalendarAuthMode(env);
  if (authMode === 'disabled') {
    throw new Error(
      'GOOGLE_CALENDAR_INTEGRATION_MODE must be disabled or test.'
    );
  }
  if (!hasCalendarId)
    throw new Error(
      'Google Calendar test integration requires GOOGLE_CALENDAR_ID.'
    );

  if (authMode === CALENDAR_AUTH_CLOUD_ADC) {
    if (hasServiceAccount)
      throw new Error(
        'GOOGLE_CALENDAR_AUTH=CLOUD_ADC forbids GOOGLE_SERVICE_ACCOUNT_JSON; use the attached Cloud Run identity.'
      );
    if (isNonEmptyString(applicationCredentials))
      throw new Error(
        'GOOGLE_CALENDAR_AUTH=CLOUD_ADC forbids GOOGLE_APPLICATION_CREDENTIALS; do not mount a private key file.'
      );
    return new GoogleCalendarClient({
      calendarId,
      getAccessToken: createCloudAdcTokenProvider()
    });
  }

  if (!hasServiceAccount)
    throw new Error(
      'Google Calendar SERVICE_ACCOUNT_JSON auth requires both GOOGLE_CALENDAR_ID and GOOGLE_SERVICE_ACCOUNT_JSON.'
    );

  return new GoogleCalendarClient({
    calendarId,
    getAccessToken: createServiceAccountTokenProvider(serviceAccountJson)
  });
}
