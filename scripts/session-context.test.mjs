import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { describeWorktree } from '../.claude/hooks/session-context.mjs';

const hook = fileURLToPath(
  new URL('../.claude/hooks/session-context.mjs', import.meta.url)
);

const clean = {
  root: '/repo',
  branch: 'agent/topic',
  status: '',
  worktrees: ['/repo'],
  hasModules: true,
  cwd: '/repo'
};

describe('describeWorktree', () => {
  it('states only the branch and a clean tree when nothing is unusual', () => {
    expect(describeWorktree(clean)).toBe(
      'Repository: /repo (branch agent/topic)\nWorking tree: clean.'
    );
  });

  it('warns about uncommitted work and truncates the list after five entries', () => {
    const status = Array.from({ length: 7 }, (_, i) => ` M file${i}.ts`).join(
      '\n'
    );
    const text = describeWorktree({ ...clean, status });
    expect(text).toContain('7 uncommitted change(s)');
    expect(text).toContain('M file4.ts, ...');
    expect(text).not.toContain('file5.ts');
    expect(text).toContain('never reset, clean or stash');
  });

  it('reports a detached HEAD, other checkouts, missing modules and a wrong cwd', () => {
    const text = describeWorktree({
      ...clean,
      branch: '',
      worktrees: ['/repo', '/other'],
      hasModules: false,
      cwd: '/repo/scripts'
    });
    expect(text).toContain('(branch DETACHED)');
    expect(text).toContain(
      'Other checkouts of this repository are live: /other'
    );
    expect(text).toContain('node_modules/ is absent');
    expect(text).toContain('not the repository root');
  });
});

describe('session-context hook', () => {
  it('prints the working-tree facts inside a repository', () => {
    const result = spawnSync(process.execPath, [hook], { encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/^Repository: /u);
  });

  it('says nothing outside a repository', () => {
    const dir = mkdtempSync(`${tmpdir()}/session-context-`);
    try {
      const result = spawnSync(process.execPath, [hook], {
        encoding: 'utf8',
        cwd: dir,
        env: { ...process.env, GIT_CEILING_DIRECTORIES: tmpdir() }
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
