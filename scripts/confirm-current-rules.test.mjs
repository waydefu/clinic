import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  compareCurrentRules,
  CURRENT_RULES,
  REGISTER,
  registerSections,
  withRecord
} from './check-docs-links.mjs';

const BASE = '# Register\n\n## A-1\n\n- 甲\n\n## B-2\n\n- 乙\n';
const PAGE = '# 現行規則\n\n- 甲（[A-1](phase-1-decision-register.md#a-1)）\n';
const codeOf = (register, anchor) =>
  registerSections(register).find((section) => section.anchor === anchor).code;

describe('confirm-current-rules', () => {
  let root;

  beforeEach(() => {
    root = mkdtempSync(
      join(
        process.env.TMPDIR ?? process.env.RUNNER_TEMP ?? tmpdir(),
        'current-rules-'
      )
    );
    for (const file of [
      'confirm-current-rules.mjs',
      'check-docs-links.mjs',
      'direct-run.mjs'
    ]) {
      mkdirSync(join(root, 'scripts'), { recursive: true });
      copyFileSync(
        fileURLToPath(new URL(file, import.meta.url)),
        join(root, 'scripts', file)
      );
    }
    mkdirSync(join(root, 'node_modules'));
    symlinkSync(
      dirname(fileURLToPath(import.meta.resolve('prettier/package.json'))),
      join(root, 'node_modules/prettier'),
      'junction'
    );
    mkdirSync(join(root, 'docs/product'), { recursive: true });
    write(REGISTER, BASE);
    write(
      CURRENT_RULES,
      withRecord(
        PAGE,
        new Map(registerSections(BASE).map((s) => [s.anchor, s.code]))
      )
    );
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const write = (file, text) => writeFileSync(join(root, file), text);
  const read = (file) => readFileSync(join(root, file), 'utf8');
  const run = (...args) =>
    spawnSync(
      process.execPath,
      [join(root, 'scripts/confirm-current-rules.mjs'), ...args],
      { encoding: 'utf8', timeout: 15000 }
    );
  const pending = () =>
    compareCurrentRules(read(REGISTER), read(CURRENT_RULES)).pending.map(
      ({ change, anchor }) => `${change} ${anchor}`
    );

  it('has nothing to do when the page is up to date', () => {
    const result = run();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('沒有要做的事');
  });

  it('lists each section with its place in both files and writes nothing', () => {
    const register = `${BASE.replace('甲', '甲甲')}\n## C-3\n\n- 丙\n`;
    write(REGISTER, register);
    const before = read(CURRENT_RULES);
    const { status, stdout } = run();
    expect(status).toBe(0);
    expect(stdout).toContain(
      `[${codeOf(register, 'a-1')}] 改過：A-1（登記簿第 3 行）`
    );
    expect(stdout).toContain('現行規則頁引用它的行：3');
    expect(stdout).toContain('新增：C-3（登記簿第 11 行）');
    expect(stdout).toContain('現行規則頁沒有引用它');
    expect(stdout).not.toContain('B-2');
    expect(read(CURRENT_RULES)).toBe(before);
  });

  it('confirms only the sections whose code is given', () => {
    const register = BASE.replace('甲', '甲甲').replace('乙', '乙乙');
    write(REGISTER, register);
    expect(run(codeOf(register, 'a-1')).status).toBe(0);
    expect(pending()).toEqual(['改過 b-2']);
    expect(read(CURRENT_RULES)).toContain(PAGE);
  });

  it('refuses a section the page does not cite unless told it has no rule', () => {
    const register = BASE.replace('乙', '乙乙');
    write(REGISTER, register);
    const code = codeOf(register, 'b-2');
    const refused = run(code);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('現行規則頁沒有引用這一段');
    expect(pending()).toEqual(['改過 b-2']);
    expect(run('--no-rule', code).status).toBe(0);
    expect(pending()).toEqual([]);
  });

  it('refuses --no-rule for a section the page does cite', () => {
    const register = BASE.replace('甲', '甲甲');
    write(REGISTER, register);
    expect(run('--no-rule', codeOf(register, 'a-1')).status).toBe(1);
    expect(pending()).toEqual(['改過 a-1']);
  });

  it('refuses a code read before the section changed again', () => {
    const seen = BASE.replace('甲', '甲甲');
    write(REGISTER, BASE.replace('甲', '甲甲甲'));
    const result = run(codeOf(seen, 'a-1'));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('登記簿可能又改過');
    expect(pending()).toEqual(['改過 a-1']);
  });

  it('has no option that confirms everything', () => {
    write(REGISTER, BASE.replace('甲', '甲甲'));
    expect(run('--all').status).toBe(1);
    expect(run('--tidy').status).toBe(0);
    expect(pending()).toEqual(['改過 a-1']);
  });

  it.each([
    ['its first line', '<!-- 登記簿核對紀錄\n', ''],
    ['its last line', '\n-->', '']
  ])('does not write when the record lost %s', (_, from, to) => {
    write(CURRENT_RULES, `${read(CURRENT_RULES).replace(from, to)}\n尾巴\n`);
    const before = read(CURRENT_RULES);
    const result = run('--tidy');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('先從主分支還原那一段');
    expect(read(CURRENT_RULES)).toBe(before);
  });

  it('wants codes after --no-rule', () => {
    expect(run('--no-rule').status).toBe(1);
  });

  it('--tidy clears what keeping both sides of a merge leaves', () => {
    write(
      CURRENT_RULES,
      read(CURRENT_RULES).replace(
        '\n-->',
        `\n=======\n${'0'.repeat(12)} b-2\n-->`
      )
    );
    expect(run().stdout).toContain('--tidy');
    expect(run('--tidy').status).toBe(0);
    expect(run().stdout).toContain('沒有要做的事');
  });
});
