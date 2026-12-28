// 盲測 8 項（W-20261228-blind-test-tail）的截圖：同一份腳本拍改前與改後。全部是合成資料。
/* eslint-disable */
// @ts-nocheck
import { mkdirSync } from 'node:fs';
import process from 'node:process';
import { expect, test } from '../e2e/support/test';
import { serve, visit } from '../e2e/support/followup';
import { doubleText, settle } from '../e2e/support/text-size';
import { chooseCalendarSlot, chooseWho, login, openCard, settingsReady, showAllAppointments, showPanel } from '../e2e/support/workbench';

const OUT = process.env.SHOT_DIR ?? 'test-results/blind-test-tail';
mkdirSync(OUT, { recursive: true });
test.use({ deviceScaleFactor: 2 });
const at = (day, time) => new Date(`${day}T${time}:00+08:00`).toISOString();
const row = (id, name, phone, day, time, status, extra = {}) =>
  visit(id, { status, startsAt: at(day, time), endsAt: at(day, time), patient: { name, phone, birthMonthDay: '05-20' }, ...extra });
const DAY = '2026-12-28';
const ROWS = () => [
  row('appointment_1', '林淑芬', '0912345678', DAY, '15:00', 'confirmed'),
  row('appointment_2', '陳志豪', '0922187654', DAY, '16:30', 'confirmed'),
  row('appointment_3', '黃怡君', '0966123987', DAY, '10:00', 'completed', { followUp: { decision: 'required', dueAt: null, current: true } }),
  row('appointment_4', '張雅婷', '0933456712', DAY, '11:00', 'completed')
];
async function start(page, width, height, { role = 'admin', theme = 'light', slots } = {}) {
  await page.setViewportSize({ width, height });
  await page.clock.setFixedTime(new Date(at(DAY, '14:05')));
  const served = await serve(page, { rows: ROWS() });
  served.roster[0].displayName = '許雅雯';
  await page.route('**/v1/slots*', (route) => route.fulfill({ json: { slots: ['initial', 'follow_up'].flatMap((kind) => ['2026-12-30', '2026-12-31'].flatMap((day) => ['11:00', '11:30'].map((time) => ({ slotId: `slot_${kind}_${day}_${time.replace(':', '')}`, kind, startsAt: at(day, time), available: true })))) } }));
  await login(page, role, { fresh: true, path: '/staff?internalTestBooking=1' });
  await page.evaluate((name) => { document.documentElement.dataset.theme = name; }, theme);
}
const shot = async (page, name) => { await settle(page); await page.screenshot({ path: `${OUT}/${name}.png` }); };
const draft = async (page) => {
  await showPanel(page, 'schedule-section'); await settingsReady(page);
  await page.locator('#blocked-initial').fill('10:30');
  await page.locator('#blocked-times-form [data-blocked-kind="initial"] button[type="submit"]').click();
  await expect(page.locator('#schedule-dock')).toBeVisible();
};
for (const [width, height] of [[1280, 800], [390, 844]])
  test(`1-2 營業時間 ${width}`, async ({ page }) => {
    await start(page, width, height); await draft(page);
    await page.evaluate(() => window.scrollTo(0, 0)); await shot(page, `2-標題旁的已發布-${width}`);
    await page.locator('#exception-date').fill('2026-12-30');
    await page.locator('#exception-kind').selectOption('extra_open');
    await page.locator('#st-exception-title').evaluate((n) => window.scrollBy(0, n.getBoundingClientRect().top - 120)); await shot(page, `1-加開-${width}`);
  });
for (const theme of ['light', 'warm', 'dark'])
  for (const [width, height] of [[390, 844], [1280, 800]])
    test(`5 底部的條 ${theme} ${width}`, async ({ page }) => {
      await start(page, width, height, { theme }); await draft(page);
      await page.evaluate(() => window.scrollTo(0, 330)); await shot(page, `5-營業時間的條-${width}-${{ light: '淺色', warm: '護眼', dark: '深色' }[theme]}`);
      await showPanel(page, 'booking-section'); await page.locator('#slots [data-slot-day]').first().waitFor(); await page.evaluate(() => window.scrollTo(0, 200)); await shot(page, `5-建立預約的條-${width}-${{ light: '淺色', warm: '護眼', dark: '深色' }[theme]}`);
    });
for (const [height, percent] of [[768, 100], [600, 100], [768, 200]])
  test(`6 窄選單 ${height} ${percent}`, async ({ page }) => {
    await start(page, 1024, height); await showPanel(page, 'appointments-section'); await showAllAppointments(page);
    if (percent > 100) await doubleText(page, percent);
    const name = `6-窄選單-1024x${height}${percent > 100 ? '-文字200' : ''}`;
    await shot(page, name);
    await page.locator('#logout').scrollIntoViewIfNeeded(); await shot(page, `${name}-捲到登出`);
  });
test('7 月曆 320', async ({ page }) => {
  await start(page, 320, 844, { role: 'front' }); await showPanel(page, 'booking-section');
  await page.locator('#slots [data-slot-day]:visible').first().waitFor();
  await page.locator('#slots').evaluate((n) => window.scrollBy(0, n.getBoundingClientRect().top - 90)); await shot(page, '7-月曆-320');
});
test('8 找預約 1024', async ({ page }) => {
  await start(page, 1024, 768, { role: 'front' }); await showPanel(page, 'appointments-section'); await showAllAppointments(page); await shot(page, '8-找預約-1024');
});
for (const [width, height] of [[320, 844], [1280, 800]])
  test(`3-4 訊息 ${width}`, async ({ page }) => {
    await start(page, width, height, { role: 'front' });
    await page.route('**/v1/bookings/*/reschedule', (route) => route.fulfill({ status: 409, json: { error: { code: 'CONFLICT', reason: 'SLOT_TAKEN', message: '這個時段剛被預約走或已無法預約，請另選時段。' } } }));
    await showPanel(page, 'appointments-section'); await showAllAppointments(page);
    const card = page.locator('#appointments [data-appointment-card="appointment_1"]');
    await openCard(card); await card.locator('[data-card-reschedule]').first().click();
    const form = card.locator('form[data-reschedule-form]');
    await chooseWho(form, 'clinic'); await chooseCalendarSlot(form, 'slot_initial_2026-12-30_1100');
    await form.locator('button[type="submit"]').click();
    await expect(page.locator('#status')).toContainText('未改期'); await shot(page, `3-時段被搶走-${width}`);
    let release; const held = new Promise((r) => (release = r));
    await page.route('**/v1/bookings/*/arrive', async (route) => { await held; await route.fallback(); });
    await showPanel(page, 'overview');
    await page.locator('#today-list [data-appointment-card="appointment_2"] [data-appointment-action="arrive"]').click();
    await page.locator('.confirm-dialog[open] button').last().click();
    await expect(page.locator('#status')).toContainText('請稍候'); await page.evaluate(() => window.scrollTo(0, 0)); await shot(page, `4-正在-${width}`);
    release();
  });
