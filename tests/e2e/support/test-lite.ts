import {
  test as base,
  type Page,
  type Request,
  type Route
} from '@playwright/test';

// Linux 版 WebKit 在下載途中換頁，取消的請求偶爾會弄壞它的網路程序：接下來的
// goto／reload／goBack／goForward 停到逾時，或報 internal error（waydefu/clinic#861，
// 實測約 1/500）。
// 所以 WebKit 測試離開一頁之前，先等那一頁的下載全部結束。
//
// 新分頁第一次開我們的頁面（帶 Cross-Origin-Opener-Policy 標頭）時，WebKit 會換一個
// 網頁程序；偶爾因此把正在開的那一頁取消，分頁停在空白直到逾時。第一次開頁時掛著
// 攔截就不會發生，所以只在那一次掛一個什麼都不做的攔截。上游修好、Playwright 也升級
// 後可以拿掉：https://github.com/microsoft/playwright/issues/42957
// https://bugs.webkit.org/show_bug.cgi?id=325840
export { expect } from '@playwright/test';

// 測試故意扣住不回的模擬請求永遠不會結束；它沒有真的下載，等到這裡就照常換頁。
const HELD_REQUEST_LIMIT = 3_000;

// 頁面可能隔一會兒才載下一批：員工頁的「今日提醒」等登入動畫收掉才載入，實測
// 隔了 0.23 秒。連續這麼久沒有請求開始或結束，才算真的載完。
const QUIET_BEFORE_LEAVING = 500;

// 交給測試自己註冊的攔截；沒有的話就照常送出。
const passThrough = (route: Route) => route.fallback();

async function withFirstLoadIntercepted<T>(
  page: Page,
  load: () => Promise<T>
): Promise<T> {
  if (page.url() !== 'about:blank') return load();
  await page.route('about:nothing', passThrough);
  const off = () => page.unroute('about:nothing', passThrough).catch(() => {});
  page.once('framenavigated', off);
  try {
    return await load();
  } finally {
    page.off('framenavigated', off);
    await off();
  }
}

export function finishDownloadsBeforeLeaving(page: Page): void {
  const pending = new Set<Request>();
  let lastActivity: number | undefined;
  const ended = (request: Request) => {
    pending.delete(request);
    lastActivity = Date.now();
  };
  page.on('request', (request) => {
    pending.add(request);
    lastActivity = Date.now();
  });
  page.on('requestfinished', ended);
  page.on('requestfailed', ended);

  const settled = async () => {
    const deadline = Date.now() + HELD_REQUEST_LIMIT;
    while (lastActivity !== undefined && Date.now() < deadline) {
      const quietFor = Date.now() - lastActivity;
      if (pending.size === 0 && quietFor >= QUIET_BEFORE_LEAVING) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };

  // WebKit 偶爾漏報請求結束（實測是開頁的那一個）。頁面載好了，開頁請求和上一頁
  // 留下的請求就不可能還在下載；不清掉的話，之後每次換頁都會白等到上限。
  const leave = async <T>(navigate: () => Promise<T>): Promise<T> => {
    await settled();
    const before = [...pending];
    const response = await navigate();
    for (const request of before) pending.delete(request);
    for (const request of pending)
      if (request.isNavigationRequest()) pending.delete(request);
    return response;
  };

  const goto = page.goto.bind(page);
  page.goto = (...args) =>
    leave(() => withFirstLoadIntercepted(page, () => goto(...args)));
  const reload = page.reload.bind(page);
  page.reload = (...args) => leave(() => reload(...args));
  const goBack = page.goBack.bind(page);
  page.goBack = (...args) => leave(() => goBack(...args));
  const goForward = page.goForward.bind(page);
  page.goForward = (...args) => leave(() => goForward(...args));
}

export const test = base.extend({
  context: async ({ context, browserName }, use) => {
    if (browserName === 'webkit')
      context.on('page', finishDownloadsBeforeLeaving);
    await use(context);
  }
});
