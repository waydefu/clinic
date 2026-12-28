// 盲測再找到的 10 件（W-20261228-blind-test-third）的截圖：同一份腳本拍改前與改後。全部是合成資料。
/* eslint-disable */
// @ts-nocheck
import { mkdirSync } from 'node:fs';
import process from 'node:process';
import { initialState } from '../../apps/web/public/modules/state-schema.js';
import { suppressDailyNotice } from '../e2e/support/workbench';
import { serveSignIn } from '../e2e/support/google-sign-in';
import { serve, visit } from '../e2e/support/followup';
import { expect, test } from '../e2e/support/test';
import { doubleText, settle } from '../e2e/support/text-size';
import {
  login,
  openCard,
  settingsReady,
  showAllAppointments,
  showPanel
} from '../e2e/support/workbench';

const OUT = process.env.SHOT_DIR ?? 'test-results/blind-test-third';
mkdirSync(OUT, { recursive: true });
test.use({ deviceScaleFactor: 2 });
const DAY = '2026-12-28';
const at = (day, time) => new Date(`${day}T${time}:00+08:00`).toISOString();
const row = (id, name, phone, time, status) =>
  visit(id, {
    status,
    startsAt: at(DAY, time),
    endsAt: at(DAY, time),
    patient: { name, phone, birthMonthDay: '05-20' }
  });
const ROWS = () => [
  row('appointment_1', '林淑芬', '0912345678', '15:00', 'confirmed'),
  row('appointment_2', '陳志豪', '0922187654', '16:30', 'confirmed'),
  row('appointment_3', '黃怡君', '0966123987', '17:00', 'confirmed'),
  row('appointment_4', '張雅婷', '0933456712', '14:00', 'arrived')
];
const SIZES = [
  [320, 100],
  [390, 100],
  [390, 200],
  [1280, 100]
];
const size = (width, percent) => `${width}${percent > 100 ? '-文字200' : ''}`;
async function start(
  page,
  width,
  percent,
  { role = 'admin', height = 844 } = {}
) {
  await page.setViewportSize({ width, height });
  await page.clock.setFixedTime(new Date(at(DAY, '14:05')));
  const served = await serve(page, { rows: ROWS() });
  served.roster[0].displayName = '歐陽雅雯';
  served.roster.splice(1, 1, { ...served.roster[1], displayName: '歐陽雅婷' });
  await page.route('**/v1/slots*', (route) =>
    route.fulfill({
      json: {
        slots: ['initial', 'follow_up'].flatMap((kind) =>
          ['2026-12-30', '2026-12-31'].flatMap((day) =>
            ['11:00', '11:30'].map((time) => ({
              slotId: `slot_${kind}_${day}_${time.replace(':', '')}`,
              kind,
              startsAt: at(day, time),
              available: true
            }))
          )
        )
      }
    })
  );
  await login(page, role, {
    fresh: true,
    path: '/staff?internalTestBooking=1'
  });
  if (percent > 100) await doubleText(page, percent);
}
const shot = async (page, name) => {
  await page.mouse.move(1, 1);
  await settle(page);
  await page.screenshot({ path: `${OUT}/${name}.png` });
};
const lift = (target, room = 100) =>
  target.evaluate(
    (node, gap) =>
      window.scrollBy({
        top: node.getBoundingClientRect().top - gap,
        behavior: 'instant'
      }),
    room
  );
const refuse = (page) =>
  page.route('**/v1/schedule/publish', (route) =>
    route.fulfill({
      status: 409,
      json: {
        error: {
          code: 'CONFLICT',
          message: '另一位同事剛發布了新的營業時間，請重新整理後再看一次。'
        }
      }
    })
  );

const UNSENT = {
  appointmentId: 'apt_opaque_1',
  patientName: '陳志豪',
  startsAt: at('2026-12-30', '14:30'),
  action: 'update',
  lastAttemptAt: at(DAY, '10:00')
};
const LISTS = {
  還有一筆: [{ items: [UNSENT], truncated: false }, 'manager'],
  都一致: [{ items: [], truncated: false }, 'manager'],
  沒列完: [{ items: [], truncated: true }, 'manager'],
  櫃台: [undefined, 'front_desk']
};
for (const [width, percent] of SIZES)
  for (const [name, [unsent, role]] of Object.entries(LISTS))
    test(`1 日曆 ${name} ${size(width, percent)}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.clock.setFixedTime(new Date(at(DAY, '14:05')));
      await suppressDailyNotice(page);
      await page.addInitScript((value) => {
        sessionStorage.setItem('calPilotCsrf', 'synthetic_csrf');
        sessionStorage.setItem('calPilotRole', value);
      }, role);
      await page.route('**/v1/**', (route) => {
        const path = new URL(route.request().url()).pathname;
        const json = {
          '/v1/calendar-session/me': {
            actorId: 'opaque_server_staff',
            actorRole: role
          },
          '/v1/calendar-session/client-config': {
            apiKey: 'test-api-key',
            authDomain: 'example.invalid',
            projectId: 'test-project',
            appId: 'test-app-id'
          },
          '/v1/calendar/status': {
            health: 'healthy',
            activeSource: null,
            lastSuccessfulSyncAt: at(DAY, '14:00'),
            nextScheduledSyncAt: at(DAY, '14:10'),
            pendingCandidateCount: 0,
            conflictCount: 0,
            expiresAt: '2027-01-30T00:00:00.000Z'
          },
          '/v1/calendar/candidates': [],
          '/v1/calendar/synthetic-patients': [],
          '/v1/calendar/availability': {
            generatedAt: at(DAY, '14:00'),
            blocks: []
          },
          '/v1/appointments/calendar-delivery-failures': unsent,
          '/v1/appointments/calendar-takeover-notices': {
            items: [],
            truncated: false
          }
        }[path];
        return json === undefined
          ? route.fulfill({ status: 403, json: {} })
          : route.fulfill({ json });
      });
      await page.goto('/staff?calendarPilot=1');
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(
        /一致|處理完|沒有/
      );
      if (percent > 100) await doubleText(page, percent);
      await shot(page, `1-日曆審核-${name}-${size(width, percent)}`);
    });

for (const [width, percent] of SIZES) {
  const s = size(width, percent);
  test(`3 發布沒成 ${s}`, async ({ page }) => {
    await start(page, width, percent);
    await refuse(page);
    await showPanel(page, 'schedule-section');
    await settingsReady(page);
    await page.locator('#blocked-initial').fill('10:30');
    await page
      .locator(
        '#blocked-times-form [data-blocked-kind="initial"] button[type="submit"]'
      )
      .click();
    await page.locator('#publish-schedule').click();
    await page.getByRole('button', { name: '發布營業時間' }).click();
    await expect(page.locator('#publish-schedule')).toBeEnabled();
    await shot(page, `3-別人剛發布過-${s}`);
  });
  test(`14 完成看診的確認框 ${s}`, async ({ page }) => {
    await start(page, width, percent);
    await showPanel(page, 'appointments-section');
    await showAllAppointments(page);
    const card = page.locator(
      '#appointments [data-appointment-card="appointment_4"]'
    );
    await openCard(card);
    await card
      .locator('[data-appointment-action="complete_without_card"]')
      .click();
    await page.locator('.confirm-dialog[open]').waitFor();
    await shot(page, `14-完成看診的確認框-${s}`);
  });
  test(`15 還沒發布 ${s}`, async ({ page }) => {
    await start(page, width, percent);
    await showPanel(page, 'schedule-section');
    await settingsReady(page);
    await page.locator('#blocked-initial').fill('10:30');
    await page
      .locator(
        '#blocked-times-form [data-blocked-kind="initial"] button[type="submit"]'
      )
      .click();
    await expect(page.locator('#publish-schedule')).toBeEnabled();
    await shot(page, `15-還沒發布的修改-${s}`);
  });
  test(`11 換成別人的新版 ${s}`, async ({ page }) => {
    await start(page, width, percent);
    await refuse(page);
    const taken = page
      .waitForRequest('**/v1/schedule/publish')
      .then(() =>
        page.route('**/v1/schedule', (route) =>
          route.fulfill({
            json: {
              publishedVersion: 99,
              publishedAt: at(DAY, '14:00'),
              schedule: initialState().schedule
            }
          })
        )
      );
    await showPanel(page, 'schedule-section');
    await settingsReady(page);
    await page.locator('#blocked-initial').fill('10:30');
    await page
      .locator(
        '#blocked-times-form [data-blocked-kind="initial"] button[type="submit"]'
      )
      .click();
    await page.locator('#publish-schedule').click();
    await page.getByRole('button', { name: '發布營業時間' }).click();
    await taken;
    await expect(page.locator('#schedule-publish-blocked')).toContainText(
      '沒有留下'
    );
    await shot(page, `11-別人的新版換掉草稿-${s}`);
  });
  test(`12 換頁後才沒發布 ${s}`, async ({ page }) => {
    await start(page, width, percent);
    let go;
    const held = new Promise((resolve) => (go = resolve));
    await page.route('**/v1/schedule/publish', async (route) => {
      await held;
      await route.fulfill({
        status: 409,
        json: {
          error: {
            code: 'CONFLICT',
            reason: 'SCHEDULE_ORPHANS_APPOINTMENTS',
            message:
              '有 1 筆預約落在要關閉的時段（12/30 15:00），已到診的請先按完成，其他請先改期或取消。'
          }
        }
      });
    });
    await showPanel(page, 'schedule-section');
    await settingsReady(page);
    await page.locator('#blocked-initial').fill('10:30');
    await page
      .locator(
        '#blocked-times-form [data-blocked-kind="initial"] button[type="submit"]'
      )
      .click();
    await page.locator('#publish-schedule').click();
    const asked = page.waitForRequest('**/v1/schedule/publish');
    await page.getByRole('button', { name: '發布營業時間' }).click();
    await asked;
    await showPanel(page, 'overview');
    go();
    await expect(page.locator('#status')).toContainText('還不能發布');
    await shot(page, `12-換到今天頁才收到-${s}`);
  });
  test(`13 還在讀取 ${s}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.clock.install({ time: new Date(at(DAY, '14:05')) });
    await serve(page, {});
    await suppressDailyNotice(page);
    await serveSignIn(page);
    await page.route('**/v1/bookings**', () => {});
    await page.goto('/staff?internalTestBooking=1');
    await page
      .locator('html[data-workbench-running]')
      .waitFor({ state: 'attached' });
    await expect(page.locator('html')).toHaveClass(/workbench-opening/);
    if (percent > 100) await doubleText(page, percent);
    await page.clock.runFor(11_000);
    await expect(page.locator('#cal-pilot-boot-status')).toHaveText(
      '還在讀取，請再等一下。'
    );
    await page.screenshot({ path: `${OUT}/13-讀超過十秒-${s}.png` });
  });
  test(`4 名單 ${s}`, async ({ page }) => {
    await start(page, width, percent);
    await showPanel(page, 'accounts-section');
    await settingsReady(page);
    const list = page.locator('#accounts-section .consultant-list');
    await list.waitFor();
    await lift(list, 140);
    await shot(page, `4-諮詢師名單-${s}`);
    await list.locator('[data-consultant-toggle]').first().click();
    await page.locator('.confirm-dialog[open]').waitFor();
    await shot(page, `4-停用的確認框-${s}`);
  });
  test(`5 6 營業時間 ${s}`, async ({ page }) => {
    await start(page, width, percent);
    await showPanel(page, 'schedule-section');
    await settingsReady(page);
    await page.locator('#exception-date').fill('2026-12-30');
    await page.locator('#exception-kind').selectOption('extra_open');
    await page.locator('#exception-start').fill('15:00');
    await page.locator('#exception-end').fill('14:00');
    await page.locator('#date-exception-form button[type="submit"]').click();
    await expect(page.locator('#date-exception-form-status')).toContainText(
      '還沒加入'
    );
    await lift(
      page.locator(percent > 100 ? '#exception-start' : '#st-exception-title'),
      percent > 100 ? 330 : 160
    );
    await shot(page, `5-6-結束早於開始-${s}`);
  });
  test(`5 公告 ${s}`, async ({ page }) => {
    await start(page, width, percent);
    await page.route('**/v1/announcement**', (route) =>
      route.fulfill({ status: 503, json: {} })
    );
    await showPanel(page, 'communications-section');
    await expect(page.locator('#status')).toContainText('公告暫時讀不到');
    await shot(page, `5-公告讀不到-${s}`);
  });
  test(`8 日期 ${s}`, async ({ page }) => {
    await start(page, width, percent, { role: 'front' });
    await showPanel(page, 'booking-section');
    await page.locator('#slots [data-slot-day]:visible').first().waitFor();
    await lift(page.locator('#slots'), 120);
    await shot(page, `8-選日期的說明-${s}`);
  });
  test(`10 改回 ${s}`, async ({ page }) => {
    await start(page, width, percent);
    await showPanel(page, 'appointments-section');
    await showAllAppointments(page);
    const card = page.locator(
      '#appointments [data-appointment-card="appointment_4"]'
    );
    await openCard(card);
    const button = card.locator('[data-appointment-action="revert_arrival"]');
    await button.evaluate((node) =>
      node.scrollIntoView({ block: 'center', behavior: 'instant' })
    );
    await shot(page, `10-卡片的按鈕-${s}`);
    await button.click();
    const panel = card.locator('[data-appointment-form="revert"]');
    await expect(panel).toBeVisible();
    await panel.evaluate((node) =>
      node.scrollIntoView({ block: 'center', behavior: 'instant' })
    );
    await shot(page, `10-改回還沒到診-${s}`);
    await panel.locator('select').selectOption({ index: 1 });
    await panel.locator('button[type="submit"]').click();
    await expect(page.locator('#status')).toContainText('改回');
    await shot(page, `10-改好的訊息-${s}`);
  });
}
for (const width of [320, 390])
  test(`批次取消 ${width}`, async ({ page }) => {
    await start(page, width, 200, { role: 'front' });
    await showPanel(page, 'appointments-section');
    const picks = page.locator('[data-appointment-select]');
    await picks.first().waitFor();
    await picks.first().evaluate((node) => {
      node.scrollIntoView({ block: 'center', behavior: 'instant' });
      node.click();
    });
    await picks
      .nth(1)
      .evaluate((node) =>
        node.scrollIntoView({ block: 'center', behavior: 'instant' })
      );
    await shot(page, `批次取消-勾下一筆-${width}-文字200`);
    await page
      .locator('#appointment-batch-bar')
      .evaluate((node) =>
        node.scrollIntoView({ block: 'end', behavior: 'instant' })
      );
    await shot(page, `批次取消-條-${width}-文字200`);
  });
test('重試 320', async ({ page }) => {
  await start(page, 320, 200);
  await showPanel(page, 'overview');
  await page.route('**/v1/bookings/*/arrive', (route) =>
    route.fulfill({
      status: 503,
      json: { error: { code: 'SERVICE_UNAVAILABLE' } }
    })
  );
  await page
    .locator(
      '#today-list [data-appointment-card="appointment_1"] [data-appointment-action="arrive"]'
    )
    .click();
  await page.locator('.confirm-dialog[open] button').last().click();
  await expect(page.locator('#status .inline-retry')).toBeAttached();
  await shot(page, '重試-320-文字200');
});
test('側邊選單 1024', async ({ page }) => {
  await start(page, 1024, 200, { height: 768 });
  await showPanel(page, 'appointments-section');
  const links = page.locator(
    '.workspace-nav a:visible, .workspace-nav button:visible'
  );
  for (const [name, part] of [
    ['上段', 0],
    ['中段', 0.5],
    ['下段', 1]
  ]) {
    await links
      .nth(Math.round(((await links.count()) - 1) * part))
      .evaluate((node) =>
        node.scrollIntoView({ block: 'center', behavior: 'instant' })
      );
    await shot(page, `選單-1024-文字200-${name}`);
  }
});
