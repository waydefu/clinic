import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

import {
  classifyFindings,
  targetKey
} from '../../scripts/web-a11y-waivers.mjs';

import {
  evidenceHeadSha,
  evidenceSlug,
  writeEvidenceShard
} from './support/evidence-shards.js';

import { contact, hours, open, serve, visit } from './support/followup.js';
import {
  createBooking,
  login,
  openStaffRescheduleForm,
  seedAppointmentCopies,
  settingsReady,
  showAllAppointments,
  showPanel,
  suppressDailyNotice
} from './support/workbench.js';
import {
  expandReschedule,
  openPatientRescheduleControls,
  styled
} from './support/patient.js';

export const PUBLIC_PAGE_SCAN_ROUTES = [
  '/staff',
  '/booking',
  '/privacy'
] as const;
const [WORKBENCH_ROUTE, BOOKING_ROUTE, PRIVACY_ROUTE] = PUBLIC_PAGE_SCAN_ROUTES;

// axe 無障礙掃描，跑在打包後的產物上。這是自動化能抓到的一部分 WCAG 問題
// （對比、名稱、地標、表單標籤…）；它補足而非取代人工報讀器與鍵盤測試。
//
// WEB-P0-03：涵蓋到 WCAG 2.2 AA 的**全部適用違規**——moderate 也擋。
// 先前只擋 serious／critical 的做法會讓 minor／moderate 的 A／AA 違規靜默通過，
// 與「0 未豁免 A／AA」的驗收直接衝突，故改為完整阻擋＋expiring waiver。
// 豁免住在 apps/web/accessibility-waivers.json，窄匹配、到期失效。
//
// 2.2 自 2023 年起就是 W3C Recommendation，是現行標準。
//
// 只加 wcag22aa 標籤仍不會執行 `target-size`：axe-core 4.12 將該規則預設停用。
// `scan` 必須另外明確啟用它，否則註解與規則書雖然都聲稱有量 24px，實際掃描卻
// 完全沒跑。
const STANDARD_TAGS = [
  'wcag2a',
  'wcag2aa',
  'wcag21a',
  'wcag21aa',
  'wcag22a',
  'wcag22aa'
];

interface A11yFinding {
  rule: string;
  impact: string;
  tags: string[];
  target: string[];
  summary: string;
  disposition: string;
  waiverId?: string;
}

const waiversRegistry = JSON.parse(
  readFileSync(
    join(__dirname, '..', '..', 'apps', 'web', 'accessibility-waivers.json'),
    'utf8'
  )
) as { schemaVersion: number; waivers: Array<Record<string, string>> };

// 期望掃描矩陣的互動狀態那一半住在 `scripts/merge-web-evidence.mjs` 的
// WORKBENCH_SCAN_STATES（單一來源）；這裡的 scan() 呼叫必須逐字使用那些字串。

async function scan(page: Page, route: string, state: string) {
  const builder = new AxeBuilder({ page }).withTags(STANDARD_TAGS).options({
    rules: {
      'target-size': { enabled: true }
    }
  });
  const results = await builder.analyze();
  const evaluatedRuleIds = new Set<string>();
  for (const group of [
    results.violations,
    results.passes,
    results.incomplete,
    results.inapplicable
  ]) {
    for (const rule of group ?? []) evaluatedRuleIds.add(rule.id);
  }
  const classification = classifyFindings({
    violations: results.violations.map((violation) => ({
      id: violation.id,
      impact: violation.impact ?? 'unknown',
      tags: violation.tags ?? [],
      nodes: violation.nodes.map((node) => ({
        target: node.target,
        failureSummary: node.failureSummary
      }))
    })),
    route,
    state,
    waivers: waiversRegistry.waivers
  }) as unknown as { results: A11yFinding[]; failures: string[] };
  const findings = classification.results;
  const failures = classification.failures;
  const viewport = page.viewportSize();
  // 先寫分片再斷言：失敗的掃描也要留下記錄，合併後的 artifact 才完整。
  // findings 只存 target 與 failureSummary，不存節點 HTML——工作臺固件裡有
  // 電話號碼形式的合成值，進 artifact 會變成敏感外觀的資料。
  // 同一掃描 retry 會覆寫同名分片（先後執行，不競態）。
  const sha = evidenceHeadSha();
  writeEvidenceShard('web-accessibility', evidenceSlug(route, state), {
    schemaVersion: 1,
    headSha: sha,
    generatedBy: 'tests/e2e/accessibility.spec.ts',
    scan: {
      route,
      state,
      viewport:
        viewport === null ? 'unknown' : `${viewport.width}x${viewport.height}`,
      axeVersion: results.testEngine?.version ?? 'unknown',
      findings
    },
    evaluatedRuleIds: Array.from(evaluatedRuleIds)
  });
  // 失敗時把違規的規則與節點印出來，才知道要修哪裡。
  expect(
    failures,
    `${route} [${state}] axe violations:\n${JSON.stringify(
      findings
        .filter((finding) => finding.disposition === 'VIOLATION')
        .map((finding) => ({
          id: finding.rule,
          impact: finding.impact,
          target: targetKey(finding.target)
        })),
      null,
      2
    )}`
  ).toEqual([]);
}

for (const route of PUBLIC_PAGE_SCAN_ROUTES) {
  test(`manifest public page 沒有未豁免違規：${route}`, async ({ page }) => {
    await page.goto(route);

    if (route === WORKBENCH_ROUTE) {
      await page.evaluate(() => window.localStorage.clear());
      await page.reload();
      await expect(page.locator('#login-account')).toBeVisible();
    } else if (route === BOOKING_ROUTE) {
      await styled(page, 'patient-brand');
      await expect(page.locator('[data-booking-type="initial"]')).toBeVisible();
    } else if (route === PRIVACY_ROUTE) {
      await expect(
        page.getByRole('heading', { level: 1, name: /隱私權政策/ })
      ).toBeVisible();
    }

    await scan(page, route, 'default');
  });
}

test.describe('無障礙掃描', () => {
  test('工作臺登入後的預約清單沒有未豁免違規', async ({ page }) => {
    await suppressDailyNotice(page);
    await page.goto(WORKBENCH_ROUTE);
    await page.evaluate(() => window.localStorage.clear());
    await page.reload();
    await page.locator('#login-account').fill('admin');
    await page.locator('#login-password').fill('beauessence-admin');
    await page.locator('#login-view button[type="submit"]').click();
    await expect(page.locator('#logout')).toBeVisible();
    await page.goto(`${WORKBENCH_ROUTE}#appointments-section`);
    await expect(page.locator('#appointments-section')).toBeVisible();
    await scan(page, WORKBENCH_ROUTE, 'workbench-appointments');
    // 建立預約是自己的面板，表單欄位也要掃。
    await page.goto(`${WORKBENCH_ROUTE}#booking-section`);
    await expect(page.locator('#booking-form')).toBeVisible();
    await scan(page, WORKBENCH_ROUTE, 'workbench-booking');
  });

  test('工作臺改期表單沒有未豁免違規', async ({ page }) => {
    await openStaffRescheduleForm(page);
    await scan(page, WORKBENCH_ROUTE, 'workbench-reschedule');
  });

  test('患者自助改期控制沒有未豁免違規', async ({ page }) => {
    await openPatientRescheduleControls(page);
    await expect(
      page.getByRole('heading', { name: '查詢／取消回診' })
    ).toBeVisible();
    await expandReschedule(page);
    await scan(page, BOOKING_ROUTE, 'patient-reschedule');
  });

  test('客人選時段與漏填錯誤沒有未豁免違規', async ({ page }) => {
    await page.goto(BOOKING_ROUTE);
    await page.locator('[data-booking-type="initial"]').click();
    await page.locator('#patient-services [data-service]').first().click();
    const slot = page.locator('[data-patient-slot]').first();
    await expect(slot).toBeVisible();
    await scan(page, BOOKING_ROUTE, 'booking-slots');

    await slot.click();
    await page.locator('#patient-phone').fill('123');
    await page.locator('#confirm-patient-booking').click();
    // 格式錯與漏填都要在畫面上，才掃得到錯誤字與紅框。
    for (const field of [
      'patient-phone',
      'patient-birth',
      'patient-nationality'
    ])
      await expect(page.locator(`#${field}-error`)).toBeVisible();
    await scan(page, BOOKING_ROUTE, 'booking-form-errors');
  });

  // 回診與本週登入一次一起掃，而且都要有資料：空清單掃不到列、按鈕與表單。
  test('回診頁與本週週曆沒有未豁免違規', async ({ page }) => {
    await serve(page, {
      contacts: [
        contact('appointment_a', { reason: 'rescheduled' }),
        contact('appointment_b')
      ],
      rows: [
        visit('appointment_done'),
        visit('appointment_wait', {
          patientId: 'patient_wait',
          followUp: { decision: 'required', dueAt: null, current: true }
        }),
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
    await page.locator('[data-followup-toggle="appointment_done"]').click();
    await expect(page.locator('.followup-form')).toBeVisible();
    await expect(
      page.locator('#contact-list .contact-row').first()
    ).toBeVisible();
    await scan(page, WORKBENCH_ROUTE, 'workbench-follow-up');

    await showPanel(page, 'week-section');
    await page.locator('[data-week-event]').first().click();
    await expect(page.locator('.wk-open .appt-detail')).toBeVisible();
    await scan(page, WORKBENCH_ROUTE, 'workbench-week');
  });

  test('設定各頁與確認框沒有未豁免違規', async ({ page }) => {
    await login(page);
    for (const name of [
      'accounts',
      'communications',
      'audit',
      'business',
      'schedule'
    ]) {
      await showPanel(page, `${name}-section`);
      await settingsReady(page);
      await scan(page, WORKBENCH_ROUTE, `workbench-${name}`);
    }

    // 停在營業時間頁：刪除每週時段會跳確認框。
    await page.locator('[data-remove-weekly]').first().click();
    await expect(page.locator('dialog.confirm-dialog')).toBeVisible();
    await scan(page, WORKBENCH_ROUTE, 'workbench-confirm-dialog');
  });

  test('預約分頁有可及名稱、頁碼狀態且沒有未豁免違規', async ({ page }) => {
    await login(page);
    await createBooking(page);
    await seedAppointmentCopies(page, 25);
    await showAllAppointments(page);

    const pagination = page.getByRole('navigation', {
      name: '預約清單分頁'
    });
    await expect(pagination).toBeVisible();
    await expect(
      pagination.getByRole('button', { name: '上一頁預約' })
    ).toBeDisabled();
    await expect(
      pagination.getByRole('button', { name: '下一頁預約' })
    ).toBeEnabled();
    await expect(page.locator('#appointment-page-status')).toHaveText(
      '第 1 頁，共 2 頁'
    );
    await scan(page, WORKBENCH_ROUTE, 'workbench-pagination');
  });

  test('forced-colors 模擬保留焦點、目前步驟、目前工作區與按鈕邊界', async ({
    page
  }) => {
    await page.emulateMedia({ forcedColors: 'active' });
    await page.goto(BOOKING_ROUTE);
    await expect(page.locator('[data-booking-type="initial"]')).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(
          () => window.matchMedia('(forced-colors: active)').matches
        )
      )
      .toBe(true);

    const currentStep = page.locator(
      '.booking-stepper li[aria-current="step"]'
    );
    const stepOutline = await currentStep.evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        style: style.outlineStyle,
        width: Number.parseFloat(style.outlineWidth)
      };
    });
    expect(stepOutline.style).not.toBe('none');
    expect(stepOutline.width).toBeGreaterThanOrEqual(2);

    await page.keyboard.press('Tab');
    const focusOutline = await page.evaluate(() => {
      const active = document.activeElement;
      if (!(active instanceof HTMLElement)) return null;
      const style = getComputedStyle(active);
      return {
        style: style.outlineStyle,
        width: Number.parseFloat(style.outlineWidth)
      };
    });
    expect(focusOutline).not.toBeNull();
    expect(focusOutline?.style).not.toBe('none');
    // Chromium may normalize the authored 3px system-color outline to 2px
    // under forced colors; the invariant is that a visible outline survives.
    expect(focusOutline?.width).toBeGreaterThanOrEqual(2);

    await login(page);
    await page.goto(`${WORKBENCH_ROUTE}#appointments-section`);
    const currentWorkspace = page.locator(
      '[data-workspace-nav][aria-current="page"]'
    );
    const workspaceOutline = await currentWorkspace.evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        style: style.outlineStyle,
        width: Number.parseFloat(style.outlineWidth)
      };
    });
    expect(workspaceOutline.style).not.toBe('none');
    expect(workspaceOutline.width).toBeGreaterThanOrEqual(2);

    const buttonBorder = await page
      .locator('#appointment-filter-reset')
      .evaluate((element) => {
        const style = getComputedStyle(element);
        return {
          style: style.borderTopStyle,
          width: Number.parseFloat(style.borderTopWidth)
        };
      });
    expect(buttonBorder.style).not.toBe('none');
    expect(buttonBorder.width).toBeGreaterThanOrEqual(1);
  });
});
