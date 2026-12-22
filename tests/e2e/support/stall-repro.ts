// THROWAWAY (issue 861): measure how often a navigation stalls. Not for main.
import { execSync } from 'node:child_process';
import { test, type Browser, type Page } from '@playwright/test';
import { finishDownloadsBeforeLeaving } from './test';

const BASE = 'http://127.0.0.1:3210';
const LIMIT = 8_000;
const BUDGET = 13 * 60_000;

export interface Arm {
  name: string;
  /** Wait for the previous page's last module before leaving it. */
  settle?: boolean;
  /** Use the proposed fix. */
  drain?: boolean;
  /** Collect crash evidence for the network process. */
  crash?: boolean;
  route?: boolean;
  query?: string;
  /** Only measure the first navigation of a fresh context. */
  firstOnly?: boolean;
  count: number;
}

const sh = (command: string) => {
  try {
    return execSync(command, { encoding: 'utf8' }).slice(0, 6_000);
  } catch (error) {
    return String(error).slice(0, 300);
  }
};

async function prepare(page: Page, route: boolean) {
  if (!route) return;
  await page.route('https://**', (r) => r.abort());
  await page.route('**/v1/**', (r) =>
    new URL(r.request().url()).pathname === '/v1/calendar-session/client-config'
      ? r.fulfill({
          json: {
            apiKey: 'test-api-key',
            authDomain: 'example.invalid',
            projectId: 'test-project',
            appId: 'test-app-id'
          }
        })
      : r.fulfill({ status: 401, json: {} })
  );
}

const attempt = async (work: () => Promise<unknown>) => {
  const start = Date.now();
  try {
    await work();
    return `ok ${Date.now() - start}ms`;
  } catch (error) {
    return `FAIL ${Date.now() - start}ms ${String(error).split('\n')[0]}`;
  }
};

export function measure(arm: Arm) {
  for (const worker of [0, 1])
    test(`${arm.name} #${worker}`, async ({ playwright, browserName }) => {
      test.setTimeout(BUDGET + 120_000);
      const began = Date.now();
      let ring: string[] = [];
      const launch = () =>
        playwright[browserName].launch({
          executablePath: process.env['REPRO_EXE'],
          logger: {
            isEnabled: (name) => name === 'protocol',
            log: (_name, _severity, message) => {
              ring.push(`${Date.now()} ${String(message).slice(0, 420)}`);
              if (ring.length > 400) ring = ring.slice(-200);
            }
          }
        });
      if (arm.crash) {
        console.log(
          sh(
            `sudo sysctl -w kernel.core_pattern=/tmp/core.%e.%p; sudo prlimit --pid ${process.pid} --core=unlimited:unlimited; which gdb || (sudo apt-get install -y gdb >/dev/null 2>&1; which gdb)`
          )
        );
        console.log(
          sh(
            'for f in $(find ~/.cache/ms-playwright/webkit-* -name "libsoup-3*"); do echo "$f"; strings "$f" | grep -E "libsoup/3|^3\\.[0-9]+\\.[0-9]+$" | head -3; done'
          )
        );
      }
      let browser: Browser = await launch();
      let done = 0;
      let cancelled = 0;
      const stalls: string[] = [];
      while (done < arm.count && Date.now() - began < BUDGET) {
        const context = await browser.newContext({
          baseURL: BASE,
          reducedMotion: 'reduce',
          viewport: { width: 390, height: 640 }
        });
        const page = await context.newPage();
        await prepare(page, arm.route !== false);
        if (arm.drain) finishDownloadsBeforeLeaving(page);
        let inFlight = 0;
        page.on('request', () => (inFlight += 1));
        page.on('requestfinished', () => (inFlight -= 1));
        page.on('requestfailed', () => (inFlight -= 1));
        const first = `/staff${arm.query ?? ''}`;
        let where = 'first';
        let stalled = false;
        try {
          await page.goto(first, { timeout: LIMIT });
          if (arm.firstOnly) {
            done += 1;
          } else
            for (let pair = 0; pair < 4 && done < arm.count; pair += 1) {
              if (arm.settle)
                await page
                  .getByRole('button', { name: '用 Google 帳號登入' })
                  .waitFor({ timeout: LIMIT });
              if (arm.settle) await page.waitForLoadState('networkidle');
              else await page.waitForTimeout(Math.random() * 40);
              where = `second inFlight=${inFlight}`;
              if (inFlight > 0) cancelled += 1;
              await page.goto(`${first}${arm.query ? '&' : '?'}n=${done}`, {
                timeout: LIMIT
              });
              done += 1;
            }
        } catch (error) {
          stalled = true;
          const text = String(error).split('\n')[0];
          const tail = ring.slice(-60).join('\n');
          stalls.push(`${where}: ${text}`);
          console.log(
            [
              `=== STALL ${arm.name}#${worker} after ${done} at ${new Date().toISOString()} ${where}`,
              text,
              sh('ps -eo pid,ppid,stat,wchan:20,etimes,comm | grep -iE "wpe|webkit|minibrowser|pw_run"'),
              sh('ss -tnp state all "( dport = :3210 )" | grep -v TIME-WAIT'),
              `same page: ${await attempt(() => page.goto(first, { timeout: LIMIT }))}`,
              `new page: ${await attempt(async () => (await context.newPage()).goto(`${BASE}/privacy`, { timeout: LIMIT }))}`,
              `new context: ${await attempt(async () => (await (await browser.newContext()).newPage()).goto(`${BASE}/privacy`, { timeout: LIMIT }))}`,
              arm.crash
                ? sh(
                    'sudo dmesg | grep -iE "segfault|trap|WPENet" | tail -5; ls -la /tmp/core.* | tail -5; for c in $(ls -t /tmp/core.*Net* 2>/dev/null | head -1); do sudo chmod a+r "$c"; exe=$(find ~/.cache/ms-playwright/webkit-* -name WPENetworkProcess -type f | head -1); timeout 60 gdb -batch -ex bt "$exe" "$c" 2>/dev/null | grep -E "^#|signal" | head -40; sudo rm -f /tmp/core.*; done'
                  )
                : '',
              '--- protocol tail',
              tail,
              '=== END'
            ].join('\n')
          );
          done += 1;
        }
        if (stalled) {
          await browser.close().catch(() => {});
          browser = await launch();
          ring = [];
        } else await context.close();
      }
      await browser.close();
      console.log(
        `RESULT ${arm.name}#${worker} navigations=${done} withInFlight=${cancelled} stalls=${stalls.length} seconds=${Math.round((Date.now() - began) / 1000)} ${JSON.stringify(stalls)}`
      );
    });
}
