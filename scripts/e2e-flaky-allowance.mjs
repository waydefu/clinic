// CI reporter for E2E-WEBKIT-GOTO-ALLOWANCE-2026-12-08 (decision register).
//
// playwright.config.ts turns `failOnFlakyTests` off and adds this reporter
// last, so the run still fails on every flaky test except one narrow
// signature: a WebKit test whose failed attempts all timed out inside the
// first `page.goto` to the local test server and whose retry passed. That
// stall happens inside one worker's WebKit while the server keeps serving the
// other worker (diagnosis 2026-12-08); a fresh worker passes in seconds.
// This reporter can only turn a passing run into a failing one, never the
// reverse.

export const ALLOWED_PROJECT = 'webkit';
// More than this many allowed flakes in one run means something systemic.
export const MAX_ALLOWED_PER_RUN = 3;

const GOTO_TIMEOUT = /page\.goto: (?:Test timeout of|Timeout) \d+ms exceeded/u;
const LOCAL_NAVIGATION = /navigating to "http:\/\/127\.0\.0\.1:\d+\/[^"]*"/u;

export function isAllowedGotoStall(attempt) {
  if (attempt.status !== 'timedOut') return false;
  const messages = attempt.errors.map((error) => error.message ?? '');
  return (
    messages.some((m) => GOTO_TIMEOUT.test(m)) &&
    messages.some((m) => LOCAL_NAVIGATION.test(m))
  );
}

// tests: [{ id, project, outcome, attempts: [{ status, errors }] }]
export function classifyFlakyTests(tests) {
  const allowed = [];
  const rejected = [];
  for (const test of tests) {
    if (test.outcome !== 'flaky') continue;
    const failedAttempts = test.attempts.filter((a) => a.status !== 'passed');
    const ok =
      test.project === ALLOWED_PROJECT &&
      failedAttempts.length > 0 &&
      failedAttempts.every(isAllowedGotoStall);
    (ok ? allowed : rejected).push(test.id);
  }
  const overCap = allowed.length > MAX_ALLOWED_PER_RUN;
  return { allowed, rejected, fail: rejected.length > 0 || overCap, overCap };
}

export default class FlakyAllowanceReporter {
  constructor() {
    this.tests = new Map();
  }

  onTestEnd(test, result) {
    const entry = this.tests.get(test.id) ?? {
      test,
      attempts: []
    };
    entry.attempts.push({ status: result.status, errors: result.errors });
    this.tests.set(test.id, entry);
  }

  onEnd(result) {
    const tests = [...this.tests.values()].map(({ test, attempts }) => ({
      id: `${test.location.file}:${test.location.line} ${test.titlePath().join(' › ')}`,
      project: test.parent.project()?.name,
      outcome: test.outcome(),
      attempts
    }));
    const verdict = classifyFlakyTests(tests);
    for (const id of verdict.allowed)
      console.log(`[flaky-allowance] allowed WebKit goto stall: ${id}`);
    for (const id of verdict.rejected)
      console.log(`[flaky-allowance] flaky test fails the run: ${id}`);
    if (verdict.overCap)
      console.log(
        `[flaky-allowance] ${verdict.allowed.length} goto stalls exceed the per-run cap of ${MAX_ALLOWED_PER_RUN}`
      );
    if (verdict.fail && result.status === 'passed') return { status: 'failed' };
    return undefined;
  }

  printsToStdio() {
    return false;
  }
}
