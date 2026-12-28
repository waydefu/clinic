import type { Page } from '@playwright/test';

import { serve, taipeiDay, visit } from '../e2e/support/followup';
import { expect, test } from '../e2e/support/test';
import { doubleText, settle } from '../e2e/support/text-size';
import {
  login,
  openCard,
  settingsReady,
  showPanel
} from '../e2e/support/workbench';

// 第三批補的幾件：改前改後同一個檔、同一份合成資料。
const DIR = process.env['SHOT_DIR']!;
const at = (time: string) =>
  new Date(`${taipeiDay(0)}T${time}:00+08:00`).toISOString();
const shot = (page: Page, name: string) =>
  page.screenshot({ path: `${DIR}/${name}.png` });

async function open(page: Page, width: number, percent: number) {
  await page.setViewportSize({ width, height: 844 });
  await page.clock.setFixedTime(new Date(at('14:05')));
  await serve(page, {
    rows: [
      visit('appointment_1', {
        status: 'confirmed',
        startsAt: at('15:00'),
        endsAt: at('15:30'),
        patient: { name: '林淑芬', phone: '0912345678' }
      })
    ]
  });
  await login(page, 'admin', {
    fresh: true,
    path: '/staff?internalTestBooking=1'
  });
  if (percent > 100) await doubleText(page, percent);
}

test.use({ deviceScaleFactor: 2 });

for (const [width, percent] of [
  [320, 200],
  [390, 200],
  [390, 100],
  [1280, 100]
] as const) {
  const size = `${width}-${percent}`;
  test(`發布面板 ${size}`, async ({ page }) => {
    await open(page, width, percent);
    let blocked = false;
    await page.route('**/v1/schedule/publish', (route) =>
      route.fulfill({
        status: 409,
        json: {
          error: blocked
            ? {
                code: 'CONFLICT',
                reason: 'SCHEDULE_ORPHANS_APPOINTMENTS',
                message:
                  '有 1 筆預約落在要關閉的時段（12/31 14:00），已到診的請先按完成，其他請先改期或取消。'
              }
            : {
                code: 'CONFLICT',
                message:
                  '另一位同事剛發布了新的營業時間，請重新整理後再看一次。'
              }
        }
      })
    );
    await showPanel(page, 'schedule-section');
    await settingsReady(page);
    await page.locator('#blocked-initial').fill('10:30');
    await page
      .locator(
        '#blocked-times-form [data-blocked-kind="initial"] button[type="submit"]'
      )
      .click();
    for (const name of ['其他原因', '被預約擋住']) {
      blocked = name === '被預約擋住';
      await page.locator('#publish-schedule').click();
      await page.getByRole('button', { name: '發布營業時間' }).click();
      await expect(page.locator('#publish-schedule')).toBeEnabled();
      await settle(page);
      await shot(page, `發布-${name}-${size}`);
    }
  });
  test(`重試 ${size}`, async ({ page }) => {
    await open(page, width, percent);
    await showPanel(page, 'overview');
    const row = page.locator(
      '#today-list [data-appointment-card="appointment_1"]'
    );
    await page.route('**/v1/bookings/*/arrive', (route) =>
      route.fulfill({
        status: 503,
        json: { error: { code: 'SERVICE_UNAVAILABLE' } }
      })
    );
    await row.locator('[data-appointment-action="arrive"]').click();
    await page.locator('.confirm-dialog[open] button').last().click();
    await expect(page.locator('#status .inline-retry')).toBeAttached();
    await settle(page);
    await shot(page, `重試-${size}`);
    await page.route('**/appointment-card*.js', (route) => route.abort());
    await row.locator('[data-appointment-open]').first().click();
    await expect(page.locator('#status')).toContainText('沒有載入');
    await settle(page);
    await shot(page, `重新載入頁面-${size}`);
  });
  test(`同步那一句 ${size}`, async ({ page }) => {
    await open(page, width, percent);
    await page.route('**/v1/bookings/*/notes', (route) =>
      route.fulfill({
        status: 409,
        json: { error: { code: 'CONFLICT', message: '這筆資料剛改過。' } }
      })
    );
    await showPanel(page, 'overview');
    const row = page.locator(
      '#today-list [data-appointment-card="appointment_1"]'
    );
    await openCard(row);
    await row.locator('.appt-note-input').fill('要輪椅');
    await row.getByRole('button', { name: /儲存/ }).click();
    await expect(page.locator('#sync-text')).toContainText('有新資料');
    await settle(page);
    await page
      .locator('#sync-text')
      .evaluate((node) =>
        window.scrollTo(
          0,
          node.getBoundingClientRect().top + window.scrollY - 200
        )
      );
    await settle(page);
    await shot(page, `同步-${size}`);
  });
}
