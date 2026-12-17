import { expect, test } from '@playwright/test';

import {
  STORAGE_KEY,
  createBooking,
  login,
  showAllAppointments
} from './support/workbench.js';

// W12 工作臺外觀修正（F-W12-18、19、20、21、28、29）的回歸斷言。合成資料，無真實個資。

const WIDTHS = [320, 390, 600, 961, 1280] as const;

for (const width of WIDTHS) {
  test.describe(`工作臺外觀 ${width}px`, () => {
    test.use({ viewport: { width, height: 900 } });

    test('F-W12-18 排序箭頭是 SVG；F-W12-28 清單標題與說明基線對齊', async ({
      page
    }) => {
      await login(page);
      await createBooking(page);
      await showAllAppointments(page);
      const arrow = page.locator('th[aria-sort] .sort-arrow');
      await expect(arrow).toHaveCount(1);
      await expect(arrow.locator('svg')).toHaveCount(1);
      expect((await arrow.textContent())?.trim()).toBe('');
      await expect(arrow).toHaveAttribute('aria-hidden', 'true');

      if (width >= 1280) {
        // 兩邊第一個字元的底緣差：基線對齊時約 0，舊的 align-items:end 約 25px。
        const gap = await page.evaluate(() => {
          const firstCharBottom = (root: Element): number => {
            const walker = document.createTreeWalker(
              root,
              NodeFilter.SHOW_TEXT
            );
            let node = walker.nextNode();
            while (node !== null && (node.textContent ?? '').trim() === '')
              node = walker.nextNode();
            const range = document.createRange();
            range.setStart(node!, 0);
            range.setEnd(node!, 1);
            return range.getBoundingClientRect().bottom;
          };
          const heading = document.querySelector('#appointment-list-heading')!;
          return Math.abs(
            firstCharBottom(heading.querySelector('h3')!) -
              firstCharBottom(heading.querySelector('.section-description')!)
          );
        });
        expect(gap).toBeLessThanOrEqual(2);
      }
    });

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

test.describe('F-W12-20 吸附分頁列捲動提示', () => {
  test.use({ viewport: { width: 961, height: 900 } });
  test('溢出時有漸層遮罩，聚焦最後一項會捲入可視範圍', async ({ page }) => {
    await login(page);
    const nav = page.locator('.workspace-nav');
    // 不依賴 CI 字型是否剛好溢出：把導覽列縮窄，確定有隱藏的項目。
    await nav.evaluate((el) => {
      el.style.maxWidth = '400px';
    });
    expect(await nav.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(
      true
    );
    expect(
      await nav.evaluate((el) => getComputedStyle(el).backgroundImage)
    ).toContain('linear-gradient');
    const last = page.locator('[data-workspace-nav][href="#business-section"]');
    await last.focus();
    const box = await last.evaluate((el) => {
      const a = el.getBoundingClientRect();
      const n = el.closest('.workspace-nav')!.getBoundingClientRect();
      return { right: a.right, navRight: n.right };
    });
    expect(box.right).toBeLessThanOrEqual(box.navRight + 1);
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
    const disabled = page
      .locator('.appointment-table [aria-disabled="true"]')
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

    test('帶 hash 重載：標題仍取得焦點但不畫外框，且沒有快捷鍵提示', async ({
      page
    }) => {
      await login(page);
      await page.goto('/staff#overview');
      await page.reload();
      const heading = page.locator('#overview-heading');
      await expect(heading).toBeFocused();
      await expect(heading).toHaveCSS('outline-style', 'none');
      // 提示在預約工作區；要到看得到它的工作區驗，否則隱藏的斷言是空的通過。
      await page.goto('/staff#appointments-section');
      await expect(page.locator('#appointments-section')).toBeVisible();
      await expect(page.locator('.shortcut-hint')).toHaveCount(1);
      await expect(page.locator('.shortcut-hint')).toBeHidden();
    });
  });
}

test('桌機（非觸控）：標題焦點外框與快捷鍵提示維持不變', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await login(page);
  await page.goto('/staff#overview');
  await page.reload();
  const heading = page.locator('#overview-heading');
  await expect(heading).toBeFocused();
  await expect(heading).toHaveCSS('outline-style', 'solid');
  await page.goto('/staff#appointments-section');
  await expect(page.locator('#appointments-section')).toBeVisible();
  await expect(page.locator('.shortcut-hint')).toBeVisible();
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
  await expect(card).toContainText('患者已自行取消');
  // 兩張待辦卡：第一張佔整列，落單的第二張也要撐滿，左右緣對齊。
  const cards = page.locator('#task-list .task-card');
  await expect(cards).toHaveCount(2);
  const [lead, last] = await cards.evaluateAll((nodes) =>
    nodes.map((node) => {
      const { left, right } = node.getBoundingClientRect();
      return { left, right };
    })
  );
  expect(last).toEqual(lead);
  await card.click();
  await expect(page.locator('#appointment-status-filter')).toHaveValue(
    'cancelled'
  );
  await expect(page.locator('[data-appointment-card]')).toHaveCount(1);
  // 批次列三顆按鈕同高、上緣對齊。
  await expect(page.locator('.batch-actions')).toBeVisible();
  const boxes = await page
    .locator('.batch-actions > button')
    .evaluateAll((nodes) =>
      nodes.map((node) => {
        const { top, height } = node.getBoundingClientRect();
        return `${top}/${height}`;
      })
    );
  expect(boxes).toHaveLength(3);
  expect(new Set(boxes).size).toBe(1);
});

test('下一位：前次篩選停在「已取消」時，前往處理清單仍看得到那一筆', async ({
  page
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await login(page);
  await createBooking(page);
  await page.goto('/staff#appointments-section');
  await page.locator('#appointment-status-filter').selectOption('cancelled');
  await expect(page.locator('[data-appointment-card]')).toHaveCount(0);
  await page.goto('/staff#overview');
  await page.locator('#next-up .summary-action').click();
  await expect(page.locator('#appointment-status-filter')).toHaveValue(
    'active'
  );
  await expect(page.locator('[data-appointment-card]')).toHaveCount(1);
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
  await page
    .locator('[data-appointment-card]')
    .first()
    .locator('[data-appointment-action="cancel"]')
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
