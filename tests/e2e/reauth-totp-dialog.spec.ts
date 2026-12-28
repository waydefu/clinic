import type { Page } from '@playwright/test';
import { expect, test } from './support/test';
import { buildSync } from 'esbuild';

import { pressOn, watchClicks } from './support/press.js';
import { settle } from './support/text-size.js';

// F-W12-33：重新登入驗證碼框。只用合成資料；框掛在工作臺頁面上，所以用真的
// styles.css 與 calendar-pilot.css，並把 reauth-totp-dialog.js 打包後注入。
const bundle = buildSync({
  entryPoints: ['apps/web/src/reauth-totp-dialog.js'],
  bundle: true,
  format: 'iife',
  globalName: 'ReauthDialog',
  write: false
}).outputFiles[0]!.text;

// 只有這個檔案放寬 CSP：要注入打包後的 inline script，/staff 的 script-src 與
// Trusted Types 會擋掉。test.use 的範圍是本檔，不影響其他 spec。
test.use({ bypassCSP: true });

async function openDialog(page: Page, width: number) {
  await page.setViewportSize({ width, height: 800 });
  await page.goto('/staff');
  await page.addStyleTag({ path: 'apps/web/public/calendar-pilot.css' });
  await page.addScriptTag({ content: bundle });
  await page.evaluate(() => {
    const w = window as unknown as {
      ReauthDialog: {
        promptReauthTotp: (o: {
          verify: (c: string) => Promise<string>;
        }) => Promise<string>;
      };
      __attempts: string[];
      __result: Promise<string>;
    };
    w.__attempts = [];
    w.__result = w.ReauthDialog.promptReauthTotp({
      verify: async (code) => {
        w.__attempts.push(code);
        // 要扣住答案的測試自己放一個進來。
        await (window as unknown as { __answer?: Promise<void> }).__answer;
        if (code !== '123456')
          return Promise.reject(
            Object.assign(new Error('raw'), {
              code: 'auth/invalid-verification-code'
            })
          );
        return Promise.resolve('synthetic-token');
      }
    });
    w.__result.catch(() => undefined);
  });
  return page.getByRole('dialog', { name: '輸入 6 位數驗證碼' });
}

for (const width of [320, 390, 600, 1280]) {
  test(`reauth code dialog layout at ${width}px`, async ({ page }) => {
    const dialog = await openDialog(page, width);
    await expect(dialog).toBeVisible();
    const box = (await dialog.boundingBox())!;
    for (const target of [
      dialog.getByRole('heading', { name: '輸入 6 位數驗證碼' }),
      dialog.getByRole('button', { name: '取消' }),
      dialog.getByRole('button', { name: '確認並繼續' })
    ]) {
      const inner = (await target.boundingBox())!;
      expect(inner.x - box.x).toBeGreaterThanOrEqual(12);
      expect(
        box.x + box.width - (inner.x + inner.width)
      ).toBeGreaterThanOrEqual(12);
      expect(inner.y - box.y).toBeGreaterThanOrEqual(12);
    }
    const input = dialog.getByRole('textbox', { name: '驗證碼' });
    expect((await input.boundingBox())!.height).toBeGreaterThanOrEqual(48);
    expect(
      await input.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))
    ).toBeGreaterThanOrEqual(16);
    const cancel = (await dialog
      .getByRole('button', { name: '取消' })
      .boundingBox())!;
    const ok = (await dialog
      .getByRole('button', { name: '確認並繼續' })
      .boundingBox())!;
    expect(cancel.x).toBeLessThan(ok.x);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth
      )
    ).toBe(true);
    await expect(page).toHaveTitle('請輸入驗證碼｜預約營運工作臺');
  });
}

test('empty submit shows the in-page message, not the browser bubble', async ({
  page
}) => {
  const dialog = await openDialog(page, 390);
  await dialog.getByRole('button', { name: '確認並繼續' }).click();
  await expect(dialog.getByRole('alert')).toHaveText('請輸入 6 位數字驗證碼。');
  await expect(dialog.getByRole('textbox')).toHaveAttribute(
    'aria-invalid',
    'true'
  );
});

test('a wrong code retries in the dialog and a right one resolves', async ({
  page
}) => {
  const dialog = await openDialog(page, 390);
  const input = dialog.getByRole('textbox');
  await input.fill('000000');
  await input.press('Enter');
  await expect(dialog.getByRole('alert')).toContainText('驗證碼不正確或已過期');
  await expect(input).toHaveValue('');
  await expect(input).toBeFocused();
  await input.fill('123 456');
  await input.press('Enter');
  await expect(dialog).toHaveCount(0);
  expect(
    await page.evaluate(
      () => (window as unknown as { __result: Promise<string> }).__result
    )
  ).toBe('synthetic-token');
  await expect(page).not.toHaveTitle('請輸入驗證碼｜預約營運工作臺');
});

// 答錯的那句話會把下面的按鈕往下推：手按著「取消」時，放開才寫。
for (const [width, hand] of [
  [1280, '滑鼠'],
  [390, '手指，click 晚 25ms 到']
] as const)
  test(`a late wrong-code answer does not move a held button (${width}px)`, async ({
    page
  }) => {
    const dialog = await openDialog(page, width);
    await page.evaluate(() => {
      const w = window as unknown as {
        __answer: Promise<void>;
        __letGo: () => void;
      };
      w.__answer = new Promise((resolve) => (w.__letGo = resolve));
    });
    const input = dialog.getByRole('textbox');
    await input.fill('000000');
    await input.press('Enter');
    const cancel = dialog.getByRole('button', { name: '取消' });
    const press = await pressOn(page, cancel, hand);
    const clicks = await watchClicks(page, cancel);
    const before = await cancel.boundingBox();
    await press.down();
    await page.evaluate(() =>
      (window as unknown as { __letGo: () => void }).__letGo()
    );
    await settle(page);
    await settle(page);
    expect(await cancel.boundingBox()).toEqual(before);
    await press.up();
    await expect.poll(clicks).toEqual([true]);
    await expect(dialog).toHaveCount(0);
  });

test('three wrong codes close the dialog with the user message', async ({
  page
}) => {
  const dialog = await openDialog(page, 390);
  const input = dialog.getByRole('textbox');
  for (const code of ['000001', '000002', '000003']) {
    await input.fill(code);
    await input.press('Enter');
  }
  await expect(dialog).toHaveCount(0);
  const message = await page.evaluate(() =>
    (window as unknown as { __result: Promise<string> }).__result.then(
      () => '',
      (error: { userMessage?: string }) => error.userMessage ?? ''
    )
  );
  expect(message).toBe('驗證碼連續輸錯三次，請再按一次按鈕重新登入。');
});

test('beauessence:reauth-cancel closes the dialog and restores the title', async ({
  page
}) => {
  const dialog = await openDialog(page, 390);
  const before = await page.evaluate(() => document.title);
  expect(before).toBe('請輸入驗證碼｜預約營運工作臺');
  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent('beauessence:reauth-cancel', {
        detail: { requestId: 'request_synthetic' }
      })
    )
  );
  await expect(dialog).toHaveCount(0);
  await expect(page).not.toHaveTitle('請輸入驗證碼｜預約營運工作臺');
});
