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
    // 基準填成非數字時兩種比較都不成立，寫成 !(<=) 才會算失敗。
    worse: rows.filter(({ now, allowed }) => !(now <= allowed)),
    better: rows.filter(({ now, allowed }) => now < allowed)
  };
}

/**
 * 基準要剛好等於現況：變多是新債；變少而沒調低，下一個 PR 就能把修好的錯誤
 * 加回來而不被發現。--update 只會調低，所以更新後只剩「變多」會失敗。
 */
export function baselineFailure({ worse, better }, { updated = false } = {}) {
  if (worse.length > 0) return 'worse';
  return better.length > 0 && !updated ? 'stale' : undefined;
}

/** 語法錯誤（TS1xxx，以及 .js 裡的 TypeScript 語法 TS8xxx）會讓 tsc 不做型別檢查，其他檔的錯誤全部消失，所以一律算失敗。 */
export function syntaxErrors(output) {
  return output
    .split('\n')
    .filter((line) => /\): error TS[18]\d{3}:/.test(line))
    .filter((line) => !line.includes('/public/vendor/'));
}

/** 檢查有沒有真的涵蓋每個檔：設定被改窄、關掉或用註解跳過都算失敗。 */
export function coverageProblems({ config, sources, unchecked = {} }) {
  const problems = [];
  if (config.compilerOptions?.checkJs !== true)
    problems.push('apps/web/tsconfig.json 的 checkJs 必須是 true');
  if (config.compilerOptions?.noCheck)
    problems.push('apps/web/tsconfig.json 不能開 noCheck');
  const included = new Set(
    (config.files ?? []).map((file) => `apps/web/${file.replace(/^\.\//, '')}`)
  );
  if (sources.length === 0) problems.push('apps/web 底下沒有掃到任何 .js');
  for (const { path, content } of sources) {
    if (!included.has(path) && !(path in unchecked))
      problems.push(`${path} 不在 apps/web/tsconfig.json 的檢查範圍`);
    if (/@ts-nocheck/.test(content))
      problems.push(`${path} 用 @ts-nocheck 跳過了檢查`);
  }
  return problems;
}
