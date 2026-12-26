// 給沒看過程式的人驗收的整套畫面：預約頁、工作臺、日曆審核，手機 375 與電腦 1280。
// 工作臺與日曆審核先把視窗拉到整頁的高度再拍（固定在底部的列才會在頁尾，不會蓋在中間）；
// 預約頁的第一步高度跟著視窗走，拉高會多出空白，所以照原本的視窗拍整頁。
// 後面的 compose.py 把長邊縮到 2000px 以內，太長的分段。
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

for (const [width, height] of [
  [375, 812],
  [1280, 800]
])
  test.describe(`${width}`, () => {
    test.use({ viewport: { width, height } });

    test('預約頁 流程', async ({ page }) => {
      await booking(page);
      await ready(page);
      await shot(page, '預約頁-第一步', ALL);
      await toSlots(page);
      await shot(page, '預約頁-第二步有時段', ALL);
      await page.locator('[data-patient-slot]:not([disabled])').nth(1).click();
      await expect(page.locator('[data-booking-step="3"]')).toBeVisible();
      await shot(page, '預約頁-第三步空白', ALL);
      await page.locator('#confirm-patient-booking').click();
      await expect(page.locator('#patient-name-error')).toBeVisible();
      await shot(page, '預約頁-第三步漏填', ALL);
      await fill(page);
      await page.locator('#confirm-patient-booking').click();
      await expect(page.locator('#booking-result')).toContainText(/年/);
      await shot(page, '預約頁-完成頁', ALL);
    });
    test('預約頁 電話填 123', async ({ page }) => {
      await booking(page);
      await toForm(page);
      await fill(page);
      const phone = page.locator('#patient-phone');
      await phone.click();
      await phone.fill('');
      await phone.pressSequentially('123');
      await expect(phone).toBeFocused();
      const submit = page.locator('#confirm-patient-booking');
      // 照真人的按法：移過去、按下、放開，中間不替他重新瞄準。
      await submit.scrollIntoViewIfNeeded();
      await waitForScrollIdle(page);
      await expect(phone).toBeFocused();
      const box = await submit.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.waitForTimeout(80);
      await page.mouse.up();
      await page.waitForTimeout(1200);
      console.log(
        '電話填 123',
        width,
        await page.evaluate(() => [
          document.activeElement?.id,
          document.querySelector('#patient-phone-error')?.textContent.trim(),
          document.querySelector('#patient-submit-status')?.textContent.trim()
        ])
      );
      await shot(page, '預約頁-第三步電話填123按送出', { keepFocus: true });
    });
    // 選好時段、還沒送出，那個時段就被約走：上下兩處都要說沒有時段。
    test('預約頁 時段不見了', async ({ page }) => {
      const o: any = {};
      await booking(page, o);
      await toForm(page);
      o.noSlots = true;
      await page.evaluate(() =>
        window.dispatchEvent(
          new StorageEvent('storage', {
            key: 'beauessence_synthetic_online_preview_v7'
          })
        )
      );
      await expect(page.locator('#booking-slot-gone')).toBeVisible({
        timeout: 20000
      });
      await shot(page, '預約頁-第三步時段不見了', ALL);
    });
    test('預約頁 沒有時段', async ({ page }) => {
      await booking(page, { noSlots: true });
      await toSlots(page);
      await shot(page, '預約頁-第二步沒有時段');
    });
    test('預約頁 讀不到時段', async ({ page }) => {
      const o: any = {};
      await booking(page, o);
      await ready(page);
      await toSlots(page);
      o.fail = ['/v1/'];
      await page.evaluate(() => {
        for (const key of Object.keys(localStorage).concat(
          'beauessence_synthetic_online_preview_v7'
        ))
          window.dispatchEvent(new StorageEvent('storage', { key }));
      });
      await expect(page.locator('#patient-read-status')).toContainText(
        '讀不到',
        { timeout: 20000 }
      );
      await shot(page, '預約頁-第二步讀不到時段');
    });
    test('預約頁 送出不確定', async ({ page }) => {
      await booking(page, {
        postFail: { status: 503, error: { code: 'SERVICE_UNAVAILABLE' } }
      });
      await toForm(page);
      await fill(page);
      await page.locator('#confirm-patient-booking').click();
      await expect(page.locator('#patient-submit-status')).toContainText(
        '還不確定有沒有約成'
      );
      await page.waitForTimeout(900);
      await shot(page, '預約頁-第三步送出不確定');
    });
    test('預約頁 查詢', async ({ page }) => {
      await booking(page);
      await ready(page);
      await lookup(page);
      await expect(page.locator('.booking-lookup-card')).toBeVisible();
      await shot(page, '預約頁-查詢找到', DIALOG);
      await page.locator('[data-managed-cancel]').click();
      await expect(page.locator('.confirm-dialog')).toBeVisible();
      await shot(page, '預約頁-取消確認', DIALOG);
      await page.getByRole('button', { name: '保留預約' }).click();
      await expect(page.locator('.confirm-dialog')).toBeHidden();
      await page.locator('[data-managed-reschedule]').click();
      await expect(page.locator('[data-target-slot]').first()).toBeVisible();
      await shot(page, '預約頁-改期選時段', DIALOG);
      await page.locator('[data-target-slot]').nth(2).click();
      await expect(page.locator('.confirm-dialog')).toBeVisible();
      await shot(page, '預約頁-改期確認', DIALOG);
    });
    // 約好回診、再自己改到別天：完成頁寫的是改到的時間。
    test('預約頁 改期完成', async ({ page }) => {
      await rescheduled(page);
      await shot(page, '預約頁-改期完成', ALL);
    });
    test('預約頁 查詢找不到', async ({ page }) => {
      await booking(page, { notFound: true });
      await ready(page);
      await lookup(page);
      await expect(page.locator('#booking-lookup-status')).toContainText(
        /查|找/
      );
      await page.waitForTimeout(400);
      await expect(page.locator('#booking-lookup-status')).not.toContainText(
        '正在'
      );
      await shot(page, '預約頁-查詢找不到', DIALOG);
    });

    test('工作臺 今天', async ({ page }) => {
      await staff(page, 'front');
      await shot(page, '工作臺今天頁-已結束收起', ALL);
      await page.locator('[data-ended] > summary').click();
      await shot(page, '工作臺今天頁-已結束展開');
    });
    test('工作臺 到診確認', async ({ page }) => {
      await staff(page, 'front');
      await page.getByRole('button', { name: /^到診/ }).first().click();
      await expect(page.locator('.confirm-dialog')).toBeVisible();
      await shot(page, '工作臺今天頁-按了到診', DIALOG);
    });
    test('工作臺 爽約', async ({ page }) => {
      await staff(page, 'front', { noShow: true });
      await page.locator('[data-ended] > summary').click();
      await shot(page, '工作臺今天頁-有爽約');
    });
    test('工作臺 沒有預約', async ({ page }) => {
      await staff(page, 'front', { empty: true });
      await shot(page, '工作臺今天頁-沒有預約', ALL);
    });
    test('工作臺 卡片', async ({ page }) => {
      await staff(page, 'admin', { noShow: true });
      await go(page, 'appointments-section');
      await shot(page, '工作臺找預約-清單', ALL);
      // 勾一筆：那一格填色，「全選這一頁」是只選了一部分。
      const pick = page.locator('#appointments .row-select').first();
      await pick.check();
      await page.waitForTimeout(300);
      await shot(page, '工作臺找預約-勾了一筆', ALL);
      await pick.uncheck();
      await page.locator('#appointment-search').fill('陳小安');
      await page.waitForTimeout(600);
      const c = page
        .locator('#appointments [data-appointment-card]')
        .filter({ hasText: '陳小安' })
        .filter({ hasText: '14:30' });
      await openCard(c);
      await waitForScrollIdle(page);
      await shot(page, '工作臺預約卡片-一般');
      await openCardMore(c);
      await shot(page, '工作臺預約卡片-更多打開');
      await c.locator('[data-card-reschedule]').click();
      await expect(
        c.locator('[data-reschedule-form] [data-sc-month]')
      ).toBeVisible();
      await waitForScrollIdle(page);
      await shot(page, '工作臺預約卡片-改期', ALL);
      // 選好日期與時間，還沒按送出。
      await c
        .locator('[data-reschedule-form] [data-slot-day="2027-01-08"]')
        .click();
      await waitForScrollIdle(page);
      await shot(page, '工作臺預約卡片-改期選了日期', ALL);
      await c.getByRole('button', { name: '不改期' }).click();
      await c.getByRole('button', { name: '取消預約' }).click();
      await waitForScrollIdle(page);
      await page.waitForTimeout(300);
      await shot(page, '工作臺預約卡片-取消', {
        ...ALL,
        dialog:
          (await page.locator('dialog[open], .confirm-dialog').count()) > 0
      });
    });
    test('工作臺 回診', async ({ page }) => {
      await staff(page, 'front');
      await go(page, 'follow-up-section');
      await expect(
        page.locator('#contact-list .contact-row').first()
      ).toBeVisible();
      await shot(page, '工作臺回診頁-有名單', ALL);
      const rare = page.locator('#contact-list .appt-more > summary');
      if ((await rare.count()) > 0) {
        await rare.first().click();
        await waitForScrollIdle(page);
        await shot(page, '工作臺回診頁-更多打開', ALL);
        await page.keyboard.press('Escape');
      }
      const later = page.locator('[data-contact-later]');
      await later.locator('summary').first().click();
      await expect(later.locator('.contact-row').first()).toBeVisible();
      await shot(page, '工作臺回診頁-之後才要打的打開');
    });
    test('工作臺 回診完成', async ({ page }) => {
      await staff(page, 'front', { contactsDone: true });
      await go(page, 'follow-up-section');
      await expect(page.getByText('回診都追完了')).toBeVisible();
      await shot(page, '工作臺回診頁-全部完成', ALL);
    });
    test('工作臺 本週', async ({ page }) => {
      await staff(page, 'front');
      await go(page, 'week-section');
      await shot(page, '工作臺本週頁-本週', ALL);
    });
    test('工作臺 建立選日期', async ({ page }) => {
      await staff(page, 'front');
      await go(page, 'booking-section');
      await expect(page.locator('#slots [data-sc-month]')).toBeVisible();
      for (const [kind, day, name] of [
        ['initial', '2027-01-08', '選初診1月8日'],
        ['follow_up', '2027-01-09', '選回診1月9日']
      ]) {
        await page.locator(`#booking-kind [value="${kind}"]`).check();
        // 選了回診要先說客人在不在系統裡，月曆才出來。
        if (kind === 'follow_up')
          await page
            .getByRole('radio', { name: '沒有，系統上線前來過' })
            .check();
        await page.locator(`#slots [data-slot-day="${day}"]`).click();
        await expect(
          page.locator('#slots [data-select-slot]').first()
        ).toBeVisible();
        await waitForScrollIdle(page);
        await shot(page, `工作臺建立預約-${name}`);
      }
    });
    // 選了時間，其他都還沒填：下面那一列要說還缺什麼。
    test('工作臺 建立只選時間', async ({ page }) => {
      await staff(page, 'front');
      await go(page, 'booking-section');
      await expect(page.locator('#slots [data-sc-month]')).toBeVisible();
      await shot(page, '工作臺建立預約-什麼都沒填');
      await page.locator('#booking-kind [value="initial"]').check();
      await chooseCalendarSlot(page.locator('#slots'));
      await waitForScrollIdle(page);
      await shot(page, '工作臺建立預約-只選了時間');
      await page.locator('#booking-form button[type="submit"]').click();
      await expect(page.getByText(/還缺 \d+ 項/).first()).toBeVisible();
      await waitForScrollIdle(page);
      await shot(page, '工作臺建立預約-漏填按了建立', ALL);
    });
    test('工作臺 建立', async ({ page }) => {
      await staff(page, 'front');
      await go(page, 'booking-section');
      await expect(page.locator('#slots [data-sc-month]')).toBeVisible();
      await page.locator('#booking-name').fill('游雅琪');
      await page.locator('#booking-phone').fill('0900000199');
      await page.locator('#booking-birth-month').fill('05');
      await page.locator('#booking-birth-day').fill('20');
      await page.locator('#booking-nationality [value="domestic"]').check();
      await page
        .locator('#booking-notice-channel [value="front_desk"]')
        .check();
      await page.locator('#booking-kind [value="initial"]').check();
      await page.locator('#booking-items [data-booking-item]').first().check();
      await chooseCalendarSlot(page.locator('#slots'));
      await waitForScrollIdle(page);
      await shot(page, '工作臺建立預約-填寫');
      await page.locator('#booking-form button[type="submit"]').click();
      await expect(page.locator('#booking-done')).toContainText('約好了');
      await waitForScrollIdle(page);
      await shot(page, '工作臺建立預約-完成');
    });
    test('工作臺 讀不到', async ({ page }) => {
      const o: any = {};
      await staff(page, 'front', o);
      o.fail = ['/v1/'];
      await page.getByRole('button', { name: '重新整理資料' }).first().click();
      await expect(page.locator('.sync-line.is-failed')).toBeVisible();
      await shot(page, '工作臺今天頁-讀不到資料');
    });
    test('工作臺 商務', async ({ page }) => {
      await page.clock.setFixedTime(new Date(NOW));
      await suppressDailyNotice(page);
      await api(page);
      await page.addInitScript(() => {
        sessionStorage.setItem('calPilotCsrf', 'csrf_synthetic_test');
        sessionStorage.setItem('calPilotRole', 'manager');
      });
      await page.route(
        (u) => u.hostname !== '127.0.0.1',
        (r) => r.abort()
      );
      await page.route('**/v1/**', (route) => {
        const u = new URL(route.request().url()),
          p = u.pathname,
          j = (json, status = 200) => route.fulfill({ status, json });
        if (p.endsWith('/client-config'))
          return j({
            apiKey: 'synthetic-browser-test-key',
            authDomain: 'example.invalid',
            projectId: 'synthetic',
            appId: '1:0:web:synthetic'
          });
        if (p.endsWith('/calendar-session/me'))
          return j({ actorId: 'opaque_business_staff', actorRole: 'manager' });
        const scope = {
          policyVersion: 'BD-POLICY-2026-09-29',
          scope: 'internal_synthetic'
        };
        if (p.endsWith('/monthly-usage'))
          return j({
            ...scope,
            month: u.searchParams.get('month') ?? '2026-12',
            timeZone: 'Asia/Taipei',
            // 這個月還沒過完：伺服器會回部分完整，月底後 5 天才定案。
            completeness: 'partial',
            lockedAt: '2027-02-05T16:00:00.000Z',
            uniqueStaffUsers: 3,
            bookingCreatedCount: 41,
            // 伺服器只有資料完整時才判斷有沒有使用。
            usageClassification: 'insufficient_evidence',
            maintenanceFeeTwd: null
          });
        if (p.endsWith('/milestones'))
          return j({
            ...scope,
            revision: 7,
            trial: {
              status: 'ended',
              startDate: '2026-11-01',
              endExclusiveDate: '2026-12-01'
            },
            formalLaunch: { status: 'awaiting_acknowledgement' },
            // 還沒確認上線時，伺服器後面三項只會回這樣。
            formalOperation: { status: 'not_started' },
            finalPayment: { status: 'blocked' },
            maintenance: { status: 'not_started' }
          });
        if (p.endsWith('/pending-deletion')) return j({ patients: [] });
        if (p.endsWith('/exports')) return j({ exports: [] });
        return route.fallback();
      });
      await page.goto('/staff?internalTestBooking=1#business-section');
      await expect(page.locator('#business-section')).toContainText('月用量');
      await expect(page.locator('#business-availability')).toHaveText('');
      await page.waitForTimeout(600);
      await shot(page, '工作臺商務頁-用量與匯出');
      await page.getByRole('button', { name: '驗收', exact: true }).click();
      await page.waitForTimeout(300);
      await shot(page, '工作臺商務頁-驗收');
    });

    // 主管才看得到的設定頁。
    test('工作臺 設定', async ({ page }) => {
      await staff(page, 'admin');
      await go(page, 'schedule-section');
      await shot(page, '工作臺營業時間頁-一般', ALL);
      await go(page, 'accounts-section');
      await shot(page, '工作臺人員與權限頁-一般', ALL);
    });
    // 個管還沒接後端，只有純合成的工作臺看得到：先建一筆，再補幾位看完診的。
    test('工作臺 個管', async ({ page }) => {
      await page.clock.setFixedTime(new Date(NOW));
      await login(page, 'admin');
      await createBooking(page, {
        name: person(5).name,
        phone: person(5).phone
      });
      await page.evaluate(
        ({ key, people }) => {
          const state = JSON.parse(localStorage.getItem(key));
          const visit = state.appointments[0];
          const who = state.patients.find((row) => row.id === visit.patientId);
          state.appointments = people.map(({ startsAt, kind }, i) => ({
            ...visit,
            id: `appointment_case_${i}`,
            patientId: `patient_case_${i}`,
            slotId: `slot_case_${i}`,
            startsAt,
            bookingKind: kind,
            status: 'completed',
            arrivedAt: startsAt,
            completedAt: startsAt
          }));
          state.patients = people.map(({ name, phone }, i) => ({
            ...who,
            id: `patient_case_${i}`,
            name,
            phone
          }));
          state.caseAssignments = [
            {
              id: 'case_assignment_2',
              appointmentId: 'appointment_case_2',
              patientId: 'patient_case_2',
              managerId: 'manager_test_002',
              status: 'active',
              assignedAt: people[2].startsAt,
              assignedBy: 'staff_admin',
              ruleVersion: 'synthetic-v1'
            }
          ];
          localStorage.setItem(key, JSON.stringify(state));
        },
        {
          key: STORAGE_KEY,
          people: [
            ['2027-01-06', '12:15', 'follow_up'],
            ['2027-01-06', '12:30', 'initial'],
            ['2027-01-05', '15:30', 'initial'],
            ['2027-01-02', '13:30', 'initial']
          ].map(([day, time, kind], i) => ({
            ...person(i),
            startsAt: iso(day, time),
            kind
          }))
        }
      );
      await page.reload();
      await go(page, 'case-section');
      await expect(page.locator('[data-case-row]')).toHaveCount(4);
      await shot(page, '工作臺個管頁-一般', ALL);
    });
    // 資料還沒回來的那幾秒：讀取一直不回。
    test('預約頁 載入中', async ({ page }) => {
      await booking(page, { slotsHold: true });
      await page.waitForTimeout(800);
      await shot(page, '預約頁-載入中', ALL);
      await page.locator('#patient-services [data-service]').first().click();
      await page.waitForTimeout(300);
      await shot(page, '預約頁-載入中先選了項目');
    });
    test('工作臺 載入中', async ({ page }) => {
      await staff(page, 'front');
      await page.route('**/v1/**', () => {});
      await page.reload();
      await page.waitForTimeout(800);
      await shot(page, '工作臺今天頁-載入中', ALL);
    });
    test('日曆審核 載入中', async ({ page }) => {
      await review(page, [], [], true);
      await shot(page, '日曆審核-載入中', ALL);
    });

    test('日曆審核 清單', async ({ page }) => {
      await review(page, LIST());
      await expect(page.locator('[data-candidates] > li')).toHaveCount(3);
      await shot(page, '日曆審核-待審清單', ALL);
      for (const [card, button] of [
        [moved.patient.name, '保留診所的時間'],
        [moved.patient.name, '採用 Google 的時間'],
        ['忙碌：會議', '不新增忙碌時段']
      ]) {
        await reviewCard(page, card)
          .getByRole('button', { name: button })
          .click();
        await expect(page.locator('dialog.cp-dialog[open]')).toBeVisible();
        await shot(page, `日曆審核-按了${button.replaceAll(' ', '')}`, {
          ...DIALOG,
          ...(button === '保留診所的時間' ? ALL : {})
        });
        await page.getByRole('button', { name: '返回，不處理' }).click();
        await expect(page.locator('dialog.cp-dialog[open]')).toHaveCount(0);
      }
      // 看不懂的事件：三個選項各開一張步驟單。其他狀態在 calendar-steps.mjs。
      const dialog = page.locator('dialog.cp-dialog[open]');
      for (const kind of ['客人預約', '都不是', '忙碌']) {
        await reviewCard(page, '格式需修正')
          .getByRole('button', { name: kind })
          .click();
        await expect(dialog).toBeVisible();
        await page.waitForTimeout(300);
        await shot(page, `日曆審核-按了${kind}`, DIALOG);
        if (kind === '忙碌') break;
        await page.keyboard.press('Escape');
        await expect(dialog).toHaveCount(0);
      }
      await dialog.getByRole('button', { name: '設成忙碌時段' }).click();
      await expect(dialog.getByRole('alert')).toHaveText('請選原因。');
      await shot(page, '日曆審核-沒選原因就送出', DIALOG);
      await page.keyboard.press('Escape');
      await expect(page.locator('dialog.cp-dialog[open]')).toHaveCount(0);
      // 「新增忙碌時段」沒有確認視窗，按了就直接新增：拍按完之後的樣子。
      await reviewCard(page, '忙碌：會議')
        .getByRole('button', { name: '新增忙碌時段', exact: true })
        .click();
      await expect(page.locator('[data-candidates] > li')).toHaveCount(2);
      await page.waitForTimeout(300);
      await shot(page, '日曆審核-處理一筆之後');
    });
    // 有客人名單、也讀得到已約時段：同一張卡可以補成預約或忙碌。
    test('日曆審核 有客人名單', async ({ page }) => {
      await review(page, LIST().slice(2), [{ patientCode: 'A17' }]);
      await expect(page.locator('[data-candidates] > li')).toHaveCount(1);
      await shot(page, '日曆審核-有客人名單的看不懂事件');
      await page.getByRole('button', { name: '客人預約' }).click();
      await page.getByRole('button', { name: '補上資料' }).click();
      await expect(
        page.getByRole('dialog', { name: '補上資料' })
      ).toBeVisible();
      await shot(page, '日曆審核-按了補上資料', DIALOG);
    });
    // 最後一筆處理完：綠色提示和「目前沒有要確認的」同時在。
    test('日曆審核 處理完最後一筆', async ({ page }) => {
      await review(page, LIST().slice(1, 2));
      await reviewCard(page, '忙碌：會議')
        .getByRole('button', { name: '新增忙碌時段', exact: true })
        .click();
      await expect(page.locator('[data-candidates] > li')).toHaveCount(0);
      await expect(page.locator('[data-lead][data-clear]')).toBeVisible();
      await page.waitForTimeout(300);
      await shot(page, '日曆審核-處理完最後一筆', ALL);
    });
    test('日曆審核 沒有待審', async ({ page }) => {
      await review(page, []);
      await shot(page, '日曆審核-沒有待審', ALL);
    });
    // Google 上的忙碌還沒按「新增忙碌時段」就被刪掉：診所從來沒有擋過這一段。
    test('日曆審核 沒加過的忙碌被刪', async ({ page }) => {
      const gone = at('2027-01-08', '12:30');
      await review(page, [
        {
          ...B,
          candidateId: 'c4',
          kind: 'release_block',
          displayLabel: '忙碌：會議',
          ...gone,
          before: { kind: 'busy', displayLabel: '忙碌：會議', ...gone }
        }
      ]);
      await expect(page.locator('[data-candidates] > li')).toHaveCount(1);
      await shot(page, '日曆審核-沒加過的忙碌被刪');
      await page.getByRole('button', { name: '標記已處理' }).click();
      await expect(page.locator('dialog.cp-dialog[open]')).toBeVisible();
      await shot(page, '日曆審核-沒加過的忙碌被刪按了標記已處理', DIALOG);
    });
    test('日曆審核 讀不到診所時間', async ({ page }) => {
      await review(page, [{ ...LIST()[0], before: null }]);
      await expect(page.getByText('現在讀不到時間')).toBeVisible();
      await shot(page, '日曆審核-讀不到診所時間');
      for (const button of ['保留診所的時間', '採用 Google 的時間']) {
        await reviewCard(page, moved.patient.name)
          .getByRole('button', { name: button })
          .click();
        await expect(page.locator('dialog.cp-dialog[open]')).toBeVisible();
        await shot(
          page,
          `日曆審核-讀不到診所時間按了${button.replaceAll(' ', '')}`,
          DIALOG
        );
        await page.getByRole('button', { name: '返回，不處理' }).click();
        await expect(page.locator('dialog.cp-dialog[open]')).toHaveCount(0);
      }
    });
  });

for (const width of [1280, 1024])
  test(`預約頁 放大 ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await booking(page);
    await ready(page);
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '200%';
    });
    await page.waitForTimeout(400);
    await shot(page, '預約頁-第一步文字放大200%');
  });

// 手機把字放大兩倍：第二、三步與完成頁。
test('預約頁 放大 375', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await booking(page);
  await ready(page);
  await doubleText(page);
  await toSlots(page);
  await shot(page, '預約頁-第二步文字放大200%');
  await page.locator('[data-patient-slot]:not([disabled])').nth(1).click();
  await expect(page.locator('[data-booking-step="3"]')).toBeVisible();
  await shot(page, '預約頁-第三步文字放大200%');
  await page.locator('#confirm-patient-booking').click();
  await expect(page.locator('#patient-name-error')).toBeVisible();
  await shot(page, '預約頁-第三步漏填文字放大200%');
  await fill(page);
  await page.locator('#confirm-patient-booking').click();
  await expect(page.locator('#booking-result')).toContainText(/年/);
  await shot(page, '預約頁-完成頁文字放大200%');
});

// 電腦把字放大兩倍：回診頁與找預約。
test('工作臺 放大 1280', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await staff(page, 'front');
  await doubleText(page);
  await shot(page, '工作臺今天頁-文字放大200%');
  await go(page, 'follow-up-section');
  await expect(
    page.locator('#contact-list .contact-row').first()
  ).toBeVisible();
  await shot(page, '工作臺回診頁-文字放大200%');
  await go(page, 'appointments-section');
  await shot(page, '工作臺找預約-文字放大200%');
});

// 手機把字放大兩倍：日曆審核的清單、確認框與補資料的表單。
test('日曆審核 放大 375', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await review(page, LIST());
  await expect(page.locator('[data-candidates] > li')).toHaveCount(3);
  await doubleText(page);
  await page.waitForTimeout(300);
  await shot(page, '日曆審核-待審清單文字放大200%');
  await reviewCard(page, moved.patient.name)
    .getByRole('button', { name: '採用 Google 的時間' })
    .click();
  await shot(page, '日曆審核-按了採用Google的時間文字放大200%', DIALOG);
  await page.getByRole('button', { name: '返回，不處理' }).click();
  await reviewCard(page, '格式需修正')
    .getByRole('button', { name: '忙碌' })
    .click();
  const dialog = page.locator('dialog.cp-dialog[open]');
  await dialog.getByRole('button', { name: '設成忙碌時段' }).click();
  await expect(dialog.getByRole('alert')).toHaveText('請選原因。');
  await shot(page, '日曆審核-沒選原因就送出文字放大200%', DIALOG);
});

// 沒有事情要處理的三個畫面與兩個完成畫面：最窄的手機，以及手機把字放大兩倍。
for (const [width, height, big] of [
  [320, 568, false],
  [375, 812, true]
]) {
  const wide = big ? '文字放大200%' : '';
  const open = async (page, enter) => {
    await page.setViewportSize({ width, height });
    await enter();
    if (big) await doubleText(page);
    await page.waitForTimeout(300);
  };
  test.describe(`${width}${wide}`, () => {
    test('工作臺 回診更多', async ({ page }) => {
      await open(page, async () => {
        await staff(page, 'front');
        await go(page, 'follow-up-section');
        await expect(
          page.locator('#contact-list .contact-row').first()
        ).toBeVisible();
      });
      await shot(page, `工作臺回診頁-有名單${wide}`);
      await page.locator('#contact-list .appt-more > summary').last().click();
      await waitForScrollIdle(page);
      await shot(page, `工作臺回診頁-更多打開${wide}`);
    });
    if (!big)
      test('預約頁 完成', async ({ page }) => {
        await open(page, async () => {
          await booking(page);
          await ready(page);
          await toForm(page);
          await fill(page);
          await page.locator('#confirm-patient-booking').click();
          await expect(page.locator('#booking-result')).toContainText(/年/);
        });
        await shot(page, '預約頁-完成頁');
      });
    test('預約頁 改期完成', async ({ page }) => {
      await open(page, () => rescheduled(page));
      await shot(page, `預約頁-改期完成${wide}`);
    });
    test('工作臺 沒有預約', async ({ page }) => {
      await open(page, () => staff(page, 'front', { empty: true }));
      await shot(page, `工作臺今天頁-沒有預約${wide}`);
    });
    test('工作臺 回診完成', async ({ page }) => {
      await open(page, async () => {
        await staff(page, 'front', { contactsDone: true });
        await go(page, 'follow-up-section');
      });
      await expect(
        page.locator('#follow-up-summary [data-clear]')
      ).toBeVisible();
      await shot(page, `工作臺回診頁-全部完成${wide}`);
    });
    test('日曆審核 沒有待審', async ({ page }) => {
      await open(page, () => review(page, []));
      await shot(page, `日曆審核-沒有待審${wide}`);
    });
  });
}
