// PR 996 的驗收截圖（淡彩漸層字、回診頁手機版「更多」）：390 與 1280、三個主題。
// SHOT_SET=before 只拍預約頁（改前用 main 的版本跑）。資料與排法同 acceptance.spec.ts。
// 「結果列很長」那張（560 寬、文字 200%）借 calendar-pilot-correction.spec.ts 的同名測試拍。
/* eslint-disable */
// @ts-nocheck
import { mkdirSync } from 'node:fs';
import process from 'node:process';
import { expect, test } from '../e2e/support/test';
import { doubleText } from '../e2e/support/text-size';
import { reviewCard } from '../e2e/support/calendar-review';
import {
  STORAGE_KEY,
  chooseCalendarSlot,
  createBooking,
  login,
  openCard,
  openCardMore,
  settingsReady,
  showPanel,
  suppressDailyNotice,
  waitForScrollIdle
} from '../e2e/support/workbench';
import { NOW, api, bookings, iso, person, plus } from './acceptance-data';

const OUT = process.env.SHOT_DIR ?? 'test-results/acceptance';
mkdirSync(OUT, { recursive: true });
const THEMES = { light: '淺色', warm: '護眼', dark: '深色' };
const setTheme = (page, t) =>
  page.evaluate((x) => {
    document.documentElement.dataset.theme = x;
    for (const pick of document.querySelectorAll('select'))
      if ([...pick.options].some((o) => o.value === x)) pick.value = x;
  }, t);

async function shot(
  page,
  name,
  { themes = ['light'], dialog = false, keepFocus = false } = {}
) {
  await page.mouse.move(-10, -10);
  if (!keepFocus)
    await page.evaluate(() => {
      document.activeElement?.blur?.();
    });
  const base = page.viewportSize();
  if (!dialog)
    await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }));
  const native = !dialog && name.startsWith('預約頁');
  const tall = native
    ? 0
    : await page.evaluate((isDialog) => {
        // 電腦版左側選單自己會捲，比頁面長時也要整條拍到。
        const side = [...document.querySelectorAll('body *')]
          .filter(
            (n) =>
              n.getClientRects().length &&
              n.scrollHeight > n.clientHeight + 1 &&
              n.clientHeight > 300 &&
              getComputedStyle(n).overflowY !== 'visible'
          )
          .map((n) => n.scrollHeight + 16);
        if (!isDialog)
          return Math.max(document.documentElement.scrollHeight, ...side);
        const box = [
          ...document.querySelectorAll(
            'dialog[open],[role="dialog"],.confirm-dialog'
          )
        ].filter((n) => n.getClientRects().length);
        // 視窗裡面會捲的內容也要整段看得到。
        return Math.max(
          innerHeight,
          ...box.map(
            (n) =>
              Math.max(
                n.scrollHeight,
                ...[...n.querySelectorAll('*')]
                  .filter(
                    (c) =>
                      c.scrollHeight > c.clientHeight + 4 &&
                      /auto|scroll/.test(getComputedStyle(c).overflowY)
                  )
                  .map((c) => c.scrollHeight + 120)
              ) + 120
          )
        );
      }, dialog);
  await page.setViewportSize({
    width: base.width,
    height: Math.max(base.height, Math.ceil(tall))
  });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(350);
  // 完成頁會自己捲到結果：等它停了再回到最上面，頁首才不會拍在中間。
  if (native) {
    await waitForScrollIdle(page);
    await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }));
    await page.waitForTimeout(150);
    if ((await page.evaluate(() => scrollY)) !== 0)
      console.log('沒有回到最上面', name);
  }
  if (!dialog && !native) {
    const again = await page.evaluate(
      () => document.documentElement.scrollHeight
    );
    if (again > page.viewportSize().height) {
      await page.setViewportSize({
        width: base.width,
        height: Math.max(base.height, again)
      });
      await page.waitForTimeout(250);
    }
  }
  const over = await page.evaluate(
    () =>
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth
  );
  if (over > 0) console.log('橫向超出', name, base.width, over);
  for (const t of themes) {
    await setTheme(page, t);
    await page.waitForTimeout(250);
    await page.screenshot({
      path: `${OUT}/${name}-${base.width}-${THEMES[t]}.png`,
      fullPage: native,
      animations: 'disabled',
      caret: 'hide'
    });
  }
  await setTheme(page, 'light');
  await page.setViewportSize(base);
  await page.waitForTimeout(150);
}
const ALL = { themes: ['light', 'warm', 'dark'] };
const DIALOG = { dialog: true };

const booking = async (page, o = {}) => {
  await page.clock.setFixedTime(new Date(NOW));
  await api(page, o);
  await page.goto('/booking?internalTestBooking=1');
};
const ready = (page) =>
  expect(
    page
      .locator(
        '[data-booking-type="follow_up"], [data-booking-type="follow-up"]'
      )
      .first()
  ).toBeEnabled();
const toSlots = async (page) => {
  await page.locator('[data-booking-type="initial"]').click();
  await page.locator('#patient-services [data-service]').first().click();
  await expect(page.locator('[data-booking-step="2"]')).toBeVisible();
};
const toForm = async (page) => {
  await toSlots(page);
  await page.locator('[data-patient-slot]:not([disabled])').nth(1).click();
  await expect(page.locator('[data-booking-step="3"]')).toBeVisible();
};
const fill = async (page) => {
  await page.locator('#patient-name').fill('陳小安');
  await page.locator('#patient-phone').fill('0900000105');
  await page.locator('#patient-birth-month').fill('05');
  await page.locator('#patient-birth-day').fill('20');
  await page.locator('#patient-nationality-domestic').check();
  await page.locator('#synthetic-confirmation').check();
};
const lookup = async (page) => {
  await page.locator('#booking-management-open').click();
  await page.locator('#booking-lookup-phone').fill('0900000105');
  await page.locator('#booking-lookup-birth-month').fill('05');
  await page.locator('#booking-lookup-birth-day').fill('20');
  await page.locator('#booking-lookup-form button[type="submit"]').click();
};
const rescheduled = async (page) => {
  await booking(page, { returning: true });
  await ready(page);
  await lookup(page);
  await page.locator('[data-return-book]').click();
  await expect(page.locator('#booking-management-dialog')).toBeHidden();
  // 當天的不能自己改，選後面的日子。
  await page.locator('[data-slot-date]:not([disabled])').nth(4).click();
  await page.locator('[data-patient-slot]:not([disabled])').nth(1).click();
  await page.locator('#confirm-patient-booking').click();
  await expect(page.locator('#booking-result')).toContainText(/年/);
  await page.locator('#booking-result-manage').click();
  await page.locator('[data-managed-reschedule]').click();
  await page.locator('[data-target-slot]').nth(2).click();
  await page.getByRole('button', { name: '確認改期' }).click();
  await expect(page.locator('#booking-complete-heading')).toHaveText(
    '預約已改期'
  );
  await page.locator('#booking-management-close').click();
};

const staff = async (page, role, o = {}) => {
  await page.clock.setFixedTime(new Date(NOW));
  await api(page, o);
  await login(page, role, { path: '/staff?internalTestBooking=1' });
  await page.waitForTimeout(500);
};
const go = async (page, id) => {
  await showPanel(page, id);
  await settingsReady(page);
  await waitForScrollIdle(page);
  await page.waitForTimeout(400);
};

const B = {
  sourceVersion: 1,
  expectedVersion: 0,
  validationErrors: [],
  createdAt: iso('2027-01-06', '09:20'),
  appointmentId: null,
  before: null,
  status: 'pending',
  startsAt: null,
  endsAt: null
};
const at = (day, time) => ({
  startsAt: iso(day, time),
  endsAt: plus(iso(day, time), 30)
});
// 和工作臺同一位客人、同一筆預約；伺服器會附上診所登記的姓名。
const moved = bookings().find(
  (row) => row.startsAt === iso('2027-01-08', '16:00')
);
const LIST = () => [
  {
    ...B,
    candidateId: 'c1',
    kind: 'update_appointment',
    displayLabel: '診所預約',
    appointmentId: moved.appointmentId,
    changedFields: ['startsAt', 'endsAt'],
    appointmentPatientName: moved.patient.name,
    ...at('2027-01-09', '14:30'),
    before: {
      kind: 'appointment',
      displayLabel: '診所預約',
      startsAt: moved.startsAt,
      endsAt: moved.endsAt
    }
  },
  {
    ...B,
    candidateId: 'c2',
    kind: 'create_block',
    displayLabel: '忙碌：會議',
    ...at('2027-01-08', '12:30')
  },
  {
    ...B,
    candidateId: 'c3',
    kind: 'invalid_format',
    displayLabel: '格式需修正',
    validationErrors: ['title_format_invalid', 'busy_reason_unknown'],
    ...at('2027-01-13', '14:00')
  }
];
async function review(page, list, patients = [], hold = false) {
  const r = { list };
  await page.clock.setFixedTime(new Date(NOW));
  await suppressDailyNotice(page);
  await page.addInitScript(() => {
    sessionStorage.setItem('calPilotCsrf', 'csrf_test_token');
    sessionStorage.setItem('calPilotRole', 'front_desk');
  });
  await page.route(
    (u) => u.hostname !== '127.0.0.1',
    (x) => x.abort()
  );
  await page.route('**/v1/**', (route) => {
    const p = new URL(route.request().url()).pathname,
      m = route.request().method(),
      j = (json, status = 200) => route.fulfill({ status, json });
    if (p === '/v1/calendar-session/me')
      return j({ actorId: 'opaque_server_staff', actorRole: 'front_desk' });
    if (p === '/v1/calendar-session/client-config')
      return j({
        apiKey: 'test-api-key',
        authDomain: 'example.invalid',
        projectId: 'test-project',
        appId: 'test-app-id'
      });
    if (p === '/v1/calendar/status')
      return j({
        health: 'healthy',
        activeSource: null,
        lastSuccessfulSyncAt: iso('2027-01-06', '14:00'),
        nextScheduledSyncAt: iso('2027-01-06', '14:10'),
        pendingCandidateCount: r.list.length,
        conflictCount: 0,
        expiresAt: iso('2027-02-05', '14:00')
      });
    if (p === '/v1/calendar/candidates' && m === 'GET')
      return hold ? undefined : j(r.list);
    const d = /^\/v1\/calendar\/candidates\/([^/]+)\/[a-z]+$/.exec(p);
    if (d && m === 'POST') {
      r.list = r.list.filter((c) => c.candidateId !== d[1]);
      return j({ candidate: {}, projection: null });
    }
    if (/delivery-failures|takeover-notices/.test(p))
      return j({ items: [], truncated: false });
    if (p === '/v1/calendar/availability')
      return j({
        generatedAt: iso('2027-01-06', '14:00'),
        sourceVersion: 1,
        blocks: []
      });
    if (p === '/v1/calendar/synthetic-patients') return j(patients);
    return j({ error: { code: 'NOT_FOUND' } }, 404);
  });
  await page.goto('/staff?calendarPilot=1');
  if (!hold) await expect(page.locator('[data-candidates]')).toBeAttached();
  await page.waitForTimeout(700);
}

test.use({ deviceScaleFactor: 2 });
const AFTER = process.env.SHOT_SET !== 'before';
for (const [width, height] of [
  [390, 844],
  [1280, 800]
])
  test.describe(`${width}`, () => {
    test.use({ viewport: { width, height } });

    test('預約頁', async ({ page }) => {
      await booking(page);
      await ready(page);
      await shot(page, '預約頁-第一步', ALL);
      await toSlots(page);
      await shot(page, '預約頁-第二步', ALL);
      await page.locator('[data-patient-slot]:not([disabled])').nth(1).click();
      await expect(page.locator('[data-booking-step="3"]')).toBeVisible();
      await fill(page);
      await shot(page, '預約頁-第三步', ALL);
      await page.locator('#confirm-patient-booking').click();
      await expect(page.locator('#booking-result')).toContainText(/年/);
      await shot(page, '預約頁-完成頁', ALL);
    });
    if (!AFTER) return;
    test('工作臺', async ({ page }) => {
      await staff(page, 'front');
      await shot(page, '工作臺-今天', ALL);
      await go(page, 'week-section');
      await shot(page, '工作臺-本週', ALL);
      await go(page, 'follow-up-section');
      await expect(
        page.locator('#contact-list .contact-row').first()
      ).toBeVisible();
      await shot(
        page,
        width < 768 ? '工作臺-回診-更多收起' : '工作臺-回診',
        ALL
      );
      if (width >= 768) return;
      await more(page, true);
      await shot(page, '工作臺-回診-更多打開有約回診', ALL);
      await page.keyboard.press('Escape');
      await more(page, false);
      await shot(page, '工作臺-回診-更多打開沒有約回診', ALL);
    });
    test('日曆審核', async ({ page }) => {
      await review(page, LIST());
      await expect(page.locator('[data-candidates] > li')).toHaveCount(3);
      await shot(page, '日曆審核-清單', ALL);
      await reviewCard(page, '格式需修正')
        .getByRole('button', { name: '客人預約' })
        .click();
      await expect(page.locator('dialog.cp-dialog[open]')).toBeVisible();
      await page.waitForTimeout(300);
      await shot(page, '日曆審核-步驟單', { ...ALL, ...DIALOG });
    });
  });

/** 打開「更多」：有「約回診」的那一位，或沒有的那一位。 */
async function more(page, withBook) {
  const rows = page.locator('#contact-list .contact-row');
  const book = page.locator('[data-contact-outcome="book"]');
  const row = rows
    .filter({ has: page.locator('.appt-more') })
    .filter(withBook ? { has: book } : { hasNot: book })
    .first();
  await row.locator('.appt-more > summary').click();
  await waitForScrollIdle(page);
  await page.waitForTimeout(300);
}
if (AFTER) {
  test('回診 放大 390', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await staff(page, 'front');
    await go(page, 'follow-up-section');
    await expect(
      page.locator('#contact-list .contact-row').first()
    ).toBeVisible();
    await doubleText(page);
    await more(page, true);
    await shot(page, '工作臺-回診-更多打開文字放大200%', ALL);
  });
}
