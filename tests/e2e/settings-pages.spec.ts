import { expect, test } from '@playwright/test';

import { login, settingsReady } from './support/workbench.js';

// 設定各頁的新版面：膠囊新增與刪除、390 與 320×200% 文字不跑出自己的框。

test.describe('營業時間的膠囊', () => {
  test('初診不開放時間可加可刪，加入後出現發布列', async ({ page }) => {
    await login(page);
    await page.goto('/staff#schedule-section');
    await settingsReady(page);
    await page.locator('#blocked-initial').fill('10:30');
    await page
      .locator(
        '#blocked-times-form [data-blocked-kind="initial"] button[type="submit"]'
      )
      .click();
    const chip = page.locator('[data-blocked-row="initial:10:30"]');
    await expect(chip).toBeVisible();
    await expect(page.locator('#schedule-dock')).toBeVisible();
    await page.locator('[data-remove-blocked="initial:10:30"]').click();
    await page
      .locator('.confirm-dialog')
      .getByRole('button', { name: '刪除' })
      .click();
    await expect(chip).toHaveCount(0);
  });
});

for (const [label, width, height, zoom] of [
  ['390', 390, 844, false],
  ['320 x 200%', 320, 640, true]
] as const)
  for (const hash of [
    'schedule-section',
    'accounts-section',
    'communications-section',
    'audit-section'
  ])
    test(`${hash} 每段文字都在自己的框裡 (${label})`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await login(page);
      await page.goto(`/staff#${hash}`);
      await settingsReady(page);
      if (zoom)
        await page.evaluate(() => {
          document.documentElement.style.fontSize = '200%';
        });
      await page.waitForTimeout(300);
      const bad = await page.evaluate((id) => {
        const root = document.getElementById(id)!;
        const out: string[] = [];
        for (const el of root.querySelectorAll<HTMLElement>('*')) {
          if (
            ['INPUT', 'SELECT', 'TEXTAREA', 'svg', 'path'].includes(
              el.tagName
            ) ||
            el.classList.contains('visually-hidden')
          )
            continue;
          if (el.closest('[hidden], details:not([open]) > :not(summary)'))
            continue;
          const r = el.getBoundingClientRect();
          if (r.width === 0) continue;
          if (el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0)
            out.push(
              `${el.tagName}.${el.className} sw=${el.scrollWidth} cw=${el.clientWidth} ${(el.textContent ?? '').trim().slice(0, 12)}`
            );
          if (r.right > window.innerWidth + 1)
            out.push(`out ${el.tagName}.${el.className}`);
        }
        return out;
      }, hash);
      expect(bad).toEqual([]);
    });
