// 主管存公告用的傳輸（OWNER-ANSWERS-2026-12-17）。這一包不接到任何畫面；
// 設定頁的公告表單用這兩個函式讀草稿、存公告。
import { httpTransportError } from './api-client.js';

const REVISION_FIELD = 'expectedRevision';

function newKey() {
  return `idem_${crypto.randomUUID().replaceAll('-', '')}`;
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
  const response = await fetchImpl(url, {
    method,
    headers: {
      Accept: 'application/json',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(csrf === undefined || csrf === '' ? {} : { 'X-CSRF-Token': csrf })
    },
    credentials: 'same-origin',
    signal,
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const payload = await response.json().catch(() => undefined);
  if (response.ok) return payload;
  const error = payload?.error;
  throw httpTransportError({
    status: response.status,
    code: typeof error?.code === 'string' ? error.code : undefined,
    correlationId: error?.correlationId,
    message: error?.message,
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
