import type { Locator, Page } from '@playwright/test';

import { expect, test } from './support/test';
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
/** 動畫檔還沒到就登入，工作臺會直接打開、不播動畫；要看蓋板的先等標誌換成動畫版。 */
const motionReady = (page: Page) => async () =>
  expect(page.locator('#login-view svg.login-mark')).toBeVisible();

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

test.describe('登入成功後的展開動畫', () => {
  test.beforeEach(async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await countMotion(page);
  });

  test('標誌先畫好；登入後焦點已在工作臺，蓋板自己收掉，重新整理不重播', async ({
    page
  }) => {
    await page.goto('/staff');
    const mark = page.getByRole('img', { name: '一森渼 Beau Essence' });
    await expect(mark).toBeVisible();
    // 動畫檔載入前是同名的靜態圖，也沒有遮罩：先等到真的開始畫，下面才不會白過。
    const longestMotion = () =>
      page.evaluate(
        () => (window as unknown as { longestMotion: number }).longestMotion
      );
    await expect.poll(longestMotion).toBeGreaterThan(0);
    // 描繪完把遮罩拿掉，留下完整的標誌。
    await expect(page.locator('svg.login-mark mask')).toHaveCount(0);
    await expect(page.locator('svg.login-mark [mask]')).toHaveCount(0);
    // 壓縮後的樣式把 1500ms 寫成 1.5s；時長讀錯時動畫會短到看不見。
    const longest = await longestMotion();
    expect(longest).toBeGreaterThan(1_000);
    expect(longest).toBeLessThanOrEqual(1_600);

    await login(page, 'front', {
      fresh: false,
      beforeSubmit: motionReady(page)
    });
    await expect(curtain(page)).toHaveCount(1);
    await expect(page.locator('#main-content')).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    await expect(page.locator('.app-shell')).toBeVisible();
    await expect(curtain(page)).toHaveCount(0, { timeout: 2_500 });
    expect(await motions(page)).toBe(1);

    await page.reload();
    await expect(page.locator('.app-shell')).toBeVisible();
    expect(await motions(page)).toBe(0);
  });

  test('按一下鍵或點一下就直接看到工作臺', async ({ page }) => {
    for (const skip of [
      () => page.keyboard.press('Escape'),
      () => page.mouse.click(200, 200)
    ]) {
      await page.goto('/staff');
      await login(page, 'front', {
        fresh: false,
        beforeSubmit: motionReady(page)
      });
      await expect(curtain(page)).toHaveCount(1);
      await skip();
      await expect(curtain(page)).toHaveCount(0, { timeout: 250 });
      await page.evaluate(() => window.localStorage.clear());
    }
  });

  test('減少動態時沒有描繪也沒有展開', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('/staff');
    await expect(page.locator('img.login-mark')).toBeVisible();
    await login(page, 'front', { fresh: false });
    await expect(page.locator('.app-shell')).toBeVisible();
    expect(await motions(page)).toBe(0);
  });

  test('線上剛登入重新載入後播一次；過期後重新登入不播', async ({ page }) => {
    await login(page, 'front');
    for (const [flag, expected] of [
      ['play', 1],
      ['quiet', 0]
    ] as const) {
      await page.evaluate(
        (value) => sessionStorage.setItem('signinMotion', value),
        flag
      );
      await page.reload();
      await expect(page.locator('.app-shell')).toBeVisible();
      await expect(curtain(page)).toHaveCount(0, { timeout: 2_500 });
      expect(await motions(page)).toBe(expected);
    }
  });
});

test.describe('線上登入畫面', () => {
  test('一顆按鈕、一句誰可以登入，沒有工程用語', async ({ page }) => {
    await openOnlineSignin(page);
    const card = page.locator('.calendar-pilot-root main');
    await expect(
      card.getByRole('button', { name: '用 Google 帳號登入' })
    ).toBeVisible();
    await expect(card.getByRole('button')).toHaveCount(1);
    await expect(card).toContainText('只有診所員工可以登入。');
    await expect(card).not.toContainText(/工作階段|憑證|TOTP|session|動態/i);
    await expect(
      card.getByRole('img', { name: '一森渼 Beau Essence' })
    ).toBeVisible();
  });

  // 下載途中換頁會取消請求，偶爾弄壞 Linux 版 WebKit 的網路程序（support/test.ts）。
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

  test('登入過期時說明原因', async ({ page }) => {
    await openOnlineSignin(page, { loggedOut: false });
    await expect(
      page.getByText('登入已經過期，請再登入一次。', { exact: true })
    ).toBeVisible();
  });

  // 登入卡、登出未完成、讀取失敗在 320×200% 曾經橫向溢出 128～231 px。
  for (const [name, open, button] of [
    ['登入', (page: Page) => openOnlineSignin(page), '用 Google 帳號登入'],
    // 本機測試的帳號密碼登入：欄位曾固定 17rem，200% 時比 320 的螢幕還寬。
    ['測試登入', (page: Page) => page.goto('/staff'), '登入'],
    [
      '登出未完成',
      async (page: Page) => {
        await openOnlineSignin(page);
        await page.evaluate(() => sessionStorage.setItem('calPilotOut', '1'));
        await page.goto('/staff?calendarPilot=1');
      },
      '重試登出'
    ],
    [
      '讀取失敗',
      (page: Page) => openOnlineSignin(page, { loggedOut: false, me: 503 }),
      '重新讀取'
    ]
  ] as const) {
    test(`${name}：手機放大到 200% 也不用左右捲`, async ({ page }) => {
      for (const width of [320, 390]) {
        await page.setViewportSize({ width, height: 640 });
        await open(page);
        const action = page.getByRole('button', { name: button });
        await expect(action).toBeVisible();
        await doubleText(page);
        const layout = await page.evaluate(() => ({
          content: document.documentElement.scrollWidth,
          screen: document.documentElement.clientWidth
        }));
        expect(layout.content, `${name}＠${width}`).toBeLessThanOrEqual(
          layout.screen
        );
        const box = await action.boundingBox();
        expect(box?.height).toBeGreaterThanOrEqual(44);
        expect((box?.x ?? -1) + (box?.width ?? 999)).toBeLessThanOrEqual(width);
        await page.evaluate(() => sessionStorage.clear());
      }
    });
  }
});

/**
 * 字色對「畫面上真的畫在字底下的顏色」的最低對比。登入頁是漸層底，讀 CSS 的
 * background-color 只會拿到透明，所以把字藏起來截圖，再逐點算。
 */
async function paintedContrast(page: Page, text: Locator): Promise<number> {
  const color = await text.evaluate((node) => getComputedStyle(node).color);
  await text.evaluate((node: HTMLElement) => {
    node.style.opacity = '0';
  });
  const box = (await text.boundingBox())!;
  const shot = await page.screenshot({ clip: box });
  await text.evaluate((node: HTMLElement) => {
    node.style.opacity = '';
  });
  // 空白頁沒有這個網站的 CSP，可以直接讀 data: 圖片。
  const reader = await page.context().newPage();
  const worst = await reader.evaluate(
    async ([source, ink]) => {
      const image = new Image();
      image.src = source!;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext('2d')!;
      const luminance = (pixel: ArrayLike<number>, at = 0) =>
        [0.2126, 0.7152, 0.0722].reduce((sum, weight, index) => {
          const value = pixel[at + index]! / 255;
          return (
            sum +
            weight *
              (value <= 0.04045
                ? value / 12.92
                : ((value + 0.055) / 1.055) ** 2.4)
          );
        }, 0);
      // 字色可能是 color-mix() 算出來的，畫成一點再讀回 sRGB。
      context.fillStyle = ink!;
      context.fillRect(0, 0, 1, 1);
      const text = luminance(context.getImageData(0, 0, 1, 1).data);
      context.drawImage(image, 0, 0);
      const { data } = context.getImageData(0, 0, image.width, image.height);
      let lowest = Infinity;
      for (let at = 0; at < data.length; at += 4) {
        const ground = luminance(data, at);
        lowest = Math.min(
          lowest,
          (Math.max(text, ground) + 0.05) / (Math.min(text, ground) + 0.05)
        );
      }
      return lowest;
    },
    [`data:image/png;base64,${shot.toString('base64')}`, color] as const
  );
  await reader.close();
  return worst;
}

test.describe('登入頁的灰字看得清楚', () => {
  for (const theme of ['light', 'warm', 'dark'])
    test(`${theme}：每一句說明對底色至少 4.5:1`, async ({ page }) => {
      await page.addInitScript(
        (value) => localStorage.setItem('beauessence_theme', value),
        theme
      );
      for (const width of [320, 390, 1280]) {
        await page.setViewportSize({ width, height: 844 });
        await openOnlineSignin(page);
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        await expect(
          page.getByRole('button', { name: '用 Google 帳號登入' })
        ).toBeVisible();
        const leads = page.locator('main:has([data-google-login]) .login-lead');
        await expect(leads).toHaveCount(2);
        for (const lead of await leads.all())
          expect(
            await paintedContrast(page, lead),
            `${theme}＠${width}：${await lead.textContent()}`
          ).toBeGreaterThanOrEqual(4.5);
      }
    });
});
