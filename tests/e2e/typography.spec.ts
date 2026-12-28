import type { Locator } from '@playwright/test';
import { expect, test } from './support/test';

import { login } from './support/workbench.js';

async function targetHeight(locator: Locator) {
  return locator.evaluate((element) => element.getBoundingClientRect().height);
}

test.describe('readable operational typography', () => {
  test('patient essentials use the 17px booking body scale and 44px controls', async ({
    page
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/booking');
    // 客人預約頁的任務文字是 17px（ART-T1★），比工作臺的 16px 大一級。
    await expect(page.locator('[data-booking-type="initial"]')).toBeVisible();

    const footerLink = page.locator('.patient-footer a').first();
    await expect(footerLink).toHaveCSS('font-size', '17px');
    expect(await targetHeight(footerLink)).toBeGreaterThanOrEqual(44);

    await expect(page.locator('.booking-stepper strong').first()).toHaveCSS(
      'font-size',
      '17px'
    );
    // 看診項目那句說明改寫在卡片上（「選時段」），量卡片與下方說明（2026-12-25）。
    for (const text of [
      page.locator('#patient-services .service-go').first(),
      page.locator('.booking-service-hint')
    ]) {
      await expect(text).toHaveCSS('font-size', '17px');
    }
    await expect(page.locator('#patient-birth-hint')).toHaveCSS(
      'font-size',
      '17px'
    );

    const themePicker = page.locator('#theme-picker');
    await expect(themePicker).toHaveCSS('font-size', '17px');
    expect(await targetHeight(themePicker)).toBeGreaterThanOrEqual(44);
  });

  test('workbench navigation, feedback, filters and tables use 16px', async ({
    page
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await login(page);

    const appointmentsLink = page.locator(
      '.workspace-nav a[href="#appointments-section"]'
    );
    await expect(appointmentsLink).toHaveCSS('font-size', '16px');
    expect(await targetHeight(appointmentsLink)).toBeGreaterThanOrEqual(44);
    await appointmentsLink.click();
    await expect(page.locator('#appointments-heading')).toBeVisible();

    await expect(page.locator('#status')).toHaveCSS('font-size', '16px');
    await expect(page.locator('#appointment-result-summary')).toHaveCSS(
      'font-size',
      '16px'
    );
    await expect(page.locator('#appointment-filters label').first()).toHaveCSS(
      'font-size',
      '16px'
    );
    await expect(
      page.locator('#appointments-section .section-heading .button-primary')
    ).toHaveCSS('font-size', '16px');

    await page.locator('.workspace-nav a[href="#schedule-section"]').click();
    for (const text of [
      page.locator('#closure-form label').first(),
      page.locator('#schedule-section .weekday-picker legend'),
      page.locator('#schedule-section .st-day').first()
    ]) {
      await expect(text).toBeVisible();
      await expect(text).toHaveCSS('font-size', '16px');
    }
  });
});
