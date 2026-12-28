import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  openSync,
  closeSync,
  readFileSync,
  rmSync
} from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, matchesGlob } from 'node:path';
import process from 'node:process';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import {
  E2E_GROUPS,
  E2E_SPLITS,
  WEBKIT_SPECS,
  argsFor,
  browsersFor,
  e2eJobs,
  filesFor,
  firestoreShards,
  matrixGroupsIn,
  outputJobsIn,
  reviewFirestoreShards,
  reviewGroups,
  SPEC_DIRECTORY
} from './e2e-groups.mjs';

const paths = (...names) => names.map((name) => `${SPEC_DIRECTORY}/${name}`);

/**
 * Every way a spec can take a runtime value straight from Playwright, which
 * would skip the shared `test`. Types are erased, so they are allowed.
 */
function runtimePlaywrightImports(source) {
  const file = ts.createSourceFile(
    'spec.ts',
    source,
    ts.ScriptTarget.Latest,
    true
  );
  const found = [];
  const isPlaywright = (node) =>
    node !== undefined &&
    ts.isStringLiteralLike(node) &&
    node.text === '@playwright/test';
  const visit = (node) => {
    const named =
      (ts.isImportDeclaration(node) &&
        isPlaywright(node.moduleSpecifier) &&
        node.importClause?.isTypeOnly !== true) ||
      (ts.isExportDeclaration(node) &&
        isPlaywright(node.moduleSpecifier) &&
        !node.isTypeOnly) ||
      (ts.isExternalModuleReference(node) && isPlaywright(node.expression)) ||
      (ts.isCallExpression(node) && isPlaywright(node.arguments[0]));
    if (named) found.push(node.getText(file));
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

const groups = {
  alpha: ['one.spec.ts'],
  beta: ['two.spec.ts', 'three.spec.ts']
};

const review = (options) =>
  reviewGroups({ groups, matrixGroups: ['alpha', 'beta'], ...options });

describe('file lists for a group', () => {
  it('prefixes the spec directory', () => {
    expect(filesFor('beta', groups)).toEqual(
      paths('two.spec.ts', 'three.spec.ts')
    );
  });

  it('reports an unknown group as null rather than an empty run', () => {
    expect(filesFor('gamma', groups)).toBeNull();
  });
});

describe('reading the matrix out of the workflow', () => {
  const workflow = (...entries) =>
    [
      '    strategy:',
      '      fail-fast: false',
      '      matrix:',
      '        group:',
      ...entries.map((entry) => `          - ${entry}`),
      '    steps:',
      '      - uses: actions/checkout@abc # v4',
      ''
    ].join('\n');

  it('takes the group names from the block sequence', () => {
    expect(
      matrixGroupsIn(workflow('auth-rbac', 'appointments', 'mobile'))
    ).toEqual(['auth-rbac', 'appointments', 'mobile']);
  });

  // 清單結束後緊接著就是 `steps:`，其下第一行又是一個 `- uses:`。停在第一個不是
  // 純 `- <name>` 的行，才不會把 step 讀成組名。
  it('stops at the end of the list rather than running into the steps', () => {
    expect(matrixGroupsIn(workflow('ui'))).toEqual(['ui']);
  });

  it('returns null when there is no matrix to read', () => {
    expect(
      matrixGroupsIn('jobs:\n  e2e:\n    runs-on: ubuntu-latest\n')
    ).toBeNull();
  });

  it('returns null when the matrix key is there but the list is empty', () => {
    expect(
      matrixGroupsIn('      matrix:\n        group:\n    steps:\n')
    ).toBeNull();
  });
});

describe('group coverage', () => {
  it('passes when every spec is claimed exactly once', () => {
    expect(
      review({
        specFiles: paths('one.spec.ts', 'two.spec.ts', 'three.spec.ts')
      })
    ).toEqual([]);
  });

  // 這是拆成多個 job 之後唯一真正新增的風險：新 spec 沒人收，於是靜靜地不再執行。
  it('fails on a spec that no group would run', () => {
    const failures = review({
      specFiles: paths(
        'one.spec.ts',
        'two.spec.ts',
        'three.spec.ts',
        'orphan.spec.ts'
      )
    });
    expect(failures).toEqual([
      `Spec belongs to no E2E group and would never run: ${SPEC_DIRECTORY}/orphan.spec.ts`
    ]);
  });

  it('fails on a listed spec that has been renamed away', () => {
    const failures = review({
      specFiles: paths('one.spec.ts', 'two.spec.ts')
    });
    expect(failures).toEqual([
      `Group beta lists a spec that does not exist: ${SPEC_DIRECTORY}/three.spec.ts`
    ]);
  });

  it('fails when two groups claim the same spec', () => {
    const failures = reviewGroups({
      groups: { alpha: ['one.spec.ts'], beta: ['one.spec.ts'] },
      matrixGroups: ['alpha', 'beta'],
      specFiles: paths('one.spec.ts')
    });
    expect(failures).toEqual([
      `Spec is in two groups (alpha and beta): ${SPEC_DIRECTORY}/one.spec.ts`
    ]);
  });
});

describe('the workflow and the list agreeing', () => {
  const specFiles = paths('one.spec.ts', 'two.spec.ts', 'three.spec.ts');

  it('fails when a defined group is never run', () => {
    expect(review({ specFiles, matrixGroups: ['alpha'] })).toEqual([
      'Group is defined here but .github/workflows/verify.yml never runs it: beta'
    ]);
  });

  it('fails when the workflow runs a group with no specs behind it', () => {
    expect(
      review({ specFiles, matrixGroups: ['alpha', 'beta', 'surgery'] })
    ).toEqual([
      '.github/workflows/verify.yml runs a group that is not defined here: surgery'
    ]);
  });

  it('fails when the matrix cannot be found at all', () => {
    expect(review({ specFiles, matrixGroups: null })).toEqual([
      'Could not read the E2E matrix from .github/workflows/verify.yml'
    ]);
  });

  it('skips the cross-check when no matrix is supplied', () => {
    expect(reviewGroups({ groups, specFiles })).toEqual([]);
  });
});

describe('splitting a group into shards', () => {
  const specFiles = paths('one.spec.ts', 'two.spec.ts', 'three.spec.ts');
  const splits = { beta: { chromium: 1, webkit: 2 } };
  const webkitSpecs = ['two.spec.ts'];
  const jobs = [
    'alpha',
    'beta-chromium',
    'beta-webkit-1of2',
    'beta-webkit-2of2'
  ];
  const split = (options) =>
    reviewGroups({
      groups,
      splits,
      webkitSpecs,
      specFiles,
      matrixGroups: jobs,
      outputJobs: jobs,
      ...options
    });

  it('expands each split into one job per engine and shard', () => {
    expect(e2eJobs(groups, splits)).toEqual([
      { name: 'alpha', group: 'alpha', project: null, shard: null },
      {
        name: 'beta-chromium',
        group: 'beta',
        project: 'chromium',
        shard: null
      },
      {
        name: 'beta-webkit-1of2',
        group: 'beta',
        project: 'webkit',
        shard: '1/2'
      },
      {
        name: 'beta-webkit-2of2',
        group: 'beta',
        project: 'webkit',
        shard: '2/2'
      }
    ]);
    expect(split()).toEqual([]);
  });

  it.each(jobs)('fails when the workflow leaves out %s', (left) => {
    const rest = jobs.filter((job) => job !== left);
    expect(split({ matrixGroups: rest })).toEqual([
      `Group is defined here but .github/workflows/verify.yml never runs it: ${left}`
    ]);
    expect(split({ outputJobs: rest })).toEqual([
      `.github/workflows/verify.yml never hands this job's result to the evidence job: ${left}`
    ]);
  });

  it('fails when a shard runs twice or its count no longer matches', () => {
    expect(split({ matrixGroups: [...jobs, 'beta-webkit-1of2'] })).toEqual([
      '.github/workflows/verify.yml runs a group twice: beta-webkit-1of2'
    ]);
    expect(split({ splits: { beta: { chromium: 1, webkit: 3 } } })).toContain(
      'Group is defined here but .github/workflows/verify.yml never runs it: beta-webkit-3of3'
    );
  });

  it.each([
    ['an engine is dropped', { beta: { chromium: 1 } }],
    ['an engine is misspelt', { beta: { chromium: 1, webkti: 1 } }],
    ['a group is unknown', { gamma: { chromium: 1 } }],
    ['a count is zero', { beta: { chromium: 0, webkit: 1 } }]
  ])('refuses a split where %s', (_label, bad) => {
    expect(split({ splits: bad })).toHaveLength(1);
  });

  it('passes Playwright the engine, the shard and the whole group', () => {
    expect(argsFor('appointments-webkit-2of4')).toEqual([
      '--project=webkit',
      '--shard=2/4',
      ...filesFor('appointments')
    ]);
    expect(argsFor('ui')).toEqual(filesFor('ui'));
    expect(argsFor('appointments')).toBeNull();
    expect(browsersFor('appointments-webkit-2of4')).toEqual(['webkit']);
    expect(browsersFor('appointments-chromium-1of2')).toEqual(['chromium']);
  });
});

describe('Firestore shards', () => {
  it('fails when any shard is missing, unknown, repeated or unreadable', () => {
    expect(firestoreShards(2)).toEqual(['1of2', '2of2']);
    expect(reviewFirestoreShards(['1of2', '2of2'], firestoreShards(2))).toEqual(
      []
    );
    for (const bad of [
      ['1of2'],
      ['2of2'],
      ['1of2', '2of2', '3of3'],
      ['1of2', '2of2', '2of2'],
      null
    ])
      expect(reviewFirestoreShards(bad, firestoreShards(2))).toHaveLength(1);
  });
});

describe('the real workflow', () => {
  const workflow = readFileSync('.github/workflows/verify.yml', 'utf8');
  const specFiles = Object.keys(E2E_GROUPS).flatMap((group) => filesFor(group));
  const failuresIn = (text) => [
    ...reviewGroups({
      specFiles,
      matrixGroups: matrixGroupsIn(text),
      outputJobs: outputJobsIn(text)
    }),
    ...reviewFirestoreShards(matrixGroupsIn(text, 'shard'))
  ];
  const lines = workflow.split('\n');
  const names = [...e2eJobs().map(({ name }) => name), ...firestoreShards()];

  it('runs and reports every job', () => {
    expect(failuresIn(workflow)).toEqual([]);
  });

  it.each(names)('turns red when %s is deleted from the matrix', (name) => {
    const kept = lines.filter((line) => line.trim() !== `- ${name}`);
    expect(kept).toHaveLength(lines.length - 1);
    expect(failuresIn(kept.join('\n')).join('\n')).toMatch(
      new RegExp(`never runs it: ${name}$`, 'm')
    );
  });

  it.each([
    ['right after the list', '          - 2of2\n', '$&EXCLUDE'],
    ['after a comment', '          - 2of2\n', '$&        # why\nEXCLUDE'],
    ['after a blank line', '          - 2of2\n', '$&\nEXCLUDE'],
    ['before the list', '        shard:\n', 'EXCLUDE$&']
  ])('turns red when a shard is excluded %s', (_label, anchor, insert) => {
    const excluded = workflow.replace(
      anchor,
      insert.replace('EXCLUDE', '        exclude:\n          - shard: 2of2\n')
    );
    expect(excluded).not.toBe(workflow);
    expect(failuresIn(excluded)).toContain(
      'Could not read the Firestore shard matrix from .github/workflows/verify.yml'
    );
  });

  // `--project` only runs the engines a split names. A project added to the
  // Playwright config later would otherwise skip every split group unnoticed.
  it('names every Playwright project that would pick up a split group', async () => {
    // Same environment as the CI-policy test below: the module is cached.
    vi.stubEnv('CI', 'true');
    const { default: config } = await import('../playwright.config.ts');
    vi.unstubAllEnvs();
    const picksUp = ({ testMatch }, path) =>
      testMatch === undefined ||
      [testMatch]
        .flat()
        .some((pattern) =>
          pattern instanceof RegExp
            ? pattern.test(path)
            : matchesGlob(path, pattern)
        );
    for (const [group, split] of Object.entries(E2E_SPLITS))
      expect(
        config.projects
          .filter((project) =>
            filesFor(group).some((path) => picksUp(project, path))
          )
          .map(({ name }) => name)
          .sort(),
        group
      ).toEqual(Object.keys(split).sort());
  });
});

describe('the real group list', () => {
  it('never claims the same spec twice', () => {
    const all = Object.values(E2E_GROUPS).flat();
    expect(all.length).toBe(new Set(all).size);
  });
});

describe('critical workflow browser and retry policy', () => {
  it('includes booking and staff paths in WebKit without running unrelated projects', () => {
    expect(WEBKIT_SPECS).toEqual(
      expect.arrayContaining([
        'clinic-site.spec.ts',
        'patient-booking.spec.ts',
        'internal-test-booking.spec.ts',
        'legacy-login-flash.spec.ts',
        'workbench-lifecycle.spec.ts'
      ])
    );
    for (const spec of WEBKIT_SPECS) {
      expect(Object.values(E2E_GROUPS).flat()).toContain(spec);
    }
    expect(browsersFor('patient-portal')).toEqual(['chromium', 'webkit']);
    expect(browsersFor('appointments')).toEqual(['chromium', 'webkit']);
    expect(browsersFor('phone')).toEqual(['chromium', 'webkit']);
    expect(browsersFor('ui')).toEqual(['chromium']);
    expect(browsersFor('unknown')).toBeNull();
  });

  it('detects a WebKit spec that would never be exercised by the matrix', () => {
    expect(
      review({
        specFiles: paths('one.spec.ts', 'two.spec.ts', 'three.spec.ts'),
        webkitSpecs: ['missing.spec.ts']
      })
    ).toContain(
      'WebKit spec belongs to no E2E group: tests/e2e/missing.spec.ts'
    );
  });

  it('loads the real Playwright config and lists every WebKit spec', () => {
    // To a file, not a pipe: Playwright exits as soon as it has listed, and on a
    // busy machine that cut the piped list short.
    const directory = mkdtempSync(join(tmpdir(), 'webkit-specs-'));
    try {
      const path = join(directory, 'list.txt');
      const output = openSync(path, 'w');
      const result = spawnSync(
        process.execPath,
        [
          'node_modules/@playwright/test/cli.js',
          'test',
          '--project=webkit',
          '--list'
        ],
        {
          encoding: 'utf8',
          stdio: ['ignore', output, 'pipe'],
          timeout: 15_000
        }
      );
      closeSync(output);
      expect(result.status, result.stderr).toBe(0);
      const list = readFileSync(path, 'utf8');
      for (const spec of WEBKIT_SPECS) {
        expect(list).toContain(`[webkit] › ${spec}:`);
      }
      expect(list).toContain(`in ${WEBKIT_SPECS.length} files`);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 20_000);

  // 共用的 test：WebKit 離開一頁之前先等下載結束，Chromium 分頁停住時印出原因的線索。
  it('runs every spec through the shared test, not straight from Playwright', async () => {
    const specs = (await readdir(SPEC_DIRECTORY)).filter((name) =>
      name.endsWith('.spec.ts')
    );
    expect(specs).toEqual(expect.arrayContaining([...WEBKIT_SPECS]));
    for (const spec of specs) {
      const source = await readFile(`${SPEC_DIRECTORY}/${spec}`, 'utf8');
      expect(source, spec).toMatch(
        /import \{ expect, test \} from '\.\/support\/test';/
      );
      expect(runtimePlaywrightImports(source), spec).toEqual([]);
    }
  });

  it.each([
    ["import * as pw from '@playwright/test';", 1],
    ["import pw from '@playwright/test';", 1],
    ["import { test as base, type Page } from '@playwright/test';", 1],
    ['import {\n  test\n} from "@playwright/test";', 1],
    ["export { test } from '@playwright/test';", 1],
    ["const pw = await import('@playwright/test');", 1],
    ["const pw = require('@playwright/test');", 1],
    ["import pw = require('@playwright/test');", 1],
    ["import type { Page } from '@playwright/test';", 0],
    ["const read = (page: import('@playwright/test').Page) => page;", 0],
    ["import { expect, test } from './support/test';", 0]
  ])('counts what %s takes from Playwright at run time', (source, count) => {
    expect(runtimePlaywrightImports(source)).toHaveLength(count);
  });

  it('uses the same WebKit list for config and CI install, preserving first-failure evidence', async () => {
    vi.stubEnv('CI', 'true');
    try {
      const { default: config } = await import('../playwright.config.ts');
      expect(
        config.projects.find((project) => project.name === 'webkit').testMatch
      ).toEqual(WEBKIT_SPECS.map((spec) => `**/${spec}`));
      expect(config.retries).toBe(1);
      // Measured in CI: four workers help Chromium, not WebKit.
      expect(config.workers).toBe(4);
      expect(
        config.projects.find((project) => project.name === 'webkit').workers
      ).toBe(2);
      // E2E-WEBKIT-GOTO-ALLOWANCE-2026-12-08: flaky tests are failed by the
      // allowance reporter instead, which must stay the last CI reporter.
      expect(config.failOnFlakyTests).toBe(false);
      expect(config.reporter.at(-1)[0]).toBe(
        './scripts/e2e-flaky-allowance.mjs'
      );
      expect(config.use.trace).toBe('retain-on-failure');
      const workflow = await readFile('.github/workflows/verify.yml', 'utf8');
      expect(workflow).toContain('node scripts/e2e-groups.mjs --browsers ');
      expect(workflow).not.toMatch(/--reporter\b/);
      // Install timed out in CI (apt download of WebKit deps, not the browser).
      // Cache both, save even when the install fails, and keep the 5 min bound.
      const steps = workflow.split('\n      - name: ');
      const find = (prefix) => steps.find((x) => x.startsWith(prefix));
      const install = find('Install Playwright browsers');
      expect(install).toMatch(/^\s+timeout-minutes: 5$/m);
      expect(install.indexOf('playwright install $browsers')).toBeGreaterThan(
        -1
      );
      expect(
        install.indexOf('playwright install-deps $browsers')
      ).toBeGreaterThan(install.indexOf('playwright install $browsers'));
      expect(install).not.toContain('--with-deps');
      const resolve = find('Resolve Playwright');
      expect(resolve).toContain('pnpm exec playwright --version');
      // Image updates must not cold-start apt; distro and arch must not mix;
      // `+` keeps `chromium-` from being a prefix of `chromium+webkit-`.
      expect(resolve).not.toContain('ImageVersion');
      expect(resolve).toContain('suffix="${ImageOS}-${{ runner.arch }}-');
      expect(resolve).toContain("tr ' ' '+'");
      const collect = find('Collect cache contents');
      expect(collect).toContain(
        "if: ${{ !cancelled() && steps.install.outcome != 'skipped' }}"
      );
      expect(collect).toContain('sudo apt-get autoclean || true\n');
      // Rebuilt from archives each run, so seed-rejected debs never persist.
      expect(collect).toMatch(
        /\n\s+rm -rf ~\/apt-cache\n\s+mkdir -p ~\/apt-cache [^\n]*\n\s+find \/var\/cache\/apt\/archives [^\n]*-exec cp -t ~\/apt-cache \{\} \+\n/
      );
      for (const [name, path, id, output] of [
        [
          'Playwright browsers',
          '~/.cache/ms-playwright',
          'playwright-cache',
          'browser'
        ],
        ['apt package downloads', '~/apt-cache', 'apt-cache', 'apt']
      ]) {
        const restore = find(`Restore ${name}`);
        expect(restore).toMatch(/uses: actions\/cache\/restore@[0-9a-f]{40} /);
        expect(restore).toContain(`id: ${id}\n`);
        expect(restore).toContain(`path: ${path}`);
        expect(restore).toContain(
          `restore-keys: \${{ steps.playwright.outputs.${output} }}-\n`
        );
        // Key = prefix + content fingerprint, so a cache is saved whenever its
        // content differs from what was restored (also after a failed install).
        expect(collect).toContain(
          `echo "${output}=\${{ steps.playwright.outputs.${output} }}-\${${output}}"`
        );
        const save = find(`Save ${name}`);
        expect(save).toMatch(/uses: actions\/cache\/save@[0-9a-f]{40} /);
        expect(save).toContain(
          `if: \${{ !cancelled() && steps.collect.outcome == 'success' && steps.collect.outputs.${output} != steps.${id}.outputs.cache-matched-key }}`
        );
        expect(save).toContain(`key: \${{ steps.collect.outputs.${output} }}`);
        expect(save).not.toContain('run_id');
      }
      // apt skips SHA256 for name+size matches; seed only signed bytes.
      const seed = find('Seed apt archives');
      expect(seed).toMatch(
        /sudo apt-get update\n\s+node scripts\/ci-seed-apt-archives\.mjs ~\/apt-cache \/var\/cache\/apt\/archives\n/
      );
      expect(workflow).not.toMatch(/\bcp -n\b/);
      // Seed is only an accelerator; nothing else may be non-blocking.
      expect(seed).toContain('continue-on-error: true\n');
      expect(workflow.match(/^\s+continue-on-error:/gm)).toHaveLength(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
