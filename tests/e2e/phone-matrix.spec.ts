import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Locator, Page } from '@playwright/test';

import { PERMISSIONS } from '../../apps/web/public/modules/constants.js';
import { permissionsFor } from '../../apps/web/public/modules/permissions.js';
import { initialState } from '../../apps/web/public/modules/state-schema.js';
import { ROLES } from '../../apps/web/public/vendor/domain/roles.js';
import { expect, test } from './support/test';
import {
  chooseNationality,
  createPatientInitialBooking,
  fillBirthDate,
  lookupBooking,
  makeLatestBookingSelfCancellable
} from './support/patient';
import { reviewCard } from './support/calendar-review';
import {
  CHECKS,
  VIEWPORTS,
  attachProbes,
  debtFor,
  expectCell,
  expectDebtsSettled,
  measure,
  type Check,
  type Debt,
  type ProbeRecord,
  type Viewport
} from './support/phone-matrix';
import {
  STORAGE_KEY,
  createBooking,
  login,
  openCard,
  showPanel,
  seedAppointmentCopies,
  settingsReady,
  showAllAppointments,
  waitForScrollIdle
} from './support/workbench';

// PHONE-GATE：三個介面 × 狀態清單 × 六個視窗格，Chromium 與 WebKit 各跑一次
// （WebKit 清單在 scripts/e2e-webkit-specs.mjs）。狀態清單是
// docs/design/art-layout-standard.md §4.3；每個視窗格一支測試，依任務順序走過
// 那個介面的狀態，每到一個狀態就量六項（tests/e2e/support/phone-matrix.ts）。
//
// 這是**護欄**：已經在 CI 通過的格斷言「合格」。還沒通過的格登記在
// support/phone-matrix-debt.json（NOT_YET），是棘輪而不是 skip：那幾格斷言「仍然不合格，
// 而且沒有比登記的更糟」；修好一部分或全部時測試轉紅，提醒更新或移出清單。
// 每一筆都有負責的工作包與登記日期。沒有機制擋「為了變綠而新增一筆」，靠審查。
//
// §4.3 狀態清單裡還沒走到的（NOT_RUN）：
// - 預約頁「載入中」：只在 API 模式資料未到時出現，本機模式一載入就有資料，
//   沒有確定的方式停在那一刻。→ E3
// - 工作臺 `#business-section`：要 C1 伺服器模式的 mock（business-tab.spec.ts
//   那一套），尚未接進矩陣。→ W2 或後續
//
// 已知限制：用桌機裝置設定（Desktop Chrome／Desktop Safari）加視窗大小，不是
// 觸控裝置（沒有 isMobile／hasTouch，hover 分支與 meta viewport 不會走到，已列
// 待辦）；文字與折行依賴字型度量，CI 的字型才是基準。

const NOT_YET: Debt[] = JSON.parse(
  readFileSync(join(__dirname, 'support', 'phone-matrix-debt.json'), 'utf8')
) as Debt[];

type State = {
  id: string;
  /** 走進這個狀態；回傳後 `anchor` 必須看得見。 */
  enter: (page: Page) => Promise<void>;
  anchor: (page: Page) => Locator;
  /** 只在某些視窗格存在的狀態（例如手機才有的設定選單）。 */
  appliesTo?: (viewport: Viewport) => boolean;
  /** 離開這個狀態（關掉對話框、選單），讓下一個狀態從乾淨的畫面開始。 */
  leave?: (page: Page) => Promise<void>;
};

type Surface = {
  id: string;
  root: string;
  /** ART-T1★ 的任務文字字級下限。 */
  minText: number;
  states: State[];
};

async function walk(
  page: Page,
  surface: Surface,
  viewport: Viewport,
  records: ProbeRecord[],
  project: string
) {
  for (const state of surface.states) {
    if (state.appliesTo !== undefined && !state.appliesTo(viewport)) continue;
    await test.step(`${surface.id}／${state.id}`, async () => {
      await state.enter(page);
      await expect(state.anchor(page)).toBeVisible();
      const cell = {
        surface: surface.id,
        state: state.id,
        viewport: viewport.name,
        project
      };
      const pending = CHECKS.filter(
        (check) => debtFor(NOT_YET, cell, check) !== undefined
      );
      expectCell(
        {
          ...cell,
          checks: CHECKS.filter((check: Check) => !pending.includes(check)),
          pending: pending.map((check) => {
            const debt = debtFor(NOT_YET, cell, check)!;
            return { check, owner: debt.owner, since: debt.since };
          }),
          probe: await measure(page, surface.root, surface.minText)
        },
        records,
        NOT_YET
      );
      await state.leave?.(page);
    });
  }
  expectDebtsSettled(records, NOT_YET, surface.id, viewport.name, project);
}

const mobileWorkbench = (viewport: Viewport) => viewport.width <= 768;

// ---------------------------------------------------------------- 預約頁

const PATIENT = {
  name: '手機矩陣患者',
  phone: '0955123456',
  birth: { month: '06', day: '15' }
};

/** 把合成狀態換成出廠狀態加上一處修改，下一次讀取（送出或重新載入）生效。 */
async function storeState(
  page: Page,
  edit: (state: ReturnType<typeof initialState>) => void
) {
  const state = initialState();
  edit(state);
  await page.evaluate(
    ([key, value]) => window.localStorage.setItem(key, value),
    [STORAGE_KEY, JSON.stringify(state)] as const
  );
}

const freshBooking = async (page: Page) => {
  await page.goto('/booking');
  await page.evaluate(() => window.localStorage.clear());
  await page.reload();
};

const booking: Surface = {
  id: 'booking',
  root: 'body',
  minText: 17,
  states: [
    {
      id: 'step1-type',
      enter: freshBooking,
      anchor: (page) => page.locator('[data-booking-type="initial"]')
    },
    {
      id: 'announcement',
      enter: async () => {},
      anchor: (page) => page.locator('#patient-announcement')
    },
    {
      id: 'step1-service',
      enter: async (page) => {
        await page.locator('[data-booking-type="initial"]').click();
      },
      anchor: (page) => page.locator('#patient-services [data-service]').first()
    },
    {
      id: 'step2-slots',
      enter: async (page) => {
        await page.locator('#patient-services [data-service]').first().click();
      },
      anchor: (page) => page.locator('[data-booking-step="2"]')
    },
    {
      id: 'step3-form',
      enter: async (page) => {
        await page.locator('[data-patient-slot]').first().click();
      },
      anchor: (page) => page.locator('[data-booking-step="3"]')
    },
    {
      id: 'step3-errors',
      enter: async (page) => {
        await page.locator('#confirm-patient-booking').click();
      },
      anchor: (page) => page.locator('#patient-name-error')
    },
    {
      // 填好之後、送出之前，時段被別人訂走（合成狀態裡已經沒有任何時段）。
      id: 'submit-failure',
      enter: async (page) => {
        await page.locator('#patient-name').fill(PATIENT.name);
        await page.locator('#patient-phone').fill(PATIENT.phone);
        await fillBirthDate(page, PATIENT.birth);
        await chooseNationality(page);
        await page.locator('#synthetic-confirmation').check();
        await storeState(page, (state) => {
          state.slots = [];
        });
        await page.locator('#confirm-patient-booking').click();
      },
      anchor: (page) =>
        page.locator('#patient-submit-status').filter({ hasText: '未送出預約' })
    },
    {
      id: 'step2-no-slots',
      enter: async (page) => {
        await page.reload();
        await page.locator('[data-booking-type="initial"]').click();
        await page.locator('#patient-services [data-service]').first().click();
      },
      anchor: (page) =>
        page.locator('#patient-slots').getByText('目前沒有可預約時段')
    },
    {
      id: 'maintenance',
      enter: async (page) => {
        await storeState(page, (state) => {
          state.workspace.maintenance.enabled = true;
        });
        await page.reload();
      },
      anchor: (page) => page.locator('#patient-maintenance')
    },
    {
      id: 'success',
      enter: async (page) => {
        await freshBooking(page);
        await createPatientInitialBooking(page, PATIENT);
      },
      anchor: (page) => page.locator('#booking-result')
    },
    {
      id: 'lookup-dialog',
      enter: async (page) => {
        await makeLatestBookingSelfCancellable(page);
        await page.locator('#booking-management-open').click();
      },
      anchor: (page) => page.locator('#booking-lookup-form')
    },
    {
      id: 'lookup-result-reschedule',
      enter: async (page) => {
        await page.locator('#booking-management-close').click();
        await lookupBooking(page, PATIENT);
      },
      anchor: (page) => page.locator('[data-managed-reschedule-slot]')
    },
    {
      id: 'cancel-confirm',
      enter: async (page) => {
        await page.locator('[data-managed-cancel]').click();
      },
      anchor: (page) => page.locator('.confirm-dialog'),
      leave: async (page) => {
        await page.keyboard.press('Escape');
        await expect(page.locator('.confirm-dialog')).toBeHidden();
      }
    }
  ]
};

// ---------------------------------------------------------------- 工作臺

/** 換工作區：hash 改變後該區標題取得焦點並平滑捲過去，等它停下來。 */
async function openSection(page: Page, section: string, heading: string) {
  await page.evaluate((hash) => {
    window.location.hash = hash;
  }, section);
  await expect(page.locator(`#${heading}`)).toBeFocused();
  await settingsReady(page);
  await waitForScrollIdle(page);
}

const LONGEST_NAME = '手機矩陣最長姓名測試患者'.repeat(3).slice(0, 30);

const firstCard = (page: Page) =>
  page.locator('[data-appointment-card]').first();

const workbench: Surface = {
  id: 'workbench',
  root: 'body',
  minText: 16,
  states: [
    {
      id: 'login',
      enter: async (page) => {
        await page.goto('/staff');
      },
      anchor: (page) => page.locator('#login-view')
    },
    {
      id: 'overview',
      enter: async (page) => {
        await login(page, 'admin', { awaitBoot: true });
      },
      anchor: (page) => page.locator('#overview-heading')
    },
    {
      id: 'more-panel',
      appliesTo: mobileWorkbench,
      enter: async (page) => {
        await page.locator('[data-nav-more]').click();
        await expect(page.locator('#more-section')).toBeVisible();
      },
      anchor: (page) => page.locator('#more-section'),
      leave: async (page) => {
        await page.locator('#workspace-navigation [href="#overview"]').click();
        await expect(page.locator('#overview')).toBeVisible();
      }
    },
    {
      id: 'notifications',
      enter: async (page) => {
        await page.locator('#nav-bell').click();
      },
      anchor: (page) => page.locator('#notification-popover'),
      leave: async (page) => {
        await page.locator('#notification-close').click();
        await expect(page.locator('#notification-popover')).toBeHidden();
      }
    },
    {
      id: 'appointments-zero',
      enter: async (page) => {
        await openSection(page, 'appointments-section', 'appointments-heading');
        await showAllAppointments(page);
        await expect(page.locator('[data-appointment-card]')).toHaveCount(0);
      },
      anchor: (page) => page.locator('#appointments-heading')
    },
    {
      id: 'booking-form',
      enter: async (page) => {
        await showPanel(page, 'booking-section');
        // 月曆是另外載入的，等它畫好再量，不然有時量到的是空的。
        await expect(page.locator('#slots [data-sc-month]')).toBeVisible();
      },
      anchor: (page) => page.locator('#booking-form')
    },
    {
      id: 'booking-done',
      enter: async (page) => {
        await createBooking(page, { stay: true });
        await waitForScrollIdle(page);
      },
      anchor: (page) => page.locator('#booking-done')
    },
    {
      id: 'appointments-one',
      enter: async (page) => {
        await openSection(page, 'appointments-section', 'appointments-heading');
        await showAllAppointments(page);
        await expect(page.locator('[data-appointment-card]')).toHaveCount(1);
        await waitForScrollIdle(page);
      },
      anchor: firstCard
    },
    {
      id: 'card-open',
      enter: async (page) => {
        await openCard(firstCard(page));
      },
      anchor: (page) => firstCard(page).locator('.appt-detail')
    },
    {
      id: 'card-cancel',
      enter: async (page) => {
        await firstCard(page)
          .locator('[data-appointment-action="cancel"]')
          .click();
      },
      anchor: (page) =>
        firstCard(page).locator('[data-appointment-form="cancel"]')
    },
    {
      id: 'card-reschedule',
      enter: async (page) => {
        await firstCard(page).locator('[data-card-reschedule]').click();
        await expect(
          firstCard(page).locator('[data-reschedule-form] [data-sc-month]')
        ).toBeVisible();
        await waitForScrollIdle(page);
      },
      anchor: (page) => firstCard(page).locator('[data-reschedule-form]'),
      leave: async (page) => {
        await firstCard(page)
          .locator('[data-reschedule-form] [data-card-panel-close]')
          .click();
      }
    },
    {
      id: 'confirm-dialog',
      enter: async (page) => {
        await firstCard(page)
          .locator('[data-appointment-action="delete"]')
          .click();
      },
      anchor: (page) => page.locator('dialog.confirm-dialog'),
      leave: async (page) => {
        await page.keyboard.press('Escape');
        await expect(page.locator('dialog.confirm-dialog')).toBeHidden();
      }
    },
    {
      id: 'appointments-longest-name',
      enter: async (page) => {
        await createBooking(page, {
          name: LONGEST_NAME,
          phone: '0933222111'
        });
        await showAllAppointments(page);
        await waitForScrollIdle(page);
      },
      anchor: (page) =>
        page
          .locator('[data-appointment-card]')
          .filter({ hasText: LONGEST_NAME })
    },
    {
      // 複製的是第一筆（一般姓名），最長姓名那一筆在這裡被換掉。
      id: 'appointments-many',
      enter: async (page) => {
        await seedAppointmentCopies(page);
        await showAllAppointments(page);
        await waitForScrollIdle(page);
        expect(
          await page.locator('[data-appointment-card]').count()
        ).toBeGreaterThan(1);
      },
      anchor: firstCard
    },
    {
      id: 'batch-bar',
      enter: async (page) => {
        await firstCard(page).locator('[data-appointment-select]').check();
      },
      anchor: (page) => page.locator('#appointment-batch-bar')
    },
    {
      id: 'week-view',
      enter: async (page) => {
        await showPanel(page, 'week-section');
      },
      anchor: (page) => page.locator('#week-view')
    },
    {
      // 兩位看完診、還沒登錄回診：今天頁有提醒膠囊。
      id: 'overview-tasks',
      enter: async (page) => {
        await page.evaluate((key) => {
          const state = JSON.parse(window.localStorage.getItem(key)!);
          for (const item of state.appointments.slice(0, 2))
            Object.assign(item, {
              status: 'completed',
              startsAt: new Date(Date.now() - 86_400_000).toISOString()
            });
          window.localStorage.setItem(key, JSON.stringify(state));
        }, STORAGE_KEY);
        await page.goto('/staff#overview');
        await page.reload();
        await settingsReady(page);
        await waitForScrollIdle(page);
      },
      anchor: (page) => page.locator('#task-list .task-pill').first()
    },
    {
      id: 'follow-ups',
      enter: async (page) => {
        await openSection(page, 'follow-up-section', 'follow-up-heading');
        await page.getByRole('button', { name: '登錄回診' }).first().click();
        await page
          .locator('[data-follow-up-form] select[name="status"]')
          .selectOption('required');
        await waitForScrollIdle(page);
      },
      anchor: (page) => page.locator('[data-follow-up-form]')
    },
    {
      id: 'schedule',
      enter: (page) =>
        openSection(page, 'schedule-section', 'schedule-heading'),
      anchor: (page) => page.locator('#schedule-heading')
    },
    {
      id: 'cases',
      enter: (page) => openSection(page, 'case-section', 'case-heading'),
      anchor: (page) => page.locator('#case-heading')
    },
    {
      id: 'accounts',
      enter: (page) =>
        openSection(page, 'accounts-section', 'accounts-heading'),
      anchor: (page) => page.locator('#accounts-heading')
    },
    {
      id: 'audit',
      enter: (page) => openSection(page, 'audit-section', 'audit-heading'),
      anchor: (page) => page.locator('#audit-heading')
    }
  ]
};

// ---------------------------------------------------------------- 日曆審核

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
    before: { kind: 'appointment', displayLabel: 'A19 初診 止鼾', ...at(12, 5) }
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
    before: { kind: 'appointment', displayLabel: 'A22 初診 醫美', ...at(17, 6) }
  },
  INVALID
];

type Review = {
  signedIn: boolean;
  candidates: unknown[];
  listFails: boolean;
  decisionFails: boolean;
};

/** 全部 /v1 都是合成回應；外部網址一律擋掉，量測不受網路影響。 */
async function mockReview(page: Page, review: Review) {
  await page.addInitScript((role) => {
    if (sessionStorage.getItem('calPilotCsrf') === null)
      sessionStorage.setItem('calPilotCsrf', 'csrf_test_token');
    sessionStorage.setItem('calPilotRole', role);
  }, reviewRole);
  await page.route(
    (url) => url.hostname !== '127.0.0.1',
    (route) => route.abort()
  );
  await page.route('**/v1/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/v1/calendar-session/me') {
      if (review.signedIn)
        await route.fulfill({
          json: { actorId: 'opaque_server_staff', actorRole: reviewRole }
        });
      else
        await route.fulfill({
          status: 401,
          json: { error: { code: 'AUTHENTICATION_REQUIRED' } }
        });
      return;
    }
    if (path === '/v1/calendar-session/client-config') {
      await route.fulfill({
        json: {
          apiKey: 'test-api-key',
          authDomain: 'example.invalid',
          projectId: 'test-project',
          appId: 'test-app-id'
        }
      });
      return;
    }
    if (path === '/v1/calendar/status') {
      await route.fulfill({
        json: {
          health: 'healthy',
          activeSource: null,
          lastSuccessfulSyncAt: null,
          nextScheduledSyncAt: null,
          pendingCandidateCount: review.candidates.filter(
            ({ status }) => status === 'pending'
          ).length,
          conflictCount: 0,
          expiresAt: '2030-09-30T00:00:00.000Z'
        }
      });
      return;
    }
    if (path === '/v1/calendar/candidates' && request.method() === 'GET') {
      if (review.listFails)
        await route.fulfill({
          status: 503,
          json: { error: { code: 'SERVICE_UNAVAILABLE' } }
        });
      else await route.fulfill({ json: review.candidates });
      return;
    }
    const decided = /^\/v1\/calendar\/candidates\/([^/]+)\/[a-z]+$/.exec(path);
    if (decided !== null && request.method() === 'POST') {
      if (review.decisionFails) {
        await route.fulfill({
          status: 503,
          json: { error: { code: 'SERVICE_UNAVAILABLE' } }
        });
        return;
      }
      review.candidates = review.candidates.filter(
        (candidate) =>
          (candidate as { candidateId: string }).candidateId !== decided[1]
      );
      await route.fulfill({ json: { candidate: {}, projection: null } });
      return;
    }
    if (path === '/v1/calendar/availability') {
      await route.fulfill({
        json: {
          generatedAt: '2030-09-01T00:00:00.000Z',
          sourceVersion: 1,
          blocks: []
        }
      });
      return;
    }
    if (path === '/v1/calendar/synthetic-patients') {
      await route.fulfill({ json: [{ patientCode: 'A17' }] });
      return;
    }
    // MAINTAINER-ROLE-2026-12-15: the review page never reads the maintainer
    // tools; a stray request must fail the cell, not be answered.
    if (
      path === '/v1/calendar/sources' ||
      path.startsWith('/v1/calendar/synthetic-appointments')
    ) {
      await route.fulfill({
        status: 403,
        json: {
          error: {
            code: 'AUTHORIZATION_DENIED',
            message: '沒有權限執行這個動作。'
          }
        }
      });
      return;
    }
    await route.fulfill({ status: 404, json: {} });
  });
}

const REVIEW_URL = '/staff?calendarPilot=1';
const reviewHeading = (page: Page) =>
  page.getByRole('heading', { name: '待確認的 Google 日曆變更' });

function calendarSurface(review: Review): Surface {
  const show = async (page: Page, candidates: unknown[]) => {
    Object.assign(review, {
      signedIn: true,
      candidates: [...candidates],
      listFails: false,
      decisionFails: false
    });
    await page.goto(REVIEW_URL);
    await expect(reviewHeading(page)).toBeVisible();
    await waitForScrollIdle(page);
  };
  return {
    id: 'calendar',
    root: '.calendar-pilot-root',
    minText: 16,
    states: [
      {
        id: 'login',
        enter: async (page) => {
          review.signedIn = false;
          await page.goto(REVIEW_URL);
        },
        anchor: (page) => page.getByRole('heading', { name: '日曆審核登入' })
      },
      {
        id: 'list-zero',
        enter: (page) => show(page, []),
        anchor: (page) => page.getByText('目前沒有要確認的。')
      },
      {
        id: 'list-one',
        enter: (page) => show(page, [INVALID]),
        anchor: (page) => reviewCard(page, '格式需修正')
      },
      {
        id: 'correction-form',
        enter: async (page) => {
          await page.getByRole('button', { name: '補上資料' }).click();
        },
        anchor: (page) => page.getByRole('dialog', { name: '補上資料' }),
        leave: async (page) => {
          await page
            .getByRole('dialog', { name: '補上資料' })
            .getByRole('button', { name: '關閉' })
            .click();
          await expect(
            page.getByRole('dialog', { name: '補上資料' })
          ).toBeHidden();
        }
      },
      {
        id: 'list-many',
        enter: (page) => show(page, MANY),
        anchor: (page) => reviewCard(page, '忙碌：會議')
      },
      {
        id: 'diff',
        enter: async (page) => {
          await reviewCard(
            page,
            '測試患者 17 初診 止鼾'
          ).scrollIntoViewIfNeeded();
        },
        anchor: (page) =>
          reviewCard(page, '測試患者 17 初診 止鼾').locator(
            '[data-candidate-diff]'
          )
      },
      {
        id: 'decision-buttons',
        enter: async () => {},
        anchor: (page) =>
          reviewCard(page, '測試患者 17 初診 止鼾').getByRole('button', {
            name: '保留診所的時間'
          })
      },
      {
        id: 'decision-confirm',
        enter: async (page) => {
          await reviewCard(page, '測試患者 17 初診 止鼾')
            .getByRole('button', { name: '保留診所的時間' })
            .click();
        },
        anchor: (page) =>
          page.getByRole('dialog', { name: '保留診所的時間？' }),
        leave: async (page) => {
          await page.keyboard.press('Escape');
          await expect(
            page.getByRole('dialog', { name: '保留診所的時間？' })
          ).toHaveCount(0);
        }
      },
      {
        id: 'filter',
        enter: async (page) => {
          await page
            .locator('[data-candidate-filter]')
            .getByRole('button', { name: /^忙碌/ })
            .click();
        },
        anchor: (page) => reviewCard(page, '忙碌：休假'),
        leave: async (page) => {
          await page
            .locator('[data-candidate-filter]')
            .getByRole('button', { name: /^全部/ })
            .click();
        }
      },
      {
        id: 'result-message',
        enter: async (page) => {
          await reviewCard(page, '忙碌：會議')
            .getByRole('button', { name: '新增忙碌時段' })
            .click();
          await expect(reviewCard(page, '忙碌：會議')).toHaveCount(0);
        },
        anchor: (page) =>
          page.getByRole('status').filter({ hasText: '已新增忙碌時段' })
      },
      {
        id: 'decision-error',
        enter: async (page) => {
          review.decisionFails = true;
          await reviewCard(page, '忙碌：休假')
            .getByRole('button', { name: '新增忙碌時段' })
            .click();
        },
        anchor: (page) => reviewCard(page, '忙碌：休假').getByRole('alert')
      },
      {
        id: 'load-error',
        enter: async (page) => {
          review.listFails = true;
          await page.goto(REVIEW_URL);
        },
        anchor: (page) => page.getByRole('button', { name: '重新讀取' })
      }
    ]
  };
}

// ---------------------------------------------------------------- 量測自我檢查

test('量測：label 包住的控制項照樣量 44px 與形狀，句中連結不量，找不到範圍就丟錯', async ({
  page
}) => {
  await page.setContent(`<main id="root">
    <p>請看<a href="#more">這裡</a>的說明。</p>
    <label>類型<select style="height:30px;border:0;background:transparent;font-size:16px"><option>甲</option></select></label>
    <label><input type="checkbox">同意</label>
    <button style="height:30px;font-size:16px">送出</button>
    <p class="note" style="font-size:12px">小字說明</p>
  </main>`);
  const result = await measure(page, '#root', 16);
  const keys = (findings: { key: string }[]) =>
    findings.map((finding) => finding.key);
  expect(keys(result.target44)).toEqual([
    'main#root > label > select「類型」',
    'main#root > label > input「同意」',
    'main#root > button「送出」'
  ]);
  expect(keys(result.shape)).toEqual(['main#root > label > select「類型」']);
  for (const field of [
    'borderTopStyle=',
    'borderTopWidth=',
    'borderTopColor=',
    'backgroundColor=',
    'appearance=',
    '--surface=',
    '--field-border=',
    'styleSheets=',
    'readyState='
  ])
    expect(result.shape[0]?.detail).toContain(field);
  expect(keys(result.text)).toEqual(['p.note']);
  await expect(measure(page, '#missing', 16)).rejects.toThrow(
    '找不到量測範圍 #missing'
  );
});

test('量測：次要文字依 R-6 可以 14px，任務文字用該介面的字級', async ({
  page
}) => {
  await page.setContent(`<main id="root">
    <p class="eyebrow" style="font-size:14px">BOOKING</p>
    <span class="cp-badge" style="font-size:14px">測試資料</span>
    <code style="font-size:14px">A17</code>
    <dl><dt style="font-size:14px">修改前</dt><dd style="font-size:14px">9/8</dd></dl>
    <div class="cp-metric"><span style="font-size:14px">待審</span><strong style="font-size:14px">3</strong></div>
    <label style="font-size:14px">電話<input style="font-size:16px"></label>
    <span class="environment-badge" style="font-size:13px">內部測試</span>
    <p class="field-hint" style="font-size:14px">格式：0912345678</p>
    <span class="status-chip" style="font-size:14px">已確認</span>
    <p class="body" style="font-size:16px">請於門診時間前十分鐘抵達。</p>
  </main>`);
  const keys = async (minText: number) =>
    (await measure(page, '#root', minText)).text.map((finding) => finding.key);
  // 欄位標籤、格式說明、狀態、比對的值、指標的數值是任務文字；徽章低於 14px
  // 也不行。
  const task = [
    'main#root > dl > dd',
    'div.cp-metric > strong',
    'main#root > label',
    'span.environment-badge',
    'p.field-hint',
    'span.status-chip'
  ];
  expect(await keys(16)).toEqual(task);
  // 預約頁的任務文字是 17px（ART-T1★）。
  expect(await keys(17)).toEqual([...task, 'p.body']);
});

// ---------------------------------------------------------------- 矩陣

for (const viewport of VIEWPORTS) {
  test.describe(`手機矩陣 ${viewport.name}（${viewport.width}×${viewport.height}）`, () => {
    test.use({
      viewport: { width: viewport.width, height: viewport.height }
    });

    test('預約頁', async ({ page }, testInfo) => {
      const records: ProbeRecord[] = [];
      try {
        await walk(page, booking, viewport, records, testInfo.project.name);
      } finally {
        await attachProbes(testInfo, records);
      }
    });

    test('工作臺', async ({ page }, testInfo) => {
      const records: ProbeRecord[] = [];
      try {
        await walk(page, workbench, viewport, records, testInfo.project.name);
      } finally {
        await attachProbes(testInfo, records);
      }
    });

    test('日曆審核', async ({ page }, testInfo) => {
      const review: Review = {
        signedIn: true,
        candidates: [],
        listFails: false,
        decisionFails: false
      };
      await mockReview(page, review);
      const records: ProbeRecord[] = [];
      try {
        await walk(
          page,
          calendarSurface(review),
          viewport,
          records,
          testInfo.project.name
        );
      } finally {
        await attachProbes(testInfo, records);
      }
    });
  });
}
