/**
 * 前端型別檢查的比對規則：每個檔的錯誤數只能變少。純函式，供
 * check-web-types.mjs 與測試共用。
 */

/** tsc 輸出 → { 檔案: 錯誤數 }。vendor 是 packages/domain 的產物，在來源那邊檢查。 */
export function countTypeErrors(output) {
  const counts = {};
  for (const line of output.split('\n')) {
    const file = /^(.+?)\(\d+,\d+\): error TS\d+:/.exec(line)?.[1];
    if (file === undefined) continue;
    const name = file.replaceAll('\\', '/');
    if (name.includes('/public/vendor/')) continue;
    counts[name] = (counts[name] ?? 0) + 1;
  }
  return counts;
}

/** 比基準多的檔（沒列在基準裡的檔，基準是 0），以及可以調低的檔。 */
export function compareTypeErrors(counts, baseline) {
  const files = [
    ...new Set([...Object.keys(baseline), ...Object.keys(counts)])
  ].sort();
  const rows = files.map((file) => ({
    file,
    now: counts[file] ?? 0,
    allowed: baseline[file] ?? 0
  }));
  return {
    worse: rows.filter(({ now, allowed }) => now > allowed),
    better: rows.filter(({ now, allowed }) => now < allowed)
  };
}
