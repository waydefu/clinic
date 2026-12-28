// 預約頁查詢回診送出前用。

/**
 * 要拿去查的號碼。寫法照客人打的（09 或帶國碼），不替他換：兩種寫法各有一位客人時，
 * 伺服器先認他打的那一種，另一種也會查（OWNER-ANSWERS-2026-12-28）。
 * 全形數字、點號、貼上帶進來的隱形字元伺服器不收，先整理掉：它比對時只看數字。
 */
function lookupPhone(value) {
  const plain = value.normalize('NFKC');
  // 夾了文字的不猜，原樣送出。
  return /\p{L}|[^\P{N}0-9]/u.test(plain)
    ? value
    : plain.replace(/[^0-9+\-() ]/g, '');
}

export { lookupPhone };
