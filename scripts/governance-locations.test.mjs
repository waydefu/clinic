import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// 固定位置（docs/INDEX.md 指定）不能只是存在：Safety Floor 對照表要指向真的
// 存在的護欄，shortcut 台帳要涵蓋 repo 裡每個含 `shortcut:` 的檔案。

const root = fileURLToPath(new URL('../', import.meta.url));
const read = (path) => readFileSync(join(root, path), 'utf8');

const LOCATIONS = [
  'docs/governance/safety-floor-map.md',
  'docs/governance/failure-log.md',
  'docs/governance/metrics.md',
  'docs/governance/shortcut-ledger.md'
];

export function guardPaths(row) {
  const guardColumn = row.split('|')[3] ?? '';
  return [...guardColumn.matchAll(/`([^`]+)`/gu)]
    .map((match) => match[1])
    .filter((token) => token.includes('/'));
}

describe('fixed governance locations', () => {
  it.each(LOCATIONS)(
    'docs/INDEX.md routes to %s and the file exists',
    (path) => {
      expect(existsSync(join(root, path))).toBe(true);
      expect(read('docs/INDEX.md')).toContain(path.replace('docs/', ''));
    }
  );

  it('maps each of the eight Safety Floor items to guards that exist', () => {
    const rows = read(LOCATIONS[0])
      .split('\n')
      .filter((line) => /^\| [1-8] \|/u.test(line));
    expect(rows.map((row) => row.split('|')[1].trim())).toEqual([
      '1',
      '2',
      '3',
      '4',
      '5',
      '6',
      '7',
      '8'
    ]);
    for (const row of rows) {
      const paths = guardPaths(row);
      expect(paths.length, row).toBeGreaterThan(0);
      for (const path of paths)
        expect(existsSync(join(root, path)), path).toBe(true);
    }
  });

  it('guardPaths ignores command names and keeps file paths', () => {
    expect(
      guardPaths('| 1 | x | `scripts/a.mjs`（`check:secrets`）；`b.json` | y |')
    ).toEqual(['scripts/a.mjs']);
  });

  it('lists every source file that carries a shortcut: comment in the ledger', () => {
    const files = execFileSync(
      'git',
      [
        'grep',
        '-l',
        'shortcut:',
        '--',
        '.',
        ':!*.md',
        ':!output',
        ':!scripts/governance-locations.test.mjs'
      ],
      { cwd: root, encoding: 'utf8' }
    )
      .split('\n')
      .filter(Boolean);
    const ledger = read(LOCATIONS[3]);
    expect(files.filter((file) => !ledger.includes(`\`${file}\``))).toEqual([]);
  });
});
