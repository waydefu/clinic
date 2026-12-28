// 整合 PR（W-20261228-train-a）的驗收截圖：同一份腳本拍 main 與整合分支。
// 畫面的今天固定在台北 2026-12-28 14:05，隔年的時段在 2027 年 1 月。姓名、電話、預約都是合成資料。
/* eslint-disable */
// @ts-nocheck
import { mkdirSync } from 'node:fs';
import process from 'node:process';
import { expect, test } from '../e2e/support/test';
import { serve, visit } from '../e2e/support/followup';
import { doubleText, settle } from '../e2e/support/text-size';
import {
  chooseCalendarSlot,
  login,
  settingsReady,
  showAllAppointments,
  showPanel,
  waitForScrollIdle
} from '../e2e/support/workbench';

const OUT = process.env.SHOT_DIR ?? 'test-results/train-a';
const BEFORE = process.env.SHOT_SIDE === 'before';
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
const THIS_YEAR = [
  row('appointment_1', '林淑芬', '0912345678', TODAY, '15:00', 'confirmed', {
    consultant: { consultantId: 'consultant_alpha' }
  }),
  row('appointment_2', '陳志豪', '0922187654', TODAY, '16:30', 'confirmed'),
  row(
    'appointment_3',
    '張雅婷',
    '0933456712',
    '2026-12-30',
    '10:00',
    'confirmed',
    {
      bookingKind: 'follow_up',
      consultant: { consultantId: 'consultant_beta' }
    }
  ),
  row(
    'appointment_4',
    '李俊傑',
    '0955667788',
    '2026-12-31',
    '14:00',
    'confirmed'
  )
];
const MIXED = [
  ...THIS_YEAR,
  // 醫師要他回診、沒有指定日期：「稍後再排期」。
  row('appointment_5', '黃怡君', '0966123987', TODAY, '10:00', 'completed', {
    followUp: { decision: 'required', dueAt: null, current: true }
  }),
  row(
    'appointment_6',
    '吳建宏',
    '0977345210',
    '2027-01-06',
    '10:30',
    'confirmed',
    {
      consultant: { consultantId: 'consultant_alpha' }
    }
  ),
  row(
    'appointment_7',
    '歐陽志明',
    '0988210345',
    '2027-01-08',
    '15:30',
    'confirmed',
    {
      bookingKind: 'follow_up'
    }
  )
];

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
async function theme(page, name) {
  await page.evaluate((x) => {
    document.documentElement.dataset.theme = x;
    // 主題選單的字也跟著換。
    for (const pick of document.querySelectorAll('select'))
      if ([...pick.options].some((option) => option.value === x))
        pick.value = x;
  }, THEMES[name]);
  await settle(page);
}
async function take(page, name, width, look, fullPage = false) {
  await page.mouse.move(-10, -10);
  const size = page.viewportSize();
  // 整頁：把視窗拉到和頁面一樣高再拍，底部選單才會在最下面，不蓋在清單中間。
  for (let again = 0; fullPage && again < 4; again += 1) {
    await settle(page);
    await page.setViewportSize({
      width: size.width,
      height: await page.evaluate(() =>
        Math.max(document.documentElement.scrollHeight, 700)
      )
    });
  }
  if (fullPage)
    await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }));
  await waitForScrollIdle(page);
  await settle(page);
  await page.screenshot({
    path: `${OUT}/${name}-${width}-${look}.png`,
    animations: 'disabled'
  });
  if (fullPage) await page.setViewportSize(size);
}

test.describe('建立預約，底部的條', () => {
  for (const width of BEFORE ? [320, 390] : [320, 390, 768, 1280])
    test(`${width}`, async ({ page }) => {
      const looks = !BEFORE && width === 390 ? Object.keys(THEMES) : ['淺色'];
      await start(page, width, width < 600 ? 844 : 900, { rows: [] });
      await showPanel(page, 'booking-section');
      await expect(page.locator('#booking-form')).toBeVisible();
      await page.locator('#booking-kind [value="initial"]').check();
      await expect(page.locator('#slots [data-sc-month]')).toBeVisible();
      /**
       * 捲到選好那一天的標題（寫著年份），和底部的條同時看得到。「已選：…」那一行在這一頁只給
       * 報讀用，畫面上看不見。
       */
      const both = async (name, picked) => {
        const line = page.locator(picked ? '#slots .sc-times-title' : '#slots');
        await line.evaluate((node) =>
          node.scrollIntoView({ block: 'center', behavior: 'instant' })
        );
        for (const look of looks) {
          await theme(page, look);
          await take(page, `建立預約-${name}`, width, look);
        }
        await theme(page, '淺色');
        if (!picked) return;
        const [a, b] = [
          await line.boundingBox(),
          await page.locator('#booking-dock').boundingBox()
        ];
        expect(a.y).toBeGreaterThan(0);
        expect(a.y + a.height).toBeLessThanOrEqual(b.y);
        console.log(
          'BAR',
          width,
          name,
          Math.round(b.height),
          await page.locator('#booking-slot-hint').innerText()
        );
      };
      await both('還沒選時間', false);
      await page.locator('#booking-name').fill('林淑芬');
      await page.locator('#booking-phone').fill('0912345678');
      await page.locator('#booking-birth-month').fill('5');
      await page.locator('#booking-birth-day').fill('20');
      await page.locator('#booking-nationality [value="domestic"]').check();
      await chooseCalendarSlot(page.locator('#slots'), NEXT_YEAR);
      await both('隔年時段還缺兩項', true);
      await page.locator('#booking-items [data-booking-item]').first().check();
      await page.locator('#booking-notice-channel [value="phone"]').check();
      await both('隔年時段都填好', true);
    });
});

// 自己看圖時多想到的：選好隔年的時段後把月曆翻回 12 月，標題跟著不見，畫面上就沒有年份了。
test('建立預約，選好隔年時段後翻回 12 月', async ({ page }) => {
  await start(page, 390, 844, { rows: [] });
  await showPanel(page, 'booking-section');
  await page.locator('#booking-kind [value="initial"]').check();
  await chooseCalendarSlot(page.locator('#slots'), NEXT_YEAR);
  await page.locator('#slots [data-sc-step="-1"]').click();
  await expect(page.locator('#slots .sc-month')).toHaveValue(/2026-12/);
  await page
    .locator('#slots')
    .evaluate((node) =>
      node.scrollIntoView({ block: 'start', behavior: 'instant' })
    );
  await take(page, '建立預約-選好隔年後翻回12月', 390, '淺色');
});

test.describe('找預約', () => {
  const list = async (page, width, rows) => {
    await start(page, width, 900, { rows });
    await showPanel(page, 'appointments-section');
    await showAllAppointments(page);
    await expect(
      page.locator('#appointments [data-appointment-card]')
    ).toHaveCount(rows.length);
  };
  for (const width of BEFORE
    ? [390, 768, 1024, 1280]
    : [390, 768, 1024, 1280, 1440])
    test(`甲 ${width}`, async ({ page }) => {
      await list(page, width, MIXED);
      const looks = !BEFORE && width === 1280 ? Object.keys(THEMES) : ['淺色'];
      for (const look of looks) {
        await theme(page, look);
        await take(page, '找預約-有隔年', width, look, true);
      }
      if (!(BEFORE ? [390] : [390, 1280]).includes(width)) return;
      await theme(page, '淺色');
      await doubleText(page);
      await take(page, '找預約-有隔年-文字200', width, '淺色', true);
    });
  for (const width of [768, 1280])
    test(`乙 ${width}`, async ({ page }) => {
      await list(page, width, THIS_YEAR);
      await take(page, '找預約-都是今年', width, '淺色', true);
    });
});

for (const width of [390, 1280])
  test(`登錄回診 ${width}`, async ({ page }) => {
    await start(page, width, width < 600 ? 844 : 900, {
      rows: [
        row(
          'appointment_a',
          '林淑芬',
          '0912345678',
          TODAY,
          '10:00',
          'completed'
        ),
        row(
          'appointment_b',
          '陳志豪',
          '0922187654',
          TODAY,
          '11:00',
          'completed'
        )
      ]
    });
    let release = () => {};
    let asked = false;
    const gate = new Promise((done) => (release = done));
    await page.route('**/v1/bookings/*/follow-up', async (route) => {
      asked = true;
      await gate;
      return route.fulfill({
        status: 409,
        json: {
          error: {
            code: 'CONFLICT',
            reason: 'FOLLOW_UP_ALREADY_SCHEDULED',
            message:
              '這位患者還有一筆回診預約沒處理，現在不能登錄這一次的回診指示。請先把那一筆完成看診、標記爽約或取消，再回來登錄。'
          }
        }
      });
    });
    await showPanel(page, 'follow-up-section');
    const item = (id) =>
      page.locator(`[data-followup-row="appointment_${id}"]`);
    const form = (id) =>
      page.locator(`[data-follow-up-form="appointment_${id}"]`);
    await item('a').getByRole('button', { name: '登錄回診' }).click();
    await form('a').locator('select[name="status"]').selectOption('required');
    await form('a').locator('select[name="wait"]').selectOption('30');
    await form('a').locator('.follow-up-submit button').last().click();
    await expect.poll(() => asked).toBe(true);
    await item('b').getByRole('button', { name: '登錄回診' }).click();
    await form('b').locator('select[name="status"]').selectOption('required');
    await form('b').locator('select[name="wait"]').selectOption('14');
    await expect(form('b').locator('[data-sc-month]')).toBeVisible();
    await take(page, '登錄回診-前一位還在存', width, '淺色', true);
    release();
    await expect(page.locator('#status')).toContainText(
      '還有一筆回診預約沒處理'
    );
    await take(page, '登錄回診-前一位被拒絕', width, '淺色', true);
    await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }));
    await take(page, '登錄回診-前一位被拒絕-一個畫面', width, '淺色');
  });

for (const width of [390, 1280])
  test(`營業時間 ${width}`, async ({ page }) => {
    await start(
      page,
      width,
      width < 600 ? 844 : 900,
      { rows: THIS_YEAR },
      'admin'
    );
    await page.route('**/v1/schedule/publish', (route) =>
      route.fulfill({
        status: 409,
        json: {
          error: {
            code: 'CONFLICT',
            reason: 'SCHEDULE_ORPHANS_APPOINTMENTS',
            message:
              '有 1 筆預約落在要關閉的時段（12/31 14:00），已到診的請先按完成，其他請先改期或取消。'
          }
        }
      })
    );
    await showPanel(page, 'schedule-section');
    await settingsReady(page);
    const add = page.locator('#date-exception-form button[type="submit"]');
    await page.locator('#exception-date').fill('2026-12-31');
    await page.locator('#exception-kind').selectOption('closed');
    await add.click();
    await page.locator('#publish-schedule').click();
    await page.getByRole('button', { name: '發布營業時間' }).click();
    await expect(page.locator('#schedule-publish-blocked')).toContainText(
      '12/31'
    );
    await take(page, '營業時間-發布被擋', width, '淺色', true);
    // 又改一段、時間填反沒存成，換頁再回來：原因還在。
    await page.locator('#exception-date').fill('2026-12-30');
    await page.locator('#exception-kind').selectOption('extra_open');
    await page.locator('#exception-start').fill('15:00');
    await page.locator('#exception-end').fill('14:00');
    await add.click();
    await expect(page.locator('#date-exception-form-status')).toContainText(
      '未加入草稿'
    );
    await showPanel(page, 'overview');
    await showPanel(page, 'schedule-section');
    await settle(page);
    await take(page, '營業時間-沒存成之後原因還在', width, '淺色', true);
    await page
      .locator('#schedule-dock')
      .evaluate((node) =>
        node.scrollIntoView({ block: 'center', behavior: 'instant' })
      );
    await take(page, '營業時間-沒存成之後原因還在-一個畫面', width, '淺色');
  });
