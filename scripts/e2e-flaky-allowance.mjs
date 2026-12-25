// CI reporter for E2E-WEBKIT-GOTO-ALLOWANCE-2026-12-08 (decision register).
//
// playwright.config.ts turns `failOnFlakyTests` off and adds this reporter
// last, so each Playwright run still fails on every flaky test except one
// narrow signature: a WebKit test whose every failed attempt timed out in its
// FIRST `page.goto`, to the local test server, and whose retry passed. That
// stall happens inside one worker's WebKit while the server keeps serving the
// other worker (diagnosis 2026-12-08); a fresh worker passes in seconds.
// This reporter can only turn a passing run into a failing one, never the
// reverse, and it fails the run if it breaks itself.

// CI splits one E2E group into several jobs, so the per-run cap alone would grow
// with the number of shards. Each job therefore reports how many tests it ran
// and how many stalls it allowed; `Verification evidence` applies the same cap
// to the whole group and fails when any job reported nothing.

import { appendFileSync } from 'node:fs';
import process from 'node:process';

export const ALLOWED_PROJECT = 'webkit';
// More than this many allowed flakes in one Playwright run (one e2e job)
// means something systemic.
export const MAX_ALLOWED_PER_RUN = 3;

const GOTO_TIMEOUT = /page\.goto: (?:Test timeout of|Timeout) \d+ms exceeded/u;
const PLAIN_TEST_TIMEOUT = /^(?:Error: )?Test timeout of \d+ms exceeded/u;
// Playwright colours error text (seen in a real run), so strip ANSI first.
// eslint-disable-next-line no-control-regex
const stripAnsi = (text) => text.replace(/\u001b\[[0-9;]*m/gu, '');
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

function isLocalGotoTimeout(message, port) {
  const local = new RegExp(
    `navigating to "http://127\\.0\\.0\\.1:${escape(String(port))}/[^"]*"`,
    'u'
  );
  return GOTO_TIMEOUT.test(message) && local.test(message);
}

// Depth-first, in execution order, including hook steps.
export function navigationSteps(steps) {
  const found = [];
  const walk = (list) => {
    for (const step of list ?? []) {
      if (step.category === 'pw:api' && step.title.startsWith('Navigate to '))
        found.push(step);
      walk(step.steps);
    }
  };
  walk(steps);
  return found;
}

// attempt: { status, errors: [{ message }], navigations: number }
export function isAllowedGotoStall(attempt, port) {
  if (attempt.status !== 'timedOut') return false;
  // The stalled goto must be the first navigation of the attempt.
  if (attempt.navigations !== 1) return false;
  const messages = attempt.errors.map((error) =>
    stripAnsi(error.message ?? '')
  );
  const gotos = messages.filter((m) => isLocalGotoTimeout(m, port));
  return (
    gotos.length > 0 &&
    messages.every(
      (m) => isLocalGotoTimeout(m, port) || PLAIN_TEST_TIMEOUT.test(m)
    )
  );
}

// tests: [{ id, project, outcome, attempts }]
export function classifyFlakyTests(tests, port) {
  const allowed = [];
  const rejected = [];
  for (const test of tests) {
    if (test.outcome !== 'flaky') continue;
    const failedAttempts = test.attempts.filter((a) => a.status !== 'passed');
    const ok =
      test.project === ALLOWED_PROJECT &&
      failedAttempts.length > 0 &&
      failedAttempts.every((attempt) => isAllowedGotoStall(attempt, port));
    (ok ? allowed : rejected).push(test.id);
  }
  const overCap = allowed.length > MAX_ALLOWED_PER_RUN;
  return { allowed, rejected, fail: rejected.length > 0 || overCap, overCap };
}

// `E2E_JOB` is the verify.yml matrix value, which doubles as the output name.
export function reportJobResult({ tests, allowed }, env = process.env) {
  if (!env.E2E_JOB || !env.GITHUB_OUTPUT) return;
  appendFileSync(
    env.GITHUB_OUTPUT,
    `${env.E2E_JOB}=${JSON.stringify({ tests, allowed })}\n`
  );
}

export default class FlakyAllowanceReporter {
  constructor(options = {}) {
    this.port = options.port;
    this.tests = new Map();
    this.broken = false;
  }

  onTestEnd(test, result) {
    try {
      const entry = this.tests.get(test.id) ?? { test, attempts: [] };
      entry.attempts.push({
        status: result.status,
        errors: result.errors,
        navigations: navigationSteps(result.steps).length
      });
      this.tests.set(test.id, entry);
    } catch (error) {
      this.broken = true;
      console.log(`[flaky-allowance] reporter error: ${error}`);
    }
  }

  onEnd(result) {
    let fail;
    try {
      if (this.broken || this.port === undefined)
        throw new Error('reporter state is incomplete');
      const tests = [...this.tests.values()].map(({ test, attempts }) => ({
        id: `${test.location.file}:${test.location.line} ${test.titlePath().join(' › ')}`,
        project: test.parent.project()?.name,
        outcome: test.outcome(),
        attempts
      }));
      const verdict = classifyFlakyTests(tests, this.port);
      for (const id of verdict.allowed)
        console.log(`[flaky-allowance] allowed WebKit goto stall: ${id}`);
      for (const id of verdict.rejected)
        console.log(`[flaky-allowance] flaky test fails the run: ${id}`);
      if (verdict.overCap)
        console.log(
          `[flaky-allowance] ${verdict.allowed.length} goto stalls exceed the per-run cap of ${MAX_ALLOWED_PER_RUN}`
        );
      reportJobResult({
        tests: tests.length,
        allowed: verdict.allowed.length
      });
      fail = verdict.fail;
    } catch (error) {
      console.log(`[flaky-allowance] failing the run closed: ${error}`);
      fail = true;
    }
    if (fail && result.status === 'passed') return { status: 'failed' };
    return undefined;
  }

  printsToStdio() {
    return false;
  }
}
