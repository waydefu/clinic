/**
 * 前端（apps/web 的 .js）型別檢查。既有的錯誤多半是 DOM 型別註解不足，記在基準檔；
 * 新檔與已清乾淨的檔必須是 0。調低基準：node scripts/check-web-types.mjs --update
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { compareTypeErrors, countTypeErrors } from './web-types-ratchet.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const baselinePath = path.join(root, 'scripts/web-types-baseline.json');
const tsc = path.join(
  path.dirname(
    createRequire(import.meta.url).resolve('typescript/package.json')
  ),
  'bin/tsc'
);
const run = spawnSync(
  process.execPath,
  [tsc, '-p', 'apps/web/tsconfig.json', '--pretty', 'false'],
  { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
);
const counts = countTypeErrors(run.stdout ?? '');
const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
// tsc 沒跑成（設定檔錯誤、當掉）時沒有任何可數的錯誤，不能當成通過。
if (run.status === null || (run.status !== 0 && total === 0)) {
  console.error(`Web type check did not run:\n${run.stdout}${run.stderr}`);
  process.exit(1);
}
const { worse, better } = compareTypeErrors(
  counts,
  JSON.parse(readFileSync(baselinePath, 'utf8'))
);
if (process.argv.includes('--update')) {
  if (worse.length > 0) {
    console.error('基準只能調低；先修好變多的檔。');
    process.exit(1);
  }
  const sorted = Object.fromEntries(
    Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : 1))
  );
  writeFileSync(baselinePath, `${JSON.stringify(sorted, null, 2)}\n`);
}
if (worse.length > 0) {
  console.error('Web type check failed（型別錯誤變多）:');
  for (const { file, now, allowed } of worse) {
    console.error(`- ${file}: ${now} 個，上限 ${allowed}`);
    for (const line of run.stdout.split('\n'))
      if (line.startsWith(`${file}(`)) console.error(`    ${line}`);
  }
  process.exit(1);
}
for (const { file, now, allowed } of better)
  console.log(`可調低基準：${file} ${allowed} → ${now}`);
console.log(
  `Web type check passed (既有 ${total} 個，分布在 ${Object.keys(counts).length} 個檔；其他檔為 0).`
);
