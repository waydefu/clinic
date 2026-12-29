import { isPausedResponse, PAUSED_FOR_STAFF } from './paused-response.js';
import {
  calendarPilotAuthenticationGeneration,
  EXPIRED_WRITE
} from './calendar-pilot-authority.js';
async function clearCalendarPilotClientAuthState(storage) {
  const generation = calendarPilotAuthenticationGeneration();
  const session = await import('./pilot-google-totp-session.js');
  // 載入的這段時間又登入了：不清掉新的。
  if (generation !== calendarPilotAuthenticationGeneration()) return;
  session.clearCalendarPilotClientAuthState(storage);
}
export { forgetAllSends } from './booking-retry-store.js';
import { schedulesEqual } from './schedule-engine.js';
import { overdueAppointments } from './case-management.js';
import { applyOnlineStateLimits } from './online-panels.js';
import {
  idempotencyKey,
  mapInternalTestBookingRequest
} from './booking-request-map.js';
import {
  clearInternalTestReturnSession,
  forgetSettledKeys,
  keepAcrossReload,
  outlivesReload,
  publicBookingLocation,
  releaseStickyKey,
  rememberReturnSession,
  returnContext,
  returnGeneration,
  returnSessionForRequest,
  sameReturnContext,
  stickyKey,
  storedReturnSession
} from './booking-send-keys.js';
import {
  applyDeleteContractWrite,
  applyFollowUpContractWrite
} from './booking-local-writes.js';
import {
  listedAppointment,
  mergeServerFollowUps,
  overlayListedSlots,
  overlayPublishedSchedule,
  withSlots
} from './booking-listed-state.js';
export { mapInternalTestBookingRequest } from './booking-request-map.js';
export {
  clearInternalTestReturnSession,
  renewHeldKeys
} from './booking-send-keys.js';
export {
  applyDeleteContractWrite,
  applyEditWrite,
  applyFollowUpContractWrite
} from './booking-local-writes.js';
export { mergeServerFollowUps } from './booking-listed-state.js';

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

function parseBody(options) {
  if (typeof options.body !== 'string') return {};
  try {
    const parsed = JSON.parse(options.body);
    return parsed !== null && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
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

let noteSaveFailed = false;

/** 取走並清除「建立預約後備註補存失敗」旗標，給畫面接在成功訊息後提示。 */
export function consumeNoteSaveFailure() {
  const failed = noteSaveFailed;
  noteSaveFailed = false;
  return failed;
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
  // 伺服器收下了：還沒改畫面，先記下來（丟掉寫入前讀的背景更新）。
  onAccepted,
  // 要的都讀完了，等手放開；之後換資料到畫好（onCommitted）是同一口氣，中間不等。
  released = () => Promise.resolve(),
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
    forgetSettledKeys(`/v1${path}`);
  }

  onAccepted?.(result);

  if (Array.isArray(result?.appointments)) {
    await released();
    onCommitted?.(result);
    return result;
  }
  if (path === '/schedule/publish') {
    // 讀不到時先把送出並已被接受的已發布版本套到畫面，其餘交給寫入後的背景重讀（N3-1）。
    const publishedState = (latest) => {
      const schedule = body.schedule ?? latest.schedule;
      return latest.scheduleMeta?.publishedVersion >= result?.publishedVersion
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
    };
    // 發布已被伺服器接受；之後的重讀失敗不可回報成「未發布」。
    const listed = await request('/state').catch(() => undefined);
    await released();
    const refreshed = listed ?? publishedState(currentState?.() ?? state);
    onCommitted?.(refreshed);
    return refreshed;
  }

  const changed = typeof result?.appointmentId === 'string';
  const occupancy = changed && isOccupancyWritePath(path);
  const read = occupancy
    ? await refreshOccupancy((nextPath) => request(nextPath), state).catch(
        () => ({ slots: [], slotsUnread: true })
      )
    : undefined;
  // 櫃台代建：本機患者 id 與伺服器不同，改用伺服器清單的 id，之後從這筆看診按
  // 「約回診」才找得到患者。讀不到就維持原狀。
  const listed =
    occupancy && path === '/bookings' && body.origin === 'staff'
      ? await request('/state').catch(() => undefined)
      : undefined;
  await released();

  let nextState = state;
  let applied = false;
  try {
    // 送出途中背景更新可能已換上新的 state；要接著用真正被改到的那一份，否則
    // 畫面會退回送出前的樣子（#863 web-workbench-2）。
    nextState = applyContractWrite?.(path, body, result) ?? state;
    applied = true;
    if (occupancy) {
      applyDeleteContractWrite(nextState, path, result);
      nextState = withSlots(currentState?.() ?? nextState, read);
      const find = (from) =>
        from?.appointments?.find((item) => item.id === result.appointmentId);
      const own = find(nextState);
      const patientId = find(listed)?.patientId;
      if (typeof patientId === 'string' && own !== undefined) {
        own.patientId = patientId;
        const patient = listed.patients?.find((item) => item.id === patientId);
        if (
          patient !== undefined &&
          !nextState.patients?.some((item) => item.id === patientId)
        )
          nextState.patients = [...(nextState.patients ?? []), patient];
      }
    } else if (changed && /^\/follow-ups\/[A-Za-z0-9_-]+$/.test(path)) {
      applyFollowUpContractWrite(nextState, path, body, result);
    }
    return nextState;
  } finally {
    if (applied) onCommitted?.(nextState);
  }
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
    reauthToken = undefined,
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
  if (reauthToken !== undefined) headers['x-reauth-id-token'] = reauthToken;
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
      globalThis.dispatchEvent?.(
        new CustomEvent('workbench:session-ended', {
          detail: payload?.error?.code
        })
      );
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
    // 診所暫停線上預約：伺服器還沒開始做，不是結果不明。
    if (isPausedResponse(response)) {
      failure.paused = true;
      if (!isPublic) failure.message = PAUSED_FOR_STAFF;
    }
    if (
      response.status === 401 &&
      headers['x-return-session'] !== undefined &&
      context !== undefined &&
      sameReturnContext(context)
    ) {
      clearInternalTestReturnSession();
      failure.returnSessionExpired = true;
    }
    // 看得到這句的只有重新登入後接著填的人（session-hold.js）。
    if (response.status === 401 && !isPublic && mapped.method !== 'GET') {
      failure.message = EXPIRED_WRITE;
      failure.sessionExpired = true;
    }
    throw failure;
  }
  // 讀取回了成功、內容卻斷掉：是沒讀到，不能當成「沒有資料」；和逾時一樣可以重試。
  if (payload === undefined && mapped.method === 'GET')
    throw toError({ status: 503 });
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
            returnGeneration() === context.generation + 1 &&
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
        appointments: listed.appointments.map((item) =>
          listedAppointment(item, { patientRead })
        )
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
        returnContext: context,
        // 只放在標頭：不進內容，重送用的指紋也不會記到它。
        reauthToken: isPost ? options.reauthToken : undefined
      });
      // 客人自己約、改期、取消回了成功，內容卻斷掉、讀不出來：伺服器可能已經做好，和逾時
      // 一樣是結果不明，key 也要留著。
      if (
        held !== undefined &&
        payload === undefined &&
        publicBookingLocation()
      )
        throw toError({ status: 503 });
      releaseStickyKey(held);
      if (
        mapped.method === 'GET' &&
        session !== undefined &&
        !sameReturnContext(context)
      )
        throw new DOMException('Booking context changed.', 'AbortError');
    } catch (error) {
      // 逾時、斷線、5xx、429 結果不明，保留 key；其餘 4xx 是明確答覆，換新 key。登入過期
      // 也留著：同一個人接著填、再按一次要是同一筆。更早那一次結果不明的，現在還是不明。
      if (error?.sessionExpired) {
        if (held?.held.unsure) {
          error.retryable = true;
          error.message = '登入過期了。';
        }
      } else if (error?.retryable !== false) {
        if (held && !error.paused) held.held.unsure = true;
      } else {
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
      if (lookupGeneration !== returnGeneration() || !publicBookingLocation()) {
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
