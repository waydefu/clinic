// 日曆審核頁（/staff?calendarPilot=1）與維護者頁（&view=maintainer，MAINTAINER-ROLE-2026-12-15）的視覺證據。全為合成資料：/v1 全部由 route 攔截，
// 外部網址一律擋掉。慣例與 current-ui.spec.ts 相同（固定時鐘、warm 主題、reduced motion、
// 檔名 <surface>--<state>--<viewport>--<theme>.png），狀態清單與 mock 取自
// tests/e2e/phone-matrix.spec.ts 的「日曆審核」段（該檔未匯出，這裡只複製必要的部分）。
//
// 檔名以 z- 開頭是刻意的：current-ui.spec.ts 用不遞迴的 mkdir 建立證據資料夾，並在結尾
// 要求資料夾內容與它自己的清單完全相同，所以本檔必須排在它後面執行，而且只寫進子資料夾
// <evidence>/calendar-review/（含自己的 manifest.json）。
import { expect, test, type Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import process from 'node:process';

import { PERMISSIONS } from '../../apps/web/public/modules/constants.js';
import { permissionsFor } from '../../apps/web/public/modules/permissions.js';
import { ROLES } from '../../apps/web/public/vendor/domain/roles.js';
import { reviewCard } from '../e2e/support/calendar-review';
import {
  suppressDailyNotice,
  waitForScrollIdle
} from '../e2e/support/workbench.js';
import { CALENDAR_NOTICE_LISTS } from '../e2e/support/calendar-review.js';

const BASE_URL = 'http://127.0.0.1:3211';
const FIXED_TIME = '2026-07-29T01:00:00.000Z';
const REVIEW_URL = '/staff?calendarPilot=1';
const MAINTAINER_URL = '/staff?calendarPilot=1&view=maintainer';
const NORMALIZATION_STYLESHEET_PATH =
  '/__ui-reference-capture-normalization.css';
// 與 current-ui.spec.ts 相同：fullPage 時把 sticky／fixed 元件放回文流。
const FULL_PAGE_CAPTURE_STYLE = `
  .skip-link:not(:focus-visible),
  .clinic-skip-link:not(:focus) {
    visibility: hidden !important;
  }
  .clinic-header,
  .patient-header,
  .workspace-nav,
  .status-banner,
  .status-message {
    position: static !important;
  }
`;

const DESKTOP = { label: 'desktop-1280x900', width: 1280, height: 900 };
const PHONE = { label: 'phone-390x844', width: 390, height: 844 };
type Theme = 'warm' | 'light' | 'dark';

const evidenceId = `ui-visual-e5-${process.env.GITHUB_RUN_ID ?? 'local'}-${process.env.GITHUB_RUN_ATTEMPT ?? '1'}`;
const outputDirectory = join(
  process.cwd(),
  'docs',
  'reviews',
  'assets',
  evidenceId,
  'calendar-review'
);

type Entry = {
  file: string;
  route: string;
  viewport: { width: number; height: number };
  state: string;
  theme: Theme;
  captureKind: 'reference-full-page' | 'reference-viewport';
  sha256: string;
};
const captures: Entry[] = [];

const reviewRole = ROLES.map((role) => {
  const accountId = `e2e-role-${role}`;
  return {
    role,
    permissions: permissionsFor({
      workspace: {
        authenticated: true,
        currentAccountId: accountId,
        accounts: [{ id: accountId, role, status: 'active' }]
      }
    })
  };
})
  .filter(({ permissions }) => permissions.includes(PERMISSIONS.CREATE_BOOKING))
  .sort(
    (left, right) => left.permissions.length - right.permissions.length
  )[0]?.role;

if (reviewRole === undefined)
  throw new Error('No role has the canonical create-booking permission.');

const REVIEW_BASE = {
  sourceVersion: 1,
  expectedVersion: 0,
  validationErrors: [] as string[],
  createdAt: '2030-09-01T00:00:00.000Z',
  appointmentId: null as string | null
};
const at = (day: number, hour: number) => ({
  startsAt: `2030-09-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:00:00.000Z`,
  endsAt: `2030-09-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:30:00.000Z`
});
const INVALID = {
  ...REVIEW_BASE,
  candidateId: 'cand_inv_001',
  kind: 'invalid_format',
  status: 'pending',
  displayLabel: '格式需修正',
  startsAt: null,
  endsAt: null,
  validationErrors: ['title_format_invalid', 'busy_reason_unknown'],
  before: null
};
const MANY = [
  {
    ...REVIEW_BASE,
    candidateId: 'cand_blk_001',
    kind: 'create_block',
    status: 'pending',
    displayLabel: '忙碌：會議',
    ...at(4, 1),
    before: null
  },
  {
    ...REVIEW_BASE,
    candidateId: 'cand_upd_002',
    kind: 'update_appointment',
    status: 'pending',
    displayLabel: 'A17 初診 止鼾',
    appointmentId: 'apt_opaque_002',
    changedFields: ['startsAt', 'endsAt'],
    ...at(9, 2),
    before: { kind: 'appointment', displayLabel: 'A17 初診 止鼾', ...at(8, 6) }
  },
  {
    ...REVIEW_BASE,
    candidateId: 'cand_blk_003',
    kind: 'create_block',
    status: 'pending',
    displayLabel: '忙碌：休假',
    ...at(11, 3),
    before: null
  },
  {
    ...REVIEW_BASE,
    candidateId: 'cand_cnf_004',
    kind: 'conflict',
    status: 'conflict',
    displayLabel: 'A19 初診 止鼾',
    ...at(12, 2),
    before: {
      kind: 'appointment',
      displayLabel: 'A19 初診 止鼾',
      ...at(12, 5)
    }
  },
  {
    ...REVIEW_BASE,
    candidateId: 'cand_unm_005',
    kind: 'unmatched',
    status: 'conflict',
    displayLabel: '未對應事件',
    startsAt: null,
    endsAt: null,
    before: null
  },
  {
    ...REVIEW_BASE,
    candidateId: 'cand_ccl_006',
    kind: 'cancel_appointment',
    status: 'conflict',
    displayLabel: 'A22 初診 醫美',
    appointmentId: 'apt_opaque_006',
    startsAt: null,
    endsAt: null,
    before: {
      kind: 'appointment',
      displayLabel: 'A22 初診 醫美',
      ...at(17, 6)
    }
  },
  INVALID
];

type Review = {
  /** 用哪個角色開審核頁；沒寫就是能建立預約、權限最少的那一個。 */
  role?: string;
  candidates: unknown[];
  decisionFails: boolean;
};

// 維護者頁的合成資料：兩個日曆來源、一筆合成預約、一個預約占用與一個忙碌占用。
const SOURCES = [
  {
    sourceId: 'calendar_source_001',
    displayName: '測試日曆 A',
    state: 'active',
    active: true,
    previous: false,
    version: 2,
    lastSyncedAt: '2030-09-01T00:00:00.000Z',
    lastErrorCode: null
  },
  {
    sourceId: 'calendar_source_002',
    displayName: '測試日曆 B',
    state: 'standby',
    active: false,
    previous: true,
    version: 1,
    lastSyncedAt: '2030-08-30T00:00:00.000Z',
    lastErrorCode: null
  }
];
const SYNTHETIC_APPOINTMENTS = [
  {
    appointmentId: 'apt_synthetic_020',
    patientCode: 'A17',
    bookingKind: 'initial',
    serviceId: 'service_snoring',
    ...at(20, 2),
    status: 'confirmed',
    version: 1
  }
];
const AVAILABILITY_BLOCKS = [
  {
    kind: 'appointment',
    bookingKind: 'initial',
    displayLabel: 'A17 初診 止鼾',
    ...at(20, 2)
  },
  { kind: 'busy', bookingKind: null, displayLabel: '忙碌：會議', ...at(21, 4) }
];

async function mockReview(
  page: Page,
  review: Review,
  theme: Theme,
  sessionRole: string = reviewRole as string
) {
  await suppressDailyNotice(page);
  await page.addInitScript(
    ([role, value]) => {
      sessionStorage.setItem('calPilotCsrf', 'csrf_test_token');
      sessionStorage.setItem('calPilotRole', role as string);
      localStorage.setItem('beauessence_theme', value as string);
    },
    [sessionRole, theme]
  );
  await page.route(
    (url) => url.hostname !== '127.0.0.1',
    (route) => route.abort()
  );
  await page.route('**/v1/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const json = (body: unknown) => route.fulfill({ json: body });
    if (path === '/v1/calendar-session/me')
      return json({
        actorId: 'opaque_server_staff',
        actorRole: review.role ?? sessionRole
      });
    if (path === '/v1/calendar-session/client-config')
      return json({
        apiKey: 'test-api-key',
        authDomain: 'example.invalid',
        projectId: 'test-project',
        appId: 'test-app-id'
      });
    if (path === '/v1/calendar/status')
      return json({
        health: 'healthy',
        activeSource: null,
        lastSuccessfulSyncAt: '2030-09-01T00:00:00.000Z',
        nextScheduledSyncAt: '2030-09-01T00:15:00.000Z',
        pendingCandidateCount: review.candidates.filter(
          (candidate) => candidate.status === 'pending'
        ).length,
        conflictCount: review.candidates.filter(
          (candidate) => candidate.status === 'conflict'
        ).length,
        expiresAt: '2030-09-30T00:00:00.000Z'
      });
    if (path === '/v1/calendar/candidates' && request.method() === 'GET')
      return json(review.candidates);
    const decided = /^\/v1\/calendar\/candidates\/([^/]+)\/[a-z]+$/.exec(path);
    if (decided !== null && request.method() === 'POST') {
      if (review.decisionFails)
        return route.fulfill({
          status: 503,
          json: { error: { code: 'SERVICE_UNAVAILABLE' } }
        });
      review.candidates = review.candidates.filter(
        (candidate) =>
          (candidate as { candidateId: string }).candidateId !== decided[1]
      );
      return json({ candidate: {}, projection: null });
    }
    const maintainer = sessionRole === 'system_admin';
    if (path === '/v1/calendar/availability')
      return json({
        generatedAt: '2030-09-01T00:00:00.000Z',
        sourceVersion: 1,
        blocks: maintainer ? AVAILABILITY_BLOCKS : []
      });
    if (path === '/v1/calendar/synthetic-patients')
      return json([{ patientCode: 'A17' }]);
    // 還沒送到 Google 日曆的、日曆改了要看一下的：這些畫面都沒有。
    if (CALENDAR_NOTICE_LISTS.test(path))
      return json({ items: [], truncated: false });
    // 只有維護者讀得到日曆來源與合成預約；審核頁不會要，要了就讓截圖測試失敗。
    if (
      path === '/v1/calendar/sources' ||
      path === '/v1/calendar/synthetic-appointments'
    ) {
      if (!maintainer)
        return route.fulfill({
          status: 403,
          json: {
            error: {
              code: 'AUTHORIZATION_DENIED',
              message: '沒有權限執行這個動作。'
            }
          }
        });
      return json(
        path === '/v1/calendar/sources' ? SOURCES : SYNTHETIC_APPOINTMENTS
      );
    }
    return route.fulfill({ status: 404, json: {} });
  });
}

const DIFF_LABEL = '測試患者 17 初診 止鼾';

type State = {
  id: string;
  /** 對話框與捲到某張卡片的狀態只拍視窗；其餘拍整頁。 */
  fullPage: boolean;
  /** light／dark 只拍帶有這個旗標的狀態（其餘狀態只在 warm 拍）。 */
  allThemes?: boolean;
  /** light／dark 為了走到 allThemes 狀態而必須經過、但不拍的狀態。 */
  walkOnly?: boolean;
  enter: (page: Page, review: Review) => Promise<void>;
  leave?: (page: Page) => Promise<void>;
};

const show = async (
  page: Page,
  review: Review,
  candidates: unknown[],
  role = reviewRole as string
) => {
  review.role = role;
  await page.addInitScript(
    (value) => sessionStorage.setItem('calPilotRole', value),
    role
  );
  review.candidates = [...candidates];
  review.decisionFails = false;
  await page.goto(REVIEW_URL);
  // 清單空了只剩一個標題，文字也不同，所以認標記不認字。
  await expect(page.locator('[data-candidates-heading]')).toBeVisible();
  await waitForScrollIdle(page);
};

// 順序即走訪順序：每個狀態從前一個狀態的畫面接著走，離開時還原。
const STATES: State[] = [
  {
    id: 'list-zero',
    fullPage: true,
    enter: async (page, review) => {
      // 「沒送到」那份清單只有主管和維護者讀得到，兩份都讀完才有這個畫面。
      await show(page, review, [], 'manager');
      await expect(page.getByText('有新的變更會列在這裡')).toBeVisible();
    }
  },
  {
    id: 'list-one',
    fullPage: true,
    enter: async (page, review) => {
      await show(page, review, [INVALID]);
      await expect(reviewCard(page, '格式需修正')).toBeVisible();
    }
  },
  {
    id: 'correction-form',
    fullPage: false,
    enter: async (page) => {
      await page.getByRole('button', { name: '客人預約' }).click();
      await page.getByRole('button', { name: '補上資料' }).click();
      await expect(
        page.getByRole('dialog', { name: '補上資料' })
      ).toBeVisible();
    },
    leave: async (page) => {
      await page
        .getByRole('dialog', { name: '補上資料' })
        .getByRole('button', { name: '關閉' })
        .click();
      await expect(page.getByRole('dialog', { name: '補上資料' })).toBeHidden();
    }
  },
  {
    id: 'list-many',
    fullPage: true,
    allThemes: true,
    enter: async (page, review) => {
      await show(page, review, MANY);
      await expect(reviewCard(page, '忙碌：會議')).toBeVisible();
    }
  },
  {
    id: 'diff',
    fullPage: false,
    walkOnly: true,
    enter: async (page) => {
      const card = reviewCard(page, DIFF_LABEL);
      await card.scrollIntoViewIfNeeded();
      await expect(card.locator('[data-candidate-diff]')).toBeVisible();
      await waitForScrollIdle(page);
    }
  },
  {
    id: 'decision-confirm',
    fullPage: false,
    allThemes: true,
    enter: async (page) => {
      await reviewCard(page, DIFF_LABEL)
        .getByRole('button', { name: '保留診所的時間' })
        .click();
      await expect(
        page.getByRole('dialog', { name: '保留診所的時間？' })
      ).toBeVisible();
    },
    leave: async (page) => {
      await page.keyboard.press('Escape');
      await expect(
        page.getByRole('dialog', { name: '保留診所的時間？' })
      ).toHaveCount(0);
    }
  },
  {
    id: 'filter',
    fullPage: true,
    enter: async (page) => {
      await page
        .locator('[data-candidate-filter]')
        .getByRole('button', { name: /^忙碌/ })
        .click();
      await expect(reviewCard(page, '忙碌：休假')).toBeVisible();
    },
    leave: async (page) => {
      await page
        .locator('[data-candidate-filter]')
        .getByRole('button', { name: /^全部/ })
        .click();
    }
  },
  {
    id: 'decision-error',
    fullPage: true,
    enter: async (page, review) => {
      review.decisionFails = true;
      await reviewCard(page, '忙碌：休假')
        .getByRole('button', { name: '新增忙碌時段', exact: true })
        .click();
      await page
        .getByRole('dialog', { name: '新增忙碌時段？' })
        .getByRole('button', { name: '新增忙碌時段', exact: true })
        .click();
      await expect(
        reviewCard(page, '忙碌：休假').getByRole('alert')
      ).toBeVisible();
    }
  }
];

async function settle(page: Page) {
  await page.waitForLoadState('networkidle');
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise<void>((resolve) => {
      window.requestAnimationFrame(() =>
        window.requestAnimationFrame(() => resolve())
      );
    });
  });
}

test.beforeAll(async () => {
  await mkdir(outputDirectory, { recursive: true });
});

test.afterAll(async () => {
  await writeFile(
    join(outputDirectory, 'manifest.json'),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        evidenceId,
        sourceRevision: process.env.UI_VISUAL_SOURCE_REVISION ?? null,
        fixedTime: FIXED_TIME,
        referenceOnly: true,
        locale: 'zh-TW',
        timezone: 'Asia/Taipei',
        reducedMotion: 'reduce',
        deviceScaleFactor: 1,
        captures
      },
      null,
      2
    )}\n`,
    'utf8'
  );
});

const GROUPS: { viewport: typeof DESKTOP; theme: Theme }[] = [
  { viewport: DESKTOP, theme: 'warm' },
  { viewport: PHONE, theme: 'warm' },
  { viewport: DESKTOP, theme: 'light' },
  { viewport: PHONE, theme: 'light' },
  { viewport: DESKTOP, theme: 'dark' },
  { viewport: PHONE, theme: 'dark' }
];

async function shoot(
  page: Page,
  viewport: typeof DESKTOP,
  theme: Theme,
  state: { id: string; fullPage: boolean },
  route: string
) {
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
  await page.addStyleTag({
    url: `${BASE_URL}${NORMALIZATION_STYLESHEET_PATH}`
  });
  await page.mouse.move(-10, -10);
  await settle(page);
  const file = `calendar-review--${state.id}--${viewport.label}--${theme}.png`;
  const bytes = await page.screenshot({
    path: join(outputDirectory, file),
    fullPage: state.fullPage,
    animations: 'disabled',
    caret: 'hide',
    scale: 'css'
  });
  captures.push({
    file,
    route,
    viewport: { width: viewport.width, height: viewport.height },
    state: state.id,
    theme,
    captureKind: state.fullPage ? 'reference-full-page' : 'reference-viewport',
    sha256: createHash('sha256').update(bytes).digest('hex')
  });
}

async function openContext(
  browser: import('@playwright/test').Browser,
  viewport: typeof DESKTOP,
  theme: Theme
) {
  const context = await browser.newContext({
    baseURL: BASE_URL,
    viewport: { width: viewport.width, height: viewport.height },
    deviceScaleFactor: 1,
    locale: 'zh-TW',
    timezoneId: 'Asia/Taipei',
    colorScheme: theme === 'dark' ? 'dark' : 'light',
    reducedMotion: 'reduce'
  });
  return context;
}

for (const { viewport, theme } of GROUPS) {
  test(`calendar review ${viewport.label} ${theme}`, async ({ browser }) => {
    const context = await openContext(browser, viewport, theme);
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    try {
      const review: Review = { candidates: [], decisionFails: false };
      await mockReview(page, review, theme);
      await page.route(`**${NORMALIZATION_STYLESHEET_PATH}`, (route) =>
        route.fulfill({
          status: 200,
          contentType: 'text/css; charset=utf-8',
          body: FULL_PAGE_CAPTURE_STYLE
        })
      );
      await page.clock.setFixedTime(FIXED_TIME);

      for (const state of STATES) {
        const capture = theme === 'warm' || state.allThemes === true;
        if (!capture && state.walkOnly !== true) continue;
        await state.enter(page, review);
        if (!capture) continue;
        await shoot(page, viewport, theme, state, REVIEW_URL);
        await state.leave?.(page);
      }
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });
}

// MAINTAINER-ROLE-2026-12-15：維護者頁（日曆來源、合成預約工具、已核准的時段），
// 維護者身分，warm 主題；另拍非維護者開同一網址時的說明（審核身分）。
for (const viewport of [DESKTOP, PHONE]) {
  const theme: Theme = 'warm';
  for (const { id, sessionRole, expectText } of [
    {
      id: 'maintainer',
      sessionRole: 'system_admin',
      expectText: '建立合成預約'
    },
    {
      id: 'maintainer-denied',
      sessionRole: reviewRole as string,
      expectText: '這一頁只有維護者可以使用。'
    }
  ])
    test(`calendar ${id} ${viewport.label} ${theme}`, async ({ browser }) => {
      const context = await openContext(browser, viewport, theme);
      const page = await context.newPage();
      const pageErrors: string[] = [];
      page.on('pageerror', (error) => pageErrors.push(error.message));
      try {
        const review: Review = { candidates: [], decisionFails: false };
        await mockReview(page, review, theme, sessionRole);
        await page.route(`**${NORMALIZATION_STYLESHEET_PATH}`, (route) =>
          route.fulfill({
            status: 200,
            contentType: 'text/css; charset=utf-8',
            body: FULL_PAGE_CAPTURE_STYLE
          })
        );
        await page.clock.setFixedTime(FIXED_TIME);
        await page.goto(MAINTAINER_URL);
        await expect(page.getByText(expectText).first()).toBeVisible();
        await waitForScrollIdle(page);
        await shoot(
          page,
          viewport,
          theme,
          { id, fullPage: true },
          MAINTAINER_URL
        );
        expect(pageErrors).toEqual([]);
      } finally {
        await context.close();
      }
    });
}
