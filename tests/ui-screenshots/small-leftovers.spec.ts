// r18 三包（預約頁、工作臺、日曆審核）的驗收截圖：390 與 1280、三個主題；320 與文字 200% 另拍。
// SHOT_PART=booking|workbench|calendar 選一包。假資料與拍法在 shots.ts。
/* eslint-disable */
// @ts-nocheck
import process from 'node:process';
import { chromium } from '@playwright/test';
import { expect, test } from '../e2e/support/test';
import { doubleText } from '../e2e/support/text-size';
import { reviewCard } from '../e2e/support/calendar-review';
import {
  login,
  openCard,
  openCardMore,
  suppressDailyNotice,
  waitForScrollIdle
} from '../e2e/support/workbench';
import { NOW, api } from './acceptance-data';
import {
  ALL,
  DIALOG,
  LIST,
  booking,
  fill,
  go,
  lookup,
  moved,
  ready,
  rescheduled,
  review,
  shot,
  staff,
  toForm,
  toSlots
} from './shots';

const PART = process.env.SHOT_PART;
const SHEET = { ...ALL, ...DIALOG };
test.use({ deviceScaleFactor: 2 });

for (const [width, height] of [
  [390, 844],
  [1280, 800]
])
  test.describe(`booking ${width}`, () => {
    if (PART !== 'booking') return;
    test.use({ viewport: { width, height } });
    test('流程', async ({ page }) => {
      await booking(page);
      await ready(page);
      await shot(page, '預約頁-第一步', ALL);
      await toSlots(page);
      await shot(page, '預約頁-第二步', ALL);
      await page.locator('[data-patient-slot]:not([disabled])').nth(1).click();
      await expect(page.locator('[data-booking-step="3"]')).toBeVisible();
      await page.locator('#confirm-patient-booking').click();
      await expect(page.locator('#patient-name-error')).toBeVisible();
      await shot(page, '預約頁-第三步漏填', ALL);
    });
    test('改期與確認框', async ({ page }) => {
      await booking(page);
      await ready(page);
      await lookup(page);
      await page.locator('[data-managed-cancel]').click();
      await expect(page.locator('.confirm-dialog')).toBeVisible();
      await shot(page, '預約頁-取消確認', SHEET);
      await page.getByRole('button', { name: '保留預約' }).click();
      await expect(page.locator('.confirm-dialog')).toBeHidden();
      await page.locator('[data-managed-reschedule]').click();
      await page.locator('[data-target-slot]').nth(2).click();
      await expect(page.locator('.confirm-dialog')).toBeVisible();
      await shot(page, '預約頁-改期確認', SHEET);
    });
    test('改期完成', async ({ page }) => {
      await rescheduled(page);
      await shot(page, '預約頁-改期完成', ALL);
    });
  });

for (const [width, height, big] of [
  [320, 568, false],
  [375, 812, true],
  [1024, 768, false]
])
  test(`booking 放大 ${width}`, async ({ page }) => {
    test.skip(PART !== 'booking');
    const tail = big ? '文字放大200%' : '';
    await page.setViewportSize({ width, height });
    await booking(page);
    await ready(page);
    if (big) await doubleText(page);
    await shot(page, `預約頁-第一步${tail}`);
    await toSlots(page);
    await shot(page, `預約頁-第二步${tail}`);
    await page.locator('[data-patient-slot]:not([disabled])').nth(1).click();
    await expect(page.locator('[data-booking-step="3"]')).toBeVisible();
    await page.locator('#confirm-patient-booking').click();
    await expect(page.locator('#patient-name-error')).toBeVisible();
    await shot(page, `預約頁-第三步漏填${tail}`);
  });

/**
 * 電腦寬度的 200%：瀏覽器的預設字級設成 32px，和使用者自己在瀏覽器放大字級一樣，
 * 寬度分界也會跟著變。手機寬度照舊用 doubleText。
 */
async function bigBrowser(viewport, baseURL, run) {
  const browser = await chromium.launch({
    args: ['--blink-settings=defaultFontSize=32']
  });
  try {
    const context = await browser.newContext({
      viewport,
      baseURL,
      deviceScaleFactor: 2,
      reducedMotion: 'reduce',
      locale: 'zh-TW',
      timezoneId: 'Asia/Taipei'
    });
    await run(await context.newPage());
  } finally {
    await browser.close();
  }
}

/** 登錄回診（選「要回診」，月曆打開）與建立預約：看下拉選單的字有沒有被切掉。 */
async function openForms(page, take) {
  await go(page, 'follow-up-section');
  await page.getByRole('button', { name: '登錄回診' }).first().click();
  const form = page.locator('.followup-form').first();
  await expect(form.locator('select[name="status"]')).toHaveValue('');
  await form.evaluate((node) =>
    node.closest('[data-followup-row]').scrollIntoView()
  );
  await page.waitForTimeout(300);
  await take('登錄回診還沒選醫師指示');
  await form.locator('select[name="status"]').selectOption('required');
  await expect(form.locator('.sc-month')).toBeVisible();
  await form.evaluate((node) =>
    node.closest('[data-followup-row]').scrollIntoView()
  );
  await page.waitForTimeout(300);
  await take('登錄回診');
  await go(page, 'booking-section');
  await expect(page.locator('#slots .sc-month')).toBeVisible();
  await take('建立預約');
}

for (const [width, height] of [
  [390, 844],
  [1280, 800]
])
  test.describe(`workbench ${width}`, () => {
    if (PART !== 'workbench') return;
    test.use({ viewport: { width, height } });
    test('四個頁', async ({ page }) => {
      await staff(page, 'front');
      await shot(page, '工作臺-今天', ALL);
      await go(page, 'week-section');
      const free = page.locator('#week-view .wk-free > summary').first();
      if ((await free.count()) > 0) await free.click();
      await shot(page, '工作臺-本週', ALL);
      await go(page, 'follow-up-section');
      await expect(
        page.locator('#contact-list .contact-row').first()
      ).toBeVisible();
      await shot(page, '工作臺-回診', ALL);
    });
    test('回診都處理完', async ({ page }) => {
      await staff(page, 'front', { contactsDone: true });
      await go(page, 'follow-up-section');
      await expect(page.getByText('要追的回診都處理完了')).toBeVisible();
      await shot(page, '工作臺-回診都處理完', ALL);
    });
    test('約好的日子過了', async ({ page }) => {
      await staff(page, 'front', { callPassed: true });
      await go(page, 'follow-up-section');
      await expect(page.getByText('約好的日子過了').first()).toBeVisible();
      await shot(page, '工作臺-回診約好的日子過了');
    });
    test('卡片', async ({ page }) => {
      await staff(page, 'admin', { noShow: true });
      await go(page, 'appointments-section');
      await shot(page, '工作臺-找預約', ALL);
      const pick = page.locator('#appointments .row-select').first();
      await pick.check();
      await page.waitForTimeout(300);
      await shot(page, '工作臺-找預約勾一筆', ALL);
      await pick.uncheck();
      await page.locator('#appointment-search').fill('陳小安');
      await page.waitForTimeout(600);
      const c = page
        .locator('#appointments [data-appointment-card]')
        .filter({ hasText: '陳小安' })
        .filter({ hasText: '14:30' });
      await openCard(c);
      await openCardMore(c);
      await waitForScrollIdle(page);
      await shot(page, '工作臺-預約卡片更多打開', ALL);
      await c.locator('[data-card-reschedule]').click();
      await expect(
        c.locator('[data-reschedule-form] [data-sc-month]')
      ).toBeVisible();
      await waitForScrollIdle(page);
      await shot(page, '工作臺-改期', ALL);
      await c.getByRole('button', { name: '不改期' }).click();
      await c.getByRole('button', { name: '取消預約' }).click();
      await waitForScrollIdle(page);
      await page.waitForTimeout(300);
      await shot(page, '工作臺-取消預約', ALL);
    });
    test('登錄回診與建立預約', async ({ page }) => {
      await staff(page, 'front');
      await openForms(page, (name) => shot(page, `工作臺-${name}`, ALL));
    });
    test('公告', async ({ page }) => {
      await staff(page, 'admin');
      await go(page, 'communications-section');
      await shot(page, '工作臺-公告', ALL);
    });
    test('營業時間', async ({ page }) => {
      await staff(page, 'admin');
      await go(page, 'schedule-section');
      await shot(page, '工作臺-營業時間', ALL);
      await page.locator('[data-weekly-row]').first().click();
      await waitForScrollIdle(page);
      await page.waitForTimeout(300);
      await shot(page, '工作臺-營業時間改一段', ALL);
    });
    test('工作臺 商務', async ({ page }) => {
      await page.clock.setFixedTime(new Date(NOW));
      await suppressDailyNotice(page);
      await api(page);
      await page.addInitScript(() => {
        sessionStorage.setItem('calPilotCsrf', 'csrf_synthetic_test');
        sessionStorage.setItem('calPilotRole', 'manager');
      });
      await page.route(
        (u) => u.hostname !== '127.0.0.1',
        (r) => r.abort()
      );
      await page.route('**/v1/**', (route) => {
        const u = new URL(route.request().url()),
          p = u.pathname,
          j = (json, status = 200) => route.fulfill({ status, json });
        if (p.endsWith('/client-config'))
          return j({
            apiKey: 'synthetic-browser-test-key',
            authDomain: 'example.invalid',
            projectId: 'synthetic',
            appId: '1:0:web:synthetic'
          });
        if (p.endsWith('/calendar-session/me'))
          return j({ actorId: 'opaque_business_staff', actorRole: 'manager' });
        const scope = {
          policyVersion: 'BD-POLICY-2026-09-29',
          scope: 'internal_synthetic'
        };
        if (p.endsWith('/monthly-usage'))
          return j({
            ...scope,
            month: u.searchParams.get('month') ?? '2026-12',
            timeZone: 'Asia/Taipei',
            // 這個月還沒過完：伺服器會回部分完整，月底後 5 天才定案。
            completeness: 'partial',
            lockedAt: '2027-02-05T16:00:00.000Z',
            uniqueStaffUsers: 3,
            bookingCreatedCount: 41,
            // 伺服器只有資料完整時才判斷有沒有使用。
            usageClassification: 'insufficient_evidence',
            maintenanceFeeTwd: null
          });
        if (p.endsWith('/milestones'))
          return j({
            ...scope,
            revision: 7,
            trial: {
              status: 'ended',
              startDate: '2026-11-01',
              endExclusiveDate: '2026-12-01'
            },
            formalLaunch: { status: 'awaiting_acknowledgement' },
            // 還沒確認上線時，伺服器後面三項只會回這樣。
            formalOperation: { status: 'not_started' },
            finalPayment: { status: 'blocked' },
            maintenance: { status: 'not_started' }
          });
        if (p.endsWith('/pending-deletion')) return j({ patients: [] });
        if (p.endsWith('/exports')) return j({ exports: [] });
        return route.fallback();
      });
      await page.goto('/staff?internalTestBooking=1#business-section');
      await expect(page.locator('#business-section')).toContainText('月用量');
      await expect(page.locator('#business-availability')).toHaveText('');
      await page.waitForTimeout(600);
      await shot(page, '用量與匯出頁-月用量', ALL);
      await page.getByRole('button', { name: '驗收', exact: true }).click();
      await page.waitForTimeout(300);
      await shot(page, '用量與匯出頁-驗收', ALL);
    });
  });

for (const [width, height, big] of [
  [320, 568, false],
  [390, 844, true],
  [1280, 800, true]
])
  test(`workbench 放大 ${width}`, async ({ page, baseURL }) => {
    test.skip(PART !== 'workbench');
    const tail = big ? '文字放大200%' : '';
    const all = async (page) => {
      await staff(page, 'admin');
      if (big && width < 768) await doubleText(page);
      await shot(page, `工作臺-今天${tail}`);
      for (const [id, name] of [
        ['week-section', '本週'],
        ['follow-up-section', '回診'],
        ['appointments-section', '找預約'],
        ['schedule-section', '營業時間']
      ]) {
        await go(page, id);
        await shot(page, `工作臺-${name}${tail}`);
      }
    };
    if (big && width >= 768) return bigBrowser({ width, height }, baseURL, all);
    await page.setViewportSize({ width, height });
    await all(page);
  });

for (const [width, height] of [
  [320, 568],
  [768, 1024],
  [769, 1024]
])
  test(`workbench 下拉選單 放大 ${width}`, async ({ page, baseURL }) => {
    test.skip(PART !== 'workbench');
    const all = async (page) => {
      await staff(page, 'front');
      if (width < 768) await doubleText(page);
      await openForms(page, (name) => shot(page, `工作臺-${name}文字放大200%`));
    };
    if (width >= 768) return bigBrowser({ width, height }, baseURL, all);
    await page.setViewportSize({ width, height });
    await all(page);
  });

for (const [width, height] of [
  [390, 844],
  [1280, 800]
])
  test.describe(`calendar ${width}`, () => {
    if (PART !== 'calendar') return;
    test.use({ viewport: { width, height } });
    test('清單與確認框', async ({ page }) => {
      await review(page, LIST());
      await expect(page.locator('[data-candidates] > li')).toHaveCount(3);
      await shot(page, '日曆審核-清單', ALL);
      const card = reviewCard(page, moved.patient.name);
      for (const [button, name] of [
        ['採用 Google 的時間', '採用確認'],
        ['保留診所的時間', '保留確認']
      ]) {
        await card.getByRole('button', { name: button }).click();
        await expect(page.locator('dialog[open]')).toBeVisible();
        await page.waitForTimeout(300);
        await shot(page, `日曆審核-${name}`, SHEET);
        await page.keyboard.press('Escape');
        await expect(page.locator('dialog[open]')).toHaveCount(0);
      }
      await reviewCard(page, '格式需修正')
        .getByRole('button', { name: '忙碌' })
        .click();
      const dialog = page.locator('dialog.cp-dialog[open]');
      await dialog.getByRole('button', { name: '設成忙碌時段' }).click();
      await expect(dialog.getByRole('alert')).toBeVisible();
      await shot(page, '日曆審核-沒選原因', SHEET);
    });
    test('處理好一筆', async ({ page }) => {
      await review(page, LIST());
      await reviewCard(page, '忙碌：會議')
        .getByRole('button', { name: '新增忙碌時段', exact: true })
        .click();
      const ask = page.getByRole('dialog', { name: '新增忙碌時段？' });
      await expect(ask).toBeVisible();
      await page.waitForTimeout(300);
      await shot(page, '日曆審核-新增忙碌確認', SHEET);
      await ask.getByRole('button', { name: '新增忙碌時段' }).click();
      await expect(ask).toBeHidden();
      await page.waitForTimeout(300);
      await shot(page, '日曆審核-新增忙碌時段後', ALL);
    });
    test('沒有要確認的', async ({ page }) => {
      await review(page, []);
      await shot(page, '日曆審核-沒有要確認的', ALL);
    });
  });
for (const [width, height, big] of [
  [320, 568, false],
  [390, 844, true]
])
  test(`calendar 放大 ${width}`, async ({ page }) => {
    test.skip(PART !== 'calendar');
    const tail = big ? '文字放大200%' : '';
    await page.setViewportSize({ width, height });
    await review(page, LIST());
    await expect(page.locator('[data-candidates] > li')).toHaveCount(3);
    if (big) await doubleText(page);
    await shot(page, `日曆審核-清單${tail}`);
    await reviewCard(page, moved.patient.name)
      .getByRole('button', { name: '採用 Google 的時間' })
      .click();
    await page.waitForTimeout(300);
    await shot(page, `日曆審核-採用確認${tail}`, DIALOG);
  });
