import { expect, test } from '@playwright/test';

import {
  STORAGE_KEY,
  createBooking,
  login,
  openCard,
  setWorkbenchTime,
  showAllAppointments
} from './support/workbench.js';

// W12 工作臺外觀修正（F-W12-18、19、20、21、28、29）的回歸斷言。合成資料，無真實個資。

const WIDTHS = [320, 390, 600, 961, 1280] as const;

for (const width of WIDTHS) {
  test.describe(`工作臺外觀 ${width}px`, () => {
    test.use({ viewport: { width, height: 900 } });

    test('F-W12-21／29 空狀態沒有 ○、沒有「合成資料」字樣', async ({
      page
    }) => {
      await login(page);
      await page.goto('/staff#appointments-section');
      const empty = page.locator('#appointments .empty-state');
      await expect(empty).toBeVisible();
      await page.goto('/staff#case-section');
      const caseEmpty = page.locator('#case-section .empty-state').first();
      await expect(caseEmpty).toBeVisible();
      for (const box of [empty, caseEmpty]) {
        const icon = box.locator('.empty-state-icon');
        await expect(icon.locator('svg')).toHaveCount(1);
        expect(await icon.textContent()).not.toContain('○');
        expect(await box.textContent()).not.toContain('合成資料');
      }
    });

    test('F-W12-19 營業時間步驟與區段標題編號對應', async ({ page }) => {
      await login(page);
      await page.goto('/staff#schedule-section');
      await expect(page.locator('#weekly-form')).toBeVisible();
      const steps = await page
        .locator('#schedule-section > ol strong')
        .allTextContents();
      const headings = await page
        .locator('#schedule-section > h3.subsection-title')
        .allTextContents();
      expect(steps.map((s) => s.slice(0, 1))).toEqual(['①', '②', '③']);
      expect(headings.map((s) => s.slice(0, 1))).toEqual(['①', '②', '③']);
      expect(headings.map((s) => s.slice(2))).toEqual(
        steps.map((s) => s.slice(2))
      );
    });
  });
}

test.describe('F-W12-19 桌機草稿卡與已發布卡列高一致', () => {
  test.use({ viewport: { width: 1280, height: 900 } });
  test('每週時段列高相同', async ({ page }) => {
    await login(page);
    await page.goto('/staff#schedule-section');
    await expect(page.locator('#weekly-form')).toBeVisible();
    const heights = await page.evaluate(() =>
      ['#published-schedule', '#draft-schedule'].map(
        (id) =>
          document
            .querySelector(`${id} [data-weekly-row]`)
            ?.getBoundingClientRect().height ?? 0
      )
    );
    expect(heights[0]).toBeGreaterThan(0);
    expect(Math.abs(heights[0] - heights[1])).toBeLessThanOrEqual(2);
  });
});

test.describe('F-W12-20 側欄過高時自己捲動', () => {
  test.use({ viewport: { width: 1280, height: 480 } });
  test('矮視窗裡聚焦最後一項會捲入可視範圍', async ({ page }) => {
    await login(page);
    const sidebar = page.locator('.topbar');
    // 側欄是滿高、可單獨捲動：內容比視窗高時才有得捲。
    expect(
      await sidebar.evaluate((el) => el.scrollHeight > el.clientHeight)
    ).toBe(true);
    const last = page.locator('[data-workspace-nav][href="#business-section"]');
    await last.focus();
    await expect(last).toBeInViewport();
  });
});

test.describe('F-W12-30 深色主題停用的到診鈕', () => {
  test.use({ viewport: { width: 1280, height: 900 } });
  test('不透明度提高到 0.75', async ({ page }) => {
    // 固定在關診後（週五 23:30，週六 10:00 開診，state-schema.js）：第一個可選時段
    // 落在隔天，到診還沒到時間。不固定的話，台北開診日的白天跑時第一個時段在當天，
    // 到診已可記，這裡要量的「未到時間」提示就不存在。
    await page.clock.setFixedTime(new Date('2030-10-18T23:30:00+08:00'));
    await login(page);
    await createBooking(page);
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'dark';
    });
    await showAllAppointments(page);
    await openCard(page.locator('[data-appointment-card]').first());
    const disabled = page
      .locator('[data-appointment-card] [aria-disabled="true"]')
      .first();
    await expect(disabled).toBeVisible();
    expect(await disabled.evaluate((el) => getComputedStyle(el).opacity)).toBe(
      '0.75'
    );
  });
});

// 手機的捷徑／書籤帶 hash 開啟：標題是程式聚焦的落點，不畫鍵盤焦點框；
// 鍵盤快捷鍵提示在觸控裝置上用不到（ui-ux-rules R-11 的聚焦照舊）。
for (const width of [320, 390]) {
  test.describe(`觸控裝置 ${width}px`, () => {
    test.use({
      hasTouch: true,
      isMobile: true,
      viewport: { width, height: 800 }
    });

    test('帶 hash 重載：標題仍取得焦點但不畫外框', async ({ page }) => {
      await login(page);
      await page.goto('/staff#overview');
      await page.reload();
      const heading = page.locator('#overview-heading');
      await expect(heading).toBeFocused();
      await expect(heading).toHaveCSS('outline-style', 'none');
    });
  });
}

test('桌機（非觸控）：標題由程式取得焦點，同樣不畫外框', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await login(page);
  await page.goto('/staff#overview');
  await page.reload();
  const heading = page.locator('#overview-heading');
  await expect(heading).toBeFocused();
  // 標題不是可操作的東西；真正的按鈕被鍵盤走到時照樣有焦點框。
  await expect(heading).toHaveCSS('outline-style', 'none');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  const focused = page.locator(':focus-visible').first();
  await expect(focused).toBeVisible();
});

test('「跳至主要內容」只移動焦點，不改網址、不離開目前工作區', async ({
  page
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await login(page);
  await page.goto('/staff#appointments-section');
  await expect(page.locator('#appointments-section')).toBeVisible();
  await page.locator('.skip-link').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#main-content')).toBeFocused();
  await expect(page).toHaveURL(/#appointments-section$/);
  await expect(page.locator('#appointments-section')).toBeVisible();
});

// C-07：患者自行取消會亮鈴鐺並出現首頁待辦卡；點卡後清單看得到那一筆。
// 本機合成狀態直接寫入 patientCancelledAt（線上模式由伺服器清單帶入）。
test('患者自行取消：鈴鐺亮、首頁有待辦卡，點卡後清單篩到已取消', async ({
  page
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await login(page);
  await createBooking(page);
  await page.evaluate((key) => {
    const state = JSON.parse(window.localStorage.getItem(key) ?? 'null');
    state.appointments[0].status = 'cancelled';
    state.appointments[0].patientCancelledAt = new Date().toISOString();
    window.localStorage.setItem(key, JSON.stringify(state));
  }, STORAGE_KEY);
  await page.goto('/staff#overview');
  await page.reload();
  await expect(page.locator('#nav-bell')).toHaveClass(/has-alert/);
  const card = page.locator('[data-task-key="patientCancellations"]');
  await expect(card).toContainText('客人取消');
  await expect(card).toHaveAttribute('aria-label', /客人自己取消 1/);
  await expect(page.locator('#task-list .task-pill')).toHaveCount(2);
  await card.click();
  await expect(page.locator('#appointment-status-filter')).toHaveValue(
    'cancelled'
  );
  await expect(page.locator('[data-appointment-card]')).toHaveCount(1);
  // 批次列兩顆按鈕同高、上緣對齊（勾選後才出現；「清除選取」是文字鍵）。
  await page.locator('#appointment-select-all').check();
  await expect(page.locator('.batch-actions')).toBeVisible();
  const boxes = await page
    .locator('.batch-actions > .button')
    .evaluateAll((nodes) =>
      nodes.map((node) => {
        const { top, height } = node.getBoundingClientRect();
        return `${top}/${height}`;
      })
    );
  expect(boxes).toHaveLength(2);
  expect(new Set(boxes).size).toBe(1);
});

test('下一位：點下去在今天頁原地展開那一筆', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await login(page);
  await createBooking(page);
  // 預約排在第一個可約時段；把時鐘撥到它開始前兩小時，今天才有「下一位」。
  const start = await page.evaluate((key) => {
    const state = JSON.parse(window.localStorage.getItem(key) ?? 'null');
    return Date.parse(state.appointments[0].startsAt);
  }, STORAGE_KEY);
  await setWorkbenchTime(page, start - 2 * 3_600_000);
  await page.goto('/staff#appointments-section');
  await page.goto('/staff#overview');
  await page.locator('#next-up [data-next-up-open]').click();
  await expect(page.locator('[data-appointment-card].is-open')).toHaveCount(1);
});

test('確認視窗一直載入不完：10 秒後說明，按鈕不會像沒反應', async ({
  page
}) => {
  await page.route('**/modules/confirm-dialog*.js', () => {
    // 網路卡住：永遠不回應。
  });
  await login(page);
  await createBooking(page);
  // 晚上當天沒有空檔，預約會落在之後的日子，預設的「今日」清單看不到。
  await showAllAppointments(page);
  const before = await page.evaluate(() => performance.now());
  const first = page.locator('[data-appointment-card]').first();
  await openCard(first);
  await first
    .locator('[data-appointment-action="delete"]')
    .evaluate((button: HTMLElement) => button.click());
  await expect(page.locator('#status')).toHaveText(
    '確認視窗載入失敗，請檢查網路後再試一次。',
    { timeout: 20_000 }
  );
  expect(
    (await page.evaluate(() => performance.now())) - before
  ).toBeGreaterThan(9_000);
  await expect(page.locator('dialog[open]')).toHaveCount(0);
});

test('F-W12-42 狀態列清空後看不見、不擋點擊，報讀器仍聽得到下一則', async ({
  page
}) => {
  await login(page);
  const status = page.locator('#status');
  await expect(status).not.toBeEmpty();
  await status.evaluate((node) => node.replaceChildren());
  await expect(status).toHaveCSS('opacity', '0');
  await expect(status).toHaveCSS('pointer-events', 'none');
  await expect(status).toHaveCSS('visibility', 'visible');
  await status.evaluate((node) => (node.textContent = '已儲存。'));
  await expect(status).toHaveCSS('opacity', '1');
  await expect(
    page.getByRole('status').filter({ hasText: '已儲存。' })
  ).toHaveCount(1);
});
