// 預約頁查詢回診送出前用。

/**
 * 要拿去查的號碼，照順序試。手機自動填入的 +886／886 本國手機先換成 09 開頭的 10 碼，
 * 查不到再用他打的號碼（OWNER-ANSWERS-2026-12-27；外國籍客人可能就是留 +886…）。
 * 其他號碼只有一個，照他打的查。
 * 全形數字、點號、貼上帶進來的隱形字元伺服器不收，先整理掉：它比對時只看數字。
 */
function lookupPhones(value) {
  const plain = value.normalize('NFKC');
  // 夾了文字的不猜，原樣送出。
  if (/\p{L}|[^\P{N}0-9]/u.test(plain)) return [value];
  const digits = plain.replace(/\D/g, '');
  return /^8869\d{8}$/.test(digits)
    ? [`0${digits.slice(3)}`, `+${digits}`]
    : [plain.replace(/[^0-9+\-() ]/g, '')];
}

export { lookupPhones };
