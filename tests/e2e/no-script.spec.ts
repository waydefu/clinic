import type { Page } from '@playwright/test';
import { expect, test } from './support/test';

// 這一頁在 JavaScript 沒有執行時必須還能用。
//
// 這不是只為了「使用者關掉 JS」的邊緣情境。預約流程的內容全部由模組產生，而
// 產物是逐檔出貨的 ES module，任何一支沒載進來（訊號不穩、快取毒化、資產遺失）
// 結果都一樣：`#patient-booking-app` 與登入閘門都帶著 hidden，畫面上什麼都沒有。
// 先前那個「什麼都沒有」連診所電話都不包含——對一個門診預約頁來說，這是最不能
// 接受的失敗方式，因為患者連改用電話的路都被擋住了。
//
// 關掉 JavaScript 是能穩定重現那個狀態的方式，所以拿它當這條保證的守門員。
test.use({ javaScriptEnabled: false });

test.describe('JavaScript 未執行時的後備', () => {
  test('患者預約頁仍然給得出電話、地址與門診時間', async ({ page }) => {
    await page.goto('/booking');

    // 電話是這個畫面唯一的行動點，必須真的可以撥。
    // 2026-10-19 起頁尾也有同樣兩個撥號連結（官網風格的聯絡欄），所以後備區塊要
    // 限定範圍；頁尾那一份另外驗證它同樣不靠 JavaScript。
    const fallback = page.locator('.noscript-fallback');
    await expect(
      fallback.getByRole('link', { name: '02-2577-1314' })
    ).toBeVisible();
    await expect(
      fallback.getByRole('link', { name: '0800-000-913（免付費）' })
    ).toBeVisible();
    await expect(
      page.locator('.patient-footer a[href="tel:+886225771314"]')
    ).toBeVisible();

    const text = await page.locator('body').innerText();
    expect(text).toContain('臺北市松山區光復北路112號2樓');
    expect(text).toContain('門診時間');
    expect(text).not.toContain('正在載入');
    // 說清楚現在怎麼辦就好，不寫看不懂的原因（PATIENT-COPY-2026-12-26）。
    expect(text).toContain('線上預約暫時無法顯示');
    expect(text).toContain('請直接來電');
    expect(text).not.toContain('JavaScript');
  });

  // 門診時間先前是「讀取中」，靠 JS 填。JS 沒跑就永遠停在讀取中——那是一個
  // 永遠不會結束的載入狀態，比沒有還糟。現在靜態內容就是真的時間，JS 只負責
  // 更新它。
  test('門診時間不是一個永遠不會結束的讀取中', async ({ page }) => {
    await page.goto('/booking');

    await expect(page.locator('#patient-hours-footer')).not.toHaveText(
      /讀取中/
    );
    await expect(page.locator('#patient-hours-footer')).toContainText('12:00');
  });

  // canonical 與 og:url 都宣告 /booking，所以那個網址必須真的可用，而舊路徑要
  // 導過去而不是留下第二份同樣的內容。
  test('/patient.html 會 301 導向對外網址 /booking', async ({ page }) => {
    const response = await page.goto('/patient.html');

    expect(new URL(page.url()).pathname).toBe('/booking');
    expect(response?.status()).toBe(200);
  });

  test('工作臺說明自己為什麼是空的，而不是留一片空白', async ({ page }) => {
    await page.goto('/staff');

    const text = await page.locator('body').innerText();
    expect(text).toContain('JavaScript');
    // 一直轉不完的載入畫面不能蓋掉那段說明。
    await expect(page.locator('#cal-pilot-boot-status')).toBeHidden();
    await expect(page.locator('.noscript-fallback')).toBeInViewport();
    // 先前這裡的 innerText 只有 skip link。
    expect(text.length).toBeGreaterThan(40);
  });
});

test.describe('模組載入失敗', () => {
  test.use({ javaScriptEnabled: true });
  test('主模組被阻擋仍保留靜態後備與電話，查詢不可按', async ({ page }) => {
    // build 會雜湊入口檔名；依資源型態與入口前綴攔截。
    await page.route(/patient-app(?:\.[a-z0-9-]+)?\.js/i, (route) =>
      route.abort()
    );
    await page.goto('/booking');
    await expect(page.locator('#booking-fallback')).toBeVisible();
    await expect(
      page.locator('#booking-fallback a[href="tel:+886225771314"]')
    ).toBeVisible();
    await expect(page.locator('#booking-management-open')).toBeDisabled();
    await expect(page.getByText('正在載入預約頁，請稍候。')).toBeHidden();
  });
});

test.describe('預約後備文案不閃現', () => {
  test.use({ javaScriptEnabled: true });
  // 記錄 #booking-fallback 的 hidden 屬性每次變化；正常載入時只能出現 true。
  const recordFallback = () => {
    const log: boolean[] = [];
    Reflect.set(window, '__fallbackLog', log);
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        const target = record.target as HTMLElement;
        if (target.id === 'booking-fallback') log.push(target.hidden);
      }
    });
    observer.observe(document, {
      attributes: true,
      attributeFilter: ['hidden'],
      subtree: true
    });
  };
  const fallbackLog = (page: Page) =>
    page.evaluate(() => Reflect.get(window, '__fallbackLog') as boolean[]);

  test('JS 正常載入時患者看不到後備文案', async ({ page }) => {
    await page.addInitScript(recordFallback);
    await page.goto('/booking');
    await expect(page.locator('#patient-title')).toBeVisible();
    await expect(page.locator('#booking-fallback')).toBeHidden();
    const log = await fallbackLog(page);
    expect(log.length).toBeGreaterThan(0);
    expect(log.every((hidden) => hidden)).toBe(true);
  });

  // web-patient-4：慢網路時主模組還在下載，不能先叫客人改打電話。
  test('主模組還沒下載完時說正在載入，不先出現後備文案', async ({ page }) => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(/patient-app(?:\.[a-z0-9-]+)?\.js/i, async (route) => {
      await held;
      await route.continue();
    });
    await page.goto('/booking', { waitUntil: 'commit' });
    const loading = page.getByText('正在載入預約頁，請稍候。');
    await expect(loading).toBeVisible();
    await expect(page.locator('#booking-fallback')).toBeHidden();
    release();
    await expect(page.locator('#patient-title')).toBeVisible();
    await expect(loading).toBeHidden();
    await expect(page.locator('#booking-fallback')).toBeHidden();
  });

  test('主模組用到的檔案下載不到時，後備文案會出現', async ({ page }) => {
    await page.route(/\/tag-picker(?:\.[a-z0-9-]+)?\.js/i, (route) =>
      route.abort()
    );
    await page.goto('/booking');
    await expect(page.locator('#booking-fallback')).toBeVisible();
    await expect(page.getByText('正在載入預約頁，請稍候。')).toBeHidden();
  });

  // booking-7：JS 已經在跑時，後備區塊那句「暫時無法顯示」是錯的；
  // 改在狀態區用中文說明並給電話。
  test('JS 有執行但載入失敗時不開後備文案，狀態區給中文說明與電話', async ({
    page
  }) => {
    await page.route('**/v1/**', (route) =>
      route.fulfill({
        status: 503,
        json: { error: { code: 'SERVICE_UNAVAILABLE' } }
      })
    );
    await page.goto('/booking?internalTestBooking=1');
    await expect(page.locator('#patient-status')).toContainText(
      '現在讀不到可以約的時間'
    );
    await expect(
      page.locator('#patient-status a[href="tel:+886225771314"]')
    ).toBeVisible();
    await expect(page.locator('#booking-fallback')).toBeHidden();
    expect(await page.locator('body').innerText()).not.toContain(
      '線上預約暫時無法顯示'
    );
  });
});
