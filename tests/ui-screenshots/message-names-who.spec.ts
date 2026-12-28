// 「訊息寫出是哪一位」（W-20261228-message-names-who）的截圖：同一份腳本拍改前與改後。
// 畫面的今天固定在台北 2026-12-28 14:05。姓名、電話、預約都是合成資料。
/* eslint-disable */
// @ts-nocheck
import { mkdirSync } from 'node:fs';
import process from 'node:process';
import { expect, test } from '../e2e/support/test';
import { serve, visit } from '../e2e/support/followup';
import { settle } from '../e2e/support/text-size';
import {
  chooseCalendarSlot,
  chooseWho,
  login,
  openCard,
  showAllAppointments,
  showPanel,
  waitForScrollIdle
} from '../e2e/support/workbench';

const OUT = process.env.SHOT_DIR ?? 'test-results/message-names-who';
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

/** 頂端的訊息：幾行、多高、黏在哪裡，有沒有蓋到正在用的按鈕。 */
async function report(page, name, width, button) {
  await waitForScrollIdle(page);
  await settle(page);
  const found = await page.locator('#status').evaluate((node) => {
    const box = node.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(node.querySelector('span') ?? node);
    const lines = new Set(
      [...range.getClientRects()].map((rect) => Math.round(rect.bottom / 8))
    ).size;
    return { text: node.innerText.replaceAll('\n', ' / '), top: Math.round(box.top), bottom: Math.round(box.bottom), lines };
  });
  let clear = '';
  if (button !== undefined) {
    await button.evaluate((node) =>
      node.scrollIntoView({ block: 'nearest', behavior: 'instant' })
    );
    await settle(page);
    clear = await button.evaluate((node) => {
      const box = node.getBoundingClientRect();
      const at = document.elementFromPoint(
        box.left + box.width / 2,
        box.top + box.height / 2
      );
      return node.contains(at) ? '按得到' : `被 ${at?.id || at?.className} 蓋住`;
    });
  }
  // 這時候畫面上被訊息蓋住中間的按鈕（要捲一下才按得到）。
  const hidden = await page.evaluate(() => {
    const status = document.querySelector('#status');
    return [...document.querySelectorAll('button, select, input, a')]
      .filter((node) => {
        const box = node.getBoundingClientRect();
        const x = box.left + box.width / 2;
        const y = box.top + box.height / 2;
        return box.width > 0 && y > 0 && y < innerHeight && status.contains(document.elementFromPoint(x, y)) && !status.contains(node);
      })
      .map((node) => node.getAttribute('aria-label') ?? node.innerText);
  });
  console.log('BAR 蓋到', width, name, JSON.stringify(hidden));
  console.log('BAR', width, name, JSON.stringify(found), clear);
  await page.mouse.move(-10, -10);
  await page.screenshot({ path: `${OUT}/${name}-${width}-淺色.png`, animations: 'disabled' });
}
const refuse = (page, path, message) =>
  page.route(path, (route) =>
    route.request().method() === 'GET'
      ? route.fallback()
      : route.fulfill({ status: 409, json: { error: { code: 'CONFLICT', message } } })
  );
const card = (page, id) =>
  page.locator(`#appointments-section [data-appointment-card="${id}"]`);

for (const width of [320, 390, 1280]) {
  const height = width < 600 ? 844 : 900;
  test(`登錄回診被拒絕 ${width}`, async ({ page }) => {
    await start(page, width, height, {
      rows: [
        row('appointment_1', '林淑芬', '0912345678', TODAY, '10:00', 'completed'),
        row('appointment_2', '陳志豪', '0922187654', TODAY, '10:30', 'completed')
      ]
    });
    await refuse(
      page,
      '**/v1/bookings/appointment_1/**',
      '這位患者還有一筆回診預約沒處理，現在不能登錄這一次的回診指示。請先把那一筆完成看診、標記爽約或取消，再回來登錄。'
    );
    await showPanel(page, 'follow-up-section');
    for (const id of ['appointment_1', 'appointment_2'])
      await page
        .locator(`[data-followup-row="${id}"]`)
        .getByRole('button', { name: '登錄回診' })
        .click();
    const form = page.locator('[data-follow-up-form="appointment_1"]');
    await form.locator('select[name="status"]').selectOption('not_required');
    const save = form.locator('.follow-up-submit button').last();
    await save.click();
    await expect(page.locator('#status')).toContainText('這位患者還有');
    await report(page, '登錄回診被拒絕', width, save);
  });
  test(`未改期 ${width}`, async ({ page }) => {
    await start(page, width, height, {
      rows: [
        row('appointment_1', '林淑芬', '0912345678', TODAY, '15:00', 'confirmed'),
        row('appointment_2', '陳志豪', '0922187654', TODAY, '16:30', 'confirmed')
      ]
    });
    await refuse(page, '**/v1/bookings/appointment_1/**', '這個時段剛被預約走或已無法預約，請另選時段。');
    await showPanel(page, 'appointments-section');
    await showAllAppointments(page);
    await openCard(card(page, 'appointment_1'));
    await card(page, 'appointment_1').locator('[data-card-reschedule]').first().click();
    const form = card(page, 'appointment_1').locator('form[data-reschedule-form]');
    await chooseWho(form);
    await chooseCalendarSlot(form);
    const save = form.locator('button[type="submit"]');
    await save.click();
    await expect(page.locator('#status')).toContainText('未改期');
    await report(page, '未改期', width, save);
  });
  test(`已記錄到診 ${width}`, async ({ page }) => {
    await start(page, width, height, {
      rows: [
        row('appointment_1', '林淑芬', '0912345678', TODAY, '14:00', 'confirmed'),
        row('appointment_2', '陳志豪', '0922187654', TODAY, '14:30', 'confirmed')
      ]
    });
    await showPanel(page, 'overview');
    const arrive = (id) =>
      page.locator(`#overview [data-appointment-action="arrive"][data-appointment-id="${id}"]:visible`).first();
    await arrive('appointment_1').click();
    await page.locator('.confirm-dialog [data-confirm]:visible, .confirm-dialog .button-primary:visible').first().click();
    await expect(page.locator('#status')).toContainText('已記錄到診');
    await report(page, '已記錄到診', width, arrive('appointment_2'));
  });
}
