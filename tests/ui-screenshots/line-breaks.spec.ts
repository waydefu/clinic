// 斷行（W-20261228-line-breaks）的截圖：同一份腳本拍改前與改後。
// 畫面的今天固定在台北 2026-12-28 14:05。姓名、電話、預約都是合成資料。
/* eslint-disable */
// @ts-nocheck
import { mkdirSync } from 'node:fs';
import process from 'node:process';
import { expect, test } from '../e2e/support/test';
import { serve, visit } from '../e2e/support/followup';
import { doubleText, settle } from '../e2e/support/text-size';
import {
  chooseCalendarSlot,
  chooseWho,
  login,
  openCard,
  settingsReady,
  showAllAppointments,
  showPanel,
  waitForScrollIdle
} from '../e2e/support/workbench';

const OUT = process.env.SHOT_DIR ?? 'test-results/line-breaks';
mkdirSync(OUT, { recursive: true });
test.use({ deviceScaleFactor: 2 });

const at = (day, time) => new Date(`${day}T${time}:00+08:00`).toISOString();
const TODAY = '2026-12-28';
const NEXT_YEAR = 'slot_next_year';
const slots = ['initial', 'follow_up'].flatMap((kind) => [
  ...[
    '2026-12-30',
    '2026-12-31',
    '2027-01-06',
    '2027-01-07',
    '2027-01-08'
  ].flatMap((day) =>
    ['10:00', '10:30', '14:00', '15:30'].map((time) => ({
      slotId:
        kind === 'initial' && day === '2027-01-06' && time === '10:00'
          ? NEXT_YEAR
          : `slot_${kind}_${day}_${time.replace(':', '')}`,
      kind,
      startsAt: at(day, time),
      available: true
    }))
  )
]);
const THEMES = { 淺色: 'light', 護眼: 'warm', 深色: 'dark' };
const row = (id, name, phone, day, time, status, extra = {}) =>
  visit(id, {
    status,
    startsAt: at(day, time),
    endsAt: at(day, time),
    patient: { name, phone, birthMonthDay: '05-20' },
    ...extra
  });
async function start(page, width, height, seed, role = 'front') {
  await page.setViewportSize({ width, height });
  await page.clock.setFixedTime(new Date(at(TODAY, '14:05')));
  const served = await serve(page, seed);
  served.roster[0].displayName = '許雅雯';
  served.roster[1].displayName = '蔡佩珊';
  await page.route('**/v1/slots', (route) =>
    route.fulfill({ json: { slots } })
  );
  await login(page, role, {
    fresh: true,
    path: '/staff?internalTestBooking=1'
  });
  return served;
}

const LONG =
  '這位患者還有一筆回診預約沒處理，現在不能登錄這一次的回診指示。請先把那一筆完成看診、標記爽約或取消，再回來登錄。';
async function take(page, name, width, percent, onto) {
  await waitForScrollIdle(page);
  if (onto) await onto.evaluate((node) => node.scrollIntoView({ block: 'center', behavior: 'instant' }));
  await settle(page);
  await page.mouse.move(-10, -10);
  const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  console.log('BAR', name, width, percent, '左右捲', wide);
  await page.screenshot({
    path: `${OUT}/${name}-${width}${percent > 100 ? `-文字${percent}` : ''}.png`,
    animations: 'disabled'
  });
}
const refuse = (page, path, message, reason) =>
  page.route(path, (route) =>
    route.request().method() === 'GET'
      ? route.fallback()
      : route.fulfill({ status: 409, json: { error: { code: 'CONFLICT', message, reason } } })
  );
for (const [width, percent] of [[320, 100], [390, 100], [1024, 100], [1280, 100], [320, 200], [1280, 200]]) {
  const height = width < 600 ? 844 : 900;
  const begin = async (page, seed, role) => {
    await start(page, width, height, seed, role);
    if (percent > 100) await doubleText(page, percent);
  };
  test(`找預約 ${width} ${percent}`, async ({ page }) => {
    await begin(page, {
      rows: [
        row('appointment_1', '林淑芬', '0912345678', TODAY, '15:00', 'confirmed'),
        row('appointment_4', '李俊傑', '0955667788', '2026-12-31', '14:00', 'confirmed'),
        row('appointment_5', '黃怡君', '0966123987', TODAY, '10:00', 'completed', {
          followUp: { decision: 'required', dueAt: null, current: true }
        })
      ]
    });
    await showPanel(page, 'appointments-section');
    const list = page.locator('#appointments [data-appointment-card]');
    await expect(list.first()).toBeVisible();
    await take(page, '找預約', width, percent, list.last());
  });
  test(`登錄回診被拒絕 ${width} ${percent}`, async ({ page }) => {
    await begin(page, {
      rows: [row('appointment_1', '林淑芬', '0912345678', TODAY, '10:00', 'completed')]
    });
    await refuse(page, '**/v1/bookings/appointment_1/**', LONG);
    await showPanel(page, 'follow-up-section');
    await page.locator('[data-followup-row="appointment_1"]').getByRole('button', { name: '登錄回診' }).click();
    const form = page.locator('[data-follow-up-form="appointment_1"]');
    await form.locator('select[name="status"]').selectOption('not_required');
    await form.locator('.follow-up-submit button').last().click();
    await expect(page.locator('#status')).toContainText('這位患者');
    await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }));
    await take(page, '登錄回診被拒絕', width, percent);
  });
  test(`發布被擋 ${width} ${percent}`, async ({ page }) => {
    await begin(page, { rows: [] }, 'admin');
    await refuse(page, '**/v1/schedule/publish', '有 1 筆預約落在要關閉的時段（12/31 14:00）。', 'SCHEDULE_ORPHANS_APPOINTMENTS');
    await showPanel(page, 'schedule-section');
    await settingsReady(page);
    await page.locator('#exception-date').fill('2026-12-31');
    await page.locator('#exception-kind').selectOption('closed');
    await page.locator('#date-exception-form button[type="submit"]').click();
    await page.locator('#publish-schedule').click();
    await page.getByRole('button', { name: '發布營業時間' }).click();
    const blocked = page.locator('#schedule-publish-blocked');
    await expect(blocked).toContainText('12/31');
    await take(page, '發布被擋', width, percent, blocked);
  });
}

// 文字放大 200% 時，頂端的長訊息蓋住多少：停在正在填的那一格上拍。
const TAKEN = '這個時段剛被預約走或已無法預約，請另選時段。';
for (const width of [320, 390]) {
  const begin = async (page, seed) => {
    await start(page, width, 844, seed);
    await doubleText(page, 200);
  };
  const onto = async (page, name, target) => {
    await target.evaluate((node) => {
      node.focus({ preventScroll: true });
      node.scrollIntoView({ block: 'nearest', behavior: 'instant' });
    });
    await take(page, `頂端訊息蓋住多少-${name}`, width, 200);
  };
  test(`蓋住 回診 ${width}`, async ({ page }) => {
    await begin(page, {
      rows: [row('appointment_1', '林淑芬', '0912345678', TODAY, '10:00', 'completed')]
    });
    await refuse(page, '**/v1/bookings/appointment_1/**', LONG);
    await showPanel(page, 'follow-up-section');
    await page.locator('[data-followup-row="appointment_1"]').getByRole('button', { name: '登錄回診' }).click();
    const form = page.locator('[data-follow-up-form="appointment_1"]');
    await form.locator('select[name="status"]').selectOption('not_required');
    await form.locator('.follow-up-submit button').last().click();
    await expect(page.locator('#status')).toContainText('這位患者');
    await onto(page, '回診', form.locator('.follow-up-submit button').last());
  });
  test(`蓋住 找預約 ${width}`, async ({ page }) => {
    await begin(page, {
      rows: [row('appointment_1', '林淑芬', '0912345678', TODAY, '15:00', 'confirmed')]
    });
    await refuse(page, '**/v1/bookings/appointment_1/**', TAKEN);
    await showPanel(page, 'appointments-section');
    const card = page.locator('#appointments [data-appointment-card="appointment_1"]');
    await openCard(card);
    await card.locator('[data-card-reschedule]').first().click();
    const form = card.locator('form[data-reschedule-form]');
    await chooseWho(form);
    await chooseCalendarSlot(form);
    await form.locator('button[type="submit"]').click();
    await expect(page.locator('#status')).toContainText('未改期');
    await onto(page, '找預約', form.locator('[data-slot-day]:not(.is-empty)').first());
  });
  test(`蓋住 建立預約 ${width}`, async ({ page }) => {
    await begin(page, { rows: [] });
    await page.route('**/v1/bookings', (route) =>
      route.request().method() === 'POST'
        ? route.fulfill({ status: 409, json: { error: { code: 'SLOT_TAKEN', message: TAKEN } } })
        : route.fallback()
    );
    await showPanel(page, 'booking-section');
    await chooseCalendarSlot(page.locator('#slots'));
    await page.locator('#booking-name').fill('陳志豪');
    await page.locator('#booking-phone').fill('0922187654');
    await page.locator('#booking-birth-month').fill('5');
    await page.locator('#booking-birth-day').fill('20');
    await page.locator('#booking-nationality [value="domestic"]').check({ force: true });
    await page.locator('#booking-items [data-booking-item]').first().check({ force: true });
    await page.locator('#booking-notice-channel [value="phone"]').check({ force: true });
    await page.locator('#booking-form button[type="submit"]').click();
    await expect(page.locator('#booking-form-status')).toBeVisible();
    await onto(page, '建立預約', page.locator('#booking-phone'));
  });
}
