// 「要聯絡的客人」的三個請求。request 是工作臺的 client.request(path, options)；
// 冪等鍵由線上 transport 加上（同一件事重送沿用同一把）。欄位規則見 packages/contracts/src/contacts.ts。

const post = (request, path, body) =>
  request(path, { method: 'POST', body: JSON.stringify(body) });

// 回診類的列用 openedAt 當第二把鎖，要原樣送回；預約類的版本不會重來，不可送。
const lock = (row) => ({
  target: row.target,
  expectedRevision: row.revision,
  ...(row.target.kind === 'follow_up' && row.openedAt !== undefined
    ? { openedAt: row.openedAt }
    : {})
});

export const outcomeBody = (row, { outcome, nextCallOn }) => ({
  ...lock(row),
  outcome,
  ...(nextCallOn ? { nextCallOn } : {})
});

export const ownerBody = (row, consultantId) => ({
  ...lock(row),
  consultantId: consultantId === '' ? null : consultantId
});

/** 清單；擋掉形狀不對的回應，免得畫出半張空白的列。 */
export async function readContacts(request) {
  const answer = await request('/contacts');
  if (!Array.isArray(answer?.contacts))
    throw new Error('要聯絡的客人暫時讀不到。');
  return { rows: answer.contacts, truncated: answer.truncated === true };
}

export const recordContact = (request, row, input) =>
  post(request, '/contacts/outcome', outcomeBody(row, input));

export const reassignContact = (request, row, consultantId) =>
  post(request, '/contacts/owner', ownerBody(row, consultantId));
