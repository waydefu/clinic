import { spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { isDirectRun } from './direct-run.mjs';

// 手機矩陣（PHONE-GATE）的量測腳本：跑 tests/e2e/phone-matrix.spec.ts，把每一格
// 的量測（attachment `phone-matrix-probe`）整理成一格一行，並寫成 JSON。
//
//   node scripts/phone-matrix-measure.mjs [--project=chromium|webkit]
//     [--grep=<pattern>] [--system-fonts] [--out=<file>]
//
// 預設用 tests/support/ci-fonts.conf（FONTCONFIG_FILE）模擬 CI 的 DejaVu Sans：
// 本機 Noto CJK 的數字比較窄，本機量到不溢出的版面在 CI 可能多 7–20px。
// `--system-fonts` 改用本機字型；已經設了 FONTCONFIG_FILE 就照用。
//
// 這會開瀏覽器跑 e2e，是重指令；記憶體吃緊的機器一次只跑一個 --project。
// 量測只描述畫面；通過與否看 spec 本身的斷言。

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
export const CI_FONTS = join(REPO, 'tests', 'support', 'ci-fonts.conf');
const SPEC = 'tests/e2e/phone-matrix.spec.ts';

export function measurementEnv(env, { systemFonts = false } = {}) {
  if (systemFonts || env.FONTCONFIG_FILE) return { ...env };
  return { ...env, FONTCONFIG_FILE: CI_FONTS };
}

/** 從 Playwright JSON 報告取出每一格的量測。 */
export function collectProbeRecords(report) {
  const records = [];
  const visit = (suite) => {
    for (const spec of suite.specs ?? [])
      for (const test of spec.tests ?? [])
        for (const result of test.results ?? [])
          for (const attachment of result.attachments ?? []) {
            if (attachment.name !== 'phone-matrix-probe') continue;
            if (typeof attachment.body !== 'string') continue;
            records.push(
              ...JSON.parse(Buffer.from(attachment.body, 'base64').toString())
            );
          }
    for (const child of suite.suites ?? []) visit(child);
  };
  for (const suite of report.suites ?? []) visit(suite);
  return records;
}

const FIELDS = ['clipped', 'labels', 'text', 'target44', 'shape'];

/**
 * 一格一行；有問題的欄位逐項列在下面。斷言合格的欄位標 *，NOT_YET（斷言仍然
 * 不合格）的欄位標 !。
 */
export function formatRecords(records) {
  const lines = [];
  for (const record of records) {
    const asserted = (field) =>
      record.checks.includes(field)
        ? '*'
        : (record.pending ?? []).some((debt) => debt.check === field)
          ? '!'
          : '';
    const counts = FIELDS.map(
      (field) => `${field}${asserted(field)}=${record.probe[field].length}`
    ).join(' ');
    lines.push(
      `${record.project} ${record.surface}/${record.state} ${record.viewport} overflow${asserted('overflow')}=${record.probe.overflow} ${counts}`
    );
    for (const field of FIELDS)
      for (const { key, detail } of record.probe[field])
        lines.push(`    ${field}: ${key} ${detail}`.trimEnd());
  }
  return lines.join('\n');
}

async function main() {
  const option = (name) =>
    process.argv
      .find((argument) => argument.startsWith(`--${name}=`))
      ?.slice(name.length + 3);
  const out =
    option('out') ?? join(REPO, 'output', 'phone-matrix', 'measurements.json');
  const reportFile = join(dirname(out), 'playwright-report.json');
  await mkdir(dirname(out), { recursive: true });

  const args = [
    join(REPO, 'node_modules', '@playwright', 'test', 'cli.js'),
    'test',
    SPEC,
    '--reporter=json'
  ];
  if (option('project') !== undefined)
    args.push(`--project=${option('project')}`);
  if (option('grep') !== undefined) args.push(`--grep=${option('grep')}`);

  const env = measurementEnv(process.env, {
    systemFonts: process.argv.includes('--system-fonts')
  });
  console.log(`FONTCONFIG_FILE=${env.FONTCONFIG_FILE ?? '(system default)'}`);
  const run = spawnSync(process.execPath, args, {
    cwd: REPO,
    env: { ...env, PLAYWRIGHT_JSON_OUTPUT_NAME: reportFile },
    stdio: ['ignore', 'ignore', 'inherit']
  });

  const records = collectProbeRecords(
    JSON.parse(await readFile(reportFile, 'utf8'))
  );
  await writeFile(out, `${JSON.stringify(records, null, 1)}\n`);
  console.log(formatRecords(records));
  console.log(`\n${records.length} cells → ${out}`);
  process.exitCode = run.status ?? 1;
}

if (isDirectRun(import.meta.url)) await main();
