import { readFileSync } from 'node:fs';

import type { CDPSession, Page, TestInfo } from '@playwright/test';

/**
 * 逾時的時候看一下分頁是不是整個停住了，把當時的樣子印出來。平常什麼都不做。
 *
 * 2026-12-28 CI 偶發過一次：按下「重新整理資料」之後分頁停了 28 秒，錄影只看得到最後一個
 * 動作沒有回來，分不出是我們的程式停不下來，還是瀏覽器自己（waydefu/clinic#1066 的留言）。
 * 所以停住時記兩件事：分頁的行程在算還是在等；叫停正在跑的程式之後，分頁有沒有活過來。
 * `tab` 要在停住以前就接好，停住以後才接會等不到；只接上、不打開任何功能。
 */
export async function reportStuckTab(
  page: Page,
  tab: CDPSession,
  testInfo: TestInfo
): Promise<void> {
  const browser = page.context().browser();
  if (testInfo.status !== 'timedOut' || page.isClosed() || browser === null)
    return;
  if (await answers(page)) return;
  const lines = [`分頁停住了：${testInfo.titlePath.join(' › ')}`];
  try {
    const whole = await browser.newBrowserCDPSession();
    const { processInfo } = (await within(
      3_000,
      whole.send('SystemInfo.getProcessInfo')
    )) ?? { processInfo: [] };
    const tabs = processInfo.filter(({ type }) => type === 'renderer');
    const before = tabs.map(({ id }) => cpuSeconds(id));
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    tabs.forEach(({ id }, index) => {
      const used = cpuSeconds(id) - before[index]!;
      lines.push(
        `行程 ${id}：1 秒用掉 ${used.toFixed(2)} 秒 CPU（接近 1＝一直在算，接近 0＝在等）`
      );
    });
    await within(2_000, tab.send('Runtime.terminateExecution'));
    lines.push(
      (await answers(page))
        ? '叫停網頁的程式之後活過來了：是我們的程式停不下來'
        : '叫停網頁的程式也沒有用：停在瀏覽器自己'
    );
  } catch (error) {
    lines.push(`查到一半出錯：${String(error)}`);
  }
  console.warn(lines.join('\n'));
}

const within = <T>(ms: number, work: Promise<T>): Promise<T | undefined> =>
  Promise.race([
    work.catch(() => undefined),
    new Promise<undefined>((resolve) =>
      setTimeout(() => {
        resolve(undefined);
      }, ms)
    )
  ]);

const answers = async (page: Page): Promise<boolean> =>
  (await within(
    2_000,
    page.evaluate(() => true)
  )) === true;

/** 這個行程從開始到現在用掉的 CPU 秒數；不是 Linux 或讀不到就是 NaN。 */
function cpuSeconds(pid: number): number {
  try {
    const fields = readFileSync(`/proc/${pid}/stat`, 'utf8')
      .split(') ')[1]!
      .split(' ');
    return (Number(fields[11]) + Number(fields[12])) / 100;
  } catch {
    return Number.NaN;
  }
}
