/**
 * 前端（apps/web 的 .js）型別檢查。既有的錯誤多半是 DOM 型別註解不足，記在基準檔；
 * 新檔與已清乾淨的檔必須是 0。修掉錯誤就要在同一個 PR 調低基準：node scripts/check-web-types.mjs --update
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  baselineFailure,
  compareTypeErrors,
  countTypeErrors,
  coverageProblems,
  syntaxErrors
} from './web-types-ratchet.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const baselinePath = path.join(root, 'scripts/web-types-baseline.json');
const tsc = path.join(
  path.dirname(
    createRequire(import.meta.url).resolve('typescript/package.json')
  ),
  'bin/tsc'
);
// 只負責載入登入功能的小檔；它匯入的 calendar-pilot-client.js 是建置時才產生的。
const UNCHECKED = { 'apps/web/public/calendar-pilot-entry.js': true };
const LISTED = 20;

const runTsc = (...options) =>
  spawnSync(
    process.execPath,
    [tsc, '-p', 'apps/web/tsconfig.json', ...options],
    { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
  );
const sources = ['apps/web/public', 'apps/web/src'].flatMap((directory) =>
  readdirSync(path.join(root, directory), { recursive: true })
    .map((name) => `${directory}/${name.replaceAll('\\', '/')}`)
    .filter((file) => file.endsWith('.js') && !file.includes('/vendor/'))
    .map((file) => ({
      path: file,
      content: readFileSync(path.join(root, file), 'utf8')
    }))
);
const shown = runTsc('--showConfig');
if (shown.status !== 0) {
  console.error(`Web type check did not run:\n${shown.stdout}${shown.stderr}`);
  process.exit(1);
}
const uncovered = coverageProblems({
  config: JSON.parse(shown.stdout),
  sources,
  unchecked: UNCHECKED
});
if (uncovered.length > 0) {
  console.error('Web type check failed（有檔案沒被檢查）:');
  for (const problem of uncovered) console.error(`- ${problem}`);
  process.exit(1);
}

const run = runTsc('--pretty', 'false');
const counts = countTypeErrors(run.stdout ?? '');
const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
// tsc 沒跑成（設定檔錯誤、當掉）時沒有任何可數的錯誤，不能當成通過。
if (run.status === null || (run.status !== 0 && total === 0)) {
  console.error(`Web type check did not run:\n${run.stdout}${run.stderr}`);
  process.exit(1);
}
const broken = syntaxErrors(run.stdout);
if (broken.length > 0) {
  console.error('Web type check failed（語法錯誤會讓其他檔的型別檢查失效）:');
  for (const line of broken.slice(0, LISTED)) console.error(`- ${line}`);
  process.exit(1);
}
const { worse, better } = compareTypeErrors(
  counts,
  JSON.parse(readFileSync(baselinePath, 'utf8'))
);
const updated = process.argv.includes('--update');
const failure = baselineFailure({ worse, better }, { updated });
if (updated) {
  if (worse.length > 0) {
    console.error('基準只能調低；先修好變多的檔。');
    process.exit(1);
  }
  const sorted = Object.fromEntries(
    Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : 1))
  );
  writeFileSync(baselinePath, `${JSON.stringify(sorted, null, 2)}\n`);
}
if (failure === 'worse') {
  console.error('Web type check failed（型別錯誤變多）:');
  for (const { file, now, allowed } of worse) {
    console.error(
      `- ${file}: ${now} 個，上限 ${allowed}，多了 ${now - allowed} 個`
    );
    const lines = run.stdout
      .split('\n')
      .filter((line) => line.replaceAll('\\', '/').startsWith(`${file}(`));
    for (const line of lines.slice(0, LISTED)) console.error(`    ${line}`);
    if (lines.length > LISTED)
      console.error(`    …另有 ${lines.length - LISTED} 個（含既有的）`);
  }
  console.error(
    '先看這次改到的行。全部錯誤：node_modules/.bin/tsc -p apps/web/tsconfig.json\n' +
      '升級 TypeScript 或套件讓既有檔變多時，才手動調高 scripts/web-types-baseline.json，並在 PR 說明原因。'
  );
  process.exit(1);
}
if (failure === 'stale') {
  console.error('Web type check failed（錯誤變少了，基準還沒跟著調低）:');
  for (const { file, now, allowed } of better)
    console.error(`- ${file}: 現在 ${now} 個，基準寫 ${allowed}`);
  console.error(
    '跑 node scripts/check-web-types.mjs --update，把 scripts/web-types-baseline.json 一起提交。'
  );
  process.exit(1);
}
console.log(
  `Web type check passed (既有 ${total} 個，分布在 ${Object.keys(counts).length} 個檔；其他檔為 0).`
);
