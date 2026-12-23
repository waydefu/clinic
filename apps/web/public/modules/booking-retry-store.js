// 送出預約後逾時，客人重新整理再送一次時，要沿用同一把 key，伺服器才會回放原本
// 那筆，而不是說這支電話已經有預約（SHORTCUT-LEDGER-2026-12-13 第 3 筆）。
// 只在這個分頁留下「雜湊、key、最後一次送出的時間」，五分鐘內有效；姓名、電話、生日、
// 國籍與備註都不存。雜湊混了那把隨機 key，所以每次都不同。
// 瀏覽器不能存或不能算雜湊時什麼都不做：照原本的 key 送出，不擋預約。
const STORAGE_KEY = 'bookingRetry';
export const RETRY_WINDOW_MS = 300_000;
// 這次載入頁面後送過的 key → 它的答覆是否也了結重新整理前的那一次。
const sentHere = new Map();

function read() {
  const saved = JSON.parse(
    globalThis.sessionStorage.getItem(STORAGE_KEY) ?? '[]'
  );
  return saved.filter(({ at }) => Date.now() - at < RETRY_WINDOW_MS);
}

function write(records) {
  if (records.length === 0) globalThis.sessionStorage.removeItem(STORAGE_KEY);
  else globalThis.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(records));
}

// 伺服器不把備註算進「同一筆」的判斷，這裡也不算；只改備註仍是同一筆。
async function digest(key, { url, body }) {
  const content = JSON.stringify([
    key,
    url,
    { ...body, idempotencyKey: undefined, patientNote: undefined }
  ]);
  const bytes = await globalThis.crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(content)
  );
  return Array.from(new Uint8Array(bytes), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('');
}

/**
 * 送出前記下這一次；重新整理前五分鐘內送過同一份內容，就回那一次的 key。
 *
 * @param {{ url: string, body: Record<string, unknown> }} request
 * @param {string} key 呼叫端要用的 key（同一頁的重送已經是同一把）
 * @returns {Promise<{ key: string, settles: boolean }>} `settles`：重新整理前留下的
 *   只有這一筆，得到明確答覆就全部有結果了
 */
export async function rememberSend(request, key) {
  try {
    const records = read();
    let found = records.find(({ k }) => k === key);
    // 這次載入後送過的由呼叫端的記憶體管（改了備註就是另一次）；這裡只補重新整理前的。
    for (const record of records)
      if (
        found === undefined &&
        !sentHere.has(record.k) &&
        record.h === (await digest(record.k, request))
      )
        found = record;
    const record = found ?? { h: await digest(key, request), k: key };
    record.at = Date.now();
    // 算雜湊時可能有別的送出寫過，重讀一次再併進去。
    write([...read().filter(({ k }) => k !== record.k), record]);
    if (!sentHere.has(record.k))
      sentHere.set(record.k, found !== undefined && records.length === 1);
    return { key: record.k, settles: sentHere.get(record.k) };
  } catch {
    return { key, settles: false };
  }
}

/** 有明確答覆了：這把 key 不再沿用。 */
export function forgetSend(key) {
  try {
    write(read().filter(({ k }) => k !== key));
  } catch {
    // 讀不到就沒有東西要清。
  }
}
