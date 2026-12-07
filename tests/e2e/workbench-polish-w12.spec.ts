import { expect, test } from '@playwright/test';

import {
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
        const gap = await page.evaluate(() => {
          const title = document.querySelector('#appointment-list-heading h3')!;
          const desc = document.querySelector(
            '#appointment-list-heading .section-description'
          )!;
          return Math.abs(
            title.getBoundingClientRect().bottom -
              (desc.getBoundingClientRect().top +
                parseFloat(getComputedStyle(desc).lineHeight))
          );
        });
        expect(gap).toBeLessThanOrEqual(8);
      }
    });

    test('F-W12-21／29 空狀態沒有 ○、沒有「合成資料」字樣', async ({
      page
    }) => {
      await login(page);
      const empty = page.locator('.empty-state').first();
      await expect(empty).toBeVisible();
      const icon = empty.locator('.empty-state-icon');
      await expect(icon.locator('svg')).toHaveCount(1);
      expect(await icon.textContent()).not.toContain('○');
      expect(
        (await page.locator('.empty-state').allTextContents()).join()
      ).not.toContain('合成資料');
    });

    test('F-W12-19 營業時間步驟與區段標題編號對應', async ({ page }) => {
      await login(page);
      await page.goto('/staff#schedule-section');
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
    const overflow = await nav.evaluate(
      (el) => el.scrollWidth > el.clientWidth
    );
    if (overflow) {
      const bg = await nav.evaluate(
        (el) => getComputedStyle(el).backgroundImage
      );
      expect(bg).toContain('linear-gradient');
    }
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
