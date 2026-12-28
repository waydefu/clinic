import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { expect, test } from './support/test';

import { initialState } from '../../apps/web/public/modules/state-schema.js';
import { contact, hours, open, serve, visit } from './support/followup.js';
import { chooseNationality, fillBirthDate, styled } from './support/patient.js';
import {
  BOOKING,
  CALENDAR_REVIEW,
  NOT_FOUND,
  PRIVACY,
  THEMES,
  WORKBENCH
} from './support/surfaces.js';
import { login, settingsReady, showPanel } from './support/workbench.js';

// 稽核 D1.1：axe 在三個主題下都要 0 個 serious／critical 違規。
// 不放寬規則、不排除節點。若某「介面@主題」現在就有違規，把鍵名加進 KNOWN_FAILING
// （會改標 test.fail()）並回報違規內容——不要改規則。
const KNOWN_FAILING = new Set<string>([]);

const SURFACES = [BOOKING, WORKBENCH, CALENDAR_REVIEW, PRIVACY, NOT_FOUND];
const TAGS = [
  'wcag2a',
  'wcag2aa',
  'wcag21a',
  'wcag21aa',
  'wcag22a',
  'wcag22aa'
];

for (const surface of SURFACES) {
  for (const theme of surface.themes ?? THEMES) {
    const key = `${surface.id}@${theme}`;
    test(`axe 0 serious／critical：${key}`, async ({ page }) => {
      test.fail(KNOWN_FAILING.has(key), '已知違規，見回報');
      await surface.open(page, theme);
      const results = await new AxeBuilder({ page }).withTags(TAGS).analyze();
      const serious = results.violations
        .filter((v) => v.impact === 'serious' || v.impact === 'critical')
        .map((v) => ({
          id: v.id,
          impact: v.impact,
          targets: v.nodes.map((n) => n.target.join(' '))
        }));
      expect(serious, `${key} axe violations`).toEqual([]);
    });
  }
}

// 用到一半的畫面：開一次頁面，每個狀態停住，三個主題各掃一次。這裡任何違規都擋，
// 也量按鈕大小（target-size 預設不跑，要自己打開）。
async function scanThemes(page: Page, state: string) {
  for (const theme of THEMES) {
    await page.evaluate((name) => {
      // 換主題的顏色過渡關掉，才不會掃到一半的顏色。
      const still = new CSSStyleSheet();
      still.replaceSync(
        '*, *::before, *::after { transition: none !important }'
      );
      document.adoptedStyleSheets = [still];
      document.documentElement.setAttribute('data-theme', name);
    }, theme);
    const { violations } = await new AxeBuilder({ page })
      .withTags(TAGS)
      .options({ rules: { 'target-size': { enabled: true } } })
      .analyze();
    expect
      .soft(
        violations.map(({ id, nodes }) => ({
          id,
          nodes: nodes.map(
            (node) => `${node.target.join(' ')} ${node.failureSummary}`
          )
        })),
        `${state}@${theme}`
      )
      .toEqual([]);
  }
}

test.describe('用到一半的畫面，三個主題都沒有無障礙違規', () => {
  test('預約頁：選時段、送出被擋下、送出結果不明', async ({ page }) => {
    const answers = [
      [429, 'RATE_LIMITED'],
      [503, 'SERVICE_UNAVAILABLE']
    ] as const;
    let sent = 0;
    await page.route('**/v1/**', (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/v1/slots')
        return route.fulfill({
          json: {
            slots: [48, 48.5, 72].map((ahead) => ({
              slotId: `slot_initial_${ahead * 10}`,
              kind: 'initial',
              startsAt: hours(ahead),
              available: true
            }))
          }
        });
      if (path === '/v1/schedule')
        return route.fulfill({
          json: {
            publishedVersion: 1,
            publishedAt: '2026-12-01T00:00:00.000Z',
            schedule: initialState().schedule
          }
        });
      const [status, code] =
        path === '/v1/bookings' ? answers[sent++]! : [404, 'NOT_FOUND'];
      return route.fulfill({ status, json: { error: { code } } });
    });
    await page.goto('/booking?internalTestBooking=1');
    await styled(page, 'patient-brand');
    await page.locator('[data-booking-type="initial"]').click();
    await page.locator('#patient-services [data-service]').first().click();
    const slot = page.locator('[data-patient-slot]').first();
    await expect(slot).toBeVisible();
    await scanThemes(page, '選時段');

    await slot.click();
    await page.locator('#patient-name').fill('測試患者甲');
    await chooseNationality(page);
    await page.locator('#patient-phone').fill('0912345678');
    await fillBirthDate(page, { month: '05', day: '20' });
    await page.locator('#synthetic-confirmation').check();
    await page.locator('#confirm-patient-booking').click();
    const status = page.locator('#patient-submit-status');
    await expect(status).toContainText('未送出預約');
    await scanThemes(page, '送出被擋下');

    await page.locator('#confirm-patient-booking').click();
    await expect(status).toContainText('還不確定有沒有約成');
    await scanThemes(page, '送出結果不明');
  });

  // 清單都要有資料：空清單掃不到列、按鈕與表單。
  test('工作臺：回診追蹤頁與週曆頁', async ({ page }) => {
    await serve(page, {
      contacts: [
        contact('appointment_a', { reason: 'rescheduled' }),
        contact('appointment_b')
      ],
      rows: [
        visit('appointment_done'),
        // 星期日預設看下一週：明天也放一筆，哪一天跑都有得點。
        ...[1, 25].map((ahead) =>
          visit(`appointment_next_${ahead}`, {
            status: 'confirmed',
            startsAt: hours(ahead),
            endsAt: hours(ahead + 0.5)
          })
        )
      ]
    });
    await open(page, 'admin');
    await expect(
      page.locator('#contact-list .contact-row').first()
    ).toBeVisible();
    await page.locator('[data-followup-toggle="appointment_done"]').click();
    await expect(page.locator('.followup-form')).toBeVisible();
    await scanThemes(page, '回診追蹤');

    await showPanel(page, 'week-section');
    await page.locator('[data-week-event]').first().click();
    await expect(page.locator('.wk-open .appt-detail')).toBeVisible();
    await scanThemes(page, '週曆');
  });

  // 分兩條：六個畫面各掃三次，一條測試的時間不夠。
  for (const names of [
    ['accounts', 'communications', 'audit'],
    ['business', 'schedule']
  ])
    test(`工作臺設定：${names.join('、')}`, async ({ page }) => {
      await login(page);
      for (const name of names) {
        await showPanel(page, `${name}-section`);
        await settingsReady(page);
        await scanThemes(page, name);
      }
      if (!names.includes('schedule')) return;
      // 停在營業時間頁：刪除每週時段會跳確認框。
      await page.locator('[data-remove-weekly]').first().click();
      await expect(page.locator('dialog.confirm-dialog')).toBeVisible();
      await scanThemes(page, '確認框');
    });
});
