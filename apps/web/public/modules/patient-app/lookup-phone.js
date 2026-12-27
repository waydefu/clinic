// 預約頁查詢回診送出前用。

/**
 * 手機自動填入的 +886／886 本國手機換成 09 開頭的 10 碼，其他輸入原樣回傳
 * （OWNER-ANSWERS-2026-12-27）。
 */
function lookupPhone(value) {
  const bare = value.replace(/[^\p{L}\p{N}]/gu, '');
  return /^8869\d{8}$/.test(bare) ? `0${bare.slice(3)}` : value;
}

export { lookupPhone };
