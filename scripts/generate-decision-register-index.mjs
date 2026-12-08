import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { isDirectRun } from './direct-run.mjs';

export const REGISTER = 'docs/product/phase-1-decision-register.md';
export const INDEX = 'docs/product/decision-register-index.md';

// One row per `## ` section of the register, in register order. The register
// stays the only Canon; this file is a generated finding aid (audit B1.4).
// Lines inside ``` fences are content, not structure. A section that holds
// `### ` sub-entries has no single status of its own.
export function parseSections(text) {
  const sections = [];
  let current = null;
  let fenced = false;
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (line.startsWith('```')) fenced = !fenced;
    if (fenced) continue;
    const heading = /^## (.+)$/.exec(line);
    if (heading) {
      current = { title: heading[1].trim(), status: null, subEntries: false };
      sections.push(current);
      continue;
    }
    if (current && line.startsWith('### ')) current.subEntries = true;
    const status = /^- Status:\s*(.+)$/.exec(line);
    if (current && current.status === null && status)
      current.status = status[1].trim();
  }
  if (sections.length === 0)
    throw new Error(`${REGISTER} has no "## " sections`);
  return sections;
}

export function sectionDate(title) {
  const iso = /\d{4}-\d{2}-\d{2}/.exec(title);
  return iso ? iso[0] : '—';
}

const cell = (value) => value.replace(/\|/g, '\\|');

export function renderIndex(sections) {
  const statusOf = (s) =>
    s.subEntries ? '（見子條目）' : (s.status ?? '（未標 Status）');
  // No row numbers or totals: a new entry must not rewrite every other row.
  const rows = sections.map(
    (s) =>
      `| ${cell(s.title)} | ${sectionDate(s.title)} | ${cell(statusOf(s))} |`
  );
  return [
    '# 決策登記簿索引（自動產生）',
    '',
    `由 \`scripts/generate-decision-register-index.mjs\` 依 [決策登記簿](phase-1-decision-register.md) 的 \`## \` 段落產生，不要手改；登記簿改了就重跑 \`node scripts/generate-decision-register-index.mjs\`。政策內容與效力只以登記簿本文為準，本表只是查找用。`,
    '',
    '依登記簿順序。「Status」取段落內第一個 `- Status:` 行；含 `### ` 子條目的段落標「見子條目」；沒有的照實標未標。',
    '',
    '| 段落 | 日期 | Status |',
    '| --- | --- | --- |',
    ...rows,
    ''
  ].join('\n');
}

export async function build(root) {
  const text = await readFile(path.join(root, REGISTER), 'utf8');
  return renderIndex(parseSections(text));
}

async function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const expected = await build(root);
  const target = path.join(root, INDEX);
  if (process.argv.includes('--check')) {
    const actual = await readFile(target, 'utf8').catch(() => '');
    if (actual !== expected) {
      console.error(
        `${INDEX} is stale; run node scripts/generate-decision-register-index.mjs`
      );
      process.exitCode = 1;
    }
    return;
  }
  await writeFile(target, expected);
  console.log(`wrote ${INDEX}`);
}

if (isDirectRun(import.meta.url)) await main();
