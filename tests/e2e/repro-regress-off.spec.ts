import type { Page } from '@playwright/test';

import { expect, test } from '@playwright/test';
import { login, suppressDailyNotice } from './support/workbench';
import { doubleText } from './support/text-size.js';

/** 記下這一頁出現過幾次展開動畫的蓋板，以及最長的一段動畫有幾毫秒。 */
async function countMotion(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const seen = window as unknown as {
      signinMotions: number;
      longestMotion: number;
    };
    seen.signinMotions = 0;
    seen.longestMotion = 0;
    const proto = Element.prototype as {
      animate: (
        this: Element,
        ...args: Parameters<Element['animate']>
      ) => Animation;
    };
    const animate = proto.animate;
    proto.animate = function (...args) {
      const motion = animate.apply(this, args);
      seen.longestMotion = Math.max(
        seen.longestMotion,
        Number(motion.effect?.getComputedTiming().endTime)
      );
      return motion;
    };
    new MutationObserver((records) => {
      for (const record of records)
        for (const node of record.addedNodes)
          if (node instanceof Element && node.matches('.signin-motion'))
            seen.signinMotions += 1;
    }).observe(document, { childList: true, subtree: true });
  });
}
const motions = (page: Page) =>
  page.evaluate(
    () => (window as unknown as { signinMotions: number }).signinMotions
  );
const curtain = (page: Page) => page.locator('.signin-motion');

/** 線上登入頁：伺服器設定讀得到、沒有登入中的人；Google 端只給合成設定。 */
async function openOnlineSignin(
  page: Page,
  { loggedOut = true, me = 401 } = {}
): Promise<void> {
  await suppressDailyNotice(page);
  await page.route('https://**', (route) => route.abort());
  await page.route('**/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/v1/calendar-session/client-config')
      return route.fulfill({
        json: {
          apiKey: 'test-api-key',
          authDomain: 'example.invalid',
          projectId: 'test-project',
          appId: 'test-app-id'
        }
      });
    return route.fulfill({ status: me, json: {} });
  });
  if (!loggedOut)
    await page.addInitScript(() =>
      sessionStorage.setItem('calPilotCsrf', 'csrf_test_token')
    );
  await page.goto('/staff');
}

test.describe('回歸測試', () => {
  test('換頁前先等這一頁下載完，不取消進行中的請求', async ({
    page,
    browserName
  }) => {
    test.skip(browserName !== 'webkit', '只有 WebKit 測試會先等');
    const cancelled: string[] = [];
    page.on('requestfailed', (request) => {
      if (request.url().startsWith('http://127.0.0.1'))
        cancelled.push(new URL(request.url()).pathname);
    });
    await openOnlineSignin(page);
    let served = 0;
    await page.route('**/calendar-pilot-client*.js', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 500));
      await route.continue();
      served += 1;
    });
    // 兩種離開方式都要先等：頭一次的程式還在路上就重新整理，再換網址。
    await page.reload();
    await page.reload();
    await page.goto('/staff?calendarPilot=1');
    expect(served).toBeGreaterThanOrEqual(2);
    expect(cancelled).toEqual([]);
  });
});
