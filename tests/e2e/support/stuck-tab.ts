import { readFileSync } from 'node:fs';

import type { CDPSession, Page, TestInfo } from '@playwright/test';

/**
 * 逾時的時候看一下分頁是不是整個停住了，把當時的樣子印出來。平常什麼都不做。
 *
 * 2026-12-28 CI 偶發過一次：按下「重新整理資料」之後分頁停了 28 秒，錄影只看得到最後一個
 * 動作沒有回來，分不出是我們的程式停不下來，還是瀏覽器自己（waydefu/clinic#1066 的留言）。
 * 所以停住時記兩件事：分頁的行程在算還是在等；叫停正在跑的程式之後，分頁有沒有活過來。
 * 叫停沒有成功就分不出來，寫「不知道」，不猜。每一步都有時間上限，瀏覽器整個不回答時也印得出來。
 * `tab` 要在停住以前就接好，停住以後才接會等不到；只接上、不打開任何功能。
 */
export async function reportStuckTab(
  page: Page,
  tab: CDPSession,
  testInfo: Pick<TestInfo, 'status' | 'titlePath'>,
  { answer = 2_000, browser = 3_000, watch = 1_000 } = {}
): Promise<void> {
  const app = page.context().browser();
  if (testInfo.status !== 'timedOut' || page.isClosed() || app === null) return;
  const answers = async () =>
    (await within(
      answer,
      page.evaluate(() => true)
    )) === true;
  if (await answers()) return;
  const lines = [`分頁停住了：${testInfo.titlePath.join(' › ')}`];
  try {
    const whole = await within(browser, app.newBrowserCDPSession());
    const info =
      typeof whole === 'string'
        ? whole
        : await within(browser, whole.send('SystemInfo.getProcessInfo'));
    if (typeof info === 'string') lines.push(`問不到行程：${info}`);
    else {
      const tabs = info.processInfo.filter(({ type }) => type === 'renderer');
      const before = tabs.map(({ id }) => cpuSeconds(id));
      await new Promise((resolve) => setTimeout(resolve, watch));
      tabs.forEach(({ id }, index) => {
        const used = cpuSeconds(id) - before[index]!;
        lines.push(
          `行程 ${id}：${watch / 1_000} 秒用掉 ${used.toFixed(2)} 秒 CPU（接近 1＝一直在算，接近 0＝在等）`
        );
      });
    }
    lines.push(await verdict(answers, tab, answer));
  } catch (error) {
    lines.push(`查到一半出錯：${String(error)}`);
  }
  console.warn(lines.join('\n'));
}

async function verdict(
  answers: () => Promise<boolean>,
  tab: CDPSession,
  limit: number
): Promise<string> {
  // 查行程的那幾秒裡可能已經好了：這時叫停，會把「自己好的」算到我們的程式頭上。
  if (await answers()) return '還沒叫停，自己恢復了';
  const stopped = await within(limit, tab.send('Runtime.terminateExecution'));
  const alive = await answers();
  if (typeof stopped === 'string')
    return `不知道停在哪裡：叫停網頁的程式沒有成功（${stopped}）${alive ? '，之後分頁恢復了' : ''}`;
  return alive
    ? '叫停網頁的程式之後活過來了：是我們的程式停不下來'
    : '叫停網頁的程式也沒有用：停在瀏覽器自己';
}

/** 做好了就是結果；沒有做成就是一句話：逾時，或是錯誤寫了什麼。 */
const within = async <T extends object | boolean>(
  ms: number,
  work: Promise<T>
): Promise<T | string> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work.catch((error: unknown) => `失敗：${String(error)}`),
      new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve(`等了 ${ms / 1_000} 秒沒有回答`), ms);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
};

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
