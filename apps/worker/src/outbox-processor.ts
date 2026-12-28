import {
  assertOutboxTraceContext,
  assertUtcTimestamp,
  calendarEventIdForFollowUp,
  calendarEventIdForRescheduled,
  calendarTransparencyForStatus,
  FREE_PROJECTED_STATUSES,
  fullJitterBackoffMilliseconds,
  followUpActivePointerId,
  extractCalendarEventRange,
  isDue,
  isSelfProjectedCalendarEcho,
  isUtcIsoTimestamp,
  OUTBOX_MAX_ATTEMPTS,
  parseAppointmentSnapshot,
  planCalendarInboundDetection,
  parseOutboxSnapshot,
  planOutboxAttempt,
  resolveEffectiveFollowUpState,
  DomainError,
  type AttemptOutcome,
  type EffectiveFollowUpState,
  type ExternalCalendarProjectionEvent,
  type OutboxJob
} from '@beauessence/domain';
import {
  CALENDAR_JOB_NOT_SENT,
  CALENDAR_JOB_OUTDATED,
  CALENDAR_REVIEW_JOB_PREFIX
} from '@beauessence/domain/calendar-invariants.node';
import {
  FieldValue,
  type DocumentSnapshot,
  type Firestore
} from 'firebase-admin/firestore';
import { performance } from 'node:perf_hooks';
import { randomUUID } from 'node:crypto';

import {
  CalendarError,
  CLINIC_EVENT_COLOR_ID,
  clinicEventEnd,
  type CalendarAction,
  type CalendarProjectionOptions,
  type CalendarProjectionRequest,
  type CalendarPort,
  type CalendarTakeoverBinding
} from './calendar-port.js';
import {
  currentCandidates,
  isOpenCandidate
} from './calendar-sync/calendar-pilot-reconcile-store.js';
import { isDeletionEtag } from './calendar-sync/deletion-etag.js';
import { findTakeover } from './calendar-sync/takeover-link.js';
import { CalendarTakeoverProjector } from './calendar-takeover.js';
import {
  CalendarTitleReadError,
  NO_CALENDAR_TITLE,
  type CalendarTitleSource
} from './calendar-title-source.js';
import {
  CALENDAR_PILOT_COLLECTIONS,
  CLINIC_COLLECTIONS
} from './collections.js';
import { decideRetentionProjection } from './retention-projection-gate.js';
import {
  NOOP_WORKER_METRICS,
  type WorkerMetricsPort
} from './worker-observability.js';
import {
  CALENDAR_TITLE_READ_TIMEOUT_MS,
  OUTBOX_LEASE_SECONDS,
  OUTBOX_SETTLE_SAFETY_MARGIN_MS
} from './worker-timing.js';

export const OUTBOX_COLLECTION = CLINIC_COLLECTIONS.outboxJobs;
export const APPOINTMENTS_COLLECTION = CLINIC_COLLECTIONS.appointments;
export const PATIENTS_COLLECTION = CLINIC_COLLECTIONS.patients;
/** Latest stored follow-up decision, keyed by the completed source visit. */
export const FOLLOW_UPS_COLLECTION = CLINIC_COLLECTIONS.followUps;
export const FOLLOW_UP_STATE_COLLECTION = CLINIC_COLLECTIONS.followUpState;

/** Every start that may have a free "改期" event, from the booking record. */
export function storedHistoryStarts(
  record: Readonly<Record<string, unknown>> | undefined
): readonly string[] {
  const list = record?.['calendarRescheduledFrom'];
  return Array.isArray(list)
    ? list.filter(
        (value): value is string =>
          typeof value === 'string' && isUtcIsoTimestamp(value)
      )
    : [];
}

function awaitWithAbort<T>(
  startOperation: () => Promise<T>,
  signal: AbortSignal
): Promise<T> {
  if (signal.aborted)
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new Error('Aborted.')
    );
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      const reason =
        signal.reason instanceof Error ? signal.reason : new Error('Aborted.');
      reject(reason);
    };
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve()
      .then(startOperation)
      .then(
        (value) => {
          cleanup();
          resolve(value);
        },
        (error: unknown) => {
          cleanup();
          reject(
            error instanceof Error
              ? error
              : new Error('Calendar title source failed.')
          );
        }
      );
    if (signal.aborted) onAbort();
  });
}

/**
 * 日曆投影預約狀態，不是可用性鎖。到診、完成、取消與未到都更新同一事件，
 * 不得刪除（取消與未到寫成空閒事件，標題開頭寫狀態）；只有永久刪除、封存與
 * 回診提醒不再需要時才 cancel。confirmed／arrived／completed／cancelled／
 * no_show／cancellation_requested 與待安排回診提醒是 upsert。
 *
 * 用預約的**目前**狀態而不是工作建立時的狀態：工作可能等到退避結束才執行，
 * 期間預約已被取消——這時再把事件寫回日曆就是錯的。
 *
 * 刪除例外：紀錄已不存在，活狀態讀不到。此時用工作上的 `appointmentStatus`
 * （`planDeletion` 寫入 `deleted`），才能把同一把日曆事件取消。
 *
 * 到診／完成更新的是「就診」事件；若需要回診，另有一筆回診提醒事件（不同
 * event id、落在回診目標日），由回診投影負責，不受這裡影響。回診提醒的動作與
 * 日期則依 `follow_ups` 裡目前的決定，見 `resolveFollowUpReminderProjection`。
 */
const UPSERT_PROJECTION_STATUSES = new Set([
  'confirmed',
  'arrived',
  'completed',
  // Kept on the calendar as free events; the inbound planner shares this list
  // and treats every later edit or delete of them as ours.
  ...FREE_PROJECTED_STATUSES,
  'cancellation_requested',
  'follow_up_required'
]);

const CANCEL_PROJECTION_STATUSES = new Set([
  'deleted',
  'follow_up_not_required',
  // 正式回診預約已建立時，先前的「尚待安排」提醒必須刪掉。
  'follow_up_scheduled'
]);

/**
 * Unknown / corrupt appointment status must not become Calendar `cancel`.
 * That used to delete a live projection whenever a document could not be
 * decoded. Fail closed: DomainError → non-retryable dead-letter.
 */
export function actionForStatus(status: string): CalendarAction {
  if (UPSERT_PROJECTION_STATUSES.has(status)) return 'upsert';
  if (CANCEL_PROJECTION_STATUSES.has(status)) return 'cancel';
  throw new DomainError(
    'INVALID_VALUE',
    'Calendar projection refused unknown appointment status.'
  );
}

/**
 * Required-but-unscheduled is entitlement, not a Calendar appointment.
 * Never fall back to the completed visit's startsAt to invent one.
 */
export function shouldProjectFollowUpReminder(input: {
  readonly isFollowUpProjection: boolean;
  readonly action: CalendarAction;
  readonly startsAt: string;
}): boolean {
  if (
    input.isFollowUpProjection &&
    input.action === 'upsert' &&
    input.startsAt === ''
  ) {
    return false;
  }
  return true;
}

const FOLLOW_UP_DECISION_JOB_STATUSES = new Set([
  'follow_up_required',
  'follow_up_not_required',
  'follow_up_scheduled'
]);

export interface FollowUpReminderProjection {
  readonly projectionStatus: 'follow_up_required' | 'follow_up_not_required';
  /** The latest stored due date; empty when there is nothing dated to project. */
  readonly startsAt: string;
}

/**
 * 回診提醒投影的依據是目前的 `patient_follow_up_states/{patientId}` 與
 * `follow_ups/{來源就診}`，不是工作建立時帶的狀態與日期。舊工作可能等到
 * 退避結束、或由病人資料保存期處理排入，執行時決定早已改變或被刪除：
 *
 * - entitlement 不存在、已關閉、來源已換或正式預約已建立 → 取消；
 * - 決定文件不存在（永久刪除已移除它）→ 取消，絕不 upsert；
 * - `not_required` → 取消；
 * - `required` 且有 `dueAt` → 以目前儲存的 `dueAt` upsert；
 * - `required` 但未排定日期 → 保留回診資格，取消同一穩定 ID 的舊日期事件；
 * - 內容無法判讀 → DomainError（不可重試的死信），不碰日曆。
 */
export function resolveFollowUpReminderProjection(
  stored: Readonly<Record<string, unknown>> | undefined,
  entitlement: {
    readonly sourceAppointmentId: string;
    readonly state: EffectiveFollowUpState;
  }
): FollowUpReminderProjection {
  // The decision remains historical evidence even after its entitlement was
  // booked, consumed or replaced by a later completed visit. It cannot on its
  // own authorize recreation of the unscheduled reminder.
  const effective = entitlement.state;
  if (effective.kind === 'absent')
    return { projectionStatus: 'follow_up_not_required', startsAt: '' };
  if (effective.kind === 'invalid')
    throw new DomainError(
      'INVALID_VALUE',
      'The stored follow-up entitlement is unreadable.'
    );
  const { state } = effective;
  if (
    !state.required ||
    state.sourceAppointmentId !== entitlement.sourceAppointmentId ||
    state.activeFollowUpAppointmentId !== undefined
  )
    return { projectionStatus: 'follow_up_not_required', startsAt: '' };

  if (stored === undefined)
    return { projectionStatus: 'follow_up_not_required', startsAt: '' };
  const decision = stored['decision'];
  if (decision === 'not_required')
    return { projectionStatus: 'follow_up_not_required', startsAt: '' };
  if (decision !== 'required')
    throw new DomainError(
      'INVALID_VALUE',
      'The stored follow-up decision is unreadable.'
    );
  const dueAt = stored['dueAt'];
  if (dueAt === undefined || dueAt === null)
    return { projectionStatus: 'follow_up_not_required', startsAt: '' };
  if (typeof dueAt !== 'string' || !isUtcIsoTimestamp(dueAt))
    throw new DomainError(
      'INVALID_VALUE',
      'The stored follow-up due date is unreadable.'
    );
  return { projectionStatus: 'follow_up_required', startsAt: dueAt };
}

/** 租約時間：領走的工作若超過此秒數未回報，視為 worker 已死，可被重新領取。 */
export const LEASE_SECONDS = OUTBOX_LEASE_SECONDS;

/**
 * 每一輪查詢各取幾筆候選。查詢已依到期時間排序，所以這是「一次看多少」的
 * 批量參數，不再像先前那樣決定「哪些工作永遠看不到」。
 */
const CANDIDATE_LIMIT = 20;
/** gRPC codes of a Firestore fault that passes: worth retrying without limit. */
const TRANSIENT_STORE_CODES: ReadonlySet<unknown> = new Set([4, 8, 10, 13, 14]);
/**
 * gRPC codes with which the same read would fail again: invalid argument, not
 * found, permission denied, failed precondition, out of range, unimplemented
 * and data loss.
 */
const LASTING_READ_CODES: ReadonlySet<unknown> = new Set([
  3, 5, 7, 9, 11, 12, 15
]);
/** A batch claims no new job once it has been running this long. */
const BATCH_CLAIM_WINDOW_MS = 100_000;

/** The event was written without its name because the title was not readable. */
function warnTitleUnavailable(appointmentId: string): void {
  console.warn(
    JSON.stringify({
      severity: 'WARNING',
      service: 'internal-test-outbox-worker',
      event: 'calendar_title_unavailable',
      errorCode: 'calendar_title_unavailable',
      appointmentId
    })
  );
}

/**
 * A calendar that can say what one event is now. Without it a refusal is
 * written as staff decided it, whatever happened in Google since.
 */
export interface CalendarEventStateReader {
  /** `status` is `cancelled` for a deleted event and for an unknown one. */
  readEventState?(
    eventId: string,
    options?: CalendarProjectionOptions
  ): Promise<ExternalCalendarProjectionEvent & { readonly etag?: string }>;
}

const storedText = (
  stored: Readonly<Record<string, unknown>> | undefined,
  field: string
): string => {
  const value = stored?.[field];
  return typeof value === 'string' ? value : '';
};

export interface ProcessSummary {
  readonly claimed: number;
  readonly completed: number;
  readonly retried: number;
  readonly deadLettered: number;
}

interface ClaimedOutboxJob extends OutboxJob {
  readonly leaseExpiresAt: string;
  /**
   * Fencing token: the worker that owns this claim, and the monotonic
   * generation allocated atomically inside the claiming transaction.
   * A stale worker settling after a reclaim carries an older generation and
   * must not overwrite the new owner's settlement.
   */
  readonly leaseOwner: string;
  readonly generation: number;
}

/**
 * 消費 outbox，把預約投影到外部日曆。
 *
 * 三件事分開：
 *   1. 領取（交易內，帶租約）——兩個 worker 不會同時處理同一筆。
 *   2. 外部呼叫（交易外）——ADR-0002 禁止在交易內呼叫外部服務。
 *   3. 結算（交易外的單筆更新，依 planOutboxAttempt 的純決策）。
 *
 * 外部呼叫刻意放在交易之外：Firestore 會重試交易，若把呼叫放進去，重試就會
 * 重複建立日曆事件或重複寄送通知。
 */
export class OutboxProcessor {
  public constructor(
    private readonly db: Firestore,
    private readonly calendar: CalendarPort & CalendarEventStateReader,
    private readonly metrics: WorkerMetricsPort = NOOP_WORKER_METRICS,
    private readonly random: () => number = Math.random,
    private readonly monotonicNow: () => number = () => performance.now(),
    private readonly workerId: string = randomUUID(),
    private readonly calendarTitleSource: CalendarTitleSource = NO_CALENDAR_TITLE,
    /**
     * Where a hand-made event staff turned into a booking is taken over. Without
     * it no takeover link is read, and every booking gets its own event.
     */
    takeover?: CalendarTakeoverBinding
  ) {
    this.takeover =
      takeover === undefined
        ? undefined
        : new CalendarTakeoverProjector(db, takeover);
  }

  private readonly takeover: CalendarTakeoverProjector | undefined;

  /**
   * The booking's main event: through its takeover link when it has one, else
   * (or when the takeover leaves the event to a person) the ordinary projection.
   */
  private async projectMain(
    request: CalendarProjectionRequest,
    options: CalendarProjectionOptions,
    isFollowUpProjection: boolean,
    now: string
  ): Promise<{ readonly error: unknown } | undefined> {
    let failure: { readonly error: unknown } | undefined;
    if (this.takeover !== undefined && !isFollowUpProjection) {
      try {
        if ((await this.takeover.project(request, now, options)) === 'handled')
          return undefined;
      } catch (error) {
        // A removal still takes the system's own event away; the caller fails
        // the attempt afterwards so the hand-made one is tried again.
        if (request.action !== 'cancel') throw error;
        failure = { error };
      }
    }
    await this.calendar.project(request, options);
    return failure;
  }

  /**
   * What this job of a decision staff made does about what Google has now. It
   * writes, unless somebody else goes on from there: a card that staff can
   * decide or the job of a later decision. Ending unsent for any other reason
   * would lose what they decided, so it waits while no sync has read what Google
   * has. What the clinic changes itself is no such job and always goes out.
   */
  private async planReview(
    job: ClaimedOutboxJob,
    recorded: unknown,
    live: { readonly status: string; readonly startsAt: string },
    options: CalendarProjectionOptions
  ): Promise<'write' | 'wait' | 'leave'> {
    if (
      this.calendar.readEventState === undefined ||
      !job.id.startsWith(CALENDAR_REVIEW_JOB_PREFIX)
    )
      return 'write';
    // Staff cannot be asked about a booking that nobody can read, so the job is
    // given up here, where an operator sees it.
    parseAppointmentSnapshot(job.appointmentId, recorded);
    const card = (
      await this.db
        .collection(CALENDAR_PILOT_COLLECTIONS.candidates)
        .doc(job.id.slice(CALENDAR_REVIEW_JOB_PREFIX.length))
        .get()
    ).data();
    let reviewed: string | undefined = storedText(card, 'expectedEtag');
    const mirrorId = storedText(card, 'mirrorId');
    if (reviewed === '' || mirrorId === '') return 'write';
    // Before the event, so that it never knows a later version than the event.
    let mirror: DocumentSnapshot | undefined = await this.db
      .collection(CALENDAR_PILOT_COLLECTIONS.mirrors)
      .doc(mirrorId)
      .get();
    const sourceId = storedText(mirror.data(), 'sourceId');
    let eventId = storedText(mirror.data(), 'externalEventId');
    if (eventId === '') return 'write';
    if (
      eventId !== job.idempotencyKey &&
      (await findTakeover(this.db, sourceId, eventId))?.appointmentId !==
        job.appointmentId
    ) {
      // The booking gave up the typed event that staff decided about, so nobody
      // is asked about that one any more. What counts is the event of our own
      // that this job writes instead, which staff may have changed since.
      eventId = job.idempotencyKey;
      reviewed = undefined;
      const mirrors = await this.db
        .collection(CALENDAR_PILOT_COLLECTIONS.mirrors)
        .where('sourceId', '==', sourceId)
        .where('externalEventId', '==', eventId)
        .limit(1)
        .get();
      mirror = mirrors.docs[0];
    }
    const event = await this.calendar.readEventState(eventId, options);
    if (reviewed !== undefined && event.etag === reviewed) return 'write';
    // Never made, as far as anybody can tell.
    if (mirror === undefined && event.etag === undefined) return 'write';
    // The sync asks nothing about an event that already shows the booking (an
    // earlier attempt got through, or somebody put it back), nor about most
    // changes to the event of a booking that is over.
    const range = extractCalendarEventRange(event);
    const { appointmentId } = job;
    const detection = planCalendarInboundDetection({
      selfProjectedEcho: isSelfProjectedCalendarEcho({
        event,
        appointmentId,
        appointmentStatus: live.status,
        startsAt: live.startsAt
      }),
      appointmentId,
      logicalKind: 'appointment',
      eventCancelled: event.status === 'cancelled',
      liveAppointment: { appointmentId, ...live },
      ...(range === undefined ? {} : { proposedStartsAt: range.startsAt })
    });
    if (detection.action === 'skip_echo') return 'write';
    // What the sync read last. A deletion without a version, there or here,
    // cannot be told from another, and Google may never list it again.
    const read = storedText(mirror?.data(), 'etag');
    const isRead =
      event.etag === read ||
      (event.status === 'cancelled' &&
        storedText(mirror?.data(), 'externalStatus') === 'cancelled' &&
        (event.etag === undefined || isDeletionEtag(read, eventId)));
    const configuration = (
      await this.db
        .collection(CALENDAR_PILOT_COLLECTIONS.configuration)
        .doc('active')
        .get()
    ).data();
    if (mirror === undefined || !isRead) {
      if (storedText(configuration, 'activeSourceId') !== sourceId)
        return 'write';
      // The next sync may ask about it, and settles this job when it does. It
      // may as well never see it: Google can fail to find an event or a calendar
      // that is there, and a full read leaves most days out. So the job stays,
      // and is given up to an operator when no sync ever reads it.
      return 'wait';
    }
    // Nobody is asked about this state again: whoever was asked goes on, or the
    // job of what they decided. If that was this card, or nobody, it is this job.
    if (read === reviewed) return 'write';
    const generation: unknown = configuration?.['version'];
    // One of these writes nothing, whatever they decide.
    const asked = (await currentCandidates(this.db, [mirror])).filter(
      ({ kind }) => kind !== 'unmatched'
    );
    if (
      asked.some(
        (candidate) =>
          candidate.status === 'accepted' ||
          (typeof generation === 'number' &&
            isOpenCandidate(candidate, generation))
      )
    )
      return 'leave';
    const laterJobs = await Promise.all(
      asked
        .filter(({ status }) => status === 'rejected')
        .map(async ({ candidateId }) =>
          (
            await this.db
              .collection(OUTBOX_COLLECTION)
              .doc(`${CALENDAR_REVIEW_JOB_PREFIX}${candidateId}`)
              .get()
          ).data()
        )
    );
    const later = laterJobs.flatMap((stored): unknown[] =>
      stored === undefined ? [] : [stored['status']]
    );
    if (
      later.some((status) => status === 'pending' || status === 'in_progress')
    )
      return 'leave';
    // That job is over. Either it wrote, and this is one more change since that
    // only looks like the one it was about, or it left the event to nobody. One
    // that was given up goes on for nobody either, and may be on no list any more.
    return later.length > 0 ? 'wait' : 'write';
  }

  /**
   * Observability must never change job delivery semantics. A metrics backend
   * outage is handled by that adapter/platform, not by replaying an external
   * Calendar effect.
   */
  private recordMetric(record: () => void): void {
    try {
      record();
    } catch {
      // Intentionally isolated from the outbox state machine.
    }
  }

  /**
   * 這一輪要考慮的候選工作。
   *
   * 分成兩個**各自排序**的查詢，而不是一個 `status in [...]`：
   *
   *   1. 已到期的 pending —— 依 `nextAttemptAt` 由早到晚。
   *   2. 租約已過期的 in_progress —— 依 `leaseExpiresAt` 由早到晚，這是
   *      worker 死掉之後的回收路徑。
   *
   * 先前是 `where('status','in',['pending','in_progress']).limit(20)`，**沒有
   * orderBy**，所以 Firestore 回的是文件 ID 順序的前 20 筆。只要那 20 筆都還在
   * 退避中，`claim` 就回 undefined、`processDue` 直接收工——文件 ID 排在後面、
   * 其實早就到期的工作整輪碰不到。退避上限是一小時（MAX_BACKOFF_SECONDS），
   * 所以最壞情況是一筆該立刻送出的日曆同步被前面 20 筆卡一小時。
   *
   * 現在的查詢把「到期」放進查詢條件本身，排序又保證最早到期的先被看到，
   * 因此不存在「前面幾筆擋住後面」的情況。
   */
  private async dueCandidates(
    now: string,
    alreadyAttempted: ReadonlySet<string>
  ): Promise<DocumentSnapshot[]> {
    const collection = this.db.collection(OUTBOX_COLLECTION);
    // Full jitter can legitimately produce a very short delay. Over-fetch by
    // the number already attempted so those rows cannot hide later due work.
    const queryLimit = CANDIDATE_LIMIT + alreadyAttempted.size;
    const [pending, expiredLease] = await Promise.all([
      collection
        .where('status', '==', 'pending')
        .where('nextAttemptAt', '<=', now)
        .orderBy('nextAttemptAt')
        .limit(queryLimit)
        .get(),
      collection
        .where('status', '==', 'in_progress')
        .where('leaseExpiresAt', '<=', now)
        .orderBy('leaseExpiresAt')
        .limit(queryLimit)
        .get()
    ]);
    return [...pending.docs, ...expiredLease.docs].filter(
      (candidate) => !alreadyAttempted.has(candidate.id)
    );
  }

  /**
   * 以交易領取一筆到期工作並加上租約，回傳 undefined 表示沒有可做的事。
   *
   * `at` 回傳的是**呼叫當下**的時刻，不是批次起始時刻。租約必須從真正領取的
   * 那一刻起算：一批最多 50 筆、每筆都要打一次外部日曆，整批很可能跑得比
   * LEASE_SECONDS（120 秒）還久。若沿用批次起始時間，後段領到的工作在領到的
   * 當下租約就已經過期，另一個 worker 可以同時領走同一筆——租約這個唯一的
   * 互斥手段就形同虛設。
   */
  private async claim(
    at: () => string,
    alreadyAttempted: ReadonlySet<string>,
    onUnreadable: () => void
  ): Promise<ClaimedOutboxJob | undefined> {
    const now = at();
    const candidates = await this.dueCandidates(now, alreadyAttempted);

    for (const candidate of candidates) {
      const claimed = await this.db.runTransaction(async (transaction) => {
        const reference = this.db
          .collection(OUTBOX_COLLECTION)
          .doc(candidate.id);
        const snapshot = await transaction.get(reference);
        if (!snapshot.exists) return undefined;
        const stored = snapshot.data();
        if (stored === undefined) return undefined;

        let job: OutboxJob;
        try {
          job = parseOutboxSnapshot(snapshot.id, stored);
        } catch {
          transaction.update(reference, {
            status: 'dead_letter',
            leaseOwner: FieldValue.delete(),
            leaseExpiresAt: null,
            lastError: 'The outbox job is unreadable.',
            needsOperator: true,
            settledAt: at()
          });
          return 'unreadable' as const;
        }

        const existingLeaseExpiresAt =
          typeof stored['leaseExpiresAt'] === 'string'
            ? stored['leaseExpiresAt']
            : undefined;

        const claimedAt = at();
        const leaseExpired =
          existingLeaseExpiresAt === undefined ||
          (isUtcIsoTimestamp(existingLeaseExpiresAt) &&
            Date.parse(existingLeaseExpiresAt) <= Date.parse(claimedAt));

        if (job.status === 'in_progress' && !leaseExpired) return undefined;
        if (job.status === 'pending' && !isDue(job, claimedAt))
          return undefined;
        if (job.status === 'completed' || job.status === 'dead_letter')
          return undefined;

        const leaseExpiresAt = new Date(
          Date.parse(claimedAt) + LEASE_SECONDS * 1000
        ).toISOString();
        // Ownership transfer: the generation advances atomically inside this
        // same claiming transaction. There is no same-owner renewal path —
        // every successful claim write is a transfer event.
        const generation =
          typeof stored['generation'] === 'number'
            ? stored['generation'] + 1
            : 1;
        transaction.update(reference, {
          status: 'in_progress',
          leaseExpiresAt,
          leaseOwner: this.workerId,
          generation
        });
        return {
          ...job,
          leaseExpiresAt,
          leaseOwner: this.workerId,
          generation
        };
      });

      // Counted only after the transaction committed: it may be re-run.
      if (claimed === 'unreadable') onUnreadable();
      else if (claimed !== undefined) return claimed;
    }
    return undefined;
  }

  /** Latest stored patient data, or undefined when there is no such patient. */
  private async readPatient(
    patientId: string
  ): Promise<Readonly<Record<string, unknown>> | undefined> {
    const snapshot = await this.db
      .collection(PATIENTS_COLLECTION)
      .doc(patientId)
      .get();
    return snapshot.exists ? snapshot.data() : undefined;
  }

  private async settle(
    job: ClaimedOutboxJob,
    outcome: AttemptOutcome,
    now: string,
    removal: boolean,
    outlastsTheLimit: boolean,
    notSent: string | undefined
  ): Promise<'completed' | 'retried' | 'deadLettered' | 'superseded'> {
    // 結算時把 status 還原成領取前的樣子再交給純決策，避免 in_progress
    // 這個純技術狀態洩漏進領域規則。
    const decision = planOutboxAttempt(
      {
        ...job,
        status: 'pending',
        // No longer a removal: the attempts it made as one do not count.
        attempts:
          !removal && job.attempts >= OUTBOX_MAX_ATTEMPTS ? 0 : job.attempts
      },
      outcome,
      now,
      { removal: removal && outlastsTheLimit }
    );
    const lastError = notSent ?? decision.lastError;
    const jitteredNextAttemptAt =
      decision.status === 'pending' && decision.nextAttemptAt !== undefined
        ? new Date(
            Date.parse(now) +
              fullJitterBackoffMilliseconds(decision.attempts, this.random())
          ).toISOString()
        : undefined;

    // Fenced settlement: only the current lease owner holding the claimed
    // generation may write. A stale worker whose lease was reclaimed (or a
    // job that moved on otherwise) skips the write instead of clobbering
    // the new owner's settlement.
    const reference = this.db.collection(OUTBOX_COLLECTION).doc(job.id);
    const owned = await this.db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(reference);
      if (!snapshot.exists) return false;
      // An unreadable job cannot prove this worker still holds the lease, so it
      // is left alone; the claim isolates it as a dead letter.
      let current: Record<string, unknown>;
      try {
        parseOutboxSnapshot(snapshot.id, snapshot.data());
        current = snapshot.data() as Record<string, unknown>;
      } catch {
        return false;
      }
      if (
        current['leaseOwner'] !== job.leaseOwner ||
        current['generation'] !== job.generation
      )
        return false;
      transaction.update(reference, {
        status: decision.status,
        attempts: decision.attempts,
        needsOperator: decision.needsOperator,
        leaseOwner: FieldValue.delete(),
        leaseExpiresAt: null,
        ...(jitteredNextAttemptAt === undefined
          ? {}
          : { nextAttemptAt: jitteredNextAttemptAt }),
        ...(lastError === undefined ? {} : { lastError }),
        settledAt: now
      });
      return true;
    });
    if (!owned) return 'superseded';

    if (decision.status === 'completed') return 'completed';
    if (decision.status === 'dead_letter') return 'deadLettered';
    return 'retried';
  }

  private readFollowUpProjection(
    sourceAppointmentId: string,
    patientId: string | undefined
  ): Promise<FollowUpReminderProjection> {
    return this.db.runTransaction(
      async (transaction) => {
        const source = await transaction.get(
          this.db.collection(APPOINTMENTS_COLLECTION).doc(sourceAppointmentId)
        );
        // Identity relinking can commit between the initial read and this
        // transaction; retry rather than using a stale patient's entitlement.
        if (source.data()?.['patientId'] !== patientId)
          throw new CalendarError('Follow-up source ownership changed.', true);
        const decision = await transaction.get(
          this.db.collection(FOLLOW_UPS_COLLECTION).doc(sourceAppointmentId)
        );
        const storedDecision = decision.data();
        if (
          storedDecision !== undefined &&
          (storedDecision['appointmentId'] !== sourceAppointmentId ||
            (patientId !== undefined &&
              storedDecision['patientId'] !== patientId))
        )
          throw new DomainError(
            'INVALID_VALUE',
            'The stored follow-up decision identity is unreadable.'
          );
        const snapshot =
          patientId === undefined
            ? undefined
            : await transaction.get(
                this.db.collection(FOLLOW_UP_STATE_COLLECTION).doc(patientId)
              );
        const stored = snapshot?.data();
        const activeId = followUpActivePointerId(stored);
        const active =
          activeId === undefined
            ? undefined
            : await transaction.get(
                this.db.collection(APPOINTMENTS_COLLECTION).doc(activeId)
              );
        return resolveFollowUpReminderProjection(storedDecision, {
          sourceAppointmentId,
          state:
            patientId === undefined
              ? { kind: 'absent' }
              : resolveEffectiveFollowUpState(stored, patientId, active?.data())
        });
      },
      { readOnly: true }
    );
  }

  /**
   * 處理到沒有到期工作為止，或到達 maxJobs 上限。
   *
   * `now` 是**批次起點**，不是整批共用的「現在」。先前每一次租約計算與每一筆
   * 結算都直接用這個參數，等於假裝整批不花時間：50 筆工作、每筆一次外部呼叫，
   * 批次跑上幾分鐘是常態，租約卻仍從批次起點起算，而 `settledAt` 會讓 50 筆
   * 工作看起來在同一瞬間完成——稽核時間因此失真。
   *
   * `at()` 以批次起點加上實際經過的時間推得「此刻」。注入的 `now` 仍然決定
   * 這一批以哪個時間點判斷到期，所以測試維持可決定性；而在正式環境裡，
   * 批次進行中取得的每一個時刻都是真的往前走的。
   */
  public async processDue(
    now = new Date().toISOString(),
    maxJobs = 50
  ): Promise<ProcessSummary> {
    assertUtcTimestamp(now, 'outbox.now');
    const batchStartedAt = this.monotonicNow();
    const batchInstantMs = Date.parse(now);
    const at = (): string =>
      new Date(
        batchInstantMs + Math.max(0, this.monotonicNow() - batchStartedAt)
      ).toISOString();
    let claimed = 0;
    let completed = 0;
    let retried = 0;
    let deadLettered = 0;
    const alreadyAttempted = new Set<string>();

    while (
      claimed < maxJobs &&
      (claimed === 0 ||
        this.monotonicNow() - batchStartedAt < BATCH_CLAIM_WINDOW_MS)
    ) {
      const job = await this.claim(at, alreadyAttempted, () => {
        deadLettered += 1;
      });
      if (job === undefined) break;
      alreadyAttempted.add(job.id);
      claimed += 1;

      const attemptStartedAt = this.monotonicNow();
      let outcome: AttemptOutcome;
      let action: CalendarAction | undefined;
      let calendarWide = false;
      let outlastsTheLimit = false;
      let notSent: string | undefined;
      // Until the action is known, only the stored job says if this removes.
      let removal =
        job.retentionOperation === undefined
          ? CANCEL_PROJECTION_STATUSES.has(job.appointmentStatus ?? '')
          : job.retentionOperation === 'archive';
      // Only a removal is ever claimed with this many attempts.
      removal ||= job.attempts >= OUTBOX_MAX_ATTEMPTS;
      try {
        const appointment = await this.db
          .collection(APPOINTMENTS_COLLECTION)
          .doc(job.appointmentId)
          .get();

        const recorded = appointment.data();
        const liveStatus =
          recorded !== undefined && typeof recorded['status'] === 'string'
            ? recorded['status']
            : undefined;
        const appointmentStatus = appointment.exists
          ? (liveStatus ?? 'unknown')
          : (job.appointmentStatus ?? 'unknown');
        // 一般預約必須看執行當下的來源狀態，避免重試把已完成／取消的事件寫回。
        // 回診提醒則是另一個 event ID，動作由該投影自己的狀態決定；來源預約本來
        // 就必須是 completed，若誤用來源狀態會把新提醒當成 cancel。
        const isFollowUpProjection = job.followUpSourceId !== undefined;
        let projectionStatus = isFollowUpProjection
          ? (job.appointmentStatus ?? 'unknown')
          : appointmentStatus;
        // Dated follow-up reminders use the stored due date (below). Required-but-
        // unscheduled must not inherit the completed visit's time as a fake
        // appointment.
        let startsAt = isFollowUpProjection
          ? (job.startsAt ?? '')
          : (job.startsAt ??
            (appointment.data()?.['startsAt'] as string) ??
            '');
        // An archived patient is "no longer used": re-read the latest archive
        // state and delete (never upsert) their events, and let a job from a
        // finished archive episode do nothing. Read inside the try so a
        // transient read failure is retried like any other attempt.
        const patientId =
          typeof recorded?.['patientId'] === 'string'
            ? recorded['patientId']
            : undefined;
        if (
          job.followUpSourceId !== undefined &&
          (job.followUpSourceId !== job.appointmentId ||
            job.idempotencyKey !==
              calendarEventIdForFollowUp(job.appointmentId) ||
            (appointment.exists &&
              (patientId === undefined ||
                !/^[A-Za-z0-9_-]{1,128}$/.test(patientId))))
        )
          throw new DomainError(
            'INVALID_VALUE',
            'The reminder job identity is unreadable.'
          );
        const gate = decideRetentionProjection(job, {
          appointment: appointment.exists ? recorded : undefined,
          patient:
            patientId === undefined
              ? undefined
              : await this.readPatient(patientId)
        });
        // A reminder decision job only says "re-project this reminder": what to
        // do is decided by the latest stored decision (AUD-05).
        if (
          gate === 'proceed' &&
          job.followUpSourceId !== undefined &&
          FOLLOW_UP_DECISION_JOB_STATUSES.has(job.appointmentStatus ?? '')
        ) {
          ({ projectionStatus, startsAt } = await this.readFollowUpProjection(
            job.followUpSourceId,
            patientId
          ));
        }
        if (gate === 'remove') {
          projectionStatus = isFollowUpProjection
            ? 'follow_up_not_required'
            : 'deleted';
          startsAt = '';
        } else if (!isFollowUpProjection && !appointment.exists) {
          // The record is gone, so the booking was deleted after this job was
          // queued: nothing is left to describe, and its events must go.
          projectionStatus = 'deleted';
          startsAt = '';
        }
        // A stale retention job touches nothing: no status read, no Calendar.
        if (gate !== 'skip') action = actionForStatus(projectionStatus);
        if (action !== undefined) removal = action === 'cancel';
        assertOutboxTraceContext(job);
        const projectionStartedAt = at();
        const projectionTimeoutMs =
          Date.parse(job.leaseExpiresAt) -
          Date.parse(projectionStartedAt) -
          OUTBOX_SETTLE_SAFETY_MARGIN_MS;
        if (projectionTimeoutMs <= 0)
          throw new CalendarError(
            'Calendar projection skipped because the worker lease has no safe time remaining.',
            true
          );
        const projectionSignal = AbortSignal.timeout(projectionTimeoutMs);
        const projectionOptions: CalendarProjectionOptions = {
          timeoutMs: projectionTimeoutMs,
          signal: projectionSignal
        };
        if (action === 'upsert') {
          const plan = await this.planReview(
            job,
            recorded,
            { status: projectionStatus, startsAt },
            projectionOptions
          );
          // Without a write this is no Calendar attempt, and none that failed.
          if (plan !== 'write') action = undefined;
          if (plan === 'wait')
            throw new CalendarError('Calendar change is not read yet.', true);
          if (plan === 'leave') notSent = CALENDAR_JOB_NOT_SENT;
        }
        // Only the dedicated C1 appointment calendar receives the approved
        // title fields.
        if (
          action !== undefined &&
          shouldProjectFollowUpReminder({
            isFollowUpProjection,
            action,
            startsAt
          })
        ) {
          // An unreadable stored appointment settles this job as a dead letter
          // instead of writing an event, and the batch goes on. A removal needs
          // only the stable event id; a reminder that has lost its date is
          // such a removal.
          if (action === 'upsert' && appointment.exists)
            parseAppointmentSnapshot(appointment.id, recorded);
          const bookingKind = isFollowUpProjection
            ? 'follow_up'
            : ((appointment.data()?.['bookingKind'] as string) ?? '');
          let title: string | undefined;
          let titleUnavailable = false;
          if (action === 'upsert') {
            // Half the window at most, so a read that hangs on every attempt
            // still leaves the last one time to write the event.
            const titleDeadline = AbortSignal.timeout(
              Math.min(
                CALENDAR_TITLE_READ_TIMEOUT_MS,
                Math.ceil(projectionTimeoutMs / 2)
              )
            );
            try {
              title = await awaitWithAbort(
                () =>
                  this.calendarTitleSource.titleFor(
                    job.appointmentId,
                    bookingKind
                  ),
                titleDeadline
              );
            } catch (error) {
              const passing =
                titleDeadline.aborted ||
                (error instanceof CalendarTitleReadError &&
                  !LASTING_READ_CODES.has(error.code));
              // A short title would replace the client's name on an event that
              // already shows it, so wait for the next attempt. The last one
              // writes what it has: a booking is never left off the calendar
              // because of its title.
              if (passing && job.attempts + 1 < OUTBOX_MAX_ATTEMPTS)
                throw new CalendarError(
                  'Calendar title could not be read.',
                  true
                );
              titleUnavailable =
                passing || error instanceof CalendarTitleReadError;
            }
          }
          let takeoverFailure = await this.projectMain(
            {
              idempotencyKey: job.idempotencyKey,
              action,
              appointmentId: job.appointmentId,
              correlationId: job.correlationId,
              causationId: job.causationId,
              appointmentStatus: projectionStatus,
              startsAt,
              endsAt: startsAt === '' ? '' : clinicEventEnd(startsAt),
              colorId: CLINIC_EVENT_COLOR_ID,
              transparency: calendarTransparencyForStatus(projectionStatus),
              bookingKind,
              ...(title === undefined ? {} : { title })
            },
            projectionOptions,
            isFollowUpProjection,
            projectionStartedAt
          );
          if (titleUnavailable) warnTitleUnavailable(job.appointmentId);
          // The free "改期" events of this booking: one per listed start
          // except its current one, and none at all once the booking is
          // deleted or archived. Read from the record as it is now, so a late
          // or repeated job cannot bring back one a later move took away.
          const listedHistory = storedHistoryStarts(recorded);
          const projectHistory = (
            historyStartsAt: string,
            historyAction: CalendarAction
          ): Promise<void> =>
            this.calendar.project(
              {
                idempotencyKey: calendarEventIdForRescheduled(
                  job.appointmentId,
                  historyStartsAt
                ),
                action: historyAction,
                role: 'history',
                appointmentId: job.appointmentId,
                correlationId: job.correlationId,
                causationId: job.causationId,
                appointmentStatus: projectionStatus,
                startsAt: historyStartsAt,
                endsAt: clinicEventEnd(historyStartsAt),
                colorId: CLINIC_EVENT_COLOR_ID,
                transparency: 'transparent',
                bookingKind,
                ...(title === undefined ? {} : { title })
              },
              projectionOptions
            );
          const removeAllHistory = async (): Promise<void> => {
            for (const historyStartsAt of new Set([
              ...(job.historyStartsAt ?? []),
              ...listedHistory
            ]))
              await projectHistory(historyStartsAt, 'cancel');
          };
          if (!isFollowUpProjection) {
            // A move puts the whole list right, so it also repairs an event an
            // earlier failed job never wrote or never took away.
            if (action === 'upsert') {
              if (job.historyStartsAt !== undefined)
                for (const historyStartsAt of listedHistory)
                  await projectHistory(
                    historyStartsAt,
                    historyStartsAt === recorded?.['startsAt']
                      ? 'cancel'
                      : 'upsert'
                  );
            } else if (projectionStatus === 'deleted') await removeAllHistory();
          }
          // The patient may have been archived while the upsert was in flight;
          // the archive's own delete could already have run. Re-read and take
          // the event back so a late upsert never outlives the archive.
          const reminderDecisionJob =
            gate === 'proceed' &&
            job.followUpSourceId !== undefined &&
            FOLLOW_UP_DECISION_JOB_STATUSES.has(job.appointmentStatus ?? '');
          const archivedDuringProjection =
            (action === 'upsert' || reminderDecisionJob) &&
            patientId !== undefined &&
            decideRetentionProjection(
              {},
              {
                appointment: recorded,
                patient: await this.readPatient(patientId)
              }
            ) === 'remove';
          if (archivedDuringProjection) {
            removal = true;
            if (action === 'upsert') {
              takeoverFailure = await this.projectMain(
                {
                  idempotencyKey: job.idempotencyKey,
                  action: 'cancel',
                  appointmentId: job.appointmentId,
                  correlationId: job.correlationId,
                  causationId: job.causationId,
                  appointmentStatus: isFollowUpProjection
                    ? 'follow_up_not_required'
                    : 'deleted',
                  startsAt: '',
                  endsAt: '',
                  colorId: CLINIC_EVENT_COLOR_ID,
                  transparency: 'opaque',
                  bookingKind
                },
                projectionOptions,
                isFollowUpProjection,
                at()
              );
              if (!isFollowUpProjection) await removeAllHistory();
            }
          } else if (
            reminderDecisionJob &&
            job.followUpSourceId !== undefined
          ) {
            // A booking/release can commit while the provider call is in
            // flight. Re-read the current entitlement before settling: an
            // older upsert or cancellation must not win over the newer state.
            const latest = await this.readFollowUpProjection(
              job.followUpSourceId,
              patientId
            );
            if (
              latest.projectionStatus !== projectionStatus ||
              latest.startsAt !== startsAt
            ) {
              const latestAction =
                latest.startsAt === ''
                  ? 'cancel'
                  : actionForStatus(latest.projectionStatus);
              removal = latestAction === 'cancel';
              await this.calendar.project(
                {
                  idempotencyKey: job.idempotencyKey,
                  action: latestAction,
                  appointmentId: job.appointmentId,
                  correlationId: job.correlationId,
                  causationId: job.causationId,
                  appointmentStatus:
                    latestAction === 'cancel'
                      ? 'follow_up_not_required'
                      : latest.projectionStatus,
                  startsAt: latest.startsAt,
                  endsAt:
                    latest.startsAt === ''
                      ? ''
                      : clinicEventEnd(latest.startsAt),
                  colorId: CLINIC_EVENT_COLOR_ID,
                  transparency: calendarTransparencyForStatus(
                    latest.projectionStatus
                  ),
                  bookingKind,
                  ...(title === undefined ? {} : { title })
                },
                projectionOptions
              );
            }
          }
          // Everything else is removed by now; the job stays for the event
          // that was taken over.
          if (takeoverFailure !== undefined) throw takeoverFailure.error;
        }
        // Or it would pass for one that made the earlier failures good.
        if (gate === 'skip') notSent = CALENDAR_JOB_OUTDATED;
        outcome = { kind: 'succeeded' };
      } catch (error) {
        calendarWide = error instanceof CalendarError && error.calendarWide;
        outlastsTheLimit =
          error instanceof CalendarError
            ? error.retryable
            : TRANSIENT_STORE_CODES.has(
                (error as { readonly code?: unknown } | null | undefined)?.code
              );
        outcome = {
          kind: 'failed',
          reason: error instanceof Error ? error.message : 'Unknown failure.',
          retryable:
            error instanceof CalendarError
              ? error.retryable
              : !(error instanceof DomainError)
        };
      }

      // 結算用結算當下的時刻：退避的起點是「這次嘗試何時失敗」，不是「這批
      // 何時開始」，settledAt 也才不會讓整批看起來同時完成。
      const result = await this.settle(
        job,
        outcome,
        at(),
        removal,
        outlastsTheLimit,
        notSent
      );
      if (action !== undefined) {
        this.recordMetric(() =>
          this.metrics.recordCalendarAttempt({
            destination: 'calendar',
            action,
            result:
              result === 'deadLettered'
                ? 'dead_lettered'
                : result === 'retried'
                  ? 'retried'
                  : result === 'superseded'
                    ? 'superseded'
                    : 'completed',
            retryable: outcome.kind === 'failed' ? outcome.retryable : null,
            attempt: job.attempts + 1,
            latencyMs: Math.max(0, this.monotonicNow() - attemptStartedAt)
          })
        );
      }
      if (result === 'completed') completed += 1;
      else if (result === 'retried') retried += 1;
      else if (result === 'deadLettered') deadLettered += 1;
      // superseded：租約已易主，本次嘗試不計入任何結局；claimed 已計數。
      // The other jobs would fail the same way; the next batch goes on.
      if (calendarWide) break;
    }

    const summary = { claimed, completed, retried, deadLettered };
    this.recordMetric(() =>
      this.metrics.recordBatch({
        ...summary,
        durationMs: Math.max(0, this.monotonicNow() - batchStartedAt)
      })
    );
    return summary;
  }

  /** 後台的待處理清單：需要人工補救的死信。 */
  public async deadLetters(): Promise<OutboxJob[]> {
    const snapshot = await this.db
      .collection(OUTBOX_COLLECTION)
      .where('status', '==', 'dead_letter')
      .get();
    return snapshot.docs.flatMap((document) => {
      try {
        return [parseOutboxSnapshot(document.id, document.data())];
      } catch {
        return [];
      }
    });
  }

  /**
   * 操作者在排除根因後，把一筆死信重新排入（runbook 步驟 3）。
   *
   * 刻意**只作用於死信**：正在重試或已完成的工作不該被人工插手，否則會與
   * worker 的租約打架。重新排入沿用**同一個 idempotencyKey**——這是冪等的
   * 關鍵，若日曆上其實已有事件（回應遺失的情境），重送只會 upsert 而不會
   * 產生第二筆。attempts 歸零給予全新的重試額度，並留下 requeuedAt／
   * requeuedBy 供稽核（runbook 步驟 5）。
   *
   * 回傳是否真的重新排入：對非死信的工作回傳 false，讓呼叫端知道沒動作，
   * 而不是靜默假成功。
   *
   * `now` 可注入，與 `processDue` 一致。重新排入之後，這筆工作要不要被領取，
   * 是拿它的 `nextAttemptAt` 和 worker 的 now 比對出來的——兩邊若各自取時間，
   * 補救動作就會依賴「系統時鐘剛好同步」這個沒人保證的前提。
   */
  public async requeue(
    jobId: string,
    operatorId: string,
    now = new Date().toISOString()
  ): Promise<boolean> {
    assertUtcTimestamp(now, 'outbox.now');
    return this.db.runTransaction(async (transaction) => {
      const reference = this.db.collection(OUTBOX_COLLECTION).doc(jobId);
      const snapshot = await transaction.get(reference);
      if (!snapshot.exists) return false;
      if (snapshot.data()?.['status'] !== 'dead_letter') return false;

      // nextAttemptAt 設成「現在」而不是刪除欄位。
      //
      // 先前這裡刪掉欄位，靠 isDue 的 `=== undefined` 分支代表「立即到期」。
      // 那個約定在領取改成 `nextAttemptAt <= now` 的範圍查詢之後會變成陷阱：
      // Firestore 的範圍查詢不回傳缺少該欄位的文件，所以重新排入的工作會從
      // 佇列裡整個消失——正是操作者最不希望在補救死信時發生的事。
      transaction.update(reference, {
        status: 'pending',
        attempts: 0,
        needsOperator: false,
        leaseOwner: FieldValue.delete(),
        leaseExpiresAt: FieldValue.delete(),
        lastError: FieldValue.delete(),
        nextAttemptAt: now,
        requeuedAt: now,
        requeuedBy: operatorId
      });
      return true;
    });
  }
}
