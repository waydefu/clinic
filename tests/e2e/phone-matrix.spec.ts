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
  expandReschedule,
  fillBirthDate,
  lookupBooking,
  makeLatestBookingSelfCancellable,
  styled
} from './support/patient';
import {
  openCorrection,
  openSteps,
  reviewCard
} from './support/calendar-review';
import {
  CHECKS,
  GOOD_BASICS,
  VIEWPORTS,
  attachProbes,
  debtFor,
  expectCell,
  expectDebtsSettled,
  measure,
  measureBasics,
  type Check,
  type Debt,
  type ProbeRecord,
  type Viewport
} from './support/phone-matrix';
import {
  clickDelete,
  STORAGE_KEY,
  createBooking,
  login,
  openCard,
  showPanel,
  seedAppointmentCopies,
  seedBooked,
  settingsReady,
  showAllAppointments,
  waitForScrollIdle
} from './support/workbench';
import { CALENDAR_NOTICE_LISTS } from './support/calendar-review.js';
import { doubleText, strays } from './support/text-size';

// PHONE-GATE：三個介面 × 狀態清單 × 六個視窗格，Chromium 與 WebKit 各跑一次
// （WebKit 清單在 scripts/e2e-webkit-specs.mjs）。狀態清單是
// docs/design/art-layout-standard.md §4.3；每個視窗格依任務順序走過那個介面的狀態，
// 每到一個狀態就量六項（tests/e2e/support/phone-matrix.ts）。一個介面切成幾段（`part`），
// 一段一支測試：整個介面一次走完，在慢的 WebKit 機器上要 24 秒，離 30 秒的上限太近。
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
  /** 從這個狀態開始新的一段，直到下一個有 `part` 的狀態；每一段是一支獨立的測試。 */
  part?: {
    /** 寫在測試名稱裡：這一段走過什麼。 */
    name: string;
    /** 從空白頁走到這個狀態之前；`enter` 自己會打開頁面的不用寫。 */
    arrive?: (page: Page) => Promise<void>;
  };
  /** 走進這個狀態；回傳後 `anchor` 必須看得見。 */
  enter: (page: Page) => Promise<void>;
  anchor: (page: Page) => Locator;
  /** 只在某些視窗格存在的狀態（例如手機才有的設定選單）。 */
  appliesTo?: (viewport: { width: number }) => boolean;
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

type Part = NonNullable<State['part']> & { states: State[] };

/** 依 `part` 切段；第一個狀態沒寫 `part` 就在載入時丟錯，不會有狀態沒人走。 */
function partsOf({ states }: Surface): Part[] {
  const parts: Part[] = [];
  for (const state of states) {
    if (state.part !== undefined) parts.push({ ...state.part, states: [] });
    parts.at(-1)!.states.push(state);
  }
  return parts;
}

async function walk(
  page: Page,
  surface: Surface,
  part: Part,
  viewport: Viewport,
  records: ProbeRecord[],
  project: string
) {
  // 只結算這一段走得到的欠項；每一筆都落在同一段裡，由下面的自我檢查把關。
  const debts = NOT_YET.filter((debt) =>
    part.states.some(({ id }) => debt.states.includes(id))
  );
  await part.arrive?.(page);
  for (const state of part.states) {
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
      expect
        .soft(
          await measureBasics(page, surface.root),
          `${surface.id}／${state.id} ${viewport.name}`
        )
        .toEqual(GOOD_BASICS);
      await state.leave?.(page);
    });
  }
  expectDebtsSettled(records, debts, surface.id, viewport.name, project);
}

/** 桌機 1280：不套手機的 44px，只量不橫捲、控制項不被切、24px 與等寬數字。 */
const DESKTOP = { name: 'D1280', width: 1280, height: 900 };

async function walkDesktop(page: Page, surface: Surface, part: Part) {
  await part.arrive?.(page);
  for (const state of part.states) {
    if (state.appliesTo !== undefined && !state.appliesTo(DESKTOP)) continue;
    await test.step(`${surface.id}／${state.id}`, async () => {
      await state.enter(page);
      await expect(state.anchor(page)).toBeVisible();
      const { overflow, clipped } = await measure(
        page,
        surface.root,
        surface.minText
      );
      expect
        .soft(
          {
            overflow: Math.max(0, overflow),
            clipped,
            ...(await measureBasics(page, surface.root))
          },
          `${surface.id}／${state.id} ${DESKTOP.name}`
        )
        .toEqual({ overflow: 0, clipped: [], ...GOOD_BASICS });
      await state.leave?.(page);
    });
  }
}

const mobileWorkbench = ({ width }: { width: number }) => width <= 768;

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
  await styled(page, 'patient-brand');
};

const booking: Surface = {
  id: 'booking',
  root: 'body',
  minText: 17,
  states: [
    {
      id: 'step1-type',
      part: { name: '選類型到填資料' },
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
      id: 'step3-policy',
      enter: async (page) => {
        await page.locator('#open-privacy-policy').click();
      },
      anchor: (page) =>
        page
          .locator('.policy-dialog-body')
          .getByRole('heading', { name: '一、誰在收您的資料' }),
      leave: async (page) => {
        await page.keyboard.press('Escape');
        await expect(page.locator('.policy-dialog')).toBeHidden();
      }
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
      part: {
        name: '沒約到、沒有時段、暫停服務',
        arrive: async (page) => {
          await freshBooking(page);
          await page.locator('[data-booking-type="initial"]').click();
          await page
            .locator('#patient-services [data-service]')
            .first()
            .click();
          await page.locator('[data-patient-slot]').first().click();
          await page.locator('#confirm-patient-booking').click();
          await expect(page.locator('#patient-name-error')).toBeVisible();
        }
      },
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
        page
          .locator('#patient-submit-status')
          .filter({ hasText: /未送出預約|沒約到/ })
    },
    {
      id: 'step2-no-slots',
      enter: async (page) => {
        await page.reload();
        await page.locator('[data-booking-type="initial"]').click();
        await page.locator('#patient-services [data-service]').first().click();
      },
      anchor: (page) =>
        page.locator('#patient-slots').getByText('目前沒有可以約的時間')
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
      part: { name: '約好了、查詢、改期、取消' },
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
        await expandReschedule(page);
      },
      anchor: (page) => page.locator('[data-managed-reschedule-slot]'),
      leave: async (page) => {
        await page.getByRole('button', { name: '返回', exact: true }).click();
      }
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
      part: { name: '登入到約好一筆' },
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
      part: {
        name: '找預約的一筆',
        arrive: async (page) => {
          await login(page, 'admin', { awaitBoot: true });
          await createBooking(page, { stay: true });
          // 結果出來才換頁；先走的話，工作臺會改在上方多寫一句「已約好」。
          await expect(page.locator('#booking-done')).toBeVisible();
        }
      },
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
        await clickDelete(firstCard(page));
      },
      anchor: (page) => page.locator('dialog.confirm-dialog'),
      leave: async (page) => {
        await page.keyboard.press('Escape');
        await expect(page.locator('dialog.confirm-dialog')).toBeHidden();
      }
    },
    {
      id: 'appointments-longest-name',
      part: {
        name: '最長姓名、很多筆、本週',
        // 登入、建立預約的畫面由上一段走。
        arrive: (page) => seedBooked(page)
      },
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
      part: {
        name: '今天的提醒、回診、設定',
        arrive: async (page) => {
          await login(page, 'admin', { awaitBoot: true });
          await createBooking(page);
          await seedAppointmentCopies(page);
        }
      },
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
  /** 用哪個角色開審核頁；沒寫就是能建立預約、權限最少的那一個。 */
  role?: string;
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
          json: {
            actorId: 'opaque_server_staff',
            actorRole: review.role ?? reviewRole
          }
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
          lastSuccessfulSyncAt: '2030-09-01T00:00:00.000Z',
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
    // 還沒送到 Google 日曆的、日曆改了要看一下的：這些畫面都沒有。
    if (CALENDAR_NOTICE_LISTS.test(path)) {
      await route.fulfill({ json: { items: [], truncated: false } });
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

const newReview = (): Review => ({
  signedIn: true,
  candidates: [],
  listFails: false,
  decisionFails: false
});

const REVIEW_URL = '/staff?calendarPilot=1';
// 清單空了只剩一個標題，文字也不同，所以認標記不認字。
const reviewHeading = (page: Page) => page.locator('[data-candidates-heading]');

function calendarSurface(review: Review): Surface {
  const show = async (
    page: Page,
    candidates: unknown[],
    role = reviewRole as string
  ) => {
    await page.addInitScript(
      (value) => sessionStorage.setItem('calPilotRole', value),
      role
    );
    Object.assign(review, {
      role,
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
        part: { name: '登入、一筆、步驟單' },
        enter: async (page) => {
          review.signedIn = false;
          await page.goto(REVIEW_URL);
        },
        anchor: (page) => page.getByRole('heading', { name: '日曆審核登入' })
      },
      {
        // 「沒送到」那份清單只有主管和維護者讀得到，兩份都讀完才有這個畫面。
        id: 'list-zero',
        enter: (page) => show(page, [], 'manager'),
        anchor: (page) => page.getByText('有新的變更會列在這裡')
      },
      {
        id: 'list-zero-front-desk',
        enter: (page) => show(page, []),
        anchor: (page) =>
          page.getByRole('heading', { name: '沒有要確認的變更' })
      },
      {
        id: 'list-one',
        enter: (page) => show(page, [INVALID]),
        anchor: (page) => reviewCard(page, '格式需修正')
      },
      ...(['客人預約', '忙碌', '都不是'] as const).map((kind, index) => ({
        id: `steps-${['guest', 'busy', 'neither'][index]}`,
        enter: async (page: Page) => {
          await openSteps(page, kind);
        },
        anchor: (page: Page) => page.getByRole('dialog', { name: kind }),
        leave: async (page: Page) => {
          await page.keyboard.press('Escape');
          await expect(page.getByRole('dialog', { name: kind })).toBeHidden();
        }
      })),
      {
        id: 'correction-form',
        enter: async (page) => {
          await openCorrection(page);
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
        part: { name: '很多筆、決定、讀不到' },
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
            .getByRole('button', { name: '新增忙碌時段', exact: true })
            .click();
          await page
            .getByRole('dialog')
            .getByRole('button', { name: '新增忙碌時段', exact: true })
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
            .getByRole('button', { name: '新增忙碌時段', exact: true })
            .click();
          await page
            .getByRole('dialog')
            .getByRole('button', { name: '新增忙碌時段', exact: true })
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

// 日曆審核的狀態要綁每支測試自己的合成回應，這裡只取段名。
const reviewParts = partsOf(calendarSurface(newReview()));

test('NOT_YET：每一筆都有人結算', () => {
  // 一筆欠項的發現是它涵蓋的狀態合起來算的：跨了兩段就分不出哪一段少了；狀態或視窗格
  // 寫錯、漏寫，就沒有一條測試會去結算它。要跨段時，一段登記一筆。
  const parts = [booking, workbench, calendarSurface(newReview())].flatMap(
    (surface) =>
      partsOf(surface).map(({ states }) => ({ surface: surface.id, states }))
  );
  // 登記的視窗格要存在，而且至少走得到一個登記的狀態（有的狀態只在手機寬度才有）。
  const settled = ({ surface, states, known }: Debt) => {
    const part = parts.find(
      (each) =>
        each.surface === surface &&
        states.every((id) => each.states.some((state) => state.id === id))
    );
    const listed = part?.states.filter(({ id }) => states.includes(id)) ?? [];
    return (
      Object.keys(known).length > 0 &&
      Object.keys(known).every((cell) => {
        const name = cell.replace(/^(?:chromium|webkit):/, '');
        const viewport = VIEWPORTS.find((each) => each.name === name);
        return (
          viewport !== undefined &&
          listed.some(({ appliesTo }) => appliesTo?.(viewport) ?? true)
        );
      })
    );
  };
  // 清單常常是空的：先確認這個檢查真的擋得住寫錯的一筆。
  const [first, second] = partsOf(booking);
  const good: Debt = {
    surface: booking.id,
    check: 'text',
    states: [first!.states[0]!.id],
    known: { M320: ['p.example'] },
    owner: '範例',
    since: '2026-12-27',
    why: '範例'
  };
  expect(settled(good)).toBe(true);
  expect(settled({ ...good, known: { 'webkit:M320': 4 } })).toBe(true);
  const mistakes: Partial<Debt>[] = [
    { states: [] },
    { states: ['沒有這個狀態'] },
    { states: [first!.states[0]!.id, second!.states[0]!.id] },
    { surface: '沒有這個介面' },
    { known: {} },
    { known: { M32O: ['p.example'] } },
    // 只有手機才有的選單，登記在 1024 寬。
    {
      surface: workbench.id,
      check: 'overflow',
      states: ['more-panel'],
      known: { T1024: 40 }
    }
  ];
  for (const wrong of mistakes)
    expect(settled({ ...good, ...wrong }), JSON.stringify(wrong)).toBe(false);
  expect(NOT_YET.filter((debt) => !settled(debt))).toEqual([]);

  // 同一格登記兩筆時，只有第一筆會被拿來比，第二筆永遠沒有人結算。
  const claimed = ({ surface, check, states, known }: Debt) => [
    ...new Set(
      Object.keys(known)
        .flatMap((cell) =>
          cell.includes(':') ? [cell] : [`chromium:${cell}`, `webkit:${cell}`]
        )
        .flatMap((cell) =>
          states.map((state) => `${surface} ${check} ${state} ${cell}`)
        )
    )
  ];
  const twice = (debts: Debt[]) =>
    debts
      .flatMap(claimed)
      .filter((cell, index, all) => all.indexOf(cell) !== index);
  expect(twice([good, { ...good, known: { 'webkit:M320': [] } }])).toEqual([
    `${good.surface} text ${good.states[0]} webkit:M320`
  ]);
  expect(twice([good, { ...good, known: { M390: [] } }])).toEqual([]);
  expect(twice(NOT_YET)).toEqual([]);
});

for (const viewport of VIEWPORTS) {
  test.describe(`手機矩陣 ${viewport.name}（${viewport.width}×${viewport.height}）`, () => {
    test.use({
      viewport: { width: viewport.width, height: viewport.height }
    });

    for (const [title, surface] of [
      ['預約頁', booking],
      ['工作臺', workbench]
    ] as const)
      for (const part of partsOf(surface))
        test(`${title}：${part.name}`, async ({ page }, testInfo) => {
          const records: ProbeRecord[] = [];
          try {
            await walk(
              page,
              surface,
              part,
              viewport,
              records,
              testInfo.project.name
            );
          } finally {
            await attachProbes(testInfo, records);
          }
        });

    for (const [index, { name }] of reviewParts.entries())
      test(`日曆審核：${name}`, async ({ page }, testInfo) => {
        const review = newReview();
        await mockReview(page, review);
        const surface = calendarSurface(review);
        const records: ProbeRecord[] = [];
        try {
          await walk(
            page,
            surface,
            partsOf(surface)[index]!,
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

test.describe('桌機 1280', () => {
  test.use({ viewport: { width: DESKTOP.width, height: DESKTOP.height } });

  for (const [title, surface] of [
    ['預約頁', booking],
    ['工作臺', workbench]
  ] as const)
    for (const part of partsOf(surface))
      test(`${title}：${part.name}`, ({ page }) =>
        walkDesktop(page, surface, part));

  for (const [index, { name }] of reviewParts.entries())
    test(`日曆審核：${name}`, async ({ page }) => {
      const review = newReview();
      await mockReview(page, review);
      const surface = calendarSurface(review);
      await walkDesktop(page, surface, partsOf(surface)[index]!);
    });
});

// ---------------------------------------------------------------- 預約狀態

// 每一種狀態一位客人；時鐘停在 2030-10-16（三）14:00。
const STATE_DAY = '2030-10-16';
const STATE_ROWS: {
  id: string;
  name: string;
  time: string;
  status: string;
  shown: string;
  followUp?: boolean;
  byPatient?: boolean;
}[] = [
  {
    id: 'done',
    name: '王美玲',
    time: '12:00',
    status: 'completed',
    shown: '已完成'
  },
  {
    id: 'back',
    name: '張家豪',
    time: '12:30',
    status: 'completed',
    shown: '要回診',
    followUp: true
  },
  {
    id: 'missed',
    name: '李佩珊',
    time: '13:00',
    status: 'no_show',
    shown: '爽約'
  },
  {
    id: 'late',
    name: '劉建國',
    time: '13:15',
    status: 'confirmed',
    shown: '未到'
  },
  {
    id: 'here',
    name: '林志明',
    time: '13:45',
    status: 'arrived',
    shown: '已到診'
  },
  {
    id: 'booked',
    name: '陳小安',
    time: '15:00',
    status: 'confirmed',
    shown: '已約'
  },
  {
    id: 'off',
    name: '黃俊傑',
    time: '16:00',
    status: 'cancelled',
    shown: '已取消'
  },
  {
    id: 'self',
    name: '吳淑芬',
    time: '16:30',
    status: 'cancelled',
    shown: '客人取消',
    byPatient: true
  }
];

async function seedStates(page: Page) {
  await page.clock.setFixedTime(new Date(`${STATE_DAY}T14:00:00+08:00`));
  await login(page);
  await createBooking(page);
  await page.evaluate(
    ([key, day, rows]) => {
      const state = JSON.parse(window.localStorage.getItem(key)!);
      const [patient] = state.patients;
      const [source] = state.appointments;
      const at = (time: string) =>
        new Date(`${day}T${time}:00+08:00`).toISOString();
      state.patients = rows.map((row, index) => ({
        ...patient,
        id: `patient_${row.id}`,
        name: row.name,
        phone: `091200000${index}`
      }));
      state.appointments = rows.map((row) => ({
        ...source,
        id: row.id,
        slotId: `slot_${row.id}`,
        patientId: `patient_${row.id}`,
        startsAt: at(row.time),
        status: row.status,
        ...(row.byPatient ? { patientCancelledAt: at('10:00') } : {})
      }));
      state.followUps = rows
        .filter((row) => row.followUp)
        .map((row) => ({
          id: `follow_${row.id}`,
          appointmentId: row.id,
          status: 'required',
          decidedBy: 'admin',
          dueDate: '2030-10-24'
        }));
      window.localStorage.setItem(key, JSON.stringify(state));
    },
    [STORAGE_KEY, STATE_DAY, STATE_ROWS] as const
  );
  await page.goto('/staff#overview');
  await page.reload();
  await settingsReady(page);
}

/** 看得見的狀態：字與圖示的線條。圖示小於 16px 或沒有字就是空字串。 */
const readStatus = (host: Locator) =>
  host.evaluate((element) => {
    const mark = element.querySelector('.status-icon');
    const svg = mark?.querySelector('svg');
    const visible = (node: Element, least: number) => {
      const rect = node.getBoundingClientRect();
      return rect.width >= least && rect.height >= least;
    };
    return {
      text: visible(element, 16) ? (element.textContent ?? '').trim() : '',
      shape: svg && visible(svg, 16) ? svg.innerHTML : ''
    };
  });

/** 每一種狀態都有字，也有自己的形狀：兩種狀態不能共用一個圖示。 */
function expectOwnShapes(seen: Map<string, string>, where: string) {
  for (const [text, shape] of seen)
    expect(shape, `${where}：「${text}」沒有看得見的圖示`).not.toBe('');
  expect(new Set(seen.values()).size, `${where}：有兩種狀態同一個圖示`).toBe(
    seen.size
  );
}

for (const width of [320, 390, 1280]) {
  test.describe(`預約狀態不靠顏色 ${width}`, () => {
    test.use({ viewport: { width, height: width === 320 ? 568 : 900 } });

    test('今天、找預約、本週、回診：每一種狀態都有字和自己的形狀', async ({
      page
    }) => {
      await seedStates(page);
      const wide = async (where: string) =>
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth - window.innerWidth
          ),
          `${where} 不橫捲`
        ).toBeLessThanOrEqual(0);

      for (const theme of ['light', 'warm', 'dark']) {
        await page.evaluate((name) => {
          document.documentElement.dataset.theme = name;
        }, theme);

        for (const [panel, list] of [
          ['overview', '#today-list'],
          ['appointments-section', '#appointments']
        ] as const) {
          await showPanel(page, panel);
          if (panel !== 'overview') await showAllAppointments(page);
          const seen = new Map<string, string>();
          for (const row of STATE_ROWS) {
            const status = await readStatus(
              page.locator(
                `${list} [data-appointment-card="${row.id}"] .appt-status`
              )
            );
            expect(status.text, `${panel} ${row.name}`).toBe(row.shown);
            seen.set(status.text, status.shape);
          }
          expectOwnShapes(seen, `${panel} ${theme}`);
          await wide(panel);
        }

        // 本週不畫已取消的。手機每列有字；桌機格子只放得下圖示，字在上面那一行。
        await showPanel(page, 'week-section');
        const week = new Map<string, string>();
        for (const row of STATE_ROWS.filter(
          ({ status }) => status !== 'cancelled'
        )) {
          const event = page.locator(`[data-week-event="${row.id}"]`);
          await expect(event).toHaveAccessibleName(new RegExp(`${row.shown}$`));
          const { shape } = await readStatus(event);
          const word =
            width === 1280
              ? page.locator('.wk-key > li').filter({ hasText: row.shown })
              : event.locator('.wk-status');
          expect(await readStatus(word)).toEqual({ text: row.shown, shape });
          week.set(row.shown, shape);
        }
        expectOwnShapes(week, `week ${theme}`);
        // 並排的窄格（13:00 與 13:15 重疊）也看得到整個名字。
        expect(
          await page.locator('.wk-ev').evaluateAll((all) =>
            all
              .filter((button) => {
                const range = document.createRange();
                range.selectNodeContents(button.querySelector('.wk-ev-name')!);
                const text = range.getBoundingClientRect();
                const box = button.getBoundingClientRect();
                return (
                  text.bottom > box.bottom + 1 ||
                  text.top < box.top - 1 ||
                  text.right > box.right + 1
                );
              })
              .map((button) => button.textContent)
          )
        ).toEqual([]);
        await wide('week');

        // 回診頁兩段各有自己的形狀，和清單上同一個狀態的圖示一樣。
        await showPanel(page, 'follow-up-section');
        for (const [row, shown] of [
          ['[data-followup-row="done"]', '已完成'],
          ['[data-followup-pending-row="back"]', '要回診']
        ] as const)
          expect(
            (await readStatus(page.locator(`${row} .contact-why`))).shape
          ).toBe(week.get(shown));
        await wide('follow-up');
      }
    });
  });
}

test('找預約的列、改期、刪除確認：同一天只有一種寫法', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await seedStates(page);
  await showPanel(page, 'appointments-section');
  await showAllAppointments(page);
  const card = page.locator('#appointments [data-appointment-card="booked"]');
  const when = '10月16日（三）15:00';
  await expect(card.locator('.appt-when')).toHaveText(when);
  // 狀態字長短不同，「打開」還是一樣寬、靠右對齊。
  const buttons = await page
    .locator('#appointments .appt-open')
    .evaluateAll((all) =>
      all.map((button) => {
        const { left, right } = button.getBoundingClientRect();
        return `${Math.round(left)}–${Math.round(right)}`;
      })
    );
  expect(new Set(buttons).size).toBe(1);

  await openCard(card);
  await card.locator('[data-card-reschedule]').click();
  await expect(
    card.locator('[data-reschedule-form] .appt-panel-who')
  ).toHaveText(`改期，原本是：陳小安 ${when}`);
  await card.locator('[data-reschedule-form] [data-card-panel-close]').click();
  await clickDelete(card);
  await expect(page.locator('dialog.confirm-dialog')).toContainText(
    `陳小安 ${when}`
  );
});

// 告知裡有「Google：」「Instagram、」這種英文字緊接標點的地方：字放大兩倍時一行放不下，
// 就會從標點前面斷開。視窗和隱私頁用同一份字，兩邊都量。
for (const width of [320, 375, 390])
  test(`告知 ${width} 寬：字放大兩倍，標點也不自己掉到下一行，不用左右捲`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 800 });
    const tidy = async (scope: string, scroller: string) => {
      for (const percent of [100, 200]) {
        await doubleText(page, percent);
        expect(
          await strays(page, `${scope} :is(h2, p, li, dt, dd)`),
          `${scope} ${percent}%`
        ).toEqual([]);
        expect(
          await page
            .locator(scroller)
            .evaluate((node) => node.scrollWidth - node.clientWidth),
          `${scope} ${percent}% 左右捲`
        ).toBe(0);
      }
    };
    await page.goto('/privacy');
    await tidy('main', 'html');

    await page.goto('/booking');
    await page.locator('[data-booking-type="initial"]').click();
    await page.locator('#patient-services [data-service]').first().click();
    await page.locator('[data-patient-slot]').first().click();
    await page.locator('#open-privacy-policy').click();
    await expect(page.locator('.policy-dialog-body')).toContainText('Google：');
    await tidy('.policy-dialog-body', '.policy-dialog-body');
  });

for (const [file, panel, text] of [
  ['week-page', 'week-section', '本週頁目前無法載入，請檢查網路後再試一次。'],
  ['slot-pickers', 'booking-section', '月曆目前無法載入。']
] as const)
  test(`${file} 讀不到：寫一句話，報讀會唸，也有按鈕可以再試`, async ({
    page
  }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await page.route(new RegExp(`/modules/${file}[^/]*\\.js`), (route) =>
      route.abort()
    );
    await login(page);
    await showPanel(page, panel, { styled: false });
    const alert = page.locator(`#${panel}`).getByRole('alert');
    await expect(alert).toContainText(text);
    await expect(
      page
        .locator(`#${panel}`)
        .getByRole('button', { name: /重試|重新整理頁面/ })
    ).toBeVisible();
  });
