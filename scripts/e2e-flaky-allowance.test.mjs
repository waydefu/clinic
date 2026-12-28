import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import FlakyAllowanceReporter, {
  MAX_ALLOWED_PER_RUN,
  NO_NAVIGATION_SPECS,
  classifyFlakyTests,
  navigationSteps
} from './e2e-flaky-allowance.mjs';
import { E2E_GROUPS, WEBKIT_SPECS, e2eJobs } from './e2e-groups.mjs';

const PORT = 3210;
// What Playwright 1.61.1 and 1.66.1 handed a reporter for the same spec, recorded
// 2026-12-28 and cut to these fields (no paths, no After Hooks). The server sent
// headers and never finished the page. Both projects ran Chromium: `webkit` is
// only the project name here, because the recording machine has no WebKit.
const REPORTS = JSON.parse(
  readFileSync(
    new URL('./e2e-flaky-allowance.reports.json', import.meta.url),
    'utf8'
  )
);
// Real CI wording (run 47936876081, 2026-12-08): a plain test-timeout error
// followed by the goto error with its call log.
const gotoError = (url = 'http://127.0.0.1:3210/booking') => ({
  message: `Error: page.goto: Test timeout of 30000ms exceeded.\nCall log:\n  - navigating to "${url}", waiting until "load"\n`
});
const STALL = {
  status: 'timedOut',
  errors: [{ message: 'Test timeout of 30000ms exceeded.' }, gotoError()],
  navigations: 1
};
const PASS = { status: 'passed', errors: [], navigations: 3 };
const flaky = (overrides = {}) => ({
  id: 'patient-booking.spec.ts:533',
  project: 'webkit',
  outcome: 'flaky',
  attempts: [STALL, PASS],
  ...overrides
});
const failsWith = (attempt) =>
  classifyFlakyTests([flaky({ attempts: [attempt, PASS] })], PORT).fail;

describe('classifyFlakyTests', () => {
  it('allows a WebKit first-goto stall whose retry passed', () => {
    expect(classifyFlakyTests([flaky()], PORT)).toMatchObject({
      allowed: ['patient-booking.spec.ts:533'],
      fail: false
    });
  });

  it('allows the coloured wording of a real local run', () => {
    // Captured from Playwright 1.61.1 against a server that never answers.
    const coloured = {
      ...STALL,
      errors: [
        { message: '\u001b[31mTest timeout of 4000ms exceeded.\u001b[39m' },
        {
          message:
            'Error: page.goto: Test timeout of 4000ms exceeded.\nCall log:\n\u001b[2m  - navigating to "http://127.0.0.1:3210/stall", waiting until "load"\u001b[22m\n'
        }
      ]
    };
    expect(failsWith(coloured)).toBe(false);
  });

  it('rejects the same stall on another project', () => {
    expect(
      classifyFlakyTests([flaky({ project: 'chromium' })], PORT).fail
    ).toBe(true);
  });

  it('rejects a stall that is not the first navigation', () => {
    expect(failsWith({ ...STALL, navigations: 2 })).toBe(true);
    expect(failsWith({ ...STALL, navigations: 0 })).toBe(true);
  });

  it('rejects other errors, other hosts and ports, and non-timeouts', () => {
    expect(
      failsWith({
        ...STALL,
        errors: [{ message: 'Error: expect(received).toEqual(expected)' }]
      })
    ).toBe(true);
    expect(
      failsWith({ ...STALL, errors: [gotoError('https://example.test/')] })
    ).toBe(true);
    expect(
      failsWith({
        ...STALL,
        errors: [gotoError('http://127.0.0.1:9999/booking')]
      })
    ).toBe(true);
    expect(failsWith({ ...STALL, status: 'failed' })).toBe(true);
    // A goto timeout plus any other error (e.g. a hook assertion).
    expect(
      failsWith({
        ...STALL,
        errors: [...STALL.errors, { message: 'Error: expect(x).toBe(y)' }]
      })
    ).toBe(true);
    // Goto timeout and local URL must be in the same message.
    expect(
      failsWith({
        ...STALL,
        errors: [
          gotoError('https://example.test/'),
          {
            message:
              'Error: locator.click\n  - navigating to "http://127.0.0.1:3210/x"'
          }
        ]
      })
    ).toBe(true);
  });

  it('ignores tests that are not flaky', () => {
    expect(
      classifyFlakyTests(
        [
          flaky({ outcome: 'expected', attempts: [PASS] }),
          flaky({ outcome: 'unexpected', attempts: [STALL, STALL] })
        ],
        PORT
      )
    ).toMatchObject({ allowed: [], rejected: [], fail: false });
  });

  it('fails the run above the per-run cap', () => {
    const many = Array.from({ length: MAX_ALLOWED_PER_RUN + 1 }, (_, i) =>
      flaky({ id: `t${i}` })
    );
    expect(classifyFlakyTests(many, PORT)).toMatchObject({
      overCap: true,
      fail: true
    });
    expect(classifyFlakyTests(many.slice(1), PORT).fail).toBe(false);
  });
});

describe('navigationSteps', () => {
  it('counts goto steps in order, including nested and hook steps', () => {
    const steps = [
      {
        category: 'hook',
        title: 'Before Hooks',
        steps: [
          { category: 'pw:api', title: 'Navigate to "/staff"', steps: [] }
        ]
      },
      { category: 'pw:api', title: 'Click locator', steps: [] },
      { category: 'test.step', title: 'Navigate to x', steps: [] },
      { category: 'pw:api', title: 'Navigate to "/booking"', steps: [] }
    ];
    expect(navigationSteps(steps).map((s) => s.title)).toEqual([
      'Navigate to "/staff"',
      'Navigate to "/booking"'
    ]);
  });
});

describe('FlakyAllowanceReporter', () => {
  const testCase = (project, outcome) => ({
    id: `${project}-1`,
    location: { file: 'a.spec.ts', line: 1 },
    titlePath: () => ['a'],
    parent: { project: () => ({ name: project }) },
    outcome: () => outcome
  });
  const gotoStep = [
    { category: 'pw:api', title: 'Navigate to "/booking"', steps: [] }
  ];
  const stallResult = { ...STALL, steps: gotoStep };
  const passResult = { ...PASS, steps: gotoStep };
  const run = (project, options = { port: PORT }) => {
    const reporter = new FlakyAllowanceReporter(options);
    reporter.onTestEnd(testCase(project, 'flaky'), stallResult);
    reporter.onTestEnd(testCase(project, 'flaky'), passResult);
    return reporter;
  };

  it('only ever turns a passed run into a failed one', () => {
    expect(run('chromium').onEnd({ status: 'passed' })).toEqual({
      status: 'failed'
    });
    expect(run('chromium').onEnd({ status: 'failed' })).toBeUndefined();
    expect(run('webkit').onEnd({ status: 'passed' })).toBeUndefined();
  });

  it('fails closed without a port or after an internal error', () => {
    expect(run('webkit', {}).onEnd({ status: 'passed' })).toEqual({
      status: 'failed'
    });
    const reporter = new FlakyAllowanceReporter({ port: PORT });
    reporter.onTestEnd(testCase('webkit', 'flaky'), null);
    expect(reporter.onEnd({ status: 'passed' })).toEqual({ status: 'failed' });
  });

  it('hands the evidence job its test and stall counts under its own name', () => {
    const directory = mkdtempSync(join(tmpdir(), 'e2e-result-'));
    const output = join(directory, 'output');
    try {
      vi.stubEnv('GITHUB_OUTPUT', output);
      vi.stubEnv('E2E_JOB', '');
      run('webkit').onEnd({ status: 'passed' });
      expect(existsSync(output)).toBe(false);

      vi.stubEnv('E2E_JOB', 'appointments-webkit-1of4');
      run('webkit').onEnd({ status: 'passed' });
      run('webkit', {}).onEnd({ status: 'passed' });
      expect(readFileSync(output, 'utf8')).toBe(
        'appointments-webkit-1of4={"tests":1,"allowed":1}\n'
      );

      vi.stubEnv('GITHUB_OUTPUT', join(directory, 'missing', 'output'));
      expect(run('webkit').onEnd({ status: 'passed' })).toEqual({
        status: 'failed'
      });
    } finally {
      vi.unstubAllEnvs();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe.each(REPORTS)('a recorded Playwright $playwright report', (report) => {
  const FIRST = 'first goto stalls, retry passes';
  const EVERY = 'every kind of navigation';
  const pick = (title, project = 'webkit') =>
    report.tests.find((t) => t.title === title && t.project === project);
  // Renames only the goto steps, whatever this version calls them.
  const renamed = (test, title) => {
    const walk = (steps) =>
      steps?.map((step) => ({
        ...step,
        title: navigationSteps([{ ...step, steps: [] }]).length
          ? title
          : step.title,
        steps: walk(step.steps)
      }));
    return {
      ...test,
      attempts: test.attempts.map((a) => ({ ...a, steps: walk(a.steps) }))
    };
  };
  const replay = (tests, { file = 'a.spec.ts', status = 'passed' } = {}) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const reporter = new FlakyAllowanceReporter({ port: report.port });
      tests.forEach((test, index) => {
        const testCase = {
          id: `t${index}`,
          location: { file: `/repo/tests/e2e/${file}`, line: 1 },
          titlePath: () => [test.title],
          parent: { project: () => ({ name: test.project }) },
          outcome: () => test.outcome
        };
        for (const attempt of test.attempts)
          reporter.onTestEnd(testCase, attempt);
      });
      const failed = reporter.onEnd({ status })?.status === 'failed';
      return { failed, output: log.mock.calls.flat().join('\n') };
    } finally {
      log.mockRestore();
    }
  };

  it('allows the WebKit first-goto stall whose retry passed', () => {
    const { failed, output } = replay([pick(FIRST)]);
    expect(output).toContain('allowed WebKit goto stall');
    expect(failed).toBe(false);
  });

  it.each([
    ['on Chromium', FIRST, 'chromium'],
    ['on the second goto', 'second goto stalls, retry passes', 'webkit'],
    [
      'on a step that is not a goto',
      'a step that is not a goto stalls, retry passes',
      'webkit'
    ]
  ])('rejects a stall %s', (_, title, project) => {
    const { failed, output } = replay([pick(title, project)]);
    expect(output).toContain('flaky test fails the run');
    expect(output).not.toContain('allowed WebKit goto stall');
    expect(failed).toBe(true);
  });

  it('never allows a stall whose retry stalled too', () => {
    const { output } = replay(
      [pick('first goto stalls, retry stalls too'), pick(EVERY)],
      { status: 'failed' }
    );
    expect(output).toBe('');
  });

  it('counts goto and no other way of changing the page', () => {
    // goto twice, then reload, goBack, goForward, waitForURL and setContent.
    expect(navigationSteps(pick(EVERY).attempts[0].steps)).toHaveLength(2);
  });

  it.each(['Open page', 'Navigated', 'Page: Navigate', 'navigate'])(
    'rejects the stall and says so when goto is titled "%s"',
    (title) => {
      const { failed, output } = replay([
        renamed(pick(FIRST), title),
        renamed(pick(EVERY), title)
      ]);
      expect(output).toContain('flaky test fails the run');
      expect(output).toContain('認不得步驟標題');
      expect(failed).toBe(true);
    }
  );

  it('fails a run without any flaky test when no goto is recognised', () => {
    const { failed, output } = replay([renamed(pick(EVERY), 'Open page')]);
    expect(output).toContain('認不得步驟標題');
    expect(failed).toBe(true);
    expect(replay([pick(EVERY)])).toEqual({ failed: false, output: '' });
  });

  it('does not expect a goto from specs that never open a page', () => {
    const none = [pick('never opens a page')];
    for (const file of NO_NAVIGATION_SPECS)
      expect(replay(none, { file })).toEqual({ failed: false, output: '' });
    // Nothing passed (all skipped, or the browser never started).
    const skipped = {
      ...none[0],
      outcome: 'skipped',
      attempts: [{ status: 'skipped', errors: [], steps: [] }]
    };
    expect(replay([skipped])).toEqual({ failed: false, output: '' });
  });
});

describe('NO_NAVIGATION_SPECS', () => {
  it('lists only specs that never call goto', () => {
    for (const spec of NO_NAVIGATION_SPECS)
      expect(readFileSync(`tests/e2e/${spec}`, 'utf8')).not.toMatch(/goto/);
  });

  it('leaves every CI job specs that open a page', () => {
    for (const { name, group, project } of e2eJobs()) {
      const specs = E2E_GROUPS[group].filter(
        (spec) =>
          !NO_NAVIGATION_SPECS.includes(spec) &&
          (project !== 'webkit' || WEBKIT_SPECS.includes(spec))
      );
      expect(specs, name).not.toEqual([]);
    }
  });
});
