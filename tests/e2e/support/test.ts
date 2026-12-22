import { test as base, type Page, type Request } from '@playwright/test';

// Linux 版 WebKit 在下載途中換頁，取消的請求偶爾會弄壞它的網路程序：接下來的
// goto／reload 停到逾時，或報 internal error（waydefu/clinic#861，實測約 1/500）。
// 所以 WebKit 測試離開一頁之前，先等那一頁的下載全部結束。
export { expect } from '@playwright/test';

// 測試故意扣住不回的模擬請求永遠不會結束；它沒有真的下載，等到這裡就照常換頁。
const HELD_REQUEST_LIMIT = 3_000;

export function finishDownloadsBeforeLeaving(page: Page): void {
  const pending = new Set<Request>();
  let started = 0;
  let wake = () => {};
  const ended = (request: Request) => {
    pending.delete(request);
    if (pending.size === 0) wake();
  };
  page.on('request', (request) => {
    started += 1;
    pending.add(request);
  });
  page.on('requestfinished', ended);
  page.on('requestfailed', ended);

  const settled = async () => {
    const deadline = Date.now() + HELD_REQUEST_LIMIT;
    while (started > 0 && Date.now() < deadline) {
      if (pending.size > 0) {
        let timer: NodeJS.Timeout | undefined;
        await new Promise<void>((resolve) => {
          wake = resolve;
          timer = setTimeout(resolve, deadline - Date.now());
        });
        clearTimeout(timer);
        continue;
      }
      // 上一個檔案剛到，頁面可能正要接著載下一個：讓它跑完一輪再看一次。
      const before = started;
      await page
        .evaluate(
          () =>
            new Promise<void>((resolve) =>
              requestAnimationFrame(() => setTimeout(resolve))
            )
        )
        .catch(() => {});
      if (started === before) return;
    }
  };

  const goto = page.goto.bind(page);
  page.goto = async (...args) => {
    await settled();
    return goto(...args);
  };
  const reload = page.reload.bind(page);
  page.reload = async (...args) => {
    await settled();
    return reload(...args);
  };
}

export const test = base.extend({
  context: async ({ context, browserName }, use) => {
    if (browserName === 'webkit')
      context.on('page', finishDownloadsBeforeLeaving);
    await use(context);
  }
});
