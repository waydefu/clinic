import type { Page, Route } from '@playwright/test';
import { expect, test } from './support/test';
import { readFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { CANDIDATE_ROLE_PERMISSIONS } from '../../apps/api/src/platform/authorization/rbac.js';
import { ROLES } from '../../packages/domain/src/roles.js';
import { pressOn, watchClicks } from './support/press.js';
import { settle } from './support/text-size.js';
import { login, suppressDailyNotice, switchRole } from './support/workbench.js';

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

// 看得到驗收頁、但不能確認或更正里程碑的角色。
const MILESTONE_READER_ROLE = ROLES.find(
  (role) =>
    CANDIDATE_ROLE_PERMISSIONS[role].includes('read_business_delivery') &&
    !CANDIDATE_ROLE_PERMISSIONS[role].includes('acknowledge_business_milestone')
);

// Same ceilings as scripts/check-performance-budget.mjs. Playwright loads this
// spec as CommonJS and cannot import that script (it uses import.meta), so
// check-performance-budget.test.mjs pins these two lines to its constants.
const CALENDAR_SESSION_GZIP_CEILING_BYTES = 72 * 1024;
const BUSINESS_TAB_GZIP_CEILING_BYTES = 17 * 1024;

type BusinessListenerSnapshot = Record<
  'beauessence:workbench-access-change' | 'hashchange' | 'pagehide',
  number
>;

type BusinessListenerTrackerWindow = Window & {
  __businessListenerTracker?: { snapshot: () => BusinessListenerSnapshot };
};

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

async function trackBusinessViewListeners(page) {
  await page.addInitScript(() => {
    const eventTypes = [
      'beauessence:workbench-access-change',
      'hashchange',
      'pagehide'
    ] as const;
    type TrackedEvent = (typeof eventTypes)[number];
    type Snapshot = Record<TrackedEvent, number>;
    const counts: Snapshot = {
      'beauessence:workbench-access-change': 0,
      hashchange: 0,
      pagehide: 0
    };
    const registrations = new WeakMap<object, Set<string>>();
    // Preserve the native methods for delegation from our instrumentation.
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const originalAdd = EventTarget.prototype.addEventListener;
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const originalRemove = EventTarget.prototype.removeEventListener;
    const captureOf = (options?: boolean | AddEventListenerOptions) =>
      typeof options === 'boolean' ? options : options?.capture === true;
    const registrationKey = (type: string, capture: boolean) =>
      `${type}:${capture ? 'capture' : 'bubble'}`;
    const record = (
      listener: EventListenerOrEventListenerObject | null,
      type: string,
      capture: boolean,
      add: boolean
    ) => {
      if (
        listener === null ||
        (typeof listener !== 'function' && typeof listener !== 'object') ||
        !eventTypes.includes(type as TrackedEvent)
      )
        return;
      let active = registrations.get(listener);
      if (active === undefined) {
        active = new Set();
        registrations.set(listener, active);
      }
      const key = registrationKey(type, capture);
      if (add && !active.has(key)) {
        active.add(key);
        counts[type as TrackedEvent] += 1;
      } else if (!add && active.delete(key)) {
        counts[type as TrackedEvent] -= 1;
      }
    };
    EventTarget.prototype.addEventListener = function (
      type,
      listener,
      options
    ) {
      if (this === window) record(listener, type, captureOf(options), true);
      return originalAdd.call(this, type, listener, options);
    };
    EventTarget.prototype.removeEventListener = function (
      type,
      listener,
      options
    ) {
      if (this === window) record(listener, type, captureOf(options), false);
      return originalRemove.call(this, type, listener, options);
    };
    Object.defineProperty(window, '__businessListenerTracker', {
      configurable: true,
      value: { snapshot: () => ({ ...counts }) }
    });
  });
}

function businessListenerSnapshot(page) {
  return page.evaluate(() =>
    (
      window as BusinessListenerTrackerWindow
    ).__businessListenerTracker?.snapshot()
  );
}

async function openBusinessViewWithListenerBaseline(page) {
  await page.goto('/staff');
  await expect(page.getByRole('link', { name: '用量與匯出' })).toBeVisible();
  const baseline = await businessListenerSnapshot(page);
  if (baseline === undefined)
    throw new Error('Business view listener instrumentation is unavailable.');
  await page.getByRole('link', { name: '用量與匯出' }).click();
  await expect(page.locator('#business-section')).toContainText('月用量');
  const mounted = await businessListenerSnapshot(page);
  if (mounted === undefined)
    throw new Error('Business view listener instrumentation is unavailable.');
  expect(
    mounted['beauessence:workbench-access-change'] -
      baseline['beauessence:workbench-access-change']
  ).toBe(2);
  expect(mounted.hashchange - baseline.hashchange).toBe(1);
  expect(mounted.pagehide - baseline.pagehide).toBe(1);
  return { baseline, mounted };
}

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body)
  });
}

/** 換寬度，等畫面照新的寬度排好再量。 */
async function widen(page: Page, width: number) {
  await page.setViewportSize({ width, height: 900 });
  await page.waitForFunction((wanted) => innerWidth === wanted, width);
  await page.evaluate(
    () =>
      new Promise<void>((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => done()))
      )
  );
}

/** 畫面上的說明文字裡，被拆成兩行的日期、時間、數量和幾個詞。 */
const brokenWords = (page: Page) =>
  page
    .locator('#business-section :is(.form-status, .result-summary)')
    .evaluateAll((nodes) =>
      nodes.flatMap((node) => {
        const pieces: { text: Text; from: number }[] = [];
        const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
        let whole = '';
        while (walker.nextNode()) {
          const text = walker.currentNode as Text;
          pieces.push({ text, from: whole.length });
          whole += text.data;
        }
        const point = (offset: number) => {
          const piece = pieces.findLast((item) => item.from <= offset)!;
          return [piece.text, offset - piece.from] as const;
        };
        return [
          ...whole.matchAll(
            /維護者|多輸入幾個字|\d+ [筆位]|\d{4}年|\d{1,2}月\d{1,2}日|\d{1,2}:\d{2}/g
          )
        ]
          .filter(({ 0: word, index }) => {
            const tops = [...word].map((_, step) => {
              const range = document.createRange();
              const [text, at] = point(index + step);
              range.setStart(text, at);
              range.setEnd(text, at + 1);
              return range.getBoundingClientRect();
            });
            return tops.some(
              (rect) => rect.height > 0 && rect.top - tops[0]!.top > 8
            );
          })
          .map(({ 0: word }) => word);
      })
    );

test.describe('用量與匯出工作區', () => {
  test('hides an already-rendered account list when session revalidation fails', async ({
    page
  }) => {
    const manifest: unknown = JSON.parse(
      await readFile('apps/web/asset-manifest.json', 'utf8')
    );
    if (
      typeof manifest !== 'object' ||
      manifest === null ||
      !('modules/pilot-google-totp-session.js' in manifest)
    ) {
      throw new Error('Built session module missing from manifest.');
    }
    const modulePath = manifest['modules/pilot-google-totp-session.js'];
    if (typeof modulePath !== 'string')
      throw new Error('Built session module path is invalid.');

    await enableServerSession(page);
    await page.goto('/staff');
    await expect(page.locator('.app-shell')).toBeVisible();
    await page.locator('a[href="#accounts-section"]').click();
    const rows = page.locator('#account-list [data-account-row]');
    await expect(rows.first()).toBeVisible();

    await page.unroute('**/v1/calendar-session/me');
    await page.route('**/v1/calendar-session/me', (route) =>
      route.fulfill({ status: 401, json: {} })
    );
    const response = page.waitForResponse('**/v1/calendar-session/me');
    const rejected = await page.evaluate(async (url) => {
      const session = await import(url);
      return (await session.verifyCalendarPilotClientSession()) === undefined;
    }, `/${modulePath}`);
    expect((await response).status()).toBe(401);
    expect(rejected).toBe(true);
    await expect(page.locator('.app-shell')).toBeHidden();
    await expect(page.locator('#current-account-label')).toBeEmpty();
    await expect(rows.first()).toBeHidden();
  });

  test('loads the deferred panel only after a manager selects its tab', async ({
    page
  }, testInfo) => {
    const chunkRequests: string[] = [];
    page.on('request', (request) => {
      if (
        /\/(?:calendar-pilot-client|modules\/(?:business-reauth|business-view))\.[a-f0-9]+\.js$|\/calendar-pilot(?:\.[a-f0-9]+)?\.css$/.test(
          request.url()
        )
      )
        chunkRequests.push(request.url());
    });
    const identityReads: string[] = [];
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/v1/calendar-session/me')
        identityReads.push(request.url());
    });
    await enableServerSession(page);
    // A cached CSRF is only a hint: in server mode the CAL-PILOT client and its
    // stylesheet load at boot and verify it with /me before the workbench opens.
    // The business view and its reauthentication chunk stay deferred.
    const authStylesheet = page.waitForRequest((request) =>
      /\/calendar-pilot(?:\.[a-f0-9]+)?\.css$/.test(request.url())
    );
    const clientChunk = page.waitForRequest((request) =>
      /\/calendar-pilot-client\.[a-f0-9]+\.js$/.test(request.url())
    );
    await page.goto('/staff');
    await expect(page.getByRole('link', { name: '用量與匯出' })).toBeVisible();
    const [stylesheetRequest, clientRequest] = await Promise.all([
      authStylesheet,
      clientChunk
    ]);
    expect(identityReads.length).toBeGreaterThan(0);
    expect(chunkRequests).toEqual([
      stylesheetRequest.url(),
      clientRequest.url()
    ]);

    const reauthChunk = page.waitForRequest((request) =>
      /\/modules\/business-reauth\.[a-f0-9]+\.js$/.test(request.url())
    );
    const businessChunk = page.waitForRequest((request) =>
      /\/modules\/business-view\.[a-f0-9]+\.js$/.test(request.url())
    );
    await page.getByRole('link', { name: '用量與匯出' }).click();
    const [reauthRequest, businessRequest] = await Promise.all([
      reauthChunk,
      businessChunk
    ]);
    const [
      reauthResponse,
      stylesheetResponse,
      clientResponse,
      businessResponse
    ] = await Promise.all([
      reauthRequest.response(),
      stylesheetRequest.response(),
      clientRequest.response(),
      businessRequest.response()
    ]);
    if (
      reauthResponse === null ||
      stylesheetResponse === null ||
      clientResponse === null ||
      businessResponse === null
    )
      throw new Error('A deferred workbench chunk did not respond.');
    await expect(page.locator('#business-section')).toContainText('月用量');
    const [reauthBody, stylesheetBody, clientBody, businessBody] =
      await Promise.all([
        reauthResponse.body(),
        stylesheetResponse.body(),
        clientResponse.body(),
        businessResponse.body()
      ]);
    const reauthBytes = reauthBody.byteLength;
    const stylesheetBytes = stylesheetBody.byteLength;
    const clientBytes = clientBody.byteLength;
    const businessBytes = businessBody.byteLength;
    const gzipTotal = (bodies: Buffer[]) =>
      bodies.reduce((total, body) => total + gzipSync(body).byteLength, 0);
    // The client and stylesheet are the boot-time calendar bucket; the authority
    // module is not requested in this flow, so this is a lower bound of that bucket.
    const calendarGzipBytes = gzipTotal([stylesheetBody, clientBody]);
    const businessGzipBytes = gzipTotal([reauthBody, businessBody]);
    expect(reauthResponse.ok()).toBe(true);
    expect(stylesheetResponse.ok()).toBe(true);
    expect(clientResponse.ok()).toBe(true);
    expect(businessResponse.ok()).toBe(true);
    // Selecting the tab adds only the deferred chunks; the auth client and
    // stylesheet from boot are not requested a second time.
    expect(chunkRequests).toEqual([
      stylesheetRequest.url(),
      clientRequest.url(),
      reauthRequest.url(),
      businessRequest.url()
    ]);
    expect(reauthBytes).toBeGreaterThan(0);
    expect(stylesheetBytes).toBeGreaterThan(0);
    expect(clientBytes).toBeGreaterThan(0);
    expect(businessBytes).toBeGreaterThan(0);
    expect(calendarGzipBytes).toBeLessThanOrEqual(
      CALENDAR_SESSION_GZIP_CEILING_BYTES
    );
    expect(businessGzipBytes).toBeLessThanOrEqual(
      BUSINESS_TAB_GZIP_CEILING_BYTES
    );
    testInfo.annotations.push({
      type: 'deferred-business-and-reauth-chunks',
      description: `gzip of boot calendar client/CSS=${calendarGzipBytes} bytes (ceiling ${CALENDAR_SESSION_GZIP_CEILING_BYTES}); deferred business/reauth=${businessGzipBytes} bytes (ceiling ${BUSINESS_TAB_GZIP_CEILING_BYTES}); reauth=${reauthBytes} raw bytes (${reauthRequest.url()}); CSS=${stylesheetBytes} raw bytes (${stylesheetRequest.url()}); client=${clientBytes} raw bytes (${clientRequest.url()}); business=${businessBytes} raw bytes (${businessRequest.url()})`
    });
  });

  test('manager can read reports and acknowledge milestones; front desk is redirected', async ({
    page
  }) => {
    let milestones: typeof INITIAL_MILESTONES & {
      finalPayment: { status: string; acknowledgedDate?: string };
    } = { ...INITIAL_MILESTONES };
    const writes = [];
    await enableServerSession(page);
    await page.route('**/v1/business-delivery/**', async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path.endsWith('/monthly-usage')) {
        const month = new URL(request.url()).searchParams.get('month');
        return json(route, { ...MONTHLY_USAGE, month });
      }
      if (path.endsWith('/milestones') && request.method() === 'GET')
        return json(route, milestones);
      if (path.endsWith('/pending-deletion'))
        return json(route, { patients: [] });
      if (path.endsWith('/acknowledgements') && request.method() === 'POST') {
        writes.push({
          path,
          body: request.postDataJSON(),
          headers: request.headers()
        });
        milestones = {
          ...milestones,
          revision: milestones.revision + 1,
          finalPayment: {
            status: 'acknowledged',
            acknowledgedDate: '2026-10-01'
          }
        };
        return json(route, {
          milestoneId: 'final_payment',
          revision: milestones.revision,
          replayed: false
        });
      }
      return json(route, { error: { message: '找不到指定的資料。' } }, 404);
    });

    await page.goto('/staff#business-section');
    await page.getByRole('button', { name: '驗收', exact: true }).click();
    await expect(page.locator('#business-section')).toBeVisible();
    await expect(page.locator('#business-section')).toContainText('3');
    // 商務頁不寫任何金額。
    await expect(page.locator('#business-section')).not.toContainText('NT$');
    await expect(page.locator('#business-section')).not.toContainText('12,000');
    await expect(page.locator('#business-section')).toContainText('試營運');
    await expect(page.locator('#business-section')).toContainText(
      '2026年8月1日 至 2026年8月31日'
    );

    // 載入完成後，admin-bootstrap 寫的「正在載入…」要真的清掉（不只是隱藏）。
    await expect(page.locator('#business-section')).toContainText('月用量');
    await expect(page.locator('#business-availability')).toHaveText('');
    await page.evaluate(() => {
      window.location.hash = '#overview';
    });
    await page.getByRole('link', { name: '用量與匯出' }).click();
    await expect(page.locator('#business-section')).toContainText('月用量');
    await expect(page.locator('#business-availability')).toHaveText('');

    // 確認尾款後上線日就不能更正：一選日期就寫出會算成哪一天。
    const launch = page.getByLabel('正式上線日');
    const preview = page.locator('#business-section form', { has: launch });
    await launch.fill('2030-01-31');
    await expect(preview).toContainText(
      '尾款最早 2030年2月28日 可確認，維護費從確認尾款的隔天起算。'
    );
    await expect(preview).not.toContainText('請再看一次年和月');
    // 年份選錯最常見：離今天太久就請他再看一次。
    await launch.fill('2020-01-31');
    await expect(preview).toContainText(
      '這是 30 天以前的日期，請再看一次年和月。'
    );
    await launch.fill('');
    await expect(preview).not.toContainText('尾款最早');

    // 電腦：兩個輸入框和按鈕在同一條線。手機：「單據編號」自己占一行，範例字完整看得到。
    const size = page.viewportSize()!;
    for (const width of [320, 390, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      // 改寬度後整頁還會移動，所以同一瞬間一起量。
      const at = await preview.evaluate((form) => {
        const [date, evidence, button] = [
          'input[type="date"]',
          '[name="evidenceRef"]',
          'button'
        ].map((name) => form.querySelector(name)!.getBoundingClientRect());
        const hints = [
          ...form.querySelectorAll('label > .section-description')
        ].map((hint) => hint.getBoundingClientRect().top);
        const box = form.querySelector<HTMLInputElement>(
          '[name="evidenceRef"]'
        )!;
        const style = getComputedStyle(box);
        const pen = document.createElement('canvas').getContext('2d')!;
        pen.font = style.font;
        return {
          date: Math.round(date!.top),
          dateBottom: date!.bottom,
          bottoms: Math.abs(date!.bottom - evidence!.bottom),
          hints: Math.max(...hints) - Math.min(...hints),
          evidence: Math.round(evidence!.top),
          button: Math.round(button!.top),
          wide: evidence!.width / form.getBoundingClientRect().width,
          spare:
            box.clientWidth -
            parseFloat(style.paddingLeft) -
            parseFloat(style.paddingRight) -
            pen.measureText(box.placeholder).width
        };
      });
      expect(at.spare, `${width}px 範例字`).toBeGreaterThanOrEqual(0);
      if (width === 1280) {
        expect(at.evidence, '1280px 單據編號').toBe(at.date);
        expect(at.button, '1280px 按鈕').toBe(at.date);
        // 兩格一樣高，下面的說明才會在同一條線上。
        expect(at.bottoms, '1280px 兩格的下緣').toBeLessThan(0.5);
        expect(at.hints, '1280px 兩行說明').toBeLessThan(0.5);
      } else {
        expect(at.evidence, `${width}px 單據編號`).toBeGreaterThan(
          at.dateBottom
        );
        expect(at.wide, `${width}px 單據編號的寬度`).toBeGreaterThan(0.95);
      }
    }
    await page.setViewportSize(size);

    await page.getByLabel('尾款單據編號').fill('evidence_synthetic_007');
    await page.getByRole('button', { name: '重新登入並確認尾款' }).click();
    await expect(page.locator('#business-section')).toContainText(
      '尾款已確認（單據 evidence_synthetic_007）'
    );
    expect(writes).toHaveLength(1);
    expect(writes[0]?.body).toEqual({
      idempotencyKey: expect.stringMatching(/^[a-f0-9]{32}$/),
      expectedVersion: 7,
      evidenceRef: 'evidence_synthetic_007'
    });
    expect(writes[0]?.headers['x-reauth-id-token']).toBe(
      'synthetic-fresh-token'
    );
    expect(writes[0]?.headers['x-csrf-token']).toBe('csrf_synthetic_test');
    expect(writes[0]?.headers.cookie).toBeUndefined();
    expect(
      await page.evaluate(() =>
        Object.values(sessionStorage).some((value) =>
          value.includes('synthetic-fresh-token')
        )
      )
    ).toBe(false);
    expect(
      await page.evaluate(
        () =>
          (window as Window & { __reauthRequestIds?: string[] })
            .__reauthRequestIds
      )
    ).toHaveLength(1);

    // 一次只顯示一塊；重新整理後網址記得停在哪一頁。
    await expect(page.locator('link[data-business-styles]')).toHaveCount(1);
    await expect
      .poll(() =>
        page
          .locator('[data-business-tab]')
          .first()
          .evaluate((el) => getComputedStyle(el).borderTopLeftRadius)
      )
      .not.toBe('0px');
    const panels = page.locator('[data-business-panel]');
    await expect(panels.filter({ visible: true })).toHaveCount(1);
    await page.getByRole('button', { name: '合作終止', exact: true }).click();
    await expect(page.locator('[data-business-panel="ter"]')).toBeVisible();
    await expect(page.locator('[data-business-panel="ms"]')).toBeHidden();
    await expect(page).toHaveURL(/biz=ter#business-section$/);
    await page.reload();
    await expect(page.locator('[data-business-panel="ter"]')).toBeVisible();
    await expect(
      page.getByRole('button', { name: '合作終止', exact: true })
    ).toHaveAttribute('aria-pressed', 'true');
  });

  test('manager corrects a wrong launch date with a reason until the final payment is confirmed', async ({
    page
  }) => {
    const launched = {
      ...INITIAL_MILESTONES,
      formalLaunch: {
        status: 'acknowledged',
        launchDate: '2026-09-10'
      } as Record<string, string>,
      finalPayment: { status: 'blocked' } as Record<string, string>
    };
    let milestones = launched;
    const writes: { body: unknown; token: string | undefined }[] = [];
    await enableServerSession(page);
    await page.route('**/v1/business-delivery/**', async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path.endsWith('/monthly-usage')) return json(route, MONTHLY_USAGE);
      if (path.endsWith('/milestones')) return json(route, milestones);
      if (path.endsWith('/milestones/formal_launch/corrections')) {
        writes.push({
          body: request.postDataJSON(),
          token: request.headers()['x-reauth-id-token']
        });
        if (writes.length > 1)
          return json(
            route,
            {
              error: {
                code: 'CONFLICT',
                reason: 'LAUNCH_DATE_FINAL_PAYMENT_CONFIRMED',
                message: '尾款已確認，上線日不能在這裡更正，請人工處理。'
              }
            },
            409
          );
        milestones = {
          ...milestones,
          revision: 8,
          formalLaunch: {
            status: 'acknowledged',
            launchDate: '2026-09-01',
            originalLaunchDate: '2026-09-10'
          }
        };
        return json(route, {
          milestoneId: 'formal_launch',
          revision: 8,
          replayed: false
        });
      }
      return json(route, { error: { message: '找不到指定的資料。' } }, 404);
    });
    const panel = page.locator('[data-business-panel="ms"]');
    const open = async () => {
      await page.goto('/staff?biz=ms#business-section');
      await expect(panel).toContainText('正式上線');
    };
    await open();
    await expect(panel).toContainText('已確認 · 2026年9月10日');
    // 尾款還不能確認：寫差什麼。
    await expect(panel).toContainText(
      '還不能確認，要等正式營運滿一個月（2026年10月10日）。'
    );
    // 平常收著，不擋住里程碑；要更正才打開。
    const submit = page.getByRole('button', { name: '重新登入並更正' });
    await expect(submit).toBeHidden();
    await panel.getByText('更正上線日', { exact: true }).click();
    const date = page.getByLabel('正確的上線日');
    // 填了和現在一樣的日期：當場就說，選好原因也送不出去。
    await date.fill('2026-09-10');
    await expect(panel).toContainText('和現在的日期相同。');
    await expect(panel).not.toContainText('尾款最早');
    await page.getByLabel('更正原因').selectOption({ label: '日期填錯' });
    await submit.click();
    expect(writes).toHaveLength(0);
    await page.getByLabel('更正原因').selectOption({ index: 0 });
    await date.fill('2026-09-01');
    await expect(panel).not.toContainText('和現在的日期相同。');
    await expect(panel).toContainText('尾款最早 2026年10月1日 可確認');
    // 沒選原因就送不出去。
    await submit.click();
    expect(writes).toHaveLength(0);
    await page.getByLabel('更正原因').selectOption({ label: '日期填錯' });
    await submit.click();
    await expect(page.locator('#business-section')).toContainText(
      '上線日已更正為 2026年9月1日，原本的紀錄還在。'
    );
    await expect(panel).toContainText(
      '已確認 · 2026年9月1日（原本 2026年9月10日）'
    );
    expect(writes).toEqual([
      {
        body: {
          idempotencyKey: expect.stringMatching(/^[a-f0-9]{32}$/),
          expectedVersion: 7,
          launchDate: '2026-09-01',
          reasonCode: 'wrong_date'
        },
        token: 'synthetic-fresh-token'
      }
    ]);

    // 畫面開著的時候尾款被確認了：伺服器擋下，原因照樣寫出來。
    await panel.getByText('更正上線日', { exact: true }).click();
    await date.fill('2026-09-02');
    await page.getByLabel('更正原因').selectOption({ label: '其他' });
    for (const width of [320, 375, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      await expect(submit).toBeVisible();
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth
        )
      ).toBeLessThanOrEqual(0);
    }
    await submit.click();
    await expect(page.locator('#business-section')).toContainText(
      '尾款已確認，上線日不能在這裡更正，請人工處理。'
    );
    expect(writes).toHaveLength(2);

    // 尾款確認後就沒有更正的表單。
    milestones = {
      ...milestones,
      finalPayment: { status: 'acknowledged', acknowledgedDate: '2026-10-02' }
    };
    await page.reload();
    await expect(panel).toContainText('已確認 · 2026年10月2日');
    await expect(submit).toHaveCount(0);
  });

  test('only the manager gets the launch date correction', async ({ page }) => {
    await enableServerSession(page, MILESTONE_READER_ROLE);
    await page.route('**/v1/business-delivery/**', (route) =>
      new URL(route.request().url()).pathname.endsWith('/milestones')
        ? json(route, {
            ...INITIAL_MILESTONES,
            formalLaunch: { status: 'acknowledged', launchDate: '2026-09-10' },
            finalPayment: { status: 'blocked' }
          })
        : json(route, MONTHLY_USAGE)
    );
    await page.goto('/staff?biz=ms#business-section');
    const panel = page.locator('[data-business-panel="ms"]');
    await expect(panel).toContainText('已確認 · 2026年9月10日');
    await expect(panel.locator('form')).toHaveCount(0);
    await expect(panel).not.toContainText('更正');
  });

  test('標題旁邊寫幾點更新，換頁與登出權限後那一列都還在', async ({ page }) => {
    await enableServerSession(page);
    await page.route('**/v1/business-delivery/**', (route) =>
      json(route, { error: { message: '找不到指定的資料。' } }, 404)
    );
    await page.goto('/staff#business-section');
    await expect(page.locator('#business-section')).toContainText('月用量');
    // 更新時間只有線上模式才寫；這裡只量它擺在哪裡。
    const show = () =>
      page.locator('#sync-line').evaluate((line) => {
        (line as HTMLElement).hidden = false;
        line.querySelector('#sync-text')!.textContent = '更新於 14:05';
      });
    await show();
    for (const width of [320, 375, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      // 視窗剛變寬窄：等標題的字級和左右邊距換好再量，標準不變。
      await expect
        .poll(
          () =>
            page.locator('#business-section').evaluate(() => {
              const [title, line] = ['#business-heading', '#sync-line'].map(
                (id) => document.querySelector(id)!.getBoundingClientRect()
              );
              const middle = ({ top, bottom }: DOMRect) => (top + bottom) / 2;
              return {
                beside: line!.left >= title!.right,
                level: Math.abs(middle(line!) - middle(title!)) <= 2
              };
            }),
          { message: `${width}px` }
        )
        .toEqual({ beside: true, level: true });
    }
    // 這一列整個工作臺只有一份：離開、回來都跟著標題走，不會不見。
    await page.getByRole('link', { name: '操作紀錄' }).click();
    await expect(page.locator('#audit-heading + #sync-line')).toBeVisible();
    await page.getByRole('link', { name: '用量與匯出' }).click();
    await expect(page.locator('#business-heading + #sync-line')).toBeVisible();
    await page.evaluate(() =>
      window.dispatchEvent(
        new CustomEvent('beauessence:workbench-access-change', {
          detail: { authorized: false }
        })
      )
    );
    await expect(page.locator('#business-section')).toHaveCount(0);
    await expect(page.locator('#sync-line')).toHaveCount(1);
  });

  test('每一頁內容分段，段落標題比裡面的小標題大，用字白話', async ({
    page
  }) => {
    await enableServerSession(page);
    const record = {
      terminationId: 'term_synthetic_sections',
      state: 'termination_pending',
      noticeDate: '2026-10-01',
      noticeStartedAt: '2026-10-01T02:00:00.000Z',
      noticeDueAt: '2026-10-31T02:00:00.000Z',
      controlledRetentionUntil: null,
      version: 1,
      receipts: [
        {
          receiptKind: 'backup_disposition',
          evidenceRef: 'ACC-2026-10-02',
          actorRef: 'actor_synthetic_001',
          acknowledgedAt: '2026-10-02T02:00:00.000Z'
        }
      ],
      closeReadiness: { ready: false, missingSteps: ['data_return'] }
    };
    const month = {
      ...MONTHLY_USAGE,
      timeZone: 'Asia/Taipei'
    };
    await page.route('**/v1/business-delivery/**', (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/monthly-usage')) return json(route, month);
      if (path.endsWith('/milestones')) return json(route, INITIAL_MILESTONES);
      if (path.endsWith('/exports'))
        return json(route, {
          exports: [
            {
              exportId: `exp_${'e'.repeat(40)}`,
              label: '2026-09-01 至 2026-09-30'
            }
          ]
        });
      if (path.endsWith('/terminations'))
        return json(route, { terminations: [record] });
      if (path.includes('/terminations/')) return json(route, record);
      if (
        path.endsWith('/pending-deletion') ||
        path.endsWith('/identity-reviews')
      )
        return json(route, {
          patients: [
            {
              patientId: 'patient_test_archived_001',
              archivedAt: '2026-09-01T00:00:00.000Z',
              restorableUntil: '2026-10-01T00:00:00.000Z',
              legalHold: false,
              ...(path.endsWith('/identity-reviews')
                ? { label: '測試丁　電話末 3 碼 444', detail: '待櫃台確認' }
                : {})
            }
          ]
        });
      return json(route, { error: { message: '找不到指定的資料。' } }, 404);
    });
    await page.goto('/staff#business-section');
    const section = page.locator('#business-section');
    await page.getByRole('button', { name: '合作終止', exact: true }).click();
    await page.getByRole('button', { name: '查看這一案' }).click();
    await expect(section).toContainText('單據 ACC-2026-10-02');

    // 每天會用的和刪除、終止分開放：另外一組，前面寫「少用」。
    const rare = section.getByRole('group', { name: '少用' });
    await expect(rare).toContainText('少用');
    await expect(rare.getByRole('button')).toHaveText([
      '封存與刪除',
      '合作終止'
    ]);

    for (const [key, titles] of [
      ['use', ['每個月用了多少']],
      ['ms', ['現在走到哪一步', '確認正式上線日', '確認尾款']],
      ['ex', ['匯出預約資料', '最近的匯出']],
      ['arc', ['找患者', '處理選好的患者', '待確認的新紀錄', '待永久刪除清單']],
      ['ter', ['開啟終止通知', '合作終止個案', '這一案的內容', '登記這一案']]
    ] as const) {
      await page.locator(`[data-business-tab="${key}"]`).click();
      const panel = page.locator(`[data-business-panel="${key}"]`);
      await expect(panel.locator('h3').filter({ visible: true })).toHaveText([
        ...titles
      ]);
      // 標題一層一層往下，不跳級。
      const levels = await page.evaluate(() =>
        [...document.querySelectorAll('h1, h2, h3, h4, h5, h6')]
          .filter((node) => node.getClientRects().length > 0)
          .map((node) => Number(node.tagName[1]))
      );
      expect(levels[0]).toBe(1);
      expect(
        levels.filter((level, index) => level > (levels[index - 1] ?? 0) + 1)
      ).toEqual([]);
      // 不寫「證據」「台北」，也不寫只有寫程式的人才懂的字。
      await expect(panel).not.toContainText(
        /證據|台北|里程碑|匯出工作|候選|資料層/
      );
      if (key === 'arc')
        await expect(panel).toContainText(
          '封存或永久刪除後，Google 日曆上這位客人的預約和回診提醒會一起移除；復原後，只把還沒到時間的加回日曆。'
        );
      for (const width of [320, 1280]) {
        await page.setViewportSize({ width, height: 900 });
        // 剛換寬度的那一格字級還是舊的：等換好再量，標準不變。
        await expect(async () => {
          const look = await panel.evaluate((node) => {
            const size = (item: Element) =>
              parseFloat(getComputedStyle(item).fontSize);
            const seen = (item: Element) => item.getClientRects().length > 0;
            const all = (selector: string) =>
              [...node.querySelectorAll(selector)].filter(seen);
            return {
              title: Math.min(...all('h3').map(size)),
              small: Math.max(...all('h4, strong, p, label').map(size)),
              // 標題真的看得到，不是只留給報讀。
              low: Math.min(
                ...all('h3').map((item) => item.getBoundingClientRect().height)
              ),
              // 清單裡的按鈕不貼著上面的字。
              tight: all('.card-list > .event-panel > .button')
                .map(
                  (item) =>
                    item.getBoundingClientRect().top -
                    item.previousElementSibling!.getBoundingClientRect().bottom
                )
                .filter((gap) => gap < 8).length,
              over: node.scrollWidth - node.clientWidth
            };
          });
          expect(look.title, `${key} ${width}px`).toBeGreaterThan(look.small);
          expect(look.low, `${key} ${width}px`).toBeGreaterThan(16);
          expect(look.tight, `${key} ${width}px`).toBe(0);
          expect(look.over, `${key} ${width}px`).toBeLessThanOrEqual(0);
        }).toPass({ timeout: 5_000 });
      }
    }
  });

  test('synthetic manager sees the closed mode message and sends no business request', async ({
    page
  }) => {
    const businessRequests = [];
    await trackBusinessViewListeners(page);
    await page.route('**/v1/business-delivery/**', (route) => {
      businessRequests.push(route.request().url());
      return json(route, {});
    });
    await login(page, 'admin');
    await page.goto('/staff');
    await expect(page.getByRole('link', { name: '用量與匯出' })).toBeVisible();
    const baseline = await businessListenerSnapshot(page);
    if (baseline === undefined)
      throw new Error('Business view listener instrumentation is unavailable.');
    const businessChunk = page.waitForRequest((request) =>
      /\/modules\/business-view\.[a-f0-9]+\.js$/.test(request.url())
    );
    await page.getByRole('link', { name: '用量與匯出' }).click();
    await businessChunk;
    await expect
      .poll(async () => {
        const mounted = await businessListenerSnapshot(page);
        return (
          mounted?.['beauessence:workbench-access-change'] -
          baseline['beauessence:workbench-access-change']
        );
      })
      .toBe(2);
    await expect(page.locator('#business-section')).toContainText(
      '用量與匯出需連線診所測試伺服器才能使用。'
    );
    await expect(page.locator('#business-content')).toBeHidden();
    expect(businessRequests).toEqual([]);
    const mounted = await businessListenerSnapshot(page);
    expect(
      mounted?.['beauessence:workbench-access-change'] -
        baseline['beauessence:workbench-access-change']
    ).toBe(2);
    expect(mounted?.hashchange).toBe(baseline.hashchange);
    expect(mounted?.pagehide).toBe(baseline.pagehide);
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent('beauessence:workbench-access-change', {
          detail: { authorized: false }
        })
      );
    });
    await expect(page.locator('#business-section')).toHaveCount(0);
    await expect(page.getByRole('link', { name: '用量與匯出' })).toHaveCount(0);
    await expect(page).toHaveURL(/#overview$/);
    expect(await businessListenerSnapshot(page)).toEqual({
      'beauessence:workbench-access-change':
        baseline['beauessence:workbench-access-change'] + 1,
      hashchange: baseline.hashchange,
      pagehide: baseline.pagehide
    });
    await switchRole(page, 'front');
    await expect(page.locator('#business-section')).toHaveCount(0);
    await page.goto('/staff#business-section');
    await expect(page).toHaveURL(/#overview$/);
  });

  // F-1201-15：載入到一半就切走，「正在載入」不能留在畫面上。
  test('leaving the business tab mid-load clears the loading text', async ({
    page
  }) => {
    await login(page, 'admin');
    await page.goto('/staff');
    await page.route(
      /\/modules\/business-view\.[a-f0-9]+\.js$/,
      async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        await route.continue();
      }
    );
    await page.getByRole('link', { name: '用量與匯出' }).click();
    await expect(page.locator('#business-availability')).toContainText(
      '正在載入'
    );
    await page.evaluate(() => {
      window.location.hash = '#overview';
    });
    await expect(page.locator('#business-availability')).not.toContainText(
      '正在載入'
    );
    await page.waitForTimeout(2000);
    await expect(page.locator('#business-availability')).not.toContainText(
      '正在載入'
    );
  });

  test('creates, checks, downloads, and revokes an audited CSV export', async ({
    page
  }) => {
    await enableServerSession(page);
    let job = {
      exportId: 'export_synthetic_001',
      status: 'ready',
      format: 'csv',
      from: '2026-09-01',
      to: '2026-09-30',
      rowCount: 2,
      byteLength: 100,
      sha256: 'a'.repeat(64),
      createdAt: '2026-10-01T00:00:00.000Z',
      downloadExpiresAt: '2026-10-02T00:00:00.000Z',
      downloadsRemaining: 3,
      purgeAt: '2026-10-03T00:00:00.000Z'
    };
    const writes = [];
    await page.route('**/v1/business-delivery/**', async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path.endsWith('/monthly-usage')) return json(route, MONTHLY_USAGE);
      if (path.endsWith('/milestones')) return json(route, INITIAL_MILESTONES);
      if (path.endsWith('/pending-deletion'))
        return json(route, { patients: [] });
      if (
        path === '/v1/business-delivery/exports' &&
        request.method() === 'POST'
      ) {
        writes.push({
          kind: 'create',
          body: request.postDataJSON(),
          headers: request.headers()
        });
        return json(route, job);
      }
      if (path.endsWith('/download')) {
        job = { ...job, downloadsRemaining: job.downloadsRemaining - 1 };
        return route.fulfill({
          status: 200,
          contentType: 'text/csv; charset=utf-8',
          headers: {
            'Content-Disposition':
              'attachment; filename="export-2026-09-01-2026-09-30.csv"'
          },
          body: '\uFEFFopaque_id,created_at\nbooking_test_001,2026-09-01T00:00:00.000Z\n'
        });
      }
      if (path.endsWith('/revoke') && request.method() === 'POST') {
        writes.push({
          kind: 'revoke',
          body: request.postDataJSON(),
          headers: request.headers()
        });
        job = { ...job, status: 'revoked', downloadsRemaining: 0 };
        return json(route, job);
      }
      if (path.endsWith('/export_synthetic_001')) return json(route, job);
      return json(route, { error: { message: '找不到指定的資料。' } }, 404);
    });

    await page.goto('/staff#business-section');
    await page.getByRole('button', { name: '匯出預約', exact: true }).click();
    await page.getByLabel('起始日期').fill('2026-09-01');
    await page.getByLabel('結束日期').fill('2026-09-30');
    await page.getByRole('button', { name: '重新登入並建立匯出' }).click();
    // 日期只有一種寫法：訊息、卡片都是年月日。
    await expect(page.locator('#business-section')).toContainText(
      '匯出檔已建立（2026年9月1日 至 2026年9月30日）。'
    );
    await expect(page.locator('[data-export-period]')).toHaveText(
      '2026年9月1日 至 2026年9月30日'
    );
    await expect(page.locator('[data-export-summary]')).toHaveText(
      /^2 筆 · 剩餘 3 次下載 · 約 1 KB\s下載期限 2026年10月2日 08:00\s清除期限 2026年10月3日 08:00$/
    );
    await expect(page.locator('[data-business-panel="ex"]')).not.toContainText(
      /\d{4}[-/]\d/
    );
    // F-1201-14：檔案驗證碼預設收合，不直接攤在畫面上。
    const verification = page.locator('details', {
      hasText: '檔案驗證碼（技術人員用）'
    });
    await expect(verification).toBeVisible();
    await expect(verification.locator('[data-export-hash]')).toBeHidden();
    expect(writes[0]?.body).toEqual({
      idempotencyKey: expect.stringMatching(/^[a-f0-9]{32}$/),
      format: 'csv',
      from: '2026-09-01',
      to: '2026-09-30'
    });
    expect(writes[0]?.headers['x-reauth-id-token']).toBe(
      'synthetic-fresh-token'
    );
    expect(writes[0]?.headers['x-csrf-token']).toBe('csrf_synthetic_test');

    const downloadPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: '下載 CSV' }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe(
      'export-2026-09-01-2026-09-30.csv'
    );
    const saved = await readFile(await download.path());
    expect([...saved.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    await page.getByRole('button', { name: '查詢狀態' }).click();
    await expect(page.locator('#business-section')).toContainText(
      '剩餘 2 次下載'
    );
    // #864 web-other-modules-10：用完最後一次，不必再按「查詢狀態」。
    for (const left of [1, 0]) {
      const next = page.waitForEvent('download');
      await page.getByRole('button', { name: '下載 CSV' }).click();
      await next;
      await expect(page.locator('#business-section')).toContainText(
        `剩餘 ${left} 次下載`
      );
    }
    await expect(page.locator('[data-export-status]')).toHaveText(
      '下載次數已用完'
    );
    await expect(page.getByRole('button', { name: '下載 CSV' })).toBeHidden();
    await page.getByRole('button', { name: '撤銷匯出' }).click();
    await expect(page.locator('#business-section')).toContainText('已撤銷');
    expect(writes).toHaveLength(2);
    expect(writes[1]?.headers['x-csrf-token']).toBe('csrf_synthetic_test');
  });

  test('下載被拒時照目前的狀態寫出原因，焦點留在那張卡片', async ({ page }) => {
    await enableServerSession(page);
    const exportId = `exp_${'c'.repeat(40)}`;
    const job = {
      exportId,
      status: 'ready',
      from: '2026-09-01',
      to: '2026-09-30',
      rowCount: 2,
      byteLength: 88,
      sha256: 'a'.repeat(64),
      createdAt: '2026-10-01T00:00:00.000Z',
      downloadExpiresAt: '2026-10-02T00:00:00.000Z',
      purgeAt: '2026-10-08T00:00:00.000Z',
      downloadsRemaining: 2
    };
    const changed = '資料狀態已變更，請重新整理後再試。';
    // 兩次讀取：打開這張卡片時還能下載，被拒後讀到的才是現在的狀態。
    let latest: 'unreadable' | Record<string, unknown> = job;
    let refused = { code: 'CONFLICT', message: changed };
    await page.route('**/v1/business-delivery/**', (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/monthly-usage')) return json(route, MONTHLY_USAGE);
      if (path.endsWith('/milestones')) return json(route, INITIAL_MILESTONES);
      if (path.endsWith('/exports'))
        return json(route, {
          exports: [{ exportId, label: '2026-09-01 至 2026-09-30' }]
        });
      if (path.endsWith('/download'))
        return json(
          route,
          { error: refused },
          refused.code === 'CONFLICT' ? 409 : 503
        );
      if (path.endsWith(`/exports/${exportId}`))
        return latest === 'unreadable'
          ? json(route, { error: { code: 'INTERNAL_ERROR' } }, 500)
          : json(route, latest);
      return json(route, { patients: [], terminations: [] });
    });
    await page.goto('/staff#business-section');
    await page.getByRole('button', { name: '匯出預約', exact: true }).click();
    await page.getByRole('button', { name: '開啟', exact: true }).click();
    const card = page.locator('article').filter({
      has: page.locator('[data-export-download]')
    });
    const download = card.getByRole('button', { name: '下載 CSV' });
    const query = card.getByRole('button', { name: '查詢狀態' });
    const status = page.locator('#business-section .form-status');

    // 讀不到狀態，或讀到的仍然可以下載：維持伺服器那一句，按鈕還在。
    for (const read of ['unreadable', job] as const) {
      latest = read;
      await download.click();
      await expect(status).toHaveText(changed);
      await expect(download).toBeEnabled();
    }
    // 不是被拒，不多讀一次，也不改寫。
    latest = { ...job, status: 'expired' };
    refused = { code: 'SERVICE_UNAVAILABLE', message: '系統暫時無法使用。' };
    await download.click();
    await expect(status).toHaveText('系統暫時無法使用。');
    await expect(download).toBeEnabled();
    refused = { code: 'CONFLICT', message: changed };

    const size = page.viewportSize()!;
    for (const [state, label, reason] of [
      ['expired', '已到期', '這份匯出已經超過 24 小時'],
      ['exhausted', '下載次數已用完', '3 次下載都用完了'],
      ['revoked', '已撤銷', '這份匯出已經撤銷'],
      [
        'purge_pending',
        '檔案已到清除期限，尚未確認清除',
        '這份匯出的檔案已到清除期限'
      ],
      ['purged', '檔案已清除', '這份匯出的檔案已經清除']
    ] as const) {
      latest = job;
      await query.click();
      await expect(download).toBeVisible();
      latest = { ...job, status: state, downloadsRemaining: 0 };
      await download.focus();
      await page.keyboard.press('Enter');
      await expect(status).toHaveText(
        `${reason}，不能再下載。請重新建立匯出。`
      );
      await expect(status).toHaveAttribute('data-state', 'error');
      await expect(card.locator('[data-export-status]')).toHaveText(label);
      await expect(download).toBeHidden();
      await expect(query).toBeFocused();
      for (const width of [320, 390]) {
        await widen(page, width);
        expect(await brokenWords(page), `${width} 寬`).toEqual([]);
      }
      await page.setViewportSize(size);
    }
  });

  // 這一頁先畫好、樣式後到；樣式檔一載到就會自己生效，也要等放開。
  test('the tabs stay under the pointer when the page styles arrive', async ({
    page
  }) => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    await enableServerSession(page);
    await page.route('**/v1/business-delivery/**', (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/monthly-usage')) return json(route, MONTHLY_USAGE);
      if (path.endsWith('/milestones')) return json(route, INITIAL_MILESTONES);
      return json(route, { exports: [], patients: [] });
    });
    await page.route('**/workbench-settings*.css', async (route) => {
      await gate;
      return route.continue();
    });
    await page.goto('/staff#business-section');
    const tab = page.getByRole('button', { name: '匯出預約', exact: true });
    await expect(tab).toBeVisible();
    const press = await pressOn(page, tab, '滑鼠');
    const clicks = await watchClicks(page, tab);
    const before = await tab.boundingBox();
    await press.down();
    const done = page.waitForEvent('requestfinished', (request) =>
      request.url().includes('/workbench-settings')
    );
    release();
    await done;
    await settle(page);
    expect(await tab.boundingBox()).toEqual(before);
    await press.up();
    expect(await clicks()).toEqual([true]);
    await expect(tab).toHaveAttribute('aria-pressed', 'true');
    await expect
      .poll(async () => (await tab.boundingBox())!.height)
      .toBeGreaterThanOrEqual(44);
  });

  // 存檔的回應、之後重讀的清單回來時手正按著別的按鈕：都等放開才換上（modules/press.js）。
  for (const phase of [
    '',
    '，存檔的回應回來時正按著按鈕',
    '，之後的重讀回來時正按著按鈕'
  ])
    test(`a new export shows up in the recent-export choices at once${phase}`, async ({
      page
    }) => {
      let release = () => {};
      const gate = new Promise<void>((resolve) => (release = resolve));
      let reached = false;
      const wait = async (when: string) => {
        if (phase === '' || !phase.includes(when)) return;
        reached = true;
        await gate;
      };
      await enableServerSession(page);
      const exportId = `exp_${'c'.repeat(40)}`;
      let created = false;
      await page.route('**/v1/business-delivery/**', async (route) => {
        const request = route.request();
        const path = new URL(request.url()).pathname;
        if (path.endsWith('/monthly-usage')) return json(route, MONTHLY_USAGE);
        if (path.endsWith('/milestones'))
          return json(route, INITIAL_MILESTONES);
        if (path.endsWith('/pending-deletion'))
          return json(route, { patients: [] });
        if (path === '/v1/business-delivery/exports') {
          if (request.method() === 'POST') {
            await wait('存檔');
            created = true;
            return json(route, {
              exportId,
              status: 'ready',
              format: 'csv',
              from: '2026-09-01',
              to: '2026-09-30',
              rowCount: 2,
              byteLength: 100,
              sha256: 'a'.repeat(64),
              createdAt: '2026-10-01T00:00:00.000Z',
              downloadExpiresAt: '2026-10-02T00:00:00.000Z',
              downloadsRemaining: 3,
              purgeAt: '2026-10-03T00:00:00.000Z'
            });
          }
          if (created) await wait('重讀');
          return json(route, {
            exports: created
              ? [{ exportId, label: '2026-09-01 至 2026-09-30' }]
              : []
          });
        }
        return json(route, { error: { message: '找不到指定的資料。' } }, 404);
      });
      await page.goto('/staff#business-section');
      await page.getByRole('button', { name: '匯出預約', exact: true }).click();
      const choices = page.locator('select[name="recentExport"] option');
      await expect(choices).toHaveCount(1);
      await page.getByLabel('起始日期').fill('2026-09-01');
      await page.getByLabel('結束日期').fill('2026-09-30');
      await page.getByRole('button', { name: '重新登入並建立匯出' }).click();
      if (phase !== '') {
        await expect.poll(() => reached).toBe(true);
        await settle(page);
        const tab = page.getByRole('button', { name: '匯出預約', exact: true });
        const press = await pressOn(page, tab, '滑鼠');
        const clicks = await watchClicks(page, tab);
        const before = await tab.boundingBox();
        await press.down();
        const back = page.waitForResponse('**/v1/business-delivery/exports');
        release();
        await back;
        await settle(page);
        expect(await tab.boundingBox()).toEqual(before);
        await expect(choices).toHaveCount(1);
        await press.up();
        expect(await clicks()).toEqual([true]);
      }
      await expect(choices).toHaveCount(2);
    });

  test('an export made before a reload can be opened again', async ({
    page
  }) => {
    await enableServerSession(page);
    const exportId = `exp_${'d'.repeat(40)}`;
    let reads = 0;
    let listFails = false;
    await page.route('**/v1/business-delivery/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/monthly-usage')) return json(route, MONTHLY_USAGE);
      if (path.endsWith('/milestones')) return json(route, INITIAL_MILESTONES);
      if (path.endsWith('/pending-deletion'))
        return json(route, { patients: [] });
      if (path === '/v1/business-delivery/exports' && listFails)
        return json(route, { error: { message: '暫時讀不到。' } }, 503);
      if (path === '/v1/business-delivery/exports')
        return json(route, {
          exports: [{ exportId, label: '2026-09-01 至 2026-09-30' }]
        });
      if (path.endsWith(`/exports/${exportId}`)) {
        reads += 1;
        return json(route, {
          exportId,
          status: 'ready',
          format: 'csv',
          from: '2026-09-01',
          to: '2026-09-30',
          rowCount: 2,
          byteLength: 100,
          sha256: 'a'.repeat(64),
          createdAt: '2026-10-01T00:00:00.000Z',
          downloadExpiresAt: '2026-10-02T00:00:00.000Z',
          downloadsRemaining: 3,
          purgeAt: '2026-10-03T00:00:00.000Z'
        });
      }
      return json(route, { error: { message: '找不到指定的資料。' } }, 404);
    });
    await page.goto('/staff#business-section');
    await page.getByRole('button', { name: '匯出預約', exact: true }).click();
    // 清單讀不到時，匯出區自己說明並可以再讀；讀到後焦點留在清單，不回頁首。
    listFails = true;
    await page.reload();
    const retry = page.getByRole('button', { name: '再讀一次匯出清單' });
    await expect(retry).toBeVisible();
    await expect(
      page.locator('#business-content p', { hasText: '最近的匯出讀不到' })
    ).toBeVisible();
    listFails = false;
    await retry.click();
    const open = page.getByRole('button', { name: '開啟', exact: true });
    await expect(open).toBeVisible();
    await expect(retry).toBeHidden();
    expect(
      await page.evaluate(() => document.activeElement === document.body)
    ).toBe(false);
    expect(reads).toBe(0);
    await open.click();
    await expect(page.getByRole('button', { name: '下載 CSV' })).toBeVisible();
    await expect(page.getByRole('button', { name: '撤銷匯出' })).toBeVisible();
    await expect(open).toHaveCount(0);
  });

  test('a network failure never shows the browser English text', async ({
    page
  }) => {
    await enableServerSession(page);
    await page.route('**/v1/business-delivery/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/monthly-usage')) return json(route, MONTHLY_USAGE);
      if (path.endsWith('/milestones')) return json(route, INITIAL_MILESTONES);
      if (path.endsWith('/pending-deletion'))
        return json(route, { patients: [] });
      if (path.endsWith('/patient-search')) return route.abort('failed');
      return json(route, { error: { message: '找不到指定的資料。' } }, 404);
    });
    await page.goto('/staff#business-section');
    await page.getByRole('button', { name: '封存與刪除', exact: true }).click();
    await page.getByLabel('姓名或電話').fill('測試');
    await page.getByRole('button', { name: '找患者' }).click();
    await expect(
      page.locator('#business-content > .form-status')
    ).toContainText(/[一-鿿]/);
    await expect(page.locator('#business-section')).not.toContainText(
      'Failed to fetch'
    );
  });

  test('reuses an export key after a lost response and clears it after success', async ({
    page
  }) => {
    await enableServerSession(page);
    const job = {
      exportId: 'export_synthetic_retry_001',
      status: 'ready',
      format: 'csv',
      from: '2026-09-01',
      to: '2026-09-30',
      rowCount: 1,
      byteLength: 40,
      sha256: 'c'.repeat(64),
      createdAt: '2026-10-01T00:00:00.000Z',
      downloadExpiresAt: '2026-10-02T00:00:00.000Z',
      downloadsRemaining: 1,
      purgeAt: '2026-10-03T00:00:00.000Z'
    };
    const writes: Array<Record<string, unknown>> = [];
    const acceptedByKey = new Map<string, typeof job>();
    await page.route('**/v1/business-delivery/**', async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path.endsWith('/monthly-usage')) return json(route, MONTHLY_USAGE);
      if (path.endsWith('/milestones')) return json(route, INITIAL_MILESTONES);
      if (path.endsWith('/pending-deletion'))
        return json(route, { patients: [] });
      if (
        path === '/v1/business-delivery/exports' &&
        request.method() === 'POST'
      ) {
        const body = request.postDataJSON() as Record<string, unknown>;
        writes.push(body);
        const key = String(body.idempotencyKey);
        acceptedByKey.set(key, job);
        if (writes.length === 1) return route.abort('connectionreset');
        return json(route, acceptedByKey.get(key));
      }
      return json(route, { error: { message: '找不到指定的資料。' } }, 404);
    });

    await page.goto('/staff#business-section');
    await page.getByRole('button', { name: '匯出預約', exact: true }).click();
    const fillExportDates = async () => {
      await page.getByLabel('起始日期').fill('2026-09-01');
      await page.getByLabel('結束日期').fill('2026-09-30');
    };
    const submitExport = () =>
      page.getByRole('button', { name: '重新登入並建立匯出' }).click();

    await fillExportDates();
    await submitExport();
    await expect(
      page.getByRole('button', { name: '重新登入並建立匯出' })
    ).toBeEnabled();
    expect(writes).toHaveLength(1);

    await page.getByRole('link', { name: '今天' }).click();
    await expect(page).toHaveURL(/#overview$/);
    await page.getByRole('link', { name: '用量與匯出' }).click();
    await expect(page.locator('#business-section')).toContainText('月用量');
    await fillExportDates();
    await submitExport();
    await expect(page.locator('#business-section')).toContainText(
      '匯出檔已建立'
    );

    expect(writes[1]?.['idempotencyKey']).toBe(writes[0]?.['idempotencyKey']);
    await submitExport();
    await expect(
      page.getByRole('button', { name: '重新登入並建立匯出' })
    ).toBeEnabled();
    expect(writes).toHaveLength(3);
    expect(writes[2]?.['idempotencyKey']).not.toBe(
      writes[1]?.['idempotencyKey']
    );
  });

  for (const accessChange of [
    { name: 'authorization is revoked', authorized: false, csrf: null },
    {
      name: 'the manager session CSRF token rotates',
      authorized: true,
      csrf: 'csrf_rotated_session'
    }
  ]) {
    test(`does not download CSV after ${accessChange.name} during the response`, async ({
      page
    }) => {
      await enableServerSession(page);
      await trackBusinessViewListeners(page);
      const job = {
        exportId: 'export_synthetic_delayed_001',
        status: 'ready',
        format: 'csv',
        from: '2026-09-01',
        to: '2026-09-30',
        rowCount: 1,
        byteLength: 40,
        sha256: 'd'.repeat(64),
        createdAt: '2026-10-01T00:00:00.000Z',
        downloadExpiresAt: '2026-10-02T00:00:00.000Z',
        downloadsRemaining: 1,
        purgeAt: '2026-10-03T00:00:00.000Z'
      };
      await page.route('**/v1/business-delivery/**', async (route) => {
        const request = route.request();
        const path = new URL(request.url()).pathname;
        if (path.endsWith('/monthly-usage')) return json(route, MONTHLY_USAGE);
        if (path.endsWith('/milestones'))
          return json(route, INITIAL_MILESTONES);
        if (path.endsWith('/pending-deletion'))
          return json(route, { patients: [] });
        if (
          path === '/v1/business-delivery/exports' &&
          request.method() === 'POST'
        )
          return json(route, job);
        return json(route, { error: { message: '找不到指定的資料。' } }, 404);
      });

      await page.addInitScript(() => {
        const state = window as Window & {
          __businessCsvTest?: {
            started: boolean;
            blobCreations: number;
            objectUrlCreations: number;
            resolveResponse?: () => void;
          };
        };
        const effects = {
          started: false,
          blobCreations: 0,
          objectUrlCreations: 0,
          resolveResponse: undefined as (() => void) | undefined
        };
        state.__businessCsvTest = effects;

        const originalFetch = window.fetch.bind(window);
        window.fetch = (input, init) => {
          const url =
            typeof input === 'string'
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          if (!url.endsWith('/download')) return originalFetch(input, init);
          effects.started = true;
          return new Promise((resolve) => {
            effects.resolveResponse = () =>
              resolve({
                ok: true,
                status: 200,
                text: () =>
                  Promise.resolve(
                    'opaque_id,created_at\nbooking_test_001,now\n'
                  )
              } as Response);
          });
        };

        const NativeBlob = window.Blob;
        Object.defineProperty(window, 'Blob', {
          configurable: true,
          value: new Proxy(NativeBlob, {
            construct(target, args, newTarget) {
              effects.blobCreations += 1;
              return Reflect.construct(target, args, newTarget);
            }
          })
        });
        const createObjectURL = URL.createObjectURL.bind(URL);
        URL.createObjectURL = (blob) => {
          effects.objectUrlCreations += 1;
          return createObjectURL(blob);
        };
      });

      const { baseline } = await openBusinessViewWithListenerBaseline(page);
      await page.getByRole('button', { name: '匯出預約', exact: true }).click();
      await page.getByLabel('起始日期').fill('2026-09-01');
      await page.getByLabel('結束日期').fill('2026-09-30');
      await page.getByRole('button', { name: '重新登入並建立匯出' }).click();
      await expect(page.locator('#business-section')).toContainText(
        '匯出檔已建立'
      );

      let downloadObserved = false;
      page.on('download', () => {
        downloadObserved = true;
      });
      const clickDownload = page
        .getByRole('button', { name: '下載 CSV' })
        .click();
      await page.waitForFunction(
        () =>
          (window as Window & { __businessCsvTest?: { started: boolean } })
            .__businessCsvTest?.started === true
      );
      await page.evaluate((change) => {
        if (change.csrf === null) sessionStorage.removeItem('calPilotCsrf');
        else sessionStorage.setItem('calPilotCsrf', change.csrf);
        window.dispatchEvent(
          new CustomEvent('beauessence:workbench-access-change', {
            detail: { authorized: change.authorized }
          })
        );
        const state = window as Window & {
          __businessCsvTest?: { resolveResponse?: () => void };
        };
        state.__businessCsvTest?.resolveResponse?.();
      }, accessChange);
      await expect(page.locator('#business-section')).toHaveCount(0);
      await expect(page.getByRole('link', { name: '用量與匯出' })).toHaveCount(
        0
      );
      const disposed = await businessListenerSnapshot(page);
      expect(disposed).toEqual({
        'beauessence:workbench-access-change':
          baseline['beauessence:workbench-access-change'] + 1,
        hashchange: baseline.hashchange,
        pagehide: baseline.pagehide
      });
      await clickDownload;

      await expect
        .poll(() =>
          page.evaluate(() => {
            const state = window as Window & {
              __businessCsvTest?: {
                started: boolean;
                blobCreations: number;
                objectUrlCreations: number;
              };
            };
            const effects = state.__businessCsvTest;
            if (effects === undefined) return undefined;
            return {
              started: effects.started,
              blobCreations: effects.blobCreations,
              objectUrlCreations: effects.objectUrlCreations
            };
          })
        )
        .toEqual({
          started: true,
          blobCreations: 0,
          objectUrlCreations: 0
        });
      expect(downloadObserved).toBe(false);
    });
  }

  test('handles archive conflict, restore, legal hold, and permanent deletion', async ({
    page
  }) => {
    await enableServerSession(page);
    let legalHold = false;
    const writes = [];
    await page.route('**/v1/business-delivery/**', async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path.endsWith('/monthly-usage')) return json(route, MONTHLY_USAGE);
      if (path.endsWith('/milestones')) return json(route, INITIAL_MILESTONES);
      if (path.endsWith('/pending-deletion'))
        return json(route, {
          patients: [
            {
              patientId: 'patient_test_archived_001',
              archivedAt: '2026-09-01T00:00:00.000Z',
              restorableUntil: '2026-10-01T00:00:00.000Z',
              legalHold
            }
          ]
        });
      if (path.endsWith('/patient-search'))
        return json(route, {
          patients: [
            {
              patientId: 'patient_test_conflict_001',
              label: '測試甲　電話末 3 碼 111',
              detail: '最近預約：2026-10-01 09:00 已完成'
            },
            {
              patientId: 'patient_test_archive_001',
              label: '測試乙　電話末 3 碼 222',
              detail: '最近預約：2026-09-01 09:00 已完成'
            },
            {
              patientId: 'patient_test_archived_001',
              label: '測試丙（已封存）　電話末 3 碼 333',
              detail: '最近預約：2026-08-01 09:00 已完成'
            }
          ]
        });
      if (request.method() === 'POST') {
        const body = request.postDataJSON();
        writes.push({ path, body, headers: request.headers() });
        if (
          path.endsWith('/archive') &&
          body.patientId === 'patient_test_conflict_001'
        )
          return json(
            route,
            { error: { message: '有未來的有效預約，請先取消。' } },
            409
          );
        if (path.endsWith('/archive'))
          return json(route, {
            patientId: body.patientId,
            state: 'archived',
            restorableUntil: '2026-10-31T00:00:00.000Z'
          });
        if (path.endsWith('/restore'))
          return json(route, { patientId: body.patientId, state: 'active' });
        if (path.endsWith('/legal-hold')) {
          legalHold = body.hold;
          return json(route, { patientId: body.patientId, legalHold });
        }
        if (path.endsWith('/permanent-delete')) {
          if (legalHold)
            return json(
              route,
              { error: { message: 'legal hold 生效中，不能永久刪除。' } },
              409
            );
          return json(route, {
            patientId: body.patientId,
            state: 'deleted',
            layers: {
              patients: 1,
              appointments: 0,
              patient_booking_guards: 0,
              patient_follow_up_states: 0,
              return_sessions: 0,
              follow_ups: 0,
              patient_lookup_index_v2: 1
            }
          });
        }
      }
      return json(route, { error: { message: '找不到指定的資料。' } }, 404);
    });

    await page.goto('/staff#business-section');
    await page.getByRole('button', { name: '封存與刪除', exact: true }).click();
    const section = page.locator('#business-section');
    // ADR-0010：待永久刪除清單不顯示姓名，也不顯示代碼，只用順序。
    await expect(section).toContainText('封存患者 第 1 位');
    await expect(section).not.toContainText('patient_test_archived_001');
    await expect(section).not.toContainText('王小明');
    const search = async (name: string) => {
      await page.getByLabel('姓名或電話').fill('測試');
      await page.getByRole('button', { name: '找患者' }).click();
      // 只對最內層的結果小卡：外層面板本身也是 article。
      await page
        .locator('article')
        .filter({ hasText: name })
        .filter({ hasNot: page.locator('article') })
        .getByRole('button', { name: '選這位' })
        .click();
    };

    // 寫入鎖到清單重讀完才放開，按鈕也到那時才恢復；先等它，下一次按才會被受理。
    const settled = (name: string) =>
      expect(page.getByRole('button', { name })).toBeEnabled();

    await search('測試甲');
    await page.getByRole('button', { name: '重新登入並封存' }).click();
    await expect(section).toContainText('有未來的有效預約');

    await search('測試乙');
    await page.getByRole('button', { name: '重新登入並封存' }).click();
    await expect(section).toContainText('主管或維護者可以復原');
    await expect(section).toContainText('不會自動刪除');
    await expect(section).not.toContainText('可復原至');
    await settled('重新登入並封存');
    // 封存後保留選取，直接復原。
    await page.getByRole('button', { name: '復原封存患者' }).click();
    await expect(section).toContainText('封存資料已復原');
    await settled('復原封存患者');

    // 已封存的人也能用「找患者」選到，直接設保全。
    await search('測試丙');
    await page.locator('select[name="hold"]').selectOption('true');
    await page.getByRole('button', { name: '更新法律保全' }).click();
    await expect(section).toContainText('法律保全已設定：測試丙');
    await settled('更新法律保全');
    await page.getByLabel('我確認永久刪除此患者資料').check();
    await page.getByRole('button', { name: '重新登入並永久刪除' }).click();
    await expect(section).toContainText('legal hold 生效中');
    await page.locator('select[name="hold"]').selectOption('false');
    await page.getByRole('button', { name: '更新法律保全' }).click();
    await expect(section).toContainText('法律保全已解除：測試丙');
    await settled('更新法律保全');
    await page.getByLabel('我確認永久刪除此患者資料').check();
    await page.getByRole('button', { name: '重新登入並永久刪除' }).click();
    await expect(section).toContainText('永久刪除已完成');
    expect(writes.map((write) => write.body.patientId)).toEqual([
      'patient_test_conflict_001',
      'patient_test_archive_001',
      'patient_test_archive_001',
      'patient_test_archived_001',
      'patient_test_archived_001',
      'patient_test_archived_001',
      'patient_test_archived_001'
    ]);
    await settled('重新登入並永久刪除');
    // 永久刪除成功後選取清空：再按封存不送出請求。
    const writeCount = writes.length;
    await page.getByRole('button', { name: '重新登入並封存' }).click();
    await expect(section).toContainText('請先選好對象');
    expect(writes.length).toBe(writeCount);

    const protectedWrites = writes.filter(
      (write) =>
        write.path.endsWith('/archive') ||
        write.path.endsWith('/legal-hold') ||
        write.path.endsWith('/permanent-delete')
    );
    expect(protectedWrites.length).toBe(6);
    for (const write of protectedWrites) {
      expect(write.headers['x-reauth-id-token']).toBe('synthetic-fresh-token');
      expect(write.headers['x-csrf-token']).toBe('csrf_synthetic_test');
    }
  });

  test('維護者看得到封存、復原與待刪清單，看不到永久刪除與法律保全', async ({
    page
  }) => {
    await enableServerSession(page, MILESTONE_READER_ROLE);
    const writes: string[] = [];
    await page.route('**/v1/business-delivery/**', (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/monthly-usage')) return json(route, MONTHLY_USAGE);
      if (path.endsWith('/milestones')) return json(route, INITIAL_MILESTONES);
      if (path.endsWith('/pending-deletion'))
        return json(route, {
          patients: [
            {
              patientId: 'patient_test_archived_001',
              archivedAt: '2026-09-01T00:00:00.000Z',
              restorableUntil: '2026-10-01T00:00:00.000Z',
              legalHold: true
            }
          ]
        });
      if (path.endsWith('/restore')) {
        writes.push(path);
        return json(route, {
          patientId: 'patient_test_archived_001',
          state: 'active'
        });
      }
      return json(route, { error: { message: '找不到指定的資料。' } }, 404);
    });
    await page.goto('/staff#business-section');
    await page.getByRole('button', { name: '封存與刪除', exact: true }).click();
    const section = page.locator('#business-section');
    await expect(section).toContainText('封存患者 第 1 位');
    await expect(section).toContainText('法律保全：已設定');
    await expect(
      page.getByRole('button', { name: '重新登入並封存' })
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: '更新法律保全' })
    ).toHaveCount(0);
    await expect(
      page.getByRole('button', { name: '重新登入並永久刪除' })
    ).toHaveCount(0);
    await expect(page.getByLabel('我確認永久刪除此患者資料')).toHaveCount(0);
    // 選人與復原照舊能用。
    await section.getByRole('button', { name: '選這位' }).click();
    await page.getByRole('button', { name: '復原封存患者' }).click();
    await expect(section).toContainText('封存資料已復原：原清單第 1 位');
    await expect(section).toContainText('清單上又看得到了。');
    expect(writes).toHaveLength(1);
  });

  test('pending-deletion selection: sends the chosen position, drops after reload, unticks on switch', async ({
    page
  }) => {
    await enableServerSession(page);
    // 三人同一分鐘封存、只差幾秒；清單不顯示姓名與代碼。
    const archived = (id: string, second: string) => ({
      patientId: id,
      archivedAt: `2026-09-01T00:00:${second}.000Z`,
      restorableUntil: '2026-10-01T00:00:00.000Z',
      legalHold: false
    });
    let pending = [
      archived('patient_test_pending_a', '10'),
      archived('patient_test_pending_b', '20'),
      archived('patient_test_pending_c', '30')
    ];
    const writes: Array<{ path: string; body: { patientId: string } }> = [];
    await page.route('**/v1/business-delivery/**', async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path.endsWith('/monthly-usage')) return json(route, MONTHLY_USAGE);
      if (path.endsWith('/milestones')) return json(route, INITIAL_MILESTONES);
      if (path.endsWith('/pending-deletion'))
        return json(route, { patients: pending });
      if (path.endsWith('/patient-search'))
        return json(route, {
          patients: [
            {
              patientId: 'patient_test_other_001',
              label: '測試丁　電話末 3 碼 444',
              detail: '最近預約：2026-09-01 09:00 已完成'
            }
          ]
        });
      if (request.method() === 'POST') {
        const body = request.postDataJSON();
        writes.push({ path, body });
        if (path.endsWith('/permanent-delete'))
          pending = pending.filter((item) => item.patientId !== body.patientId);
        return json(route, {
          patientId: body.patientId,
          state: 'deleted',
          layers: { patients: 1 }
        });
      }
      return json(route, { error: { message: '找不到指定的資料。' } }, 404);
    });

    await page.goto('/staff#business-section');
    await page.getByRole('button', { name: '封存與刪除', exact: true }).click();
    const section = page.locator('#business-section');
    await expect(section).toContainText('封存患者 第 3 位');
    // 封存時間顯示到秒，同一分鐘的兩人才分得出來。
    await expect(section).toContainText('08:00:20');

    // 選第 2 位，永久刪除送出的是第 2 位的 patientId。
    await page
      .locator('article')
      .filter({ hasText: '封存患者 第 2 位' })
      .filter({ hasNot: page.locator('article') })
      .getByRole('button', { name: '選這位' })
      .click();
    await expect(section).toContainText('已選：待永久刪除清單第 2 位');
    await page.getByLabel('我確認永久刪除此患者資料').check();
    await page.getByRole('button', { name: '重新登入並永久刪除' }).click();
    // 清單接著重新編號，成功訊息寫明是「原清單」的順位。
    await expect(section).toContainText('永久刪除已完成：原清單第 2 位');
    expect(writes.map((write) => write.body.patientId)).toEqual([
      'patient_test_pending_b'
    ]);
    // 「已完成」先出現，清單之後才重讀；重讀會清掉選取，所以等它結束再選下一位。
    await expect(section).toContainText('2 位患者待處理');
    await expect(
      page.getByRole('button', { name: '重新登入並永久刪除' })
    ).toBeEnabled();

    // 清單重讀後，來自清單的選取作廢：不會對重新排序後的人送出。
    await page
      .locator('article')
      .filter({ hasText: '封存患者 第 2 位' })
      .filter({ hasNot: page.locator('article') })
      .getByRole('button', { name: '選這位' })
      .click();
    await expect(section).toContainText('已選：待永久刪除清單第 2 位');
    pending = pending.filter(
      (item) => item.patientId !== 'patient_test_pending_a'
    );
    // 終止案件區也有同名按鈕；待刪清單在前。
    await page.getByRole('button', { name: '重新整理清單' }).first().click();
    await expect(section).not.toContainText('已選：待永久刪除清單第 2 位');
    await page.getByRole('button', { name: '更新法律保全' }).click();
    await expect(section).toContainText('請先選好對象');
    expect(writes).toHaveLength(1);

    // 換人後，永久刪除的勾選取消，必須對新的人重新確認。
    await page.getByLabel('姓名或電話').fill('測試');
    await page.getByRole('button', { name: '找患者' }).click();
    await page
      .locator('article')
      .filter({ hasText: '測試丁' })
      .filter({ hasNot: page.locator('article') })
      .getByRole('button', { name: '選這位' })
      .click();
    await page.getByLabel('我確認永久刪除此患者資料').check();
    await page
      .locator('article')
      .filter({ hasText: '封存患者 第 1 位' })
      .filter({ hasNot: page.locator('article') })
      .getByRole('button', { name: '選這位' })
      .click();
    await expect(page.getByLabel('我確認永久刪除此患者資料')).not.toBeChecked();
    // 勾選框和文字同一行：方塊與整個標籤的垂直中心一致。
    const offset = await page
      .getByLabel('我確認永久刪除此患者資料')
      .evaluate((box) => {
        const middle = (node: Element) => {
          const { top, bottom } = node.getBoundingClientRect();
          return (top + bottom) / 2;
        };
        return Math.abs(middle(box) - middle(box.closest('label')!));
      });
    expect(offset).toBeLessThan(2);
    await page.getByRole('button', { name: '重新登入並永久刪除' }).click();
    await expect(section).toContainText('請先確認永久刪除');
    expect(writes).toHaveLength(1);

    // 等待重新登入時換人：登入完成後不可刪除原本那一位。
    await page.evaluate(() => {
      window.addEventListener(
        'beauessence:reauth-result',
        (event) => {
          event.stopImmediatePropagation();
          const { detail } = event as CustomEvent<unknown>;
          window.addEventListener(
            'test:finish-login',
            () =>
              window.dispatchEvent(
                new CustomEvent('beauessence:reauth-result', { detail })
              ),
            { once: true }
          );
        },
        { capture: true, once: true }
      );
    });
    await page.getByLabel('我確認永久刪除此患者資料').check();
    await page.getByRole('button', { name: '重新登入並永久刪除' }).click();
    await expect(section).toContainText('正在重新登入');
    await page
      .locator('article')
      .filter({ hasText: '測試丁' })
      .filter({ hasNot: page.locator('article') })
      .getByRole('button', { name: '選這位' })
      .click();
    await page.evaluate(() =>
      window.dispatchEvent(new Event('test:finish-login'))
    );
    await expect(section).toContainText('對象已變更，沒有送出');
    expect(writes).toHaveLength(1);
  });

  // #864 business-5、web-other-modules-9、business-6
  test('找到 20 位時說還有沒列出來的；開過夜的通知日先改成今天再請人按一次', async ({
    page
  }) => {
    await enableServerSession(page);
    const notices: string[] = [];
    let found = 20;
    await page.route('**/v1/business-delivery/**', async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path.endsWith('/monthly-usage')) return json(route, MONTHLY_USAGE);
      if (path.endsWith('/milestones')) return json(route, INITIAL_MILESTONES);
      if (path.endsWith('/pending-deletion'))
        return json(route, { patients: [] });
      if (path.endsWith('/patient-search'))
        return json(route, {
          patients: Array.from({ length: found }, (_, index) => ({
            patientId: String(index).padStart(32, '0'),
            label: `陳美${index}`,
            detail: '最近預約：2026-10-01 09:00 已完成'
          })),
          hasMore: found === 20
        });
      if (path.endsWith('/identity-reviews'))
        return json(route, {
          patients: Array.from({ length: 20 }, (_, index) => ({
            patientId: String(index + 100).padStart(32, '0'),
            label: `待確認 ${index}`,
            detail: '建立時間：2026-10-01 09:00'
          })),
          hasMore: true
        });
      if (path.endsWith('/terminations') && request.method() === 'POST') {
        notices.push(request.postDataJSON().noticeDate);
        return json(route, { error: { message: '測試到此為止。' } }, 409);
      }
      if (path.endsWith('/terminations'))
        return json(route, {
          terminations: [
            {
              terminationId: 'term_synthetic_closed',
              state: 'manual_close_review',
              noticeDate: '2026-08-01',
              noticeDueAt: '2026-08-31T00:00:00.000Z'
            },
            {
              terminationId: 'term_synthetic_cancelled',
              state: 'cancelled',
              noticeDate: '2026-09-20',
              noticeDueAt: '2026-10-20T00:00:00.000Z'
            }
          ]
        });
      return json(route, { error: { message: '找不到指定的資料。' } }, 404);
    });
    // 台北 10 月 1 日 23:00 打開，過了午夜才送出。
    await page.clock.setFixedTime(new Date('2026-10-01T15:00:00.000Z'));
    await page.goto('/staff#business-section');
    const section = page.locator('#business-section');
    await page.getByRole('button', { name: '封存與刪除', exact: true }).click();
    await expect(section).toContainText(
      '還有更多，這裡只列最新的 20 筆，處理完會接著顯示。'
    );
    await page.getByLabel('姓名或電話').fill('陳');
    await page.getByRole('button', { name: '找患者' }).click();
    await expect(section).toContainText(
      '還有更多，這裡只列最新的 20 位。請多輸入幾個字。'
    );
    const size = page.viewportSize()!;
    for (const width of [320, 340, 360, 375, 390, 414, 430]) {
      await widen(page, width);
      expect(await brokenWords(page), `${width} 寬`).toEqual([]);
    }
    await page.setViewportSize(size);
    found = 19;
    await page.getByRole('button', { name: '找患者' }).click();
    await expect(section.getByText('陳美18')).toBeVisible();
    await expect(section).not.toContainText('只列最新的 20 位');

    await page.getByRole('button', { name: '合作終止', exact: true }).click();
    // 送審與取消的都不算進行中，可以再開一張。
    await expect(section.getByText('已取消', { exact: true })).toBeVisible();
    await expect(section).not.toContainText('已有進行中的終止通知');
    await page.clock.setFixedTime(new Date('2026-10-01T17:00:00.000Z'));
    const submit = page.getByRole('button', {
      name: '重新登入並開啟終止通知'
    });
    await submit.click();
    await expect(section).toContainText(
      '通知日已改成今天（2026年10月2日），請再按一次。'
    );
    await expect(page.getByLabel('通知日期')).toHaveValue('2026-10-02');
    expect(notices).toEqual([]);
    await submit.click();
    await expect.poll(() => notices).toEqual(['2026-10-02']);
  });

  test('finds a patient by name and fills the archive form without typing an ID', async ({
    page
  }) => {
    await enableServerSession(page);
    const searches: Array<string | null> = [];
    const writes = [];
    await page.route('**/v1/business-delivery/**', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const path = url.pathname;
      if (path.endsWith('/monthly-usage')) return json(route, MONTHLY_USAGE);
      if (path.endsWith('/milestones')) return json(route, INITIAL_MILESTONES);
      if (path.endsWith('/pending-deletion'))
        return json(route, { patients: [] });
      if (path.endsWith('/patient-search')) {
        expect(request.method()).toBe('POST');
        expect(url.search).toBe('');
        expect(request.headers()['x-csrf-token']).toBe('csrf_synthetic_test');
        searches.push(request.postDataJSON().q);
        return json(route, {
          patients: [
            {
              patientId: 'a8d64d067543ebf6251617049065c51d',
              label: '王小明　電話末 3 碼 678　生日 03-08',
              detail: '最近預約：2026-10-01 09:00 已完成'
            }
          ]
        });
      }
      if (request.method() === 'POST' && path.endsWith('/archive')) {
        const body = request.postDataJSON();
        writes.push(body);
        return json(route, {
          patientId: body.patientId,
          state: 'archived',
          restorableUntil: '2026-10-31T00:00:00.000Z'
        });
      }
      return json(route, { error: { message: '找不到指定的資料。' } }, 404);
    });

    await page.goto('/staff#business-section');
    await page.getByRole('button', { name: '封存與刪除', exact: true }).click();
    await page.getByLabel('姓名或電話').fill('王小明');
    await page.getByRole('button', { name: '找患者' }).click();
    await expect(page.locator('#business-section')).toContainText(
      '電話末 3 碼 678'
    );
    await page.getByRole('button', { name: '選這位' }).click();
    await expect(page.locator('#business-section')).toContainText(
      '已選：王小明'
    );
    await page.getByRole('button', { name: '重新登入並封存' }).click();
    await expect(page.locator('#business-section')).toContainText('已封存');
    expect(searches).toEqual(['王小明']);
    expect(writes).toHaveLength(1);
    expect(writes[0].patientId).toBe('a8d64d067543ebf6251617049065c51d');
  });

  test('confirms an archived identity for a flagged record without re-authentication', async ({
    page
  }) => {
    await enableServerSession(page);
    const refusals = [
      [
        'PATIENT_MERGE_BOOKING_LIMIT',
        '兩筆資料合起來，尚未完成的預約會超過 2 筆。請先完成或取消其中一筆預約，再確認身分。回診指示先不要登錄，確認身分後再登錄。'
      ],
      [
        'PATIENT_MERGE_FOLLOW_UPS_CONFLICT',
        '兩筆資料都有回診紀錄，系統不能決定要留哪一筆。請交給維護者處理，不要重複送出。'
      ]
    ] as const;
    const writes = [];
    const lookups = [];
    await page.route('**/v1/business-delivery/**', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const path = url.pathname;
      if (path.endsWith('/monthly-usage')) return json(route, MONTHLY_USAGE);
      if (path.endsWith('/milestones')) return json(route, INITIAL_MILESTONES);
      if (path.endsWith('/pending-deletion'))
        return json(route, { patients: [] });
      if (path.endsWith('/identity-reviews'))
        return json(route, {
          patients: [
            {
              patientId: 'patient_test_provisional_001',
              label: '測試新紀錄　電話末 3 碼 444',
              detail: '預約：2026-10-02 10:00 待櫃台確認'
            }
          ]
        });
      if (path.endsWith('/identity-candidates')) {
        lookups.push(url.searchParams.get('patientId'));
        return json(route, {
          patientId: url.searchParams.get('patientId'),
          candidates: [
            {
              patientId: 'patient_test_candidate_001',
              archivedAt: '2026-09-01T00:00:00.000Z',
              legalHold: false
            }
          ]
        });
      }
      if (request.method() === 'POST' && path.endsWith('/confirm-identity')) {
        const body = request.postDataJSON();
        writes.push({ path, body, headers: request.headers() });
        const refused = refusals[writes.length - 1];
        if (refused)
          return json(
            route,
            {
              error: {
                code: 'CONFLICT',
                message: refused[1],
                details: { reason: refused[0] }
              }
            },
            409
          );
        return json(route, {
          patientId: body.archivedPatientId,
          provisionalPatientId: body.provisionalPatientId,
          state: 'active'
        });
      }
      return json(route, { error: { message: '找不到指定的資料。' } }, 404);
    });

    await page.goto('/staff#business-section');
    await page.getByRole('button', { name: '封存與刪除', exact: true }).click();
    await page.getByRole('button', { name: '找封存的資料' }).click();
    await expect(page.locator('#business-section')).toContainText(
      '新紀錄：測試新紀錄'
    );
    // ADR-0010：找到的封存資料不顯示姓名或代碼，只用順序與封存時間。
    await expect(page.locator('#business-section')).toContainText('封存資料 1');
    await expect(page.locator('#business-section')).not.toContainText(
      'patient_test_candidate_001'
    );
    await expect(page.locator('#business-section')).not.toContainText('王小明');
    await page.getByRole('button', { name: '選這一筆' }).click();
    await expect(page.locator('#business-section')).toContainText(
      '已選：封存資料 1（封存時間'
    );
    await page.getByLabel('確認原因').selectOption('duplicate_record');
    await expect(
      page.getByLabel('確認原因').locator('option[value="retention_expired"]')
    ).toHaveCount(0);
    const confirm = page.getByRole('button', {
      name: '確認為同一人並復原封存資料'
    });
    const size = page.viewportSize()!;
    for (const [, refusal] of refusals) {
      await confirm.click();
      // 被拒時照伺服器說的原因與下一步寫，不會只叫人重新整理。
      await expect(page.locator('#business-section')).toContainText(refusal);
      await expect(confirm).toBeEnabled();
      // 訊息框和「已選」那一行：日期、時間、數量和「維護者」不拆成兩行。
      for (const width of [320, 340, 360, 375, 390, 414, 430]) {
        await widen(page, width);
        expect(await brokenWords(page), `${width} 寬`).toEqual([]);
      }
      await page.setViewportSize(size);
    }
    await confirm.click();
    await expect(page.locator('#business-section')).toContainText('身分已確認');
    expect(lookups).toEqual(['patient_test_provisional_001']);
    expect(writes).toHaveLength(3);
    expect(writes[0].body).toMatchObject({
      provisionalPatientId: 'patient_test_provisional_001',
      archivedPatientId: 'patient_test_candidate_001',
      reasonCode: 'duplicate_record'
    });
    expect(writes[0].headers['x-csrf-token']).toBe('csrf_synthetic_test');
    expect(writes[0].headers['x-reauth-id-token']).toBeUndefined();
  });

  test('一次只能有一張終止通知：要選原因才能取消，取消後才能再開', async ({
    page
  }) => {
    await enableServerSession(page);
    type Case = {
      terminationId: string;
      state: string;
      noticeDate: string;
      version: number;
      cancellation?: { cancelledAt: string; reasonCode: string };
    };
    const cases: Case[] = [
      {
        terminationId: 'term_synthetic_first',
        state: 'termination_pending',
        noticeDate: '2026-10-01',
        version: 1
      }
    ];
    const view = (item: Case) => ({
      ...item,
      noticeStartedAt: `${item.noticeDate}T02:00:00.000Z`,
      noticeDueAt: '2026-10-31T02:00:00.000Z',
      controlledRetentionUntil: null,
      receipts: [],
      closeReadiness: { ready: false, missingSteps: ['data_return'] }
    });
    const writes: Array<{
      path: string;
      body: Record<string, unknown>;
      token: string | undefined;
    }> = [];
    let refuseCancel = true;
    let loseCancel = true;
    await page.route('**/v1/business-delivery/**', async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path.endsWith('/monthly-usage')) return json(route, MONTHLY_USAGE);
      if (path.endsWith('/milestones')) return json(route, INITIAL_MILESTONES);
      if (request.method() === 'POST') {
        const body = request.postDataJSON() as Record<string, unknown>;
        writes.push({
          path,
          body,
          token: request.headers()['x-reauth-id-token']
        });
        if (path.endsWith('/cancel')) {
          if (refuseCancel) {
            refuseCancel = false;
            return json(
              route,
              {
                error: { message: '資料返還已經開始，這張終止通知不能取消。' }
              },
              409
            );
          }
          Object.assign(cases[0]!, {
            state: 'cancelled',
            version: 2,
            cancellation: {
              cancelledAt: '2026-10-01T04:00:00.000Z',
              reasonCode: body.reasonCode
            }
          });
          // 伺服器其實已經取消，只是回應沒收到。
          if (loseCancel) {
            loseCancel = false;
            return route.abort('connectionfailed');
          }
          return json(route, view(cases[0]!));
        }
        // 別的分頁同時先開了一張：這一次被擋。
        if (writes.filter((write) => write.path === path).length === 1) {
          cases.unshift({
            terminationId: 'term_synthetic_second',
            state: 'termination_pending',
            noticeDate: '2026-10-01',
            version: 1
          });
          return json(
            route,
            {
              error: {
                message: '已有進行中的終止通知，請先處理或取消那一張。'
              }
            },
            409
          );
        }
      }
      if (path.endsWith('/terminations'))
        return json(route, { terminations: cases.map(view) });
      const one = cases.find((item) => path.endsWith(item.terminationId));
      if (one) return json(route, view(one));
      return json(route, { patients: [], exports: [] });
    });
    await page.clock.setFixedTime(new Date('2026-10-01T04:00:00.000Z'));
    await page.goto('/staff#business-section');
    const section = page.locator('#business-section');
    await page.getByRole('button', { name: '合作終止', exact: true }).click();

    // 已有一張：不給開，直接說怎麼辦；還沒選個案時不出現登記表單。
    const open = page.getByRole('button', { name: '重新登入並開啟終止通知' });
    const blocked =
      '已有進行中的終止通知（通知日 2026年10月1日），處理完或取消才能再開。';
    await expect(section).toContainText(blocked);
    await expect(open).toBeHidden();
    const cancel = page.getByRole('button', { name: '重新登入並取消通知' });
    await expect(cancel).toBeHidden();
    await expect(
      page.getByRole('button', { name: '重新登入並記錄確認' })
    ).toBeHidden();

    await page.getByRole('button', { name: '查看這一案' }).click();
    await expect(cancel).toBeVisible();
    // 沒選原因送不出去。
    await cancel.click();
    await expect(page.getByLabel('取消原因')).toBeFocused();
    expect(writes).toEqual([]);

    // 伺服器不肯：說原因，個案照舊。
    await page.getByLabel('取消原因').selectOption({ label: '開錯了' });
    await cancel.click();
    await expect(section).toContainText(
      '資料返還已經開始，這張終止通知不能取消。'
    );
    await expect(cancel).toBeVisible();

    // 回應掉了：重讀以後個案與開案表單都照伺服器的實際狀態。
    await cancel.click();
    await expect(section).toContainText('取消原因：開錯了（');
    await expect(cancel).toBeHidden();
    await expect(
      page.getByRole('button', { name: '重新登入並送交結案審查' })
    ).toBeHidden();
    expect(writes).toHaveLength(2);
    expect(writes[1]).toEqual({
      path: '/v1/business-delivery/terminations/term_synthetic_first/cancel',
      body: {
        idempotencyKey: expect.stringMatching(/^[a-f0-9]{32}$/),
        expectedVersion: 1,
        reasonCode: 'opened_by_mistake'
      },
      token: 'synthetic-fresh-token'
    });

    // 取消後可以再開；別人剛好先開了一張，就說明並換成那一張。
    await expect(open).toBeVisible();
    await expect(section).not.toContainText(blocked);
    await open.click();
    await expect(section).toContainText(
      '已有進行中的終止通知，請先處理或取消那一張。'
    );
    await expect(section).toContainText(blocked);
    await expect(open).toBeHidden();
    await expect(section).not.toContainText(/term_synthetic|opened_by_mistake/);
  });

  test('資料多時分幾份返還：再登記一份，看得到合計涵蓋與中間缺的日期', async ({
    page
  }) => {
    await enableServerSession(page);
    const oldExport = `exp_${'a'.repeat(40)}`;
    const newExport = `exp_${'b'.repeat(40)}`;
    const firstReturn = {
      receiptKind: 'data_return',
      exportId: oldExport,
      sha256: 'a'.repeat(64),
      actorRef: 'actor_synthetic_001',
      acknowledgedAt: '2026-10-31T02:00:00.000Z',
      from: '2025-01-01',
      to: '2025-12-31',
      rowCount: 480
    };
    let record: Record<string, unknown> = {
      terminationId: 'term_synthetic_returning',
      state: 'controlled_retention',
      noticeDate: '2026-10-01',
      noticeStartedAt: '2026-10-01T02:00:00.000Z',
      noticeDueAt: '2026-10-31T02:00:00.000Z',
      controlledRetentionUntil: '2026-11-30T02:00:00.000Z',
      version: 2,
      receipts: [
        // 期間欄位出現以前登記的舊收據。
        {
          receiptKind: 'data_return',
          exportId: `exp_${'c'.repeat(40)}`,
          sha256: 'c'.repeat(64),
          actorRef: 'actor_synthetic_001',
          acknowledgedAt: '2026-10-31T01:00:00.000Z'
        },
        firstReturn
      ],
      closeReadiness: {
        ready: false,
        missingSteps: ['controlled_copy_retention']
      },
      returnCoverage: {
        ranges: [{ from: '2025-01-01', to: '2025-12-31' }],
        gaps: [],
        unknownCount: 1
      }
    };
    const writes: Array<Record<string, unknown>> = [];
    await page.route('**/v1/business-delivery/**', async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path.endsWith('/monthly-usage')) return json(route, MONTHLY_USAGE);
      if (path.endsWith('/milestones')) return json(route, INITIAL_MILESTONES);
      if (path.endsWith('/exports'))
        return json(route, {
          exports: [
            { exportId: newExport, label: '2026-02-01 至 2026-10-31' },
            { exportId: oldExport, label: '2025-01-01 至 2025-12-31' }
          ]
        });
      if (path.endsWith('/acknowledgements')) {
        writes.push(request.postDataJSON());
        record = {
          ...record,
          version: 3,
          controlledRetentionUntil: '2026-12-02T02:00:00.000Z',
          receipts: [
            ...(record['receipts'] as unknown[]),
            {
              ...firstReturn,
              exportId: newExport,
              acknowledgedAt: '2026-11-02T02:00:00.000Z',
              from: '2026-02-01',
              to: '2026-10-31',
              rowCount: 512
            }
          ],
          returnCoverage: {
            ranges: [
              { from: '2025-01-01', to: '2025-12-31' },
              { from: '2026-02-01', to: '2026-10-31' }
            ],
            gaps: [{ from: '2026-01-01', to: '2026-01-31' }],
            unknownCount: 1
          }
        };
        return json(route, record);
      }
      if (path.endsWith('/terminations'))
        return json(route, { terminations: [record] });
      if (path.includes('/terminations/')) return json(route, record);
      return json(route, { patients: [] });
    });
    await page.clock.setFixedTime(new Date('2026-11-02T02:00:00.000Z'));
    await page.goto('/staff#business-section');
    const section = page.locator('#business-section');
    await page.getByRole('button', { name: '合作終止', exact: true }).click();
    await page.getByRole('button', { name: '查看這一案' }).click();
    await expect(section).toContainText(
      '合計涵蓋：2025年1月1日 至 2025年12月31日'
    );
    await expect(section).toContainText('匯出（期間沒有記錄，不在合計裡）');
    await expect(section).not.toContainText('中間缺');

    const exportChoice = page.getByLabel('已簽收的匯出');
    const submit = page.getByRole('button', { name: '重新登入並記錄確認' });
    await exportChoice.selectOption(newExport);
    await submit.click();
    await expect(section).toContainText(
      '合計涵蓋：2025年1月1日 至 2025年12月31日、2026年2月1日 至 2026年10月31日'
    );
    await expect(section).toContainText(
      '中間缺：2026年1月1日 至 2026年1月31日'
    );
    // 最窄的手機上，長的檔案驗證碼要換行，不能把日期擠出畫面。
    await page.setViewportSize({ width: 320, height: 800 });
    const covered = section.getByText('合計涵蓋：');
    const box = await covered.boundingBox();
    expect(box!.x + box!.width).toBeLessThanOrEqual(320);
    expect(
      await section.evaluate((node) => node.scrollWidth - node.clientWidth)
    ).toBeLessThanOrEqual(0);
    await page.setViewportSize({ width: 1280, height: 900 });
    await expect(section).toContainText(
      '匯出 2025年1月1日 至 2025年12月31日 480 筆'
    );
    await expect(section).toContainText(
      '匯出 2026年2月1日 至 2026年10月31日 512 筆'
    );
    await expect(section).toContainText('受控保存期限：2026年12月2日 10:00');
    expect(writes).toEqual([
      {
        idempotencyKey: expect.stringMatching(/^[a-f0-9]{32}$/),
        receiptKind: 'data_return',
        exportId: newExport
      }
    ]);
    // 登記好就清掉選擇：再按一次不會把同一份又送出去。
    await expect(exportChoice).toHaveValue('');
    await submit.click();
    await expect(section).toContainText('請先選一筆已簽收的匯出。');
    expect(writes).toHaveLength(1);
  });

  test('簽收被拒時寫出原因與下一步，選好的那一份還在', async ({ page }) => {
    await enableServerSession(page);
    const exportId = `exp_${'b'.repeat(40)}`;
    const record = {
      terminationId: 'term_synthetic_refused',
      state: 'termination_pending',
      noticeDate: '2026-10-01',
      noticeStartedAt: '2026-10-01T02:00:00.000Z',
      noticeDueAt: '2026-10-31T02:00:00.000Z',
      controlledRetentionUntil: null,
      version: 1,
      receipts: [],
      closeReadiness: { ready: false, missingSteps: ['data_return'] }
    };
    const refusals = [
      [
        'TERMINATION_NOTICE_NOT_DUE',
        '通知期還沒滿，2026年10月31日 10:00 起才能登記。匯出檔要在匯出後 7 天內登記簽收，太早匯出的，期滿後請重新匯出一份。'
      ],
      [
        'TERMINATION_EXPORT_NOT_DOWNLOADED',
        '這份匯出還沒有下載過，不能登記簽收。請先下載並交給對方，再回來登記；已經不能下載的話，請重新匯出一份。'
      ],
      [
        'TERMINATION_EXPORT_ALREADY_SIGNED',
        '這份匯出已經登記簽收過了，不能再登記一次。如果是登記在另一案，這一案請重新匯出一份，下載並交給對方後再登記。'
      ],
      [
        'TERMINATION_EXPORT_MISMATCH',
        '這份匯出和之前登記簽收的內容對不上，系統不能自動處理。請交給維護者，不要重複送出。'
      ]
    ] as const;
    let sent = 0;
    await page.route('**/v1/business-delivery/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/monthly-usage')) return json(route, MONTHLY_USAGE);
      if (path.endsWith('/milestones')) return json(route, INITIAL_MILESTONES);
      if (path.endsWith('/exports'))
        return json(route, {
          exports: [{ exportId, label: '2026-02-01 至 2026-10-31' }]
        });
      if (path.endsWith('/acknowledgements')) {
        const [reason, message] = refusals[sent++]!;
        return json(
          route,
          { error: { code: 'CONFLICT', message, reason } },
          409
        );
      }
      if (path.endsWith('/terminations'))
        return json(route, { terminations: [record] });
      if (path.includes('/terminations/')) return json(route, record);
      return json(route, { patients: [] });
    });
    await page.clock.setFixedTime(new Date('2026-11-02T02:00:00.000Z'));
    await page.goto('/staff#business-section');
    const section = page.locator('#business-section');
    await page.getByRole('button', { name: '合作終止', exact: true }).click();
    await page.getByRole('button', { name: '查看這一案' }).click();
    const choice = page.getByLabel('已簽收的匯出');
    await choice.selectOption(exportId);
    const submit = page.getByRole('button', { name: '重新登入並記錄確認' });
    const size = page.viewportSize()!;
    for (const [, message] of refusals) {
      await submit.click();
      await expect(section).toContainText(message);
      await expect(submit).toBeEnabled();
      await expect(choice).toHaveValue(exportId);
      for (const width of [320, 390]) {
        await widen(page, width);
        expect(await brokenWords(page), `${width} 寬`).toEqual([]);
      }
      await page.setViewportSize(size);
    }
    expect(sent).toBe(refusals.length);
  });

  test('已簽收的匯出按「顯示更多」往更早的列，選好的那一筆不會被清掉', async ({
    page
  }) => {
    await enableServerSession(page);
    const TOTAL = 23;
    const cursors: (string | null)[] = [];
    // 第 0 筆最新：每筆一天，往前推。
    const exported = Array.from({ length: TOTAL }, (_, index) => {
      const day = new Date(Date.UTC(2026, 9, 30 - index))
        .toISOString()
        .slice(0, 10);
      return {
        exportId: `exp_${String(index).padStart(40, '0')}`,
        label: `${day} 至 ${day}`
      };
    });
    await page.route('**/v1/business-delivery/**', async (route) => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      if (path.endsWith('/monthly-usage')) return json(route, MONTHLY_USAGE);
      if (path.endsWith('/milestones')) return json(route, INITIAL_MILESTONES);
      if (path.endsWith('/exports')) {
        const cursor = url.searchParams.get('cursor');
        cursors.push(cursor);
        const start = cursor === null ? 0 : Number(cursor.slice('at_'.length));
        return json(route, {
          exports: exported.slice(start, start + 10),
          ...(start + 10 < TOTAL ? { nextCursor: `at_${start + 10}` } : {})
        });
      }
      const record = {
        terminationId: 'term_synthetic_open',
        state: 'termination_pending',
        noticeDate: '2026-10-01',
        noticeStartedAt: '2026-10-01T00:00:00.000Z',
        noticeDueAt: '2026-10-31T00:00:00.000Z',
        controlledRetentionUntil: null,
        version: 1,
        receipts: [],
        closeReadiness: { ready: false, missingSteps: ['data_return'] }
      };
      if (path.endsWith('/terminations'))
        return json(route, { terminations: [record] });
      if (path.includes('/terminations/')) return json(route, record);
      return json(route, { patients: [] });
    });
    await page.goto('/staff#business-section');
    await page.getByRole('button', { name: '合作終止', exact: true }).click();
    await page.getByRole('button', { name: '查看這一案' }).click();
    const choice = page.getByLabel('已簽收的匯出');
    const options = choice.locator('option');
    const more = page.getByRole('button', { name: '顯示更多' });
    // 多出來的一個是「請選擇」。
    await expect(options).toHaveCount(11);
    await choice.selectOption(exported[3]!.exportId);
    // 「對象」那一行的日期時間不拆開；兩個下拉上下緣同高；「顯示更多」電腦照文字寬度、手機整行。
    const size = page.viewportSize()!;
    for (const width of [320, 360, 390, 1280]) {
      await widen(page, width);
      expect(await brokenWords(page), `${width} 寬`).toEqual([]);
      const at = await choice.evaluate((select) => {
        const form = select.closest('form')!;
        const box = (node: Element) => node.getBoundingClientRect();
        const kind = form.querySelector('[name="receiptKind"]')!;
        const buttons = [...form.querySelectorAll('button')].map(box);
        const note = form.querySelector('[role="status"]')!;
        return {
          form: box(form).width,
          more: buttons[0]!.width,
          gap: buttons[0]!.top - box(note).bottom,
          tops: box(kind).top - box(select).top,
          bottoms: box(kind).bottom - box(select).bottom,
          labels:
            box(kind.closest('label')!).top - box(select.closest('label')!).top
        };
      });
      if (width === 1280) {
        expect(Math.abs(at.tops)).toBeLessThan(1);
        expect(Math.abs(at.bottoms)).toBeLessThan(1);
        expect(Math.abs(at.labels)).toBeLessThan(1);
        expect(at.more).toBeLessThan(at.form / 4);
      } else expect(at.form - at.more).toBeLessThan(1);
      expect(at.gap).toBeLessThan(24);
    }
    await page.setViewportSize(size);

    await more.focus();
    await page.keyboard.press('Enter');
    await expect(options).toHaveCount(21);
    await expect(choice).toHaveValue(exported[3]!.exportId);
    await expect(more).toBeFocused();
    // 列到第幾筆只寫在下拉下面，讀螢幕的人也聽得到；上方的訊息框不重複，換分頁就不會留著。
    const said = page
      .getByRole('status')
      .filter({ hasText: '已列出最近 20 筆，還有更早的。' });
    await expect(said).toHaveCount(1);
    await expect(page.locator('#business-content > .form-status')).toBeEmpty();
    await more.click();
    await expect(options).toHaveCount(TOTAL + 1);
    await expect(more).toBeHidden();
    // 按鈕收起來以後，鍵盤焦點回到下拉，不會掉到頁首。
    await expect(choice).toBeFocused();
    await expect(choice).toHaveValue(exported[3]!.exportId);
    await expect(options.last()).toHaveText('2026年10月8日 至 2026年10月8日');
    expect(cursors).toEqual([null, 'at_10', 'at_20']);
    await choice.selectOption(exported[22]!.exportId);
    await expect(choice).toHaveValue(exported[22]!.exportId);
  });

  test('records attributed termination receipts and sends close to manual review', async ({
    page
  }) => {
    await enableServerSession(page);
    const DAY_MS = 24 * 60 * 60 * 1000;
    const NOTICE_DAYS = 30;
    const RETENTION_DAYS = 30;
    type TerminationReceipt = {
      receiptKind: string;
      evidenceRef?: string;
      exportId?: string;
      sha256?: string;
      from?: string;
      to?: string;
      rowCount?: number;
      actorRef: string;
      acknowledgedAt: string;
    };
    type TerminationRecord = {
      terminationId: 'termination_synthetic_001';
      state: string;
      noticeDate: string;
      noticeStartedAt: string;
      noticeDueAt: string;
      controlledRetentionUntil: string | null;
      version: number;
      receipts: TerminationReceipt[];
      closeReadiness: {
        ready: boolean;
        missingSteps: string[];
      };
    };
    let serverNow = '2026-10-01T00:00:00.000Z';
    let opened = false;
    let record: TerminationRecord = {
      terminationId: 'termination_synthetic_001',
      state: 'termination_pending',
      noticeDate: '2026-10-01',
      noticeStartedAt: serverNow,
      noticeDueAt: '2026-10-31T00:00:00.000Z',
      controlledRetentionUntil: null,
      version: 1,
      receipts: [],
      closeReadiness: { ready: false, missingSteps: [] }
    };
    const updateCloseReadiness = () => {
      const missingSteps: string[] = [];
      if (Date.parse(serverNow) < Date.parse(record.noticeDueAt))
        missingSteps.push('minimum_notice');
      if (
        !record.receipts.some(
          (receipt) => receipt.receiptKind === 'data_return'
        )
      )
        missingSteps.push('data_return');
      if (
        record.controlledRetentionUntil === null ||
        Date.parse(serverNow) < Date.parse(record.controlledRetentionUntil)
      )
        missingSteps.push('controlled_copy_retention');
      for (const kind of [
        'backup_disposition',
        'audit_disposition',
        'access_revocation'
      ])
        if (!record.receipts.some((receipt) => receipt.receiptKind === kind))
          missingSteps.push(kind);
      record = {
        ...record,
        closeReadiness: { ready: missingSteps.length === 0, missingSteps }
      };
    };
    const writes: Array<{
      path: string;
      body: Record<string, unknown>;
      headers: Record<string, string>;
    }> = [];
    await page.route('**/v1/business-delivery/**', async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path.endsWith('/monthly-usage')) return json(route, MONTHLY_USAGE);
      if (path.endsWith('/milestones')) return json(route, INITIAL_MILESTONES);
      if (path.endsWith('/pending-deletion'))
        return json(route, { patients: [] });
      if (
        path === '/v1/business-delivery/terminations' &&
        request.method() === 'POST'
      ) {
        const body = request.postDataJSON() as Record<string, unknown>;
        writes.push({ path, body, headers: request.headers() });
        const noticeDate = String(body.noticeDate);
        const noticeStartedAt = `${noticeDate}T00:00:00.000Z`;
        serverNow = noticeStartedAt;
        opened = true;
        record = {
          ...record,
          noticeDate,
          noticeStartedAt,
          noticeDueAt: new Date(
            Date.parse(noticeStartedAt) + NOTICE_DAYS * DAY_MS
          ).toISOString()
        };
        updateCloseReadiness();
        return json(route, record);
      }
      if (path.endsWith('/acknowledgements') && request.method() === 'POST') {
        const body = request.postDataJSON() as Record<string, unknown>;
        writes.push({ path, body, headers: request.headers() });
        const receiptKind = String(body.receiptKind);
        const acknowledgedAt = serverNow;
        const exportId = body.exportId;
        const evidenceRef = body.evidenceRef;
        const receiptEvidence =
          typeof exportId === 'string'
            ? {
                exportId,
                sha256: 'b'.repeat(64),
                from: '2026-09-01',
                to: '2026-09-30',
                rowCount: 12
              }
            : typeof evidenceRef === 'string'
              ? { evidenceRef }
              : undefined;
        if (receiptEvidence === undefined)
          throw new Error('The synthetic receipt evidence is malformed.');
        const receipt = {
          receiptKind,
          ...receiptEvidence,
          actorRef: 'actor_synthetic_001',
          acknowledgedAt
        };
        record = {
          ...record,
          version: record.version + 1,
          state:
            receiptKind === 'data_return'
              ? 'controlled_retention'
              : record.state,
          controlledRetentionUntil:
            receiptKind === 'data_return'
              ? new Date(
                  Date.parse(acknowledgedAt) + RETENTION_DAYS * DAY_MS
                ).toISOString()
              : record.controlledRetentionUntil,
          receipts: [...record.receipts, receipt]
        };
        updateCloseReadiness();
        return json(route, { ...record, receipt });
      }
      if (path.endsWith('/close') && request.method() === 'POST') {
        const body = request.postDataJSON() as Record<string, unknown>;
        writes.push({ path, body, headers: request.headers() });
        updateCloseReadiness();
        if (!record.closeReadiness.ready)
          return json(
            route,
            {
              error: {
                message:
                  '仍缺少資料返還、受控副本保存、備份處置、稽核紀錄處置與帳號權限撤銷。'
              }
            },
            409
          );
        record = {
          ...record,
          state: 'manual_close_review',
          version: record.version + 1
        };
        return json(route, record);
      }
      if (
        path === '/v1/business-delivery/terminations' &&
        request.method() === 'GET'
      )
        return json(route, {
          terminations: opened
            ? [
                {
                  terminationId: record.terminationId,
                  state: record.state,
                  noticeDate: record.noticeDate,
                  noticeDueAt: record.noticeDueAt
                }
              ]
            : []
        });
      if (path.endsWith('/exports') && request.method() === 'GET')
        return json(route, {
          exports: [
            {
              exportId: `exp_${'a'.repeat(40)}`,
              label: '2026-10-01 至 2026-10-01（已下載）'
            }
          ]
        });
      if (path.includes('/terminations/') && request.method() === 'GET') {
        updateCloseReadiness();
        return json(route, record);
      }
      return json(route, { error: { message: '找不到指定的資料。' } }, 404);
    });

    await page.clock.setFixedTime(new Date('2026-10-01T04:00:00.000Z'));
    await page.goto('/staff#business-section');
    await page.getByRole('button', { name: '合作終止', exact: true }).click();
    // F-W12-34：畫面上沒有任何要人手打代碼的欄位或說明。
    const section = page.locator('#business-section');
    await expect(section).toContainText('月用量');
    await expect(section).not.toContainText('手動輸入代碼');
    await expect(section).not.toContainText('識別碼');
    await expect(page.locator('details.manual-id')).toHaveCount(0);
    // 合作終止個案用清單選取（讀取合約：GET /terminations）。
    await expect(section).toContainText('目前沒有合作終止個案。');
    // 月用量寫出從哪天到哪天；清單裡的匯出名稱也是同一種日期。
    await expect(page.locator('[data-business-panel="use"]')).toContainText(
      '測試資料，2026年9月1日 至 2026年9月30日'
    );
    await expect(page.locator('[data-business-panel="use"]')).toContainText(
      '這個月有使用，數字完整。'
    );
    await expect(page.getByLabel('已簽收的匯出')).toContainText(
      '2026年10月1日 至 2026年10月1日（已下載）'
    );
    const noticeDate = await page.getByLabel('通知日期').inputValue();
    expect(noticeDate).toBe('2026-10-01');
    await page.getByRole('button', { name: '重新登入並開啟終止通知' }).click();
    await expect(page.locator('#business-section')).toContainText(
      '合作終止通知進行中'
    );
    await expect(page.locator('#business-section')).toContainText(
      '（通知日 2026年10月1日）'
    );
    await expect(page.locator('#business-section')).not.toContainText(
      /termination_synthetic_001|term_[0-9a-f]{8}|409：/
    );
    expect(writes[0]?.body).toEqual({
      idempotencyKey: expect.stringMatching(/^[a-f0-9]{32}$/),
      noticeDate
    });
    expect(writes[0]?.headers['x-reauth-id-token']).toBe(
      'synthetic-fresh-token'
    );
    expect(writes[0]?.headers['x-csrf-token']).toBe('csrf_synthetic_test');
    expect(record.noticeStartedAt).toBe('2026-10-01T00:00:00.000Z');
    expect(record.noticeDueAt).toBe('2026-10-31T00:00:00.000Z');

    await page.getByRole('button', { name: '查看這一案' }).click();
    await expect(page.locator('#business-section')).toContainText(
      '合作終止通知進行中'
    );
    await expect(page.locator('#business-section')).toContainText(
      '尚無確認紀錄'
    );
    expect(record.receipts).toHaveLength(0);
    await page.getByRole('button', { name: '重新登入並送交結案審查' }).click();
    await expect(page.locator('#business-section')).toContainText('仍缺少');
    expect(record.closeReadiness.missingSteps).toContain('minimum_notice');
    expect(record.state).not.toBe('manual_close_review');

    serverNow = record.noticeDueAt;
    // 送出的表單上面寫明是哪一案。
    await expect(
      page
        .locator('#business-section')
        .getByText('對象：通知日 2026年10月1日（')
    ).toHaveCount(1);
    await page.getByLabel('確認項目').selectOption('data_return');
    await page.getByLabel('已簽收的匯出').selectOption({ index: 1 });
    await page.getByRole('button', { name: '重新登入並記錄確認' }).click();
    // 開始返還以後不能再取消。
    await expect(
      page.getByRole('button', { name: '重新登入並取消通知' })
    ).toBeHidden();
    // 收據只顯示期間與筆數，不顯示匯出代碼，也不顯示操作者代碼。
    await expect(page.locator('#business-section')).toContainText(
      '匯出 2026年9月1日 至 2026年9月30日 12 筆'
    );
    await expect(page.locator('#business-section')).not.toContainText(
      `exp_${'a'.repeat(40)}`
    );
    await expect(page.locator('#business-section')).not.toContainText(
      'actor_synthetic_001'
    );
    for (const [kind, evidence] of [
      ['backup_disposition', 'backup_evidence_001'],
      ['audit_disposition', 'audit_evidence_001'],
      ['access_revocation', 'access_evidence_001']
    ]) {
      await page.getByLabel('確認項目').selectOption(kind);
      await page.getByLabel('核對單據編號').fill(evidence);
      await page.getByRole('button', { name: '重新登入並記錄確認' }).click();
      // 記錄完成並重讀後，收據列才會出現；在那之前再按會被寫入鎖擋下。
      await expect(section).toContainText(`單據 ${evidence}`);
    }
    expect(record.controlledRetentionUntil).toBe('2026-11-30T00:00:00.000Z');
    expect(record.receipts[0]?.acknowledgedAt).toBe('2026-10-31T00:00:00.000Z');
    await page.getByRole('button', { name: '重新登入並送交結案審查' }).click();
    await expect(page.locator('#business-section')).toContainText('仍缺少');
    expect(record.closeReadiness.missingSteps).toContain(
      'controlled_copy_retention'
    );
    expect(record.state).not.toBe('manual_close_review');

    serverNow = '2026-11-30T00:00:00.001Z';
    await page.getByRole('button', { name: '查看這一案' }).click();
    await expect(page.locator('#business-section')).toContainText(
      '必要步驟已記錄，可送交人工結案審查。'
    );
    await page.getByRole('button', { name: '重新登入並送交結案審查' }).click();
    await expect(page.locator('#business-section')).toContainText(
      '等待人員確認；系統沒有停用服務或刪除資料。'
    );
    expect(record.state).toBe('manual_close_review');
    expect(writes.some((write) => /terminate|delete/.test(write.path))).toBe(
      false
    );

    expect(
      writes.find((write) => write.body.receiptKind === 'data_return')?.body
        .exportId
    ).toBe(`exp_${'a'.repeat(40)}`);
    const posted = writes.slice(1);
    for (const write of posted) {
      expect(write.headers['x-reauth-id-token']).toBe('synthetic-fresh-token');
      expect(write.headers['x-csrf-token']).toBe('csrf_synthetic_test');
      expect(write.body).not.toHaveProperty('actorRef');
      expect(write.body).not.toHaveProperty('acknowledgedAt');
      expect(write.body).not.toHaveProperty('sha256');
      expect(write.body).not.toHaveProperty('complete');
    }
    expect(posted.at(-1)?.body).toEqual({
      idempotencyKey: expect.stringMatching(/^[a-f0-9]{32}$/),
      expectedVersion: record.version - 1
    });
  });
});
