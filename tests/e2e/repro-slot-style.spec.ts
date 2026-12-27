// THROWAWAY (W-20261227-slot-style-hang): how often does the whole tab stop
// answering once the slot calendar's stylesheet arrives? Not for main.
//
//   ARM=A  main as it is, the first download refused, then 重試
//   ARM=B  the stylesheet applies as soon as it loads (before a94e82f6)
//   ARM=C  main as it is, nothing refused
//   ARM=D  main, but the stylesheet is switched on in the task after `load`
//   ARM=N  same as A without Playwright's trace
//   ARM=Q  same as A without prefers-reduced-motion
//   ARM=T, P, R  see scripts/repro-patch.mjs
import { execSync } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';

import { expect, test } from './support/test';
import { login, showPanel } from './support/workbench.js';

const arm = process.env['ARM'] ?? 'A';
const until = Number(process.env['REPRO_UNTIL'] ?? 0) * 1_000 || Infinity;
const STUCK_AFTER = 20_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const shell = (command: string) => {
  try {
    return execSync(command, {
      encoding: 'utf8',
      shell: '/bin/bash',
      timeout: 60_000,
      maxBuffer: 1 << 26
    }).slice(0, 60_000);
  } catch (error) {
    return String(error).slice(0, 400);
  }
};
// Every web process: how much CPU it used in two seconds, and its main thread.
const WEB_PROCESSES = `
pids=$(pgrep -f 'W(PE|ebKit)WebProcess' | head -12)
declare -A before
for p in $pids; do before[$p]=$(awk '{print $14+$15}' /proc/$p/stat 2>/dev/null); done
sleep 2
for p in $pids; do
  after=$(awk '{print $14+$15}' /proc/$p/stat 2>/dev/null) || continue
  echo "## web process $p state=$(awk '{print $3}' /proc/$p/stat) cpuTicksIn2s=$((after - before[$p])) wchan=$(cat /proc/$p/wchan 2>/dev/null)"
  sudo timeout 25 gdb -p $p -batch -ex 'set pagination off' -ex 'bt 45' 2>/dev/null | grep -E '^#' | cut -c1-260
done`;

test.skip(() => Date.now() > until, 'time is up');

test(`slot style ${arm}`, async ({ page }) => {
  test.setTimeout(180_000);
  const began = Date.now();
  let stage = 'login';
  let served = 0;
  const flow = async () => {
    if (arm === 'Q')
      await page.emulateMedia({ reducedMotion: 'no-preference' });
    await login(page);
    let failures = arm === 'C' ? 0 : 1;
    await page.route('**/slot-calendar*.css', (route) =>
      failures-- > 0 ? route.abort() : route.continue()
    );
    page.on('requestfinished', (request) => {
      if (/slot-calendar.*\.css/u.test(request.url())) served = Date.now();
    });
    stage = 'open';
    await page.goto('/staff#appointments-section');
    await showPanel(page, 'booking-section');
    const slots = page.locator('#slots');
    if (arm !== 'C') {
      stage = 'retry';
      await slots.getByRole('button', { name: '重試' }).click();
    }
    stage = 'calendar';
    await expect(slots.locator('[data-sc-month]')).toBeVisible();
  };
  const outcome = await Promise.race([
    flow().then(
      () => 'ok',
      (error) => `error ${String(error).split('\n')[0]}`
    ),
    sleep(STUCK_AFTER).then(() => 'stuck')
  ]);
  let verdict = 'ok';
  if (outcome !== 'ok') {
    const answer = await Promise.race([
      page.evaluate(() => document.readyState).catch((error) => String(error)),
      sleep(5_000).then(() => undefined)
    ]);
    verdict = answer === undefined ? `HANG@${stage}` : `slow@${stage}`;
    console.log(
      [
        `=== ${verdict} arm=${arm} outcome=${outcome} answer=${answer} url=${page.url()} msSinceStart=${Date.now() - began} msSinceStylesheet=${served ? Date.now() - served : 'never'} at ${new Date().toISOString()}`,
        shell(
          'ps -eo pid,ppid,stat,pcpu,time,wchan:22,comm --sort=-pcpu | head -14'
        ),
        ...(answer === undefined ? [shell(WEB_PROCESSES)] : []),
        '=== END'
      ].join('\n')
    );
  }
  mkdirSync('test-results-repro/out', { recursive: true });
  appendFileSync(
    'test-results-repro/out/repro.tsv',
    `${arm}\t${verdict}\t${Date.now() - began}\n`
  );
  expect(verdict).toBe('ok');
});
