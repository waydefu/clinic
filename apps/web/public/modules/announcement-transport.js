// 主管存公告用的傳輸（OWNER-ANSWERS-2026-12-17）。這一包不接到任何畫面；
// 設定頁的公告表單用這兩個函式讀草稿、存公告。
import { ApiClientError, httpTransportError } from './api-client.js';
import { isPausedResponse, PAUSED_FOR_STAFF } from './paused-response.js';

const REVISION_FIELD = 'expectedRevision';

function newKey() {
  return `idem_${crypto.randomUUID().replaceAll('-', '')}`;
}

// 逾時或讀到一半斷線：和斷線同一句、可重試（重送沿用同一把冪等鍵）。
// 呼叫端自己取消（AbortError）原樣丟回。
function unreachable(error) {
  if (error?.name === 'AbortError') return error;
  return new ApiClientError('目前無法連線', {
    code: 'SERVICE_UNAVAILABLE',
    retryable: true,
    cause: error
  });
}

/**
 * @param {string} url
 * @param {{
 *   method: string;
 *   body?: object;
 *   fetchImpl?: typeof fetch;
 *   signal?: AbortSignal;
 * }} options
 */
async function call(
  url,
  { method, body, fetchImpl = globalThis.fetch.bind(globalThis), signal }
) {
  const csrf = globalThis.sessionStorage?.getItem('calPilotCsrf') ?? undefined;
  const deadline = AbortSignal.timeout(30_000);
  const response = await fetchImpl(url, {
    method,
    headers: {
      Accept: 'application/json',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(csrf === undefined || csrf === '' ? {} : { 'X-CSRF-Token': csrf })
    },
    credentials: 'same-origin',
    signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  }).catch((error) => {
    throw error?.name === 'TimeoutError' ? unreachable(error) : error;
  });
  const payload = await response.json().catch((error) => {
    if (response.ok && error?.name !== 'SyntaxError') throw unreachable(error);
    return undefined;
  });
  if (response.ok) return payload;
  const error = payload?.error;
  throw httpTransportError({
    status: response.status,
    code: typeof error?.code === 'string' ? error.code : undefined,
    correlationId: error?.correlationId,
    message: isPausedResponse(response) ? PAUSED_FOR_STAFF : error?.message,
    reason: error?.reason
  });
}

/** `{ status, title, body, revision, updatedAt }`；還沒存過是空草稿、版本 0。 */
export function readAnnouncementDraft(options = {}) {
  return call('/v1/announcement/draft', { ...options, method: 'GET' });
}

/**
 * 存公告。`expectedRevision` 是讀到的版本；別人先存過就丟 CONFLICT。
 * 逾時後重送要帶同一把 `idempotencyKey`，伺服器才會當成同一次。
 */
export function saveAnnouncement(
  { expectedRevision, status, title, body, idempotencyKey = newKey() },
  options = {}
) {
  if (!Number.isInteger(expectedRevision) || expectedRevision < 0)
    throw new TypeError(`${REVISION_FIELD} must be a whole number.`);
  return call('/v1/announcement', {
    ...options,
    method: 'PUT',
    body: {
      idempotencyKey,
      [REVISION_FIELD]: expectedRevision,
      status,
      title,
      body
    }
  });
}
