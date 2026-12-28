import type { InvariantEvent } from '@beauessence/domain/calendar-invariants.node';
import {
  assertUtcTimestamp,
  isCalendarEventId,
  type CalendarTransparency,
  type ExternalCalendarProjectionEvent,
  SLOT_DURATION_MINUTES,
  type OutboxTraceContext
} from '@beauessence/domain';

/**
 * 外部日曆的邊界。
 *
 * worker 只認識這個介面，不認識 Google。階段 C 接上真實 Calendar 時只換實作，
 * 重試、退避、死信與冪等的行為完全不動——那些已在本機用假實作驗證過。
 *
 * ## 對應到 Google Calendar API 的哪些呼叫
 *
 * | 這裡的 action | 真實實作 | 已存在／已刪除時 |
 * | --- | --- | --- |
 * | `upsert` | `events.insert`（自訂 ID）；回 409 就改 `events.patch` | 409 = 事件已存在 → **視為成功**後續更新 |
 * | `cancel` | `events.delete`（只用於永久刪除、封存與回診提醒；預約取消與未到是 `upsert` 成空閒事件） | 410 = 早就沒了 → **視為成功**；404 要先列得到日曆，再刪一次還是 404 才算 |
 *
 * 帶 `expected` 時改為：更新與刪除指名版本，不一樣就不寫；沒有的事件只新增。
 *
 * 為什麼是 upsert 而不是分開的 create／update：worker 手上只有預約狀態，
 * 無法知道日曆那一側到底有沒有這個事件（Google 明說無法保證偵測 ID 衝突）。
 * 「先 insert，撞到就 patch」是官方建議的寫法，也讓重試永遠安全。
 */

export type CalendarAction = 'upsert' | 'cancel';

/**
 * 診所端日曆事件的長度，與時段網格同一個來源（`SLOT_DURATION_MINUTES`，30 分）。
 *
 * 取代 2026-07-22 指定的 1 小時（登記簿 OWNER-ANSWERS-2026-12-17）。只影響
 * 之後新增或更新的事件；既有的 1 小時事件不回頭改。同步比對只看開始時間，
 * 不看結束時間（`planCalendarInboundDetection`），所以舊事件不會變成待審候選。
 * 患者自己的行事曆只標記開始時間，不佔區間——見
 * `apps/web/public/modules/calendar-export.js`。
 */
export const CLINIC_EVENT_MINUTES = SLOT_DURATION_MINUTES;

/**
 * 事件顏色。Google Calendar API 用 `colorId`（字串數字），`11` 是番茄紅、
 * `10` 是羅勒綠。診所端採綠色與品牌一致；紅色在多數行事曆語彙裡代表取消。
 * 真實用戶端接上時把這個值填進 `events.insert` 的 `colorId`。
 */
export const CLINIC_EVENT_COLOR_ID = '10';

/** Shown on every clinic event, unless the client is configured otherwise. */
export const DEFAULT_CLINIC_NAME = '一森渼診所';
export const DEFAULT_CLINIC_ADDRESS = '臺北市松山區光復北路112號2樓';

/** 依開始時間推算診所端事件的結束時間。 */
export function clinicEventEnd(startsAt: string): string {
  assertUtcTimestamp(startsAt, 'startsAt');
  return new Date(
    Date.parse(startsAt) + CLINIC_EVENT_MINUTES * 60_000
  ).toISOString();
}

export interface CalendarProjectionRequest extends OutboxTraceContext {
  /**
   * 固定的冪等鍵，直接作為 Google Calendar 的 event ID：同一鍵重送不得產生
   * 第二個事件。格式受限（base32hex），一律由
   * `@beauessence/domain` 的 `calendar-event-id.ts` 產生。
   */
  readonly idempotencyKey: string;
  /** 要對日曆做什麼；由 worker 依預約狀態決定。 */
  readonly action: CalendarAction;
  readonly appointmentId: string;
  readonly appointmentStatus: string;
  readonly startsAt: string;
  /** 診所端事件的結束時間（開始 + `CLINIC_EVENT_MINUTES`）。 */
  readonly endsAt: string;
  readonly bookingKind: string;
  /** Optional, ADR-0002-approved title for the dedicated appointment test calendar. */
  readonly title?: string;
  /** 傳給 Google 的 `colorId`。 */
  readonly colorId: string;
  /** 寫入一律明確帶；取消、未到與「改期」事件為 `transparent`（空閒）。 */
  readonly transparency: CalendarTransparency;
  /**
   * `history`：改期時留在原時段的「改期」事件，與預約本體是不同的事件，
   * 不帶預約連結鍵。省略即預約本體。
   */
  readonly role?: 'history';
  /**
   * What the event was when it was read for this write. The write is refused
   * (`CalendarChangedError`) when it is something else by now. Without it the
   * write is made whatever the event is.
   */
  readonly expected?: ExpectedCalendarEvent;
}

/** `absent`: Google has no such event. */
export type ExpectedCalendarEvent = 'absent' | { readonly etag: string };

export interface CalendarProjectionOptions {
  /**
   * Maximum wall-clock budget remaining from the worker's current lease.
   * Adapters must use the smaller of this value and their own configured limit.
   */
  readonly timeoutMs?: number;
  /** Starts at the processor boundary so pre-adapter overhead also consumes it. */
  readonly signal?: AbortSignal;
  /**
   * When false, an HTTP 409 conflict on upsert fails closed instead of
   * falling back to PATCH. Used by fresh-write smoke probes so remnants
   * cannot masquerade as a new write.
   */
  readonly allowConflictFallback?: boolean;
}

/** One event as Google has it. A deleted one may come without a version. */
export type CalendarEventState = ExternalCalendarProjectionEvent & {
  readonly etag?: string;
  /** When it was changed last, by anybody. */
  readonly updated?: string;
};

export interface CalendarPort {
  /**
   * 套用一次投影。實作必須以 idempotencyKey 去重，重試 N 次仍只有一個事件。
   *
   * 丟出的錯誤若帶 `retryable === false`，worker 會直接送進死信而不重試。
   */
  project(
    request: CalendarProjectionRequest,
    options?: CalendarProjectionOptions
  ): Promise<void>;
  /**
   * Fail-closed readiness probe. Cloud Calendar adapters must prove that
   * config/token access works without logging the token. In-memory adapters
   * resolve immediately.
   */
  ready(deadlineSignal?: AbortSignal): Promise<void>;
}

/**
 * S3-3a: client primitives for taking over a hand-made calendar event
 * (`PHASE1-CALENDAR-DELIVERY-2026-12-01`, 手建事件由系統接手原格), used by the
 * outbox worker's takeover projector. Every mutation is conditional on
 * `If-Match`; expected remote outcomes are typed results, not thrown errors.
 * Every call takes the outbox's own deadline (`signal`, `timeoutMs`).
 */
export interface TakeoverEventSnapshot {
  readonly kind: 'found';
  readonly etag: string;
  /** Has `recurrence` or `recurringEventId`. */
  readonly recurring: boolean;
  /** `start.date` is present (all-day event). */
  readonly allDay: boolean;
  readonly privateMarkers: Readonly<Record<string, string>>;
}
export type TakeoverGetResult =
  TakeoverEventSnapshot | { readonly kind: 'not_found' };
export type TakeoverPatchResult =
  | { readonly kind: 'patched'; readonly etag: string }
  | { readonly kind: 'precondition_failed' }
  | { readonly kind: 'forbidden' }
  | { readonly kind: 'not_found' };
export type TakeoverDeleteResult =
  | { readonly kind: 'deleted' }
  | { readonly kind: 'gone' }
  | { readonly kind: 'precondition_failed' }
  | { readonly kind: 'forbidden' };

export interface CalendarTakeoverPort {
  getEvent(
    calendarId: string,
    eventId: string,
    options?: CalendarProjectionOptions
  ): Promise<TakeoverGetResult>;
  patchTakenOverEvent(
    calendarId: string,
    eventId: string,
    body: Readonly<Record<string, unknown>>,
    ifMatchEtag: string,
    options?: CalendarProjectionOptions
  ): Promise<TakeoverPatchResult>;
  deleteTakenOverEvent(
    calendarId: string,
    eventId: string,
    ifMatchEtag: string,
    options?: CalendarProjectionOptions
  ): Promise<TakeoverDeleteResult>;
}

/**
 * The nightly invariant check's whole view of Google Calendar: reading only.
 * Nothing that writes or deletes is reachable through it.
 */
export interface CalendarEventPage {
  readonly events: readonly InvariantEvent[];
  readonly nextPageToken?: string;
}
export interface CalendarReadPort {
  /** The events carrying our source marker that start in the range. */
  listOurEvents(input: {
    readonly timeMin: string;
    readonly timeMax: string;
    readonly pageToken?: string;
    readonly maxResults: number;
  }): Promise<CalendarEventPage>;
}

/** The takeover port together with the calendar it is bound to. */
export interface CalendarTakeoverBinding {
  readonly calendarId: string;
  readonly port: CalendarTakeoverPort;
}

export class CalendarError extends Error {
  public readonly name = 'CalendarError';

  public constructor(
    message: string,
    public readonly retryable: boolean,
    /** A sign-in or permission fault: every other job would fail the same way. */
    public readonly calendarWide: boolean = false
  ) {
    super(message);
  }
}

const CALENDAR_CHANGED = 'Calendar event changed since it was read.';
/** The event is not what it was when it was read, so nothing was written. */
export class CalendarChangedError extends CalendarError {
  public constructor() {
    super(CALENDAR_CHANGED, true);
  }
}

/** The `lastError` of a job that waits for the sync; the sync looks for it. */
export const CALENDAR_CHANGE_UNREAD = 'Calendar change is not read yet.';
/** The `lastError` of a job that waits for what staff decide on a card. */
export const CALENDAR_CHANGE_ASKED = 'Calendar change waits for staff.';

/**
 * 供本機驗證用的假日曆，刻意模仿 Google 的四個關鍵語意，讓錯誤在本機就爆炸，
 * 而不是等到接上真實 API 的第一次呼叫：
 *
 * 1. event ID 不合 base32hex 格式者拒絕，且**不可重試**——重試一百次格式
 *    還是錯的，那是死信而不是暫時故障。
 * 2. `upsert` 撞到既有事件（等同 Google 的 409）視為**冪等成功**並更新內容，
 *    不是失敗。官方明說無法保證偵測 ID 衝突，因此 worker 不得把「已存在」
 *    當失敗重試。
 * 3. `cancel` 刪除不存在的事件（等同 410／404）同樣視為成功：目標狀態已達成。
 * 4. 事件內容只保留識別碼、狀態、時間、掛號別、loop-prevention 標記，以及
 *    專用 C1 預約測試日曆可選用的核准標題；不含完整生日、證件、診斷、麻醉或金流。
 *
 * 計數器供測試斷言「重試 N 次仍只有一個事件」與各動作各發生幾次。
 */
export class InMemoryCalendar implements CalendarPort, CalendarTakeoverPort {
  public readonly events = new Map<string, CalendarProjectionRequest>();
  public callCount = 0;
  /** 分別記錄新建、命中既有事件（409 路徑）、刪除與刪除不存在的次數。 */
  public insertCount = 0;
  public conflictUpdateCount = 0;
  public cancelCount = 0;
  public cancelMissCount = 0;
  private failuresRemaining = 0;
  private failureRetryable = true;
  private writeThenFailRemaining = 0;
  /** Takeover primitives: keyed by `${calendarId}/${eventId}`. */
  private readonly takeoverEvents = new Map<
    string,
    {
      version: number;
      recurring: boolean;
      allDay: boolean;
      privateMarkers: Record<string, string>;
      body: Record<string, unknown>;
    }
  >();
  private readonly takeoverForbidden = new Set<string>();

  public failNext(times: number, retryable = true): void {
    this.failuresRemaining = times;
    this.failureRetryable = retryable;
  }

  /**
   * 模擬 Google 官方警告的最危險情境：**事件已在日曆建立成功，但回應在網路上
   * 遺失**，於是 worker 以為失敗而重試。這正是「自訂 event ID」要防的重複風險。
   * 這裡先把事件寫進去，再丟可重試錯誤——重送時 upsert 撞到既有事件，必須維持
   * 一個事件而非兩個（runbook 步驟 3）。
   */
  public failNextAfterWrite(times: number): void {
    this.writeThenFailRemaining = times;
  }

  // 這個假實作沒有真正的 I/O，因此不是 async function；回傳 Promise 是為了
  // 符合 CalendarPort 介面，讓 worker 的呼叫路徑與真實實作完全一致。
  public project(
    request: CalendarProjectionRequest,
    _options?: CalendarProjectionOptions
  ): Promise<void> {
    this.callCount += 1;
    if (!isCalendarEventId(request.idempotencyKey))
      return Promise.reject(
        new CalendarError(
          `"${request.idempotencyKey}" is not a valid Calendar event ID (base32hex, 5-1024 chars).`,
          false
        )
      );
    if (this.failuresRemaining > 0) {
      this.failuresRemaining -= 1;
      return Promise.reject(
        new CalendarError('Synthetic calendar failure.', this.failureRetryable)
      );
    }
    if (this.writeThenFailRemaining > 0 && request.action !== 'cancel') {
      this.writeThenFailRemaining -= 1;
      // 事件真的寫進去了，只是回應遺失。
      if (this.events.has(request.idempotencyKey))
        this.conflictUpdateCount += 1;
      else this.insertCount += 1;
      this.events.set(request.idempotencyKey, request);
      return Promise.reject(
        new CalendarError(
          'Calendar wrote the event but the response was lost.',
          true
        )
      );
    }

    const exists = this.events.has(request.idempotencyKey);
    if (request.action === 'cancel') {
      if (exists) {
        this.events.delete(request.idempotencyKey);
        this.cancelCount += 1;
      } else this.cancelMissCount += 1;
      return Promise.resolve();
    }

    // upsert：撞到既有事件就更新內容（Google 的 insert → 409 → patch 路徑）。
    if (exists) this.conflictUpdateCount += 1;
    else this.insertCount += 1;
    this.events.set(request.idempotencyKey, request);
    return Promise.resolve();
  }

  public ready(_deadlineSignal?: AbortSignal): Promise<void> {
    return Promise.resolve();
  }

  // --- S3-3a takeover primitives (etag is a counter: `"1"`, `"2"`, ...) ---

  /** Seed a hand-made event; returns its first etag. */
  public seedTakeoverEvent(
    calendarId: string,
    eventId: string,
    init: {
      recurring?: boolean;
      allDay?: boolean;
      privateMarkers?: Record<string, string>;
    } = {}
  ): string {
    this.takeoverEvents.set(`${calendarId}/${eventId}`, {
      version: 1,
      recurring: init.recurring ?? false,
      allDay: init.allDay ?? false,
      privateMarkers: { ...(init.privateMarkers ?? {}) },
      body: {}
    });
    return '"1"';
  }

  /** Simulate an external edit: bumps the etag so a held etag goes stale. */
  public touchTakeoverEvent(calendarId: string, eventId: string): void {
    const event = this.takeoverEvents.get(`${calendarId}/${eventId}`);
    if (event !== undefined) event.version += 1;
  }

  /** Make the service account unable to modify this event (403). */
  public forbidTakeoverWrites(calendarId: string, eventId: string): void {
    this.takeoverForbidden.add(`${calendarId}/${eventId}`);
  }

  public getEvent(
    calendarId: string,
    eventId: string
  ): Promise<TakeoverGetResult> {
    const event = this.takeoverEvents.get(`${calendarId}/${eventId}`);
    if (event === undefined) return Promise.resolve({ kind: 'not_found' });
    return Promise.resolve({
      kind: 'found',
      etag: `"${event.version}"`,
      recurring: event.recurring,
      allDay: event.allDay,
      privateMarkers: { ...event.privateMarkers }
    });
  }

  public patchTakenOverEvent(
    calendarId: string,
    eventId: string,
    body: Readonly<Record<string, unknown>>,
    ifMatchEtag: string
  ): Promise<TakeoverPatchResult> {
    const key = `${calendarId}/${eventId}`;
    const event = this.takeoverEvents.get(key);
    if (event === undefined) return Promise.resolve({ kind: 'not_found' });
    if (this.takeoverForbidden.has(key))
      return Promise.resolve({ kind: 'forbidden' });
    if (ifMatchEtag !== `"${event.version}"`)
      return Promise.resolve({ kind: 'precondition_failed' });
    event.version += 1;
    event.body = { ...event.body, ...body };
    const priv = (
      body['extendedProperties'] as
        { private?: Record<string, string> } | undefined
    )?.private;
    if (priv !== undefined)
      event.privateMarkers = { ...event.privateMarkers, ...priv };
    return Promise.resolve({ kind: 'patched', etag: `"${event.version}"` });
  }

  public deleteTakenOverEvent(
    calendarId: string,
    eventId: string,
    ifMatchEtag: string
  ): Promise<TakeoverDeleteResult> {
    const key = `${calendarId}/${eventId}`;
    const event = this.takeoverEvents.get(key);
    if (event === undefined) return Promise.resolve({ kind: 'gone' });
    if (this.takeoverForbidden.has(key))
      return Promise.resolve({ kind: 'forbidden' });
    if (ifMatchEtag !== `"${event.version}"`)
      return Promise.resolve({ kind: 'precondition_failed' });
    this.takeoverEvents.delete(key);
    return Promise.resolve({ kind: 'deleted' });
  }
}
