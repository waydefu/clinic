import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import FlakyAllowanceReporter, {
  MAX_ALLOWED_PER_RUN,
  classifyFlakyTests,
  navigationSteps
} from './e2e-flaky-allowance.mjs';

const PORT = 3210;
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
