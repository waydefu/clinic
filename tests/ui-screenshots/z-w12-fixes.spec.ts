// 只在整合驗證分支使用：拍下 W12 修復改過的畫面，供不看程式的視覺驗收。全為合成資料。
import { expect, test, type Browser, type Page } from '@playwright/test';
import { buildSync } from 'esbuild';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

import { initialState } from '../../apps/web/public/modules/state-schema.js';
import {
  STORAGE_KEY,
  createBooking,
  login,
  suppressDailyNotice
} from '../e2e/support/workbench.js';

const OUT = join(
  'docs/reviews/assets',
  `ui-visual-e5-${process.env.GITHUB_RUN_ID ?? 'local'}-${process.env.GITHUB_RUN_ATTEMPT ?? '1'}`,
  'w12'
);
const THEMES = ['light', 'warm', 'dark'] as const;
const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 800 };
const bundle = buildSync({
  entryPoints: ['apps/web/src/reauth-totp-dialog.js'],
  bundle: true,
  format: 'iife',
  globalName: 'ReauthDialog',
  write: false
}).outputFiles[0]!.text;

// 手機寬度要連觸控一起模擬，(pointer: coarse) 的樣式才會套用。
async function openSized(browser: Browser, size: typeof PHONE): Promise<Page> {
  const phone = size.width < 768;
  const context = await browser.newContext({
    baseURL: 'http://127.0.0.1:3211',
    locale: 'zh-TW',
    timezoneId: 'Asia/Taipei',
    reducedMotion: 'reduce',
    bypassCSP: true,
    viewport: size,
    hasTouch: phone,
    isMobile: phone
  });
  return context.newPage();
}
test.beforeAll(() => void mkdirSync(OUT, { recursive: true }));

const hours = (n: number) => {
  const at = new Date(Date.now() + n * 3_600_000);
  if (n >= 24) at.setUTCHours(6, 30, 0, 0); // 台北 14:30
  return at.toISOString();
};
const coarse = (page: Page) =>
  page.evaluate(() => matchMedia('(pointer: coarse)').matches);
const shot = async (page: Page, name: string, fullPage = false) => {
  const path = join(OUT, `${name}.png`);
  const size = page.viewportSize()!;
  if (!fullPage) {
    await page.screenshot({ path });
    return;
  }
  // 不用 fullPage 模式：把視窗拉到整頁高再拍，觸控模擬與固定定位才會照實呈現。
  await page.evaluate(() => window.scrollTo(0, 0));
  const height = await page.evaluate(
    () => document.documentElement.scrollHeight
  );
  await page.setViewportSize({ width: size.width, height });
  await page.waitForTimeout(150);
  expect(await coarse(page), `${name}: touch emulation`).toBe(size.width < 768);
  await page.screenshot({ path });
  await page.setViewportSize(size);
};

test('touch emulation during a full-page capture', async ({ browser }) => {
  const page = await openSized(browser, PHONE);
  await page.setContent(
    '<style>body{height:2000px}</style><script>window.seen=[matchMedia("(pointer: coarse)").matches];matchMedia("(pointer: coarse)").addEventListener("change",e=>window.seen.push(e.matches))</script>'
  );
  await page.screenshot({ fullPage: true });
  const seen = await page.evaluate(
    () => (window as unknown as { seen: boolean[] }).seen
  );
  console.warn(
    `coarse-pointer states around fullPage: ${JSON.stringify(seen)}`
  );
});

async function setTheme(page: Page, theme: string) {
  await page.addInitScript(
    (value) => window.localStorage.setItem('beauessence_theme', value),
    theme
  );
}

// 兩個月份、上午下午晚上都有的時段，才看得到月份列與分組。
function slots() {
  const out = [];
  for (const day of [2, 3, 5, 24, 26]) {
    const date = new Date(Date.now() + day * 86_400_000).toLocaleDateString(
      'sv-SE',
      { timeZone: 'Asia/Taipei' }
    );
    for (const time of ['10:00', '11:30', '14:00', '16:30', '18:30'])
      out.push({
        slotId: `slot_${date}_${time.replace(':', '')}`,
        kind: 'follow_up',
        startsAt: new Date(`${date}T${time}:00+08:00`).toISOString(),
        available: true
      });
  }
  return out;
}

async function stubPatient(page: Page, lookup: Record<string, unknown> | null) {
  await page.route('**/v1/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/v1/slots')
      return route.fulfill({ json: { slots: slots() } });
    if (path === '/v1/schedule')
      return route.fulfill({
        json: {
          publishedVersion: 1,
          publishedAt: '2026-12-01T00:00:00.000Z',
          schedule: initialState().schedule
        }
      });
    if (path === '/v1/return-lookup')
      return lookup === null
        ? route.fulfill({
            status: 404,
            json: {
              error: { code: 'NOT_FOUND', message: '找不到指定的資料。' }
            }
          })
        : route.fulfill({
            json: {
              sessionId: 'return_session_shot',
              expiresAt: hours(0.25),
              ...lookup
            }
          });
    // 已有回診身分時，重新開頁會先讀這份清單；少了它整頁都不會載入。
    if (path === '/v1/bookings')
      return route.fulfill({ json: { appointments: [] } });
    if (path.startsWith('/v1/bookings/'))
      return route.fulfill({
        json: {
          appointmentId: 'appt_shot_1',
          status: 'confirmed',
          startsAt: hours(48),
          bookingKind: 'follow_up',
          slotId: 'slot_shot'
        }
      });
    return route.fulfill({
      status: 404,
      json: { error: { code: 'NOT_FOUND' } }
    });
  });
}

async function lookUp(page: Page, trigger: string) {
  // 等時段載入完，既有預約的卡片才會列出可改期的時段。
  await expect(
    page.locator('#patient-services [data-service]').first()
  ).toBeEnabled();
  await page.locator(trigger).first().click();
  await page.locator('#booking-lookup-phone').fill('0912000001');
  await page.locator('#booking-lookup-birth-month').fill('01');
  await page.locator('#booking-lookup-birth-day').fill('15');
  await page.locator('#booking-lookup-form button[type="submit"]').click();
}

for (const theme of THEMES)
  for (const [label, size] of [
    ['390', PHONE],
    ['1280', DESKTOP]
  ] as const)
    test(`booking ${theme} ${label}`, async ({ browser }) => {
      const page = await openSized(browser, size);
      await setTheme(page, theme);
      await stubPatient(page, {
        outcome: 'schedule',
        maskedName: '王○傑',
        followUpDueAt: hours(24 * 20)
      });
      await page.goto('/booking?internalTestBooking=1');
      await expect(
        page.locator('#patient-services [data-service]').first()
      ).toBeEnabled();
      await page.waitForTimeout(400);
      await shot(page, `booking-step1-${theme}-${label}`, true);
      await lookUp(page, '#booking-management-open');
      await expect(page.locator('[data-return-book]')).toBeVisible();
      await page.waitForTimeout(300);
      await shot(page, `booking-return-card-${theme}-${label}`);
      await page.locator('[data-return-book]').click();
      await expect(page.locator('#booking-management-dialog')).toBeHidden();
      await page.waitForTimeout(400);
      await shot(page, `booking-step2-times-${theme}-${label}`, true);
    });

test('booking 320 and other lookup results', async ({ browser }) => {
  const page = await openSized(browser, { width: 320, height: 640 });
  await setTheme(page, 'warm');
  await stubPatient(page, {
    outcome: 'schedule',
    maskedName: '王○傑',
    followUpDueAt: hours(24 * 20)
  });
  await page.goto('/booking?internalTestBooking=1');
  await lookUp(page, '#booking-management-open');
  await expect(page.locator('[data-return-book]')).toBeVisible();
  await shot(page, 'booking-return-card-warm-320');
  await page.locator('[data-return-book]').click();
  await page.waitForTimeout(400);
  await shot(page, 'booking-step2-times-warm-320', true);

  await page.unrouteAll();
  await page.setViewportSize(PHONE);
  await stubPatient(page, {
    outcome: 'existing',
    maskedName: '王○傑',
    appointmentId: 'appt_shot_1',
    startsAt: hours(48)
  });
  await page.goto('/booking?internalTestBooking=1');
  await lookUp(page, '#booking-management-open');
  await expect(page.locator('.booking-lookup-card')).toBeVisible();
  await shot(page, 'booking-existing-card-warm-390');

  await page.unrouteAll();
  await stubPatient(page, null);
  await page.goto('/booking?internalTestBooking=1');
  await lookUp(page, '#booking-management-open');
  await expect(page.locator('#booking-lookup-status')).toContainText('找不到');
  await shot(page, 'booking-not-found-warm-390');
});

for (const theme of THEMES)
  for (const [label, size] of [
    ['320', { width: 320, height: 640 }],
    ['390', PHONE],
    ['1280', DESKTOP]
  ] as const)
    test(`reauth dialog ${theme} ${label}`, async ({ browser }) => {
      const page = await openSized(browser, size);
      await setTheme(page, theme);
      await page.goto('/staff');
      await page.addStyleTag({ path: 'apps/web/public/calendar-pilot.css' });
      await page.addScriptTag({ content: bundle });
      await page.evaluate(() => {
        const w = window as unknown as {
          ReauthDialog: { promptReauthTotp: (o: object) => Promise<string> };
        };
        w.ReauthDialog.promptReauthTotp({
          verify: () =>
            Promise.reject(
              Object.assign(new Error('x'), {
                code: 'auth/invalid-verification-code'
              })
            )
        }).catch(() => undefined);
      });
      const dialog = page.getByRole('dialog', { name: '輸入動態驗證碼' });
      await expect(dialog).toBeVisible();
      await shot(page, `reauth-${theme}-${label}`);
      await dialog.getByRole('textbox').fill('000000');
      await dialog.getByRole('button', { name: '確認並繼續' }).click();
      await page.waitForTimeout(300);
      await shot(page, `reauth-wrong-code-${theme}-${label}`);
    });

for (const theme of THEMES)
  for (const [label, size] of [
    ['390', PHONE],
    ['1280', DESKTOP]
  ] as const)
    test(`workbench ${theme} ${label}`, async ({ browser }) => {
      const page = await openSized(browser, size);
      await setTheme(page, theme);
      await login(page);
      await createBooking(page);
      await page.evaluate((key) => {
        const state = JSON.parse(window.localStorage.getItem(key) ?? 'null');
        state.appointments[0].status = 'cancelled';
        state.appointments[0].patientCancelledAt = new Date().toISOString();
        window.localStorage.setItem(key, JSON.stringify(state));
      }, STORAGE_KEY);
      await page.goto('/staff#overview');
      await page.reload();
      const card = page.locator('[data-task-key="patientCancellations"]');
      await expect(card).toBeVisible();
      await page.waitForTimeout(300);
      await shot(page, `workbench-overview-${theme}-${label}`, true);
      await page.locator('#nav-bell').click();
      await page.waitForTimeout(200);
      await shot(page, `workbench-bell-${theme}-${label}`);
      await page.locator('#notification-goto').click();
      await expect(page.locator('[data-appointment-card]')).toHaveCount(1);
      await page.waitForTimeout(300);
      await shot(page, `workbench-cancelled-list-${theme}-${label}`, true);
    });

async function stubBusiness(page: Page) {
  await suppressDailyNotice(page);
  await page.addInitScript(() => {
    sessionStorage.setItem('calPilotCsrf', 'csrf_synthetic_test');
    sessionStorage.setItem('calPilotRole', 'manager');
  });
  // 與 business-tab.spec.ts 相同：只攔這三組，其餘照靜態伺服器回 404。
  await page.route('**/v1/calendar-session/client-config', (route) =>
    route.fulfill({
      json: {
        apiKey: 'synthetic-browser-test-key',
        authDomain: 'beauessence-clinic-staging.firebaseapp.com',
        projectId: 'beauessence-clinic-staging',
        appId: '1:000000000:web:synthetic'
      }
    })
  );
  await page.route('**/v1/calendar-session/me', (route) =>
    route.request().headers()['x-csrf-token'] === 'csrf_synthetic_test'
      ? route.fulfill({
          json: { actorId: 'opaque_business_staff', actorRole: 'manager' }
        })
      : route.fulfill({ status: 401, json: {} })
  );
  await page.route('**/v1/business-delivery/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    const json = (body: object, status = 200) =>
      route.fulfill({ status, json: body });
    if (path.endsWith('/monthly-usage'))
      return json({
        policyVersion: 'BD-POLICY-2026-09-29',
        scope: 'internal_synthetic',
        month: '2026-11',
        timeZone: 'Asia/Taipei',
        completeness: 'complete',
        lockedAt: '2026-12-01T00:00:00.000Z',
        uniqueStaffUsers: 3,
        bookingCreatedCount: 18,
        usageClassification: 'used',
        maintenanceFeeTwd: 12000
      });
    if (path.endsWith('/milestones'))
      return json({
        policyVersion: 'BD-POLICY-2026-09-29',
        scope: 'internal_synthetic',
        revision: 7,
        trial: {
          status: 'ended',
          startDate: '2026-08-01',
          endExclusiveDate: '2026-09-01'
        },
        formalLaunch: { status: 'awaiting_acknowledgement' },
        formalOperation: {
          status: 'in_progress',
          checkpointDate: '2026-10-01'
        },
        finalPayment: { status: 'awaiting_acknowledgement' },
        maintenance: { status: 'scheduled', startDate: '2026-11-01' }
      });
    if (path.endsWith('/pending-deletion'))
      return json({
        patients: [1, 2].map((n) => ({
          patientId: `patient_shot_${n}`,
          archivedAt: `2026-10-0${n}T01:00:1${n}.000Z`,
          restorableUntil: `2026-11-0${n}T01:00:1${n}.000Z`,
          legalHold: n === 2
        }))
      });
    if (path.endsWith('/patient-search'))
      return json({
        patients: [
          {
            patientId: 'patient_shot_9',
            label: '林小美　電話末 3 碼 111',
            detail: '最近預約：2026-11-20 09:00 已完成'
          },
          {
            patientId: 'patient_shot_8',
            label: '林大同　電話末 3 碼 222',
            detail: '最近預約：2026-11-18 14:00 已完成'
          }
        ]
      });
    if (path.endsWith('/terminations'))
      return json({
        terminations: [
          {
            terminationId: 'term_shot_1',
            state: 'termination_pending',
            noticeDate: '2026-11-12',
            noticeDueAt: '2026-12-12T16:00:00.000Z'
          }
        ]
      });
    if (path.endsWith('/exports')) return json({ exports: [] });
    if (path.endsWith('/identity-reviews')) return json({ patients: [] });
    return json(
      { error: { code: 'NOT_FOUND', message: '找不到指定的資料。' } },
      404
    );
  });
}

for (const theme of THEMES)
  for (const [label, size] of [
    ['390', PHONE],
    ['1280', DESKTOP]
  ] as const)
    test(`business ${theme} ${label}`, async ({ browser }) => {
      const page = await openSized(browser, size);
      await setTheme(page, theme);
      await stubBusiness(page);
      await page.goto('/staff#business-section');
      const section = page.locator('#business-section');
      await expect(section)
        .toContainText('封存患者 第 1 位')
        .catch(async (error: unknown) => {
          await shot(page, `business-failed-${theme}-${label}`);
          throw error;
        });
      await page.getByLabel('姓名或電話').fill('林');
      await page.getByRole('button', { name: '找患者' }).click();
      await expect(section).toContainText('林小美');
      await page.getByRole('button', { name: '選這位' }).first().click();
      await page.waitForTimeout(400);
      await shot(page, `business-full-${theme}-${label}`, true);
    });
