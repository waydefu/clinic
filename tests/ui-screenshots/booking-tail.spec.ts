// W-20261227-booking-tail：完成頁（約好、改期後、取消後、不知道有沒有改成）與測試提示的截圖。
/* eslint-disable */
// @ts-nocheck
import { pickRescheduleSlot } from '../e2e/support/patient';
import { expect, test } from '../e2e/support/test';
import { doubleText } from '../e2e/support/text-size';
import { openBooking, openSlots, toReturnForm } from './online-booking';
import { ALL, go, shot, staff } from './shots';

test.use({ deviceScaleFactor: 2 });

async function complete(page) {
  await openBooking(page, { slots: openSlots('2027-01-13', 30) });
  await toReturnForm(page);
  await page.locator('#confirm-patient-booking').click();
  await expect(page.locator('#booking-complete-heading')).toBeVisible();
}
const answer = (page, body, status = 200) =>
  page.route(/\/v1\/bookings\/[^/]+\/(?:reschedule|cancel)$/, (route) =>
    route.fulfill({ status, json: body })
  );
const done = (status) => ({
  appointmentId: 'appointment_synthetic_0099',
  status,
  // 取消的還是原本約好的那天。
  startsAt: `2027-01-${status === 'cancelled' ? 13 : 15}T07:00:00.000Z`
});
async function change(page) {
  await page.locator('#booking-result-manage').click();
  await pickRescheduleSlot(page, 'last');
  await page.getByRole('button', { name: '確認改期' }).click();
}
const close = (page) =>
  page.evaluate(() =>
    document.querySelector('#booking-management-dialog').close()
  );
const heading = (page) => page.locator('#booking-complete-heading');

for (const [width, height, percent] of [
  [390, 844, 100],
  [1280, 800, 100],
  [320, 568, 100],
  [320, 568, 200]
])
  test.describe(`${width} ${percent}`, () => {
    test.use({ viewport: { width, height } });
    const tail = percent > 100 ? '文字放大200%' : '';
    const themes = width === 320 ? undefined : ALL;
    const grow = (page) => percent > 100 && doubleText(page, percent);

    test('約好', async ({ page }) => {
      await complete(page);
      await grow(page);
      await shot(page, `預約頁-完成${tail}`, themes);
    });
    test('改期後', async ({ page }) => {
      await complete(page);
      await answer(page, done('confirmed'));
      await change(page);
      await expect(heading(page)).toHaveText('預約已改期');
      await close(page);
      await grow(page);
      await shot(page, `預約頁-改期後${tail}`, themes);
    });
    test('取消後', async ({ page }) => {
      await complete(page);
      await answer(page, done('cancelled'));
      await page.locator('#booking-result-manage').click();
      await page.locator('[data-managed-cancel]').click();
      await page.getByRole('button', { name: '確認取消' }).click();
      await expect(heading(page)).toHaveText('預約已取消');
      await close(page);
      await grow(page);
      await shot(page, `預約頁-取消後${tail}`, themes);
    });
    test('不知道有沒有改成', async ({ page }) => {
      await complete(page);
      await answer(page, { error: { code: 'SERVICE_UNAVAILABLE' } }, 503);
      await change(page);
      await expect(page.locator('#add-to-google-calendar')).toBeHidden();
      await close(page);
      await grow(page);
      await shot(page, `預約頁-不知道有沒有改成${tail}`, themes);
    });
    test('測試提示', async ({ page }) => {
      await openBooking(page);
      await expect(page.locator('#patient-announcement')).toBeVisible();
      await grow(page);
      await shot(page, `預約頁-第一步${tail}`, themes);
    });
    test('工作臺公告', async ({ page }) => {
      await staff(page, 'front');
      await go(page, 'overview');
      await grow(page);
      await shot(page, `工作臺-今天${tail}`, themes);
    });
  });
