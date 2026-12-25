import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HISTORY_INDEX,
  INDEX,
  missingIndexEntry
} from '../.claude/hooks/docs-index-check.mjs';

const hook = fileURLToPath(
  new URL('../.claude/hooks/docs-index-check.mjs', import.meta.url)
);
const indexText = '- [Plan](plans/linked.md)\n';

describe('missingIndexEntry', () => {
  it('flags a document under docs/ that the index does not link', () => {
    expect(missingIndexEntry('docs/plans/new.md', indexText)).toBe(true);
  });

  it('accepts a linked document', () => {
    expect(missingIndexEntry('docs/plans/linked.md', indexText)).toBe(false);
  });

  it.each([
    ['outside docs/', 'scripts/new.md'],
    ['not markdown', 'docs/plans/new.json'],
    ['the index itself', INDEX],
    ['the history index', HISTORY_INDEX]
  ])('stays silent for a file that is %s', (_label, path) => {
    expect(missingIndexEntry(path, indexText)).toBe(false);
  });
});

describe('docs-index-check hook', () => {
  const roots = [];
  afterEach(() => {
    for (const root of roots.splice(0))
      rmSync(root, { recursive: true, force: true });
  });

  function run(stdin, root) {
    return spawnSync(process.execPath, [hook], {
      input: stdin,
      encoding: 'utf8',
      cwd: root
    });
  }

  function project() {
    const root = mkdtempSync(join(tmpdir(), 'docs-index-check-'));
    roots.push(root);
    mkdirSync(join(root, 'docs'));
    writeFileSync(join(root, INDEX), indexText);
    writeFileSync(join(root, HISTORY_INDEX), '- [Old](reviews/old.md)\n');
    return root;
  }

  it('reminds when a new doc is written without an index entry', () => {
    const root = project();
    const result = run(
      JSON.stringify({
        cwd: root,
        tool_input: { file_path: join(root, 'docs/unlinked.md') }
      }),
      root
    );
    expect(result.status).toBe(0);
    expect(
      JSON.parse(result.stdout).hookSpecificOutput.additionalContext
    ).toContain(
      'docs/unlinked.md is not linked from docs/README.md or docs/HISTORY.md'
    );
  });

  it.each(['docs/plans/linked.md', 'docs/reviews/old.md'])(
    'says nothing when %s is linked from either index page',
    (file) => {
      const root = project();
      const result = run(
        JSON.stringify({
          cwd: root,
          tool_input: { file_path: join(root, file) }
        }),
        root
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('');
    }
  );

  it('never breaks an edit on malformed input', () => {
    const result = run('not json', project());
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
  });
});
