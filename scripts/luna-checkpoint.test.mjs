import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let root;
beforeEach(() => {
  // The script writes next to itself, so run a copy outside the repository.
  root = mkdtempSync(join(tmpdir(), 'luna-'));
  mkdirSync(join(root, 'scripts'));
  copyFileSync(
    fileURLToPath(new URL('./luna-checkpoint.mjs', import.meta.url)),
    join(root, 'scripts', 'luna-checkpoint.mjs')
  );
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const run = (...args) =>
  spawnSync(
    process.execPath,
    [join(root, 'scripts', 'luna-checkpoint.mjs'), ...args],
    { encoding: 'utf8' }
  ).stdout;

describe('luna checkpoint', () => {
  it('never claims a pass that nobody reported', () => {
    expect(run()).toContain('TEST STATE: NOT_RUN\n');
    expect(run('--test-state', 'unit PASS')).toContain(
      'TEST STATE: unit PASS\n'
    );
  });
});
