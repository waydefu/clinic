import { describe, expect, it } from 'vitest';

import FlakyAllowanceReporter, {
  MAX_ALLOWED_PER_RUN,
  classifyFlakyTests
} from './e2e-flaky-allowance.mjs';

// Real CI wording (run 47936876081, 2026-12-08).
const STALL = {
  status: 'timedOut',
  errors: [
    {
      message:
        'Error: page.goto: Test timeout of 30000ms exceeded.\nCall log:\n  - navigating to "http://127.0.0.1:3210/booking", waiting until "load"\n'
    }
  ]
};
const PASS = { status: 'passed', errors: [] };
const flaky = (overrides = {}) => ({
  id: 'patient-booking.spec.ts:533',
  project: 'webkit',
  outcome: 'flaky',
  attempts: [STALL, PASS],
  ...overrides
});

describe('classifyFlakyTests', () => {
  it('allows a WebKit goto stall whose retry passed', () => {
    expect(classifyFlakyTests([flaky()])).toMatchObject({
      allowed: ['patient-booking.spec.ts:533'],
      fail: false
    });
  });

  it('rejects the same stall on another project', () => {
    expect(classifyFlakyTests([flaky({ project: 'chromium' })]).fail).toBe(
      true
    );
  });

  it('rejects an assertion failure, an external URL and a plain failure', () => {
    const assertion = {
      status: 'failed',
      errors: [{ message: 'Error: expect(received).toEqual(expected)' }]
    };
    const external = {
      status: 'timedOut',
      errors: [
        {
          message:
            'Error: page.goto: Test timeout of 30000ms exceeded.\n  - navigating to "https://example.test/", waiting until "load"'
        }
      ]
    };
    const failedGoto = { ...STALL, status: 'failed' };
    for (const attempt of [assertion, external, failedGoto])
      expect(
        classifyFlakyTests([flaky({ attempts: [attempt, PASS] })]).fail
      ).toBe(true);
  });

  it('ignores tests that are not flaky', () => {
    expect(
      classifyFlakyTests([
        flaky({ outcome: 'expected', attempts: [PASS] }),
        flaky({ outcome: 'unexpected', attempts: [STALL, STALL] })
      ])
    ).toMatchObject({ allowed: [], rejected: [], fail: false });
  });

  it('fails the run above the per-run cap', () => {
    const many = Array.from({ length: MAX_ALLOWED_PER_RUN + 1 }, (_, i) =>
      flaky({ id: `t${i}` })
    );
    expect(classifyFlakyTests(many)).toMatchObject({
      overCap: true,
      fail: true
    });
    expect(classifyFlakyTests(many.slice(1)).fail).toBe(false);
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

  it('only ever turns a passed run into a failed one', () => {
    const reporter = new FlakyAllowanceReporter();
    reporter.onTestEnd(testCase('chromium', 'flaky'), STALL);
    reporter.onTestEnd(testCase('chromium', 'flaky'), PASS);
    expect(reporter.onEnd({ status: 'passed' })).toEqual({ status: 'failed' });
    expect(reporter.onEnd({ status: 'failed' })).toBeUndefined();

    const allowed = new FlakyAllowanceReporter();
    allowed.onTestEnd(testCase('webkit', 'flaky'), STALL);
    allowed.onTestEnd(testCase('webkit', 'flaky'), PASS);
    expect(allowed.onEnd({ status: 'passed' })).toBeUndefined();
  });
});
