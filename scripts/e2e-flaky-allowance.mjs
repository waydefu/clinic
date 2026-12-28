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
import { basename } from 'node:path';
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

// Specs in which no test ever opens a page (they only use `setContent`). Every
// other spec does, so a run where such a spec passed yet no `page.goto` step was
// recognised means Playwright renamed the step, not that nothing was opened.
export const NO_NAVIGATION_SPECS = ['painted-contrast.spec.ts'];

// The step title of `page.goto`: `Navigate to "/url"` up to Playwright 1.62,
// `Navigate` with the url in `subtitle` since 1.63. Reload, back, forward,
// setContent and waitForURL have other titles in both. Match the whole title or
// its fixed start, and ignore the subtitle: missing a goto here would make a
// later stall look like the first one.
function isGotoStep(step) {
  return (
    step.category === 'pw:api' &&
    (step.title === 'Navigate' || step.title.startsWith('Navigate to '))
  );
}

// Depth-first, in execution order, including hook steps.
export function navigationSteps(steps) {
  const found = [];
  const walk = (list) => {
    for (const step of list ?? []) {
      if (isGotoStep(step)) found.push(step);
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

// tests: [{ file, attempts }]
export function gotoTitlesUnknown(tests) {
  const attempts = tests.flatMap((test) => test.attempts);
  if (attempts.some((attempt) => attempt.navigations > 0)) return false;
  return tests.some(
    (test) =>
      !NO_NAVIGATION_SPECS.includes(basename(test.file)) &&
      test.attempts.some((attempt) => attempt.status === 'passed')
  );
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
        file: test.location.file,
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
      const unknown = gotoTitlesUnknown(tests);
      if (unknown)
        console.log(
          '[flaky-allowance] 認不得步驟標題：有測試通過，卻一個 page.goto 步驟都找不到。Playwright 可能改了標題，請對照新版更新 isGotoStep；整組都是不開頁的測試時，改 NO_NAVIGATION_SPECS。'
        );
      reportJobResult({
        tests: tests.length,
        allowed: verdict.allowed.length
      });
      fail = verdict.fail || unknown;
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
