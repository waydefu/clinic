// 用語（W-20261228-plain-words）與發布被擋（W-20261228-publish-block-once）的截圖：
// 同一份腳本拍改前與改後。姓名、電話、預約都是合成資料。
/* eslint-disable */
// @ts-nocheck
import { mkdirSync } from 'node:fs';
import process from 'node:process';
import { expect, test } from '../e2e/support/test';
import { serve, visit } from '../e2e/support/followup';
import { doubleText, settle } from '../e2e/support/text-size';
import { login, settingsReady, showAllAppointments, showPanel } from '../e2e/support/workbench';

const OUT = process.env.SHOT_DIR ?? 'test-results/plain-words';
mkdirSync(OUT, { recursive: true });
test.use({ deviceScaleFactor: 2 });
const SERVER = '有 1 筆預約落在要關閉的時段（12/31 14:00），已到診的請先按完成，其他請先改期或取消。';
const row = (id, name, time, status) =>
  visit(id, { status, startsAt: `2030-10-16T${time}:00+08:00`, endsAt: `2030-10-16T${time}:00+08:00`, patient: { name, phone: '0912345678', birthMonthDay: '05-20' } });
async function start(page, width, percent) {
  await page.setViewportSize({ width, height: 844 });
  await page.clock.setFixedTime(new Date('2030-10-16T14:05:00+08:00'));
  await serve(page, { rows: [row('appointment_a', '林淑芬', '15:00', 'confirmed'), row('appointment_b', '陳志豪', '16:30', 'confirmed'), row('appointment_c', '張雅婷', '10:00', 'no_show')] });
  await page.route('**/v1/schedule/publish', (route) => route.fulfill({ status: 409, json: { error: { code: 'CONFLICT', reason: 'SCHEDULE_ORPHANS_APPOINTMENTS', message: SERVER } } }));
  await login(page, 'admin', { fresh: true, path: '/staff?internalTestBooking=1' });
  if (percent > 100) await doubleText(page, percent);
}
for (const [width, percent] of [[320, 100], [390, 100], [390, 200], [1280, 100]])
  test(`${width}-${percent}`, async ({ page }) => {
    const shot = async (name) => { await settle(page); await page.screenshot({ path: `${OUT}/${name}-${width}${percent > 100 ? '-文字200' : ''}.png` }); };
    await start(page, width, percent);
    for (const [id, name] of [['accounts-section', '人員與權限'], ['communications-section', '公告與維護'], ['audit-section', '操作紀錄']]) {
      await showPanel(page, id); await settingsReady(page); await shot(name);
    }
    await showPanel(page, 'schedule-section'); await settingsReady(page);
    await page.locator('#exception-date').fill('2030-12-30');
    await page.locator('#exception-kind').selectOption('extra_open');
    await page.locator('#exception-start').fill('15:00');
    await page.locator('#exception-end').fill('14:00');
    await page.locator('#date-exception-form button[type="submit"]').click();
    await expect(page.locator('#date-exception-form-status')).toBeVisible();
    await shot('營業時間-結束比開始早');
    await page.locator('#exception-kind').selectOption('closed');
    await page.locator('#date-exception-form button[type="submit"]').click();
    await expect(page.locator('#publish-schedule')).toBeEnabled();
    await page.evaluate(() => window.scrollTo(0, 300)); await settle(page);
    const box = await page.locator('#publish-schedule').boundingBox();
    await page.mouse.click(box.x + 9, box.y + 9);
    await page.getByRole('button', { name: '發布營業時間' }).click();
    await expect(page.locator('#schedule-publish-blocked')).toBeVisible();
    await shot('發布被擋');
    await showPanel(page, 'appointments-section'); await showAllAppointments(page);
    for (const id of ['a', 'b']) await page.locator(`#appointments [data-appointment-select="appointment_${id}"]`).check();
    await page.locator('#appointment-batch-bar').getByRole('button', { name: /取消/ }).first().click({ timeout: 3000 }).catch(() => {});
    await shot('批次取消');
  });
