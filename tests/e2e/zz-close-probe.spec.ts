// 拋棄式量測，不合併：WebKit 關分頁時還在下載，會不會弄壞下一個分頁（#861 沒有涵蓋的那一半）。
import { execSync } from 'node:child_process';
import { test, type Browser, type Request } from '@playwright/test';

const RUN_MS = 235_000;
const STALL_MS = 8_000;
const job = process.env['E2E_JOB'] ?? 'local';
// 同一批機器分兩組：奇數片直接關，偶數片等安靜半秒再關。
const wait = /[24]of/.test(job);

const PATHS = ['/booking', '/staff', '/booking?internalTestBooking=1'];

const state = () => {
  try {
    return execSync(
      'cat /proc/loadavg; head -1 /proc/pressure/cpu /proc/pressure/io /proc/pressure/memory; free -m | sed -n 2p; ps -eo pid,ppid,stat,etimes,pcpu,wchan:24,comm | grep -iE "webkit|minibrowser|wpe| D|dbus" | head -40',
      { encoding: 'utf8', timeout: 5_000 }
    );
  } catch (error) {
    return String(error);
  }
};

for (const worker of [1, 2])
  test(`probe ${worker}`, async ({ playwright }) => {
    test.setTimeout(RUN_MS + 60_000);
    const launch = () => playwright.webkit.launch();
    let browser: Browser = await launch();
    const until = Date.now() + RUN_MS;
    const count = { cycles: 0, midDownload: 0, stalls: 0, errors: 0 };
    const slowest: Record<string, number> = {};
    let previous = 'first';

    while (Date.now() < until) {
      const step = async <T>(name: string, run: () => Promise<T>) => {
        const from = Date.now();
        let timer: NodeJS.Timeout | undefined;
        const late = new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`STALL ${name}`)),
            STALL_MS
          );
        });
        const work = run();
        work.catch(() => undefined);
        try {
          return await Promise.race([work, late]);
        } finally {
          clearTimeout(timer);
          slowest[name] = Math.max(slowest[name] ?? 0, Date.now() - from);
        }
      };
      const pending = new Set<Request>();
      let last = Date.now();
      try {
        const context = await step('newContext', () =>
          browser.newContext({
            baseURL: 'http://127.0.0.1:3210',
            locale: 'zh-TW',
            reducedMotion: 'reduce'
          })
        );
        await context.tracing.start({ screenshots: true, snapshots: true });
        const page = await step('newPage', () => context.newPage());
        page.on('request', (r) => {
          pending.add(r);
          last = Date.now();
        });
        const ended = (r: Request) => {
          pending.delete(r);
          last = Date.now();
        };
        page.on('requestfinished', ended);
        page.on('requestfailed', ended);
        const path = PATHS[count.cycles % PATHS.length]!;
        // 每個分頁只開一次頁：換頁本身會取消下載（#861 已知），不能混進來。
        await step('goto', () => page.goto(path, { waitUntil: 'commit' }));
        if (wait) {
          const limit = Date.now() + 3_000;
          while (
            Date.now() < limit &&
            !(pending.size === 0 && Date.now() - last >= 500)
          )
            await new Promise((resolve) => setTimeout(resolve, 20));
        } else
          await new Promise((resolve) =>
            setTimeout(resolve, (count.cycles * 37) % 400)
          );
        const held = pending.size;
        if (held > 0) count.midDownload += 1;
        previous = `${path} pending=${held}`;
        await step('close', () => context.close());
        count.cycles += 1;
      } catch (error) {
        const message = String(error).split('\n')[0];
        const stalled = message?.includes('STALL') ?? false;
        if (stalled) count.stalls += 1;
        else count.errors += 1;
        console.warn(
          `PROBE-HIT ${job} w${worker} ${new Date().toISOString()} cycle=${count.cycles} prev=[${previous}] ${message}\n${state()}`
        );
        const old = browser;
        await Promise.race([
          old.close().catch(() => undefined),
          new Promise((resolve) => setTimeout(resolve, 3_000))
        ]);
        browser = await launch();
        previous = 'fresh browser';
      }
    }
    console.warn(
      `PROBE-SUM ${job} w${worker} arm=${wait ? 'wait' : 'close'} ${JSON.stringify({ ...count, slowest })}`
    );
    await Promise.race([
      browser.close().catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 3_000))
    ]);
  });
