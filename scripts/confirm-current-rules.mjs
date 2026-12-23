import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import {
  citedSections,
  compareCurrentRules,
  CONFIRM_COMMAND,
  CURRENT_RULES,
  describeSection,
  REGISTER,
  withRecord
} from './check-docs-links.mjs';
import { isDirectRun } from './direct-run.mjs';

// The 現行規則 page must be read again whenever the register changes. Without
// arguments this lists what to read and gives each section a code; it writes
// nothing. A section is confirmed only by passing its code back, so there is
// deliberately no option that confirms everything. A section the page does not
// cite needs --no-rule: forgetting to add the new rule is the mistake this
// exists to catch.

const NO_RULE = '--no-rule';

function listing({ pending, problems }, cited) {
  const lines = problems.map((problem) => `注意：${problem}`);
  if (pending.length === 0)
    return [
      ...lines,
      problems.length === 0
        ? '現行規則頁已經和登記簿核對過，沒有要做的事。'
        : `段落都核對過了，只要整理核對紀錄：${CONFIRM_COMMAND} --tidy`
    ].join('\n');
  lines.push(`登記簿有 ${pending.length} 段要重新核對：`, '');
  for (const section of pending) {
    const where = cited.get(section.anchor);
    lines.push(
      `[${section.code}] ${describeSection(section)}`,
      where
        ? `    現行規則頁引用它的行：${[...where].join('、')}`
        : '    現行規則頁沒有引用它'
    );
  }
  lines.push(
    '',
    '接下來：',
    `1. 逐段讀登記簿。看改了什麼：git diff origin/main -- ${REGISTER}`,
    `2. 規則有變就改 ${CURRENT_RULES}，並連回那一段。`,
    '3. 看過的段落才把代碼填進來，可以一次填幾個：',
    `   ${CONFIRM_COMMAND} <代碼> …`,
    '   那一段沒有現行規則要寫（例如一次性授權、測試紀錄）：',
    `   ${CONFIRM_COMMAND} ${NO_RULE} <代碼> …`
  );
  return lines.join('\n');
}

/** Pure: the page after confirming `codes`, or the reasons it cannot be. */
export function confirm(register, page, codes, { noRule = false } = {}) {
  const { pending, recorded, entries } = compareCurrentRules(register, page);
  const cited = citedSections(page);
  const errors = [];
  const confirmed = new Set();
  for (const code of codes) {
    const matches = pending.filter((section) => section.code === code);
    if (matches.length === 0)
      errors.push(`${code}：不是待核對段落的代碼（登記簿可能又改過）`);
    for (const section of matches) {
      const isCited = cited.has(section.anchor);
      if (section.change === '不見了') {
        if (isCited)
          errors.push(`${code}：頁面還引用這一段，但登記簿已經沒有它`);
      } else if (!isCited && !noRule)
        errors.push(
          `${code}：現行規則頁沒有引用這一段。先把規則寫進頁面；真的沒有規則要寫，改用 ${NO_RULE}`
        );
      else if (isCited && noRule)
        errors.push(`${code}：現行規則頁有引用這一段，不能用 ${NO_RULE}`);
      else recorded.set(section.anchor, section.code);
      confirmed.add(section);
    }
  }
  if (errors.length > 0) return { errors };
  // Sections still waiting keep their old line, so the gate goes on saying
  // "changed" rather than "new" about them.
  for (const section of pending)
    if (!confirmed.has(section) && entries.has(section.anchor))
      recorded.set(section.anchor, entries.get(section.anchor));
  try {
    return { errors, page: withRecord(page, recorded) };
  } catch (error) {
    return { errors: [error.message] };
  }
}

async function main() {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const read = (file) => readFile(resolve(root, file), 'utf8');
  const [register, page] = await Promise.all([
    read(REGISTER),
    read(CURRENT_RULES)
  ]);
  const args = process.argv.slice(2);
  const options = args.filter((arg) => arg.startsWith('-'));
  const codes = args.filter((arg) => !arg.startsWith('-'));
  const unknown = options.filter((arg) => ![NO_RULE, '--tidy'].includes(arg));
  if (unknown.length > 0) {
    console.error(`沒有這個選項：${unknown.join(' ')}`);
    process.exitCode = 1;
    return;
  }
  if (options.includes(NO_RULE) && codes.length === 0) {
    console.error(`${NO_RULE} 後面要接代碼。`);
    process.exitCode = 1;
    return;
  }
  let current = page;
  if (codes.length > 0 || options.includes('--tidy')) {
    const result = confirm(register, page, codes, {
      noRule: options.includes(NO_RULE)
    });
    if (result.errors.length > 0) {
      console.error(['沒有寫入：', ...result.errors].join('\n- '));
      process.exitCode = 1;
      return;
    }
    current = result.page;
    await writeFile(resolve(root, CURRENT_RULES), current);
    console.log(`已更新 ${CURRENT_RULES} 的核對紀錄。`);
  }
  console.log(
    listing(compareCurrentRules(register, current), citedSections(current))
  );
}

if (isDirectRun(import.meta.url)) await main();
