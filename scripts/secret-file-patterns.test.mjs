import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { inspectPath } from './check-tracked-secrets.mjs';
import {
  mustExclude,
  mustNotExclude,
  mustStayTracked
} from './secret-file-patterns.mjs';

const root = new URL('../', import.meta.url);
const deny = JSON.parse(
  readFileSync(new URL('.claude/settings.json', root), 'utf8')
).permissions.deny;
const temporary = [];
afterAll(() => {
  for (const directory of temporary)
    rmSync(directory, { recursive: true, force: true });
});

// `.gcloudignore` uses gitignore syntax and the `ignore` package is not a direct
// dependency, so both files are evaluated by Git itself in a scratch repository
// (empty core.excludesFile keeps personal excludes out of the result).
function ignoredBy(ignoreFile, samples) {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'secret-patterns-'));
  temporary.push(directory);
  execFileSync('git', ['init', '--quiet', '--template=', directory]);
  writeFileSync(
    path.join(directory, '.gitignore'),
    readFileSync(new URL(ignoreFile, root))
  );
  const excludes = path.join(directory, '.git', 'empty-excludes');
  writeFileSync(excludes, '');
  let output = '';
  try {
    output = execFileSync(
      'git',
      [
        '-c',
        `core.excludesFile=${excludes}`,
        'check-ignore',
        '--no-index',
        '--stdin'
      ],
      { cwd: directory, input: samples.join('\n') + '\n', encoding: 'utf8' }
    );
  } catch (error) {
    // Exit 1 means "nothing matched"; anything else is a real failure.
    if (error.status !== 1) throw error;
  }
  return new Set(output.split('\n').filter(Boolean));
}

function deniedFor(operation, sample) {
  return deny.some((rule) => {
    const match = /^(\w+)\((.+)\)$/.exec(rule);
    return match?.[1] === operation && path.posix.matchesGlob(sample, match[2]);
  });
}

const excluded = mustExclude.map(({ sample }) => sample);
const kept = mustNotExclude.map(({ sample }) => sample);
const tracked = mustStayTracked.map(({ sample }) => sample);
const all = [...excluded, ...kept, ...tracked];
const gitignored = ignoredBy('.gitignore', all);
const cloudIgnored = ignoredBy('.gcloudignore', all);

describe('one secret-file pattern list across every exclusion layer', () => {
  it.each(mustExclude)('excludes $sample ($kind) everywhere', ({ sample }) => {
    expect(gitignored.has(sample), '.gitignore').toBe(true);
    expect(cloudIgnored.has(sample), '.gcloudignore').toBe(true);
    for (const operation of ['Read', 'Edit', 'Write'])
      expect(deniedFor(operation, sample), `${operation} deny`).toBe(true);
    expect(inspectPath(sample), 'check-tracked-secrets').not.toBeNull();
  });

  it.each(mustNotExclude)(
    'does not exclude $sample ($kind) anywhere',
    ({ sample }) => {
      expect(gitignored.has(sample), '.gitignore').toBe(false);
      expect(cloudIgnored.has(sample), '.gcloudignore').toBe(false);
      for (const operation of ['Read', 'Edit', 'Write'])
        expect(deniedFor(operation, sample), `${operation} deny`).toBe(false);
      expect(inspectPath(sample), 'check-tracked-secrets').toBeNull();
    }
  );

  it.each(mustStayTracked)('keeps $sample ($kind) in Git', ({ sample }) => {
    expect(gitignored.has(sample), '.gitignore').toBe(false);
    expect(inspectPath(sample), 'check-tracked-secrets').toBeNull();
  });
});
