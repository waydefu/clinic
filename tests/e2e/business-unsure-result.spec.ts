import { expect, test, type Page, type Route } from '@playwright/test';
import { CANDIDATE_ROLE_PERMISSIONS } from '../../apps/api/src/platform/authorization/rbac.js';
import { ROLES } from '../../packages/domain/src/roles.js';
import { suppressDailyNotice } from './support/workbench.js';
import { visit } from './support/followup';
import { initialState } from '../../apps/web/public/modules/state-schema.js';

// 用量與匯出：伺服器做好了，回答沒收到或讀不懂，畫面要說不確定，再按一次不會做兩次。
// 假登入照 business-tab.spec.ts；資料都是合成值。
const FIREBASE_CONFIG = {
  apiKey: 'synthetic-browser-test-key',
  authDomain: 'beauessence-clinic-staging.firebaseapp.com',
  projectId: 'beauessence-clinic-staging',
  appId: '1:000000000:web:synthetic'
};

const MONTHLY_USAGE = {
  policyVersion: 'BD-POLICY-2026-09-29',
  scope: 'internal_synthetic',
  month: '2026-09',
  timeZone: 'Asia/Taipei',
  completeness: 'complete',
  lockedAt: '2026-10-01T00:00:00.000Z',
  uniqueStaffUsers: 3,
  bookingCreatedCount: 18,
  usageClassification: 'used',
  maintenanceFeeTwd: 12000
};

const INITIAL_MILESTONES = {
  policyVersion: 'BD-POLICY-2026-09-29',
  scope: 'internal_synthetic',
  revision: 7,
  trial: {
    status: 'ended',
    startDate: '2026-08-01',
    endExclusiveDate: '2026-09-01'
  },
  formalLaunch: { status: 'awaiting_acknowledgement' },
  formalOperation: { status: 'in_progress', checkpointDate: '2026-10-01' },
  finalPayment: { status: 'awaiting_acknowledgement' },
  maintenance: { status: 'scheduled', startDate: '2026-11-01' }
};

const BUSINESS_EXPORT_ROLE = ROLES.find((role) =>
  CANDIDATE_ROLE_PERMISSIONS[role].includes('export_business_data')
);

if (BUSINESS_EXPORT_ROLE === undefined)
  throw new Error('No candidate role is authorized for business data export.');

async function enableServerSession(page, role = BUSINESS_EXPORT_ROLE) {
  await suppressDailyNotice(page);
  await page.addInitScript((initialRole) => {
    sessionStorage.setItem('calPilotCsrf', 'csrf_synthetic_test');
    sessionStorage.setItem('calPilotRole', initialRole);
    window.addEventListener(
      'beauessence:reauth-request',
      (event) => {
        event.stopImmediatePropagation();
        const { requestId } = (event as CustomEvent<{ requestId: string }>)
          .detail;
        const state = window as Window & { __reauthRequestIds?: string[] };
        state.__reauthRequestIds ??= [];
        state.__reauthRequestIds.push(requestId);
        window.dispatchEvent(
          new CustomEvent('beauessence:reauth-result', {
            detail: { requestId, idToken: 'synthetic-fresh-token' }
          })
        );
      },
      { capture: true }
    );
  }, role);
  await page.route('**/v1/calendar-session/client-config', (route) =>
    route.fulfill({ json: FIREBASE_CONFIG })
  );
  // The workbench trusts only the server's /me answer, never the storage hint.
  // Like the API, the synthetic session answers only for its own CSRF header.
  await page.route('**/v1/calendar-session/me', (route) =>
    route.request().headers()['x-csrf-token'] === 'csrf_synthetic_test'
      ? route.fulfill({
          json: { actorId: 'opaque_business_staff', actorRole: role }
        })
      : route.fulfill({ status: 401, json: {} })
  );
}

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, json: body });
const job = {
  exportId: 'export_synthetic_001',
  status: 'ready',
  format: 'csv',
  from: '2026-09-01',
  to: '2026-09-30',
  label: '2026-09-01 至 2026-09-30',
  rowCount: 1,
  byteLength: 40,
  sha256: 'c'.repeat(64),
  createdAt: '2026-10-01T00:00:00.000Z',
  downloadExpiresAt: '2026-10-02T00:00:00.000Z',
  downloadsRemaining: 3,
  purgeAt: '2026-10-03T00:00:00.000Z'
};
const PATIENT = {
  patientId: 'patient_x',
  label: '測試甲　電話末 3 碼 678',
  detail: '最近一次：2026-09-20'
};

async function serveBusiness(
  page: Page,
  milestones: Record<string, unknown> = INITIAL_MILESTONES,
  cases: any[] = []
) {
  const net = {
    lose: 'drop' as 'drop' | 'cut' | 'empty' | undefined,
    writes: [] as { path: string; key: string }[],
    rows: [] as any[],
    gets: [] as string[],
    exports: [] as any[]
  };
  net.rows.push(
    visit('appointment_x', {
      patientId: 'patient_x',
      status: 'completed',
      startsAt: '2026-09-30T06:00:00.000Z',
      endsAt: '2026-09-30T06:30:00.000Z',
      patient: { name: '測試甲封存', phone: '0912345678' }
    })
  );
  net.rows.push(
    visit('appointment_y', {
      patientId: 'patient_prov',
      status: 'confirmed',
      identityReviewRequired: true,
      startsAt: '2026-10-02T02:00:00.000Z',
      endsAt: '2026-10-02T02:30:00.000Z',
      patient: { name: '測試新紀錄', phone: '0912345444' }
    })
  );
  const hidden = new Set<string>();
  await page.clock.setFixedTime(new Date('2026-10-01T04:00:00.000Z'));
  await page.route(
    /\/v1\/(slots|schedule|consultants|bookings|contacts|staff-step-up)/,
    (route) => {
      const url = new URL(route.request().url());
      net.gets.push(`${route.request().method()} ${url.pathname}${url.search}`);
      if (url.pathname === '/v1/slots') return json(route, { slots: [] });
      if (url.pathname === '/v1/schedule')
        return json(route, {
          publishedVersion: 1,
          publishedAt: '2026-01-01T00:00:00.000Z',
          schedule: initialState().schedule
        });
      if (url.pathname === '/v1/consultants')
        return json(route, { consultants: [] });
      if (url.pathname === '/v1/contacts')
        return json(route, { contacts: [], truncated: false });
      if (url.pathname === '/v1/staff-step-up')
        return json(route, { mode: 'firebase' });
      if (route.request().method() === 'POST')
        return json(
          route,
          { error: { code: 'NOT_FOUND', message: '找不到指定的資料。' } },
          404
        );
      return json(route, {
        appointments:
          url.searchParams.get('range') === 'upcoming'
            ? net.rows.filter((row) => !hidden.has(row.patientId))
            : []
      });
    }
  );
  const view = (item: any) => ({
    ...item,
    noticeStartedAt: `${item.noticeDate}T02:00:00.000Z`,
    noticeDueAt: '2026-10-31T02:00:00.000Z',
    controlledRetentionUntil: null,
    receipts: [],
    closeReadiness: { ready: true, missingSteps: [] }
  });
  await page.route('**/v1/business-delivery/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace(
      '/v1/business-delivery/',
      ''
    );
    if (path === 'retention/patient-search')
      return json(route, { patients: [PATIENT] });
    if (request.method() === 'POST') {
      const body = request.postDataJSON();
      net.writes.push({ path, key: body.idempotencyKey });
      let answer: any = {
        ok: true,
        legalHold: body.hold,
        restorableUntil: '2026-11-01T00:00:00.000Z'
      };
      if (path === 'exports') {
        net.exports = [job];
        answer = job;
      }
      if (path === 'retention/archive' || path === 'retention/permanent-delete')
        hidden.add('patient_x');
      if (path === 'retention/restore') hidden.delete('patient_x');
      if (path === 'retention/confirm-identity')
        delete net.rows[1].identityReviewRequired;
      if (path === 'terminations') {
        cases.unshift({
          terminationId: 'term_new',
          state: 'termination_pending',
          noticeDate: body.noticeDate,
          version: 1
        });
        answer = view(cases[0]);
      }
      if (/^terminations\/.+\/cancel$/.test(path))
        Object.assign(cases[0], {
          state: 'cancelled',
          cancellation: {
            reasonCode: body.reasonCode,
            cancelledAt: '2026-10-01T04:00:00.000Z'
          }
        });
      if (/^terminations\/.+\/close$/.test(path))
        Object.assign(cases[0], { state: 'manual_close_review' });
      if (/^terminations\/.+/.test(path)) answer = view(cases[0]);
      const how = net.lose;
      net.lose = undefined;
      if (how === 'drop') return route.abort('connectionreset');
      if (how !== undefined)
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: how === 'cut' ? JSON.stringify(answer).slice(0, 8) : ''
        });
      return json(route, answer);
    }
    if (path === 'monthly-usage')
      return json(route, { ...MONTHLY_USAGE, bookingCreatedCount: 18 });
    if (path === 'milestones') return json(route, milestones);
    if (path === 'exports')
      return json(route, {
        exports: net.exports.map(({ exportId, label }) => ({ exportId, label }))
      });
    if (/^exports\//.test(path)) return json(route, job);
    if (path === 'terminations')
      return json(route, { terminations: cases.map(view) });
    if (/^terminations\//.test(path)) return json(route, view(cases[0]));
    if (path === 'retention/identity-reviews')
      return json(route, {
        patients: [
          {
            patientId: 'patient_prov',
            label: '測試新紀錄　電話末 3 碼 444',
            detail: '預約：2026-10-02 10:00 待櫃台確認'
          }
        ]
      });
    if (path === 'retention/identity-candidates')
      return json(route, {
        candidates: [
          {
            patientId: 'patient_old',
            archivedAt: '2026-09-01T00:00:00.000Z',
            legalHold: false
          }
        ]
      });
    return json(route, { patients: [] });
  });
  return net;
}
const status = (page: Page) => page.locator('#business-content > .form-status');
const tab = (page: Page, name: string) =>
  page.locator('[data-business-tab]').filter({ hasText: name }).click();
const btn = (page: Page, name: string) =>
  page.getByRole('button', { name, exact: true });
const pick = async (page: Page) => {
  await tab(page, '封存與刪除');
  await page.getByLabel('姓名或電話').fill('測試');
  await btn(page, '找患者').click();
  await btn(page, '選這位').first().click();
};
const ACK = {
  ...INITIAL_MILESTONES,
  formalLaunch: { status: 'acknowledged', launchDate: '2026-09-01' },
  finalPayment: { status: 'awaiting_acknowledgement' }
};
const FIX = { ...ACK, finalPayment: { status: 'blocked' } };
const CASE = () => [
  {
    terminationId: 'term_synthetic_first',
    state: 'termination_pending',
    noticeDate: '2026-10-01',
    version: 1
  }
];
const FLOWS: Record<
  string,
  {
    exports?: boolean;
    milestones?: any;
    cases?: () => any[];
    ready?: (page: Page) => Promise<unknown>;
    send: (page: Page) => Promise<unknown>;
  }
> = {
  建立匯出: {
    ready: async (page) => {
      await tab(page, '匯出預約');
      await page.getByLabel('起始日期').fill('2026-09-01');
      await page.getByLabel('結束日期').fill('2026-09-30');
    },
    send: (page) => btn(page, '重新登入並建立匯出').click()
  },
  封存: { ready: pick, send: (page) => btn(page, '重新登入並封存').click() },
  復原: { ready: pick, send: (page) => btn(page, '復原封存患者').click() },
  法律保全: {
    ready: pick,
    send: (page) => btn(page, '重新登入並更新法律保全').click()
  },
  永久刪除: {
    ready: async (page) => {
      await pick(page);
      await page.getByLabel('我確認永久刪除此患者資料').check();
    },
    send: (page) => btn(page, '重新登入並永久刪除').click()
  },
  確認身分: {
    ready: async (page) => {
      await tab(page, '封存與刪除');
      await btn(page, '找封存的資料').click();
      await btn(page, '選這一筆').click();
    },
    send: (page) => btn(page, '確認為同一人並復原').click()
  },
  確認正式上線日: {
    ready: async (page) => {
      await tab(page, '驗收');
      await page.locator('input[name="launchDate"]').fill('2026-09-20');
      await page
        .locator('[data-business-panel="ms"] input[name="evidenceRef"]')
        .first()
        .fill('ACC-1');
    },
    send: (page) => btn(page, '重新登入並確認正式上線日').click()
  },
  更正上線日: {
    milestones: FIX,
    ready: async (page) => {
      await tab(page, '驗收');
      await page
        .locator('details.st-fold summary')
        .filter({ hasText: '更正上線日' })
        .click();
      await page.locator('input[name="launchDate"]').fill('2026-09-02');
      await page.getByLabel('更正原因').selectOption('wrong_date');
    },
    send: (page) => btn(page, '重新登入並更正').click()
  },
  確認尾款: {
    milestones: ACK,
    ready: async (page) => {
      await tab(page, '驗收');
      await page
        .locator('[data-business-panel="ms"] input[name="evidenceRef"]')
        .last()
        .fill('PAY-1');
    },
    send: (page) => btn(page, '重新登入並確認尾款').click()
  },
  開啟終止通知: {
    ready: (page) => tab(page, '合作終止'),
    send: (page) => btn(page, '重新登入並開啟終止通知').click()
  },
  登記終止步驟: {
    cases: CASE,
    ready: async (page) => {
      await tab(page, '合作終止');
      await btn(page, '查看這一案').click();
      await page.getByLabel('確認項目').selectOption('backup_disposition');
      await page
        .locator('[data-business-panel="ter"] input[name="evidenceRef"]')
        .fill('ACC-2');
    },
    send: (page) => btn(page, '重新登入並記錄確認').click()
  },
  送結案審查: {
    cases: CASE,
    ready: async (page) => {
      await tab(page, '合作終止');
      await btn(page, '查看這一案').click();
    },
    send: (page) => btn(page, '重新登入並送交結案審查').click()
  },
  撤銷匯出: {
    exports: true,
    ready: async (page) => {
      await tab(page, '匯出預約');
      await btn(page, '開啟').click();
    },
    send: (page) => btn(page, '撤銷匯出').click()
  },
  取消終止通知: {
    cases: CASE,
    ready: async (page) => {
      await tab(page, '合作終止');
      await btn(page, '查看這一案').click();
      await page.getByLabel('取消原因').selectOption('opened_by_mistake');
    },
    send: (page) => btn(page, '重新登入並取消通知').click()
  }
};
test.setTimeout(60_000);

for (const [name, flow] of Object.entries(FLOWS))
  for (const how of ['drop', 'cut', 'empty'] as const)
    test(`${name}：回答${{ drop: '沒收到', cut: '斷在一半', empty: '是空的' }[how]}，說不確定`, async ({
      page
    }) => {
      await enableServerSession(page, 'manager');
      const net = await serveBusiness(page, flow.milestones, flow.cases?.());
      net.lose = how;
      if (flow.exports) net.exports = [job];
      await page.goto('/staff#business-section');
      await expect(page.locator('#business-section')).toContainText('月用量');
      await flow.ready?.(page);
      await flow.send(page);
      await expect.poll(() => net.writes.length).toBe(1);
      await expect(status(page)).toContainText('不確定');
      if (name !== '封存' && name !== '永久刪除') return;
      // 不能復原或影響大的兩種：照畫面說的再按一次，是同一把識別碼。
      await flow.send(page);
      await expect.poll(() => net.writes.length).toBe(2);
      expect(net.writes[1]!.key).toBe(net.writes[0]!.key);
    });
