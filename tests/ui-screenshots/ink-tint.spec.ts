// PR 996 的驗收截圖（淡彩漸層字、回診頁手機版「更多」）：390 與 1280、三個主題。
// SHOT_SET=before 只拍預約頁（改前用 main 的版本跑）。資料與排法同 acceptance.spec.ts。
// 「結果列很長」那張（560 寬、文字 200%）借 calendar-pilot-correction.spec.ts 的同名測試拍。
/* eslint-disable */
// @ts-nocheck
import process from 'node:process';
import { expect, test } from '../e2e/support/test';
import { doubleText } from '../e2e/support/text-size';
import { reviewCard } from '../e2e/support/calendar-review';
import { waitForScrollIdle } from '../e2e/support/workbench';
import {
  shot,
  ALL,
  DIALOG,
  booking,
  ready,
  toSlots,
  fill,
  staff,
  go,
  LIST,
  review,
  more
} from './shots';

test.use({ deviceScaleFactor: 2 });
const AFTER = process.env.SHOT_SET !== 'before';
for (const [width, height] of [
  [390, 844],
  [1280, 800]
])
  test.describe(`${width}`, () => {
    test.use({ viewport: { width, height } });

    test('預約頁', async ({ page }) => {
      await booking(page);
      await ready(page);
      await shot(page, '預約頁-第一步', ALL);
      await toSlots(page);
      await shot(page, '預約頁-第二步', ALL);
      await page.locator('[data-patient-slot]:not([disabled])').nth(1).click();
      await expect(page.locator('[data-booking-step="3"]')).toBeVisible();
      await fill(page);
      await shot(page, '預約頁-第三步', ALL);
      await page.locator('#confirm-patient-booking').click();
      await expect(page.locator('#booking-result')).toContainText(/年/);
      await shot(page, '預約頁-完成頁', ALL);
    });
    if (!AFTER) return;
    test('工作臺', async ({ page }) => {
      await staff(page, 'front');
      await shot(page, '工作臺-今天', ALL);
      await go(page, 'week-section');
      await shot(page, '工作臺-本週', ALL);
      await go(page, 'follow-up-section');
      await expect(
        page.locator('#contact-list .contact-row').first()
      ).toBeVisible();
      await shot(
        page,
        width < 768 ? '工作臺-回診-更多收起' : '工作臺-回診',
        ALL
      );
      if (width >= 768) return;
      await more(page, true);
      await shot(page, '工作臺-回診-更多打開有約回診', ALL);
      await page.keyboard.press('Escape');
      await more(page, false);
      await shot(page, '工作臺-回診-更多打開沒有約回診', ALL);
    });
    test('日曆審核', async ({ page }) => {
      await review(page, LIST());
      await expect(page.locator('[data-candidates] > li')).toHaveCount(3);
      await shot(page, '日曆審核-清單', ALL);
      await reviewCard(page, '格式需修正')
        .getByRole('button', { name: '客人預約' })
        .click();
      await expect(page.locator('dialog.cp-dialog[open]')).toBeVisible();
      await page.waitForTimeout(300);
      await shot(page, '日曆審核-步驟單', { ...ALL, ...DIALOG });
    });
  });

if (AFTER) {
  // 剛好在分界上的寬度（手機版的排法），和字放大兩倍。
  for (const [width, height, big] of [
    [768, 1024, false],
    [390, 844, true]
  ] as const)
    test(`回診 ${width}${big ? ' 放大' : ''}`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await staff(page, 'front');
      await go(page, 'follow-up-section');
      await expect(
        page.locator('#contact-list .contact-row').first()
      ).toBeVisible();
      if (big) await doubleText(page);
      const zoom = big ? '文字放大200%' : '';
      await shot(page, `工作臺-回診-更多收起${zoom}`, ALL);
      await more(page, true);
      await shot(page, `工作臺-回診-更多打開有約回診${zoom}`, ALL);
      await page.keyboard.press('Escape');
      await more(page, false);
      await shot(page, `工作臺-回診-更多打開沒有約回診${zoom}`, ALL);
    });
}
