// 工作臺排版與操作的收尾（W-20261227-workbench-look-tail）的截圖：同一份腳本拍改之前、改之後。
// 390 與 1280 三個主題，營業時間與卡片裡的表單加拍 768、820；320 與文字 200% 只拍淺色。假資料與拍法在 shots.ts。
/* eslint-disable */
// @ts-nocheck
import { expect, test } from '../e2e/support/test';
import { doubleText } from '../e2e/support/text-size';
import { openCard, waitForScrollIdle } from '../e2e/support/workbench';
import { ALL, DIALOG, booking, go, ready, shot, staff } from './shots';

test.use({ deviceScaleFactor: 2 });
const SHEET = { ...ALL, ...DIALOG };

async function find(page, big, take) {
  await staff(page, 'admin');
  await go(page, 'appointments-section');
  if (big) await doubleText(page);
  await take('找預約');
}
async function reschedule(page, big, take) {
  await staff(page, 'admin');
  await go(page, 'appointments-section');
  if (big) await doubleText(page);
  await page.locator('#appointment-search').fill('陳小安');
  await page.waitForTimeout(600);
  const card = page
    .locator('#appointments [data-appointment-card]')
    .filter({ hasText: '陳小安' })
    .filter({ hasText: '14:30' });
  await openCard(card);
  await card.locator('[data-card-reschedule]').click();
  await expect(
    card.locator('[data-reschedule-form] [data-sc-month]')
  ).toBeVisible();
  await waitForScrollIdle(page);
  await page.waitForTimeout(400);
  await take('改期');
}
// 展開的卡片裡另外兩張小表單：選項與欄位名的字色。
async function forms(page, big, take) {
  await staff(page, 'admin');
  await go(page, 'appointments-section');
  if (big) await doubleText(page);
  await page.locator('#appointment-search').fill('陳小安');
  await page.waitForTimeout(600);
  const card = page
    .locator('#appointments [data-appointment-card]')
    .filter({ hasText: '陳小安' })
    .filter({ hasText: '14:30' });
  await openCard(card);
  for (const [name, action] of [
    ['取消', 'cancel'],
    ['加上注意', 'flag_set']
  ]) {
    await card.locator(`[data-appointment-action="${action}"]`).click();
    await waitForScrollIdle(page);
    await page.waitForTimeout(400);
    await take(name);
  }
}
async function register(page, big, take) {
  await staff(page, 'front');
  await go(page, 'follow-up-section');
  if (big) await doubleText(page);
  await page.getByRole('button', { name: '登錄回診' }).first().click();
  const form = page.locator('.followup-form').first();
  await form.locator('select[name="status"]').selectOption('required');
  await expect(form.locator('.sc-month').last()).toBeVisible();
  await page.waitForTimeout(600);
  await take('回診與登錄回診');
}
async function hours(page, big, take) {
  await staff(page, 'admin');
  await go(page, 'schedule-section');
  if (big) await doubleText(page);
  // 加兩段兩小時的：看短的時段放不放得下。
  for (const [from, to] of [
    ['10:00', '12:00'],
    ['14:00', '16:00']
  ]) {
    const day = page.locator('#weekday-2');
    if (!(await day.isChecked()))
      await page.locator('label:has(#weekday-2)').click();
    await page.locator('#weekly-start').fill(from);
    await page.locator('#weekly-end').fill(to);
    await page.locator('#weekly-form button[type="submit"]').click();
    await page.waitForTimeout(600);
  }
  await take('營業時間');
}
async function replace(page, take) {
  await staff(page, 'admin');
  await go(page, 'schedule-section');
  const submit = page.locator('#date-exception-form button[type="submit"]');
  await page.locator('#exception-date').fill('2030-12-27');
  await page.locator('#exception-kind').selectOption('extra_open');
  for (const [from, to] of [
    ['10:00', '12:00'],
    ['14:00', '17:00']
  ]) {
    await page.locator('#exception-start').fill(from);
    await page.locator('#exception-end').fill(to);
    await submit.click();
    await page.waitForTimeout(600);
  }
  await take('同一天再設一次');
}

// 本週打開一筆：諮詢師選單和「收起」。
async function week(page, take) {
  await staff(page, 'front');
  await go(page, 'week-section');
  await page
    .locator('#week-view [data-week-event]')
    .filter({ hasText: '陳小安' })
    .last()
    .click();
  await expect(
    page.locator('#week-view .wk-open-head [data-consultant-select]')
  ).toBeVisible();
  await waitForScrollIdle(page);
  await page.waitForTimeout(400);
  await take('本週打開一筆');
}

const page1 = (page, extra) => (name) => shot(page, name, extra);
for (const [width, height] of [
  [390, 844],
  [1280, 800]
])
  test.describe(`${width}`, () => {
    test.use({ viewport: { width, height } });
    test('今天與本週', async ({ page }) => {
      await staff(page, 'front');
      await shot(page, '今天', ALL);
      await go(page, 'week-section');
      await shot(page, '本週', ALL);
    });
    test('本週打開一筆', ({ page }) => week(page, page1(page, ALL)));
    test('找預約', ({ page }) => find(page, false, page1(page, ALL)));
    test('改期', ({ page }) => reschedule(page, false, page1(page, ALL)));
    test('取消與注意', ({ page }) => forms(page, false, page1(page, ALL)));
    test('登錄回診', ({ page }) => register(page, false, page1(page, ALL)));
    test('營業時間', ({ page }) => hours(page, false, page1(page, ALL)));
    test('確認框', ({ page }) => replace(page, page1(page, SHEET)));
    test('預約頁', async ({ page }) => {
      await booking(page);
      await ready(page);
      await shot(page, '預約頁', ALL);
    });
  });

// 平板：營業時間與卡片裡的表單。
for (const [width, height] of [
  [768, 1024],
  [820, 1180]
])
  test.describe(`${width}`, () => {
    test.use({ viewport: { width, height } });
    test('本週打開一筆', ({ page }) => week(page, page1(page, ALL)));
    test('改期', ({ page }) => reschedule(page, false, page1(page, ALL)));
    test('取消與注意', ({ page }) => forms(page, false, page1(page, ALL)));
    test('營業時間', ({ page }) => hours(page, false, page1(page, ALL)));
  });

for (const [width, big] of [
  [320, false],
  [320, true],
  [390, true]
])
  test.describe(`${width}${big ? ' 200%' : ''}`, () => {
    test.use({ viewport: { width, height: width === 320 ? 568 : 844 } });
    const tail = big ? '文字放大200%' : '';
    const take = (page) => (name) => shot(page, `${name}${tail}`);
    test('今天、本週、建立預約', async ({ page }) => {
      await staff(page, 'front');
      if (big) await doubleText(page);
      await shot(page, `今天${tail}`);
      await go(page, 'week-section');
      await shot(page, `本週${tail}`);
      await go(page, 'booking-section');
      await page.waitForTimeout(600);
      await shot(page, `建立預約${tail}`);
    });
    test('找預約', ({ page }) => find(page, big, take(page)));
    test('改期', ({ page }) => reschedule(page, big, take(page)));
    test('取消與注意', ({ page }) => forms(page, big, take(page)));
    test('登錄回診', ({ page }) => register(page, big, take(page)));
    test('營業時間', ({ page }) => hours(page, big, take(page)));
    test('預約頁', async ({ page }) => {
      await booking(page);
      await ready(page);
      if (big) await doubleText(page);
      await shot(page, `預約頁${tail}`);
    });
  });
