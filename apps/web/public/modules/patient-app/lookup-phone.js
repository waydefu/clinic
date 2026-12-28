// 預約頁查詢回診送出前用。

/**
 * 要拿去查的號碼。手機自動填入的 +886／886 本國手機換成 09 開頭的 10 碼；伺服器兩種寫法
 * 都會查（OWNER-ANSWERS-2026-12-28），所以只送一次，查錯的次數也只算一次。
 * 全形數字、點號、貼上帶進來的隱形字元伺服器不收，先整理掉：它比對時只看數字。
 */
function lookupPhone(value) {
  const plain = value.normalize('NFKC');
  // 夾了文字的不猜，原樣送出。
  if (/\p{L}|[^\P{N}0-9]/u.test(plain)) return value;
  const digits = plain.replace(/\D/g, '');
  return /^8869\d{8}$/.test(digits)
    ? `0${digits.slice(3)}`
    : plain.replace(/[^0-9+\-() ]/g, '');
}

export { lookupPhone };
