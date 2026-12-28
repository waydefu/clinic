import type { Page, Route } from '@playwright/test';
import { expect, test } from './support/test';

import { CANDIDATE_ROLE_PERMISSIONS } from '../../apps/api/src/platform/authorization/rbac.js';
import { ROLES } from '../../packages/domain/src/roles.js';
import { pressOn, watchClicks } from './support/press.js';
import { settle } from './support/text-size.js';
import { suppressDailyNotice } from './support/workbench.js';

// STAFF-STEP-UP-2026-12-17（S5d、U8b）：商務頁與敏感操作的驗證碼框，在真的工作臺
// 頁面上點。伺服器端全部是 route 假回應、合成資料；只驗網頁的接線與畫面。
// 新模式（伺服器回答 mode: server）：問 6 位數驗證碼、不開 Google、驗證完回到原來
// 那一步。舊模式（firebase，或查不到）：照舊用 Google 重新登入，什麼都不多出現。

const FIREBASE_CONFIG = {
  apiKey: 'synthetic-browser-test-key',
  authDomain: 'beauessence-clinic-staging.firebaseapp.com',
  projectId: 'beauessence-clinic-staging',
  appId: '1:000000000:web:synthetic'
};
const CSRF = 'csrf_synthetic_step_up';
const GOOD_CODE = '246810';

const MANAGER = ROLES.find((role) =>
  CANDIDATE_ROLE_PERMISSIONS[role].includes('export_business_data')
);
if (MANAGER === undefined)
  throw new Error('No candidate role is authorized for business data export.');

const MILESTONES = {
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

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body)
  });
}

type StepUpState = {
  mode: 'firebase' | 'server';
  enrolled: boolean;
  verifiedUntil: string | null;
};

type Recorded = {
  path: string;
  body: unknown;
  headers: Record<string, string>;
};

/**
 * 合成的主管 session 與商務資料。stepUp 為 undefined 時 /v1/staff-step-up 回
 * 404（舊版 API 或還沒部署），網頁要當成舊模式。
 */
async function openBusiness(
  page: Page,
  stepUp: StepUpState | undefined,
  { search = '' } = {}
) {
  const writes: Recorded[] = [];
  const stepUpCalls: Recorded[] = [];
  const state = { stepUp, ackFails: 0 };
  await suppressDailyNotice(page);
  await page.addInitScript(
    ({ csrf, role }) => {
      sessionStorage.setItem('calPilotCsrf', csrf);
      sessionStorage.setItem('calPilotRole', role);
      // 舊模式的 Google 重新登入：記下次數，給一個合成憑證。
      window.addEventListener(
        'beauessence:reauth-request',
        (event) => {
          event.stopImmediatePropagation();
          const { requestId } = (event as CustomEvent<{ requestId: string }>)
            .detail;
          const w = window as Window & { __googleReauths?: number };
          w.__googleReauths = (w.__googleReauths ?? 0) + 1;
          window.dispatchEvent(
            new CustomEvent('beauessence:reauth-result', {
              detail: { requestId, idToken: 'synthetic-fresh-token' }
            })
          );
        },
        { capture: true }
      );
    },
    { csrf: CSRF, role: MANAGER }
  );
  await page.route('**/v1/calendar-session/client-config', (route) =>
    route.fulfill({ json: FIREBASE_CONFIG })
  );
  await page.route('**/v1/calendar-session/me', (route) =>
    route.request().headers()['x-csrf-token'] === CSRF
      ? route.fulfill({
          json: { actorId: 'opaque_step_up_manager', actorRole: MANAGER }
        })
      : route.fulfill({ status: 401, json: {} })
  );
  await page.route('**/v1/staff-step-up**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const body = request.postDataJSON() as unknown;
    stepUpCalls.push({ path, body, headers: request.headers() });
    if (state.stepUp === undefined) return json(route, {}, 404);
    // 跟伺服器一樣：只有 POST 要 CSRF。
    if (
      request.method() !== 'GET' &&
      request.headers()['x-csrf-token'] !== CSRF
    )
      return json(route, { error: { code: 'AUTHENTICATION_REQUIRED' } }, 401);
    if (path === '/v1/staff-step-up') return json(route, state.stepUp);
    if (path.endsWith('/verify')) {
      const { code } = body as { code: string };
      if (code !== GOOD_CODE)
        return json(
          route,
          { error: { code: 'STEP_UP_INVALID', message: 'refused' } },
          403
        );
      state.stepUp = {
        ...state.stepUp,
        verifiedUntil: new Date(Date.now() + 600_000).toISOString()
      };
      return json(route, state.stepUp);
    }
    if (path.endsWith('/end')) {
      state.stepUp = { ...state.stepUp, verifiedUntil: null };
      return json(route, state.stepUp);
    }
    if (path.endsWith('/enrollment/start'))
      return json(route, {
        secret: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567',
        otpauthUri: 'otpauth://totp/synthetic?secret=x',
        expiresAt: new Date(Date.now() + 600_000).toISOString()
      });
    if (path.endsWith('/enrollment/confirm')) {
      if ((body as { code: string }).code !== '135790')
        return json(
          route,
          { error: { code: 'STEP_UP_INVALID', message: 'refused' } },
          403
        );
      state.stepUp = { ...state.stepUp, enrolled: true };
      return json(route, { enrolled: true });
    }
    return json(route, {}, 404);
  });
  await page.route('**/v1/business-delivery/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith('/monthly-usage'))
      return json(route, {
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
      });
    if (path.endsWith('/milestones') && request.method() === 'GET')
      return json(route, MILESTONES);
    if (path.endsWith('/pending-deletion'))
      return json(route, { patients: [] });
    if (path.endsWith('/acknowledgements') && request.method() === 'POST') {
      writes.push({
        path,
        body: request.postDataJSON(),
        headers: request.headers()
      });
      // 剛好到期：伺服器說還沒驗證，網頁要問一次再用同一個鍵送。
      if (state.ackFails > 0) {
        state.ackFails -= 1;
        return json(
          route,
          { error: { code: 'STEP_UP_REQUIRED', message: 'refused' } },
          403
        );
      }
      return json(route, {
        milestoneId: 'final_payment',
        revision: 8,
        replayed: false
      });
    }
    return json(route, { error: { message: '找不到指定的資料。' } }, 404);
  });
  await page.goto(`/staff${search}#business-section`);
  await page.getByRole('button', { name: '驗收', exact: true }).click();
  await expect(page.locator('#business-section')).toContainText('月用量');
  return { writes, stepUpCalls, state };
}

/** 舊模式不該載入驗證碼模組：記下它有沒有被要過。 */
const stepUpModuleRequests = (page: Page) => {
  const urls: string[] = [];
  page.on('request', (request) => {
    if (/\/modules\/staff-step-up\./.test(request.url()))
      urls.push(request.url());
  });
  return urls;
};

/** 模式查詢（GET /v1/staff-step-up）的次數：工作臺查到就交給模組，不再查第二次。 */
const statusReads = (calls: Recorded[]) =>
  calls.filter((call) => call.path === '/v1/staff-step-up' && !call.body)
    .length;

const googleReauths = (page: Page) =>
  page.evaluate(
    () => (window as Window & { __googleReauths?: number }).__googleReauths ?? 0
  );

test.describe('員工驗證碼：商務頁', () => {
  test('舊模式（firebase）照舊用 Google 重新登入，不出現驗證碼區塊', async ({
    page
  }) => {
    const modules = stepUpModuleRequests(page);
    const { writes } = await openBusiness(page, {
      mode: 'firebase',
      enrolled: false,
      verifiedUntil: null
    });
    await expect(page.locator('[data-step-up-panel]')).toBeHidden();
    await page.getByLabel('尾款單據編號').fill('evidence_synthetic_101');
    await page.getByRole('button', { name: '重新登入並確認尾款' }).click();
    await expect(page.locator('#business-section')).toContainText(
      '尾款已確認（單據 evidence_synthetic_101）'
    );
    await expect(page.locator('[data-step-up-dialog]')).toHaveCount(0);
    expect(modules).toEqual([]);
    expect(await googleReauths(page)).toBe(1);
    expect(writes[0]?.headers['x-reauth-id-token']).toBe(
      'synthetic-fresh-token'
    );
  });

  test('查不到模式（舊版 API）也照舊', async ({ page }) => {
    const modules = stepUpModuleRequests(page);
    const { writes } = await openBusiness(page, undefined);
    await expect(page.locator('[data-step-up-panel]')).toBeHidden();
    await page.getByLabel('尾款單據編號').fill('evidence_synthetic_102');
    await page.getByRole('button', { name: '重新登入並確認尾款' }).click();
    await expect(page.locator('#business-section')).toContainText('尾款已確認');
    expect(modules).toEqual([]);
    expect(await googleReauths(page)).toBe(1);
    expect(writes[0]?.headers['x-reauth-id-token']).toBe(
      'synthetic-fresh-token'
    );
  });

  test('新模式：輸入驗證碼後回到原來那一步，10 分鐘內不再問，可以立即結束', async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width: 375, height: 812 });
    const { writes, stepUpCalls } = await openBusiness(page, {
      mode: 'server',
      enrolled: true,
      verifiedUntil: null
    });
    const panel = page.locator('[data-step-up-panel]');
    await expect(panel).toBeVisible();
    await expect(panel).toContainText('送出前要輸入手機驗證器上的 6 位數字');
    expect(statusReads(stepUpCalls)).toBe(1);
    // 按鈕不再寫「重新登入」。
    await page.getByLabel('尾款單據編號').fill('evidence_synthetic_103');
    await expect(
      page.getByRole('button', { name: '重新登入並確認尾款' })
    ).toHaveCount(0);
    await page.getByRole('button', { name: '確認尾款', exact: true }).click();

    const dialog = page.getByRole('dialog', { name: '輸入驗證碼' });
    await expect(dialog).toBeVisible();
    const field = dialog.getByLabel('6 位數字');
    await expect(field).toBeFocused();
    await page.screenshot({
      path: testInfo.outputPath('step-up-dialog-375.png')
    });

    // 數字不對：留在框內、說明原因、欄位清空。
    await field.fill('111111');
    await dialog.getByRole('button', { name: '確認' }).click();
    await expect(dialog.getByRole('alert')).toContainText('數字不對');
    await expect(field).toHaveValue('');
    await page.screenshot({
      path: testInfo.outputPath('step-up-dialog-wrong-375.png')
    });

    // 貼上「246 810」：欄位直接整理成 6 位數字。
    await field.focus();
    await page.evaluate((text) => {
      const input = document.querySelector<HTMLInputElement>(
        '[data-step-up-dialog] input[name="code"]'
      )!;
      input.value = text;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }, '246 810');
    await expect(field).toHaveValue(GOOD_CODE);
    await dialog.getByRole('button', { name: '確認' }).click();

    await expect(dialog).toBeHidden();
    await expect(page.locator('#business-section')).toContainText(
      '尾款已確認（單據 evidence_synthetic_103）'
    );
    expect(await googleReauths(page)).toBe(0);
    expect(writes).toHaveLength(1);
    expect(writes[0]?.headers['x-reauth-id-token']).toBeUndefined();
    expect(
      stepUpCalls
        .filter((call) => call.path.endsWith('/verify'))
        .map((call) => call.headers['x-csrf-token'])
    ).toEqual([CSRF, CSRF]);
    await expect(panel).toContainText('以前做刪除、匯出這類操作，不用再輸入');
    await page.screenshot({
      path: testInfo.outputPath('step-up-panel-verified-375.png'),
      fullPage: false
    });

    // 驗證碼與憑證都不留在瀏覽器儲存。
    expect(
      await page.evaluate(() =>
        [...Object.values(sessionStorage), ...Object.values(localStorage)].some(
          (value) => value.includes('246810')
        )
      )
    ).toBe(false);

    // 現在結束：伺服器結束，畫面換回說明。
    await panel.getByRole('button', { name: '現在結束' }).click();
    // 區塊的訊息顯示在商務頁原本的狀態列。
    await expect(
      page.locator('#business-content > .form-status')
    ).toContainText('已結束');
    expect(stepUpCalls.at(-1)?.path).toBe('/v1/staff-step-up/end');
  });

  test('新模式：伺服器說還沒驗證時問一次，再用同一個鍵送', async ({ page }) => {
    const { writes, state } = await openBusiness(page, {
      mode: 'server',
      enrolled: true,
      verifiedUntil: new Date(Date.now() + 600_000).toISOString()
    });
    state.ackFails = 1;
    await page.getByLabel('尾款單據編號').fill('evidence_synthetic_104');
    await page.getByRole('button', { name: '確認尾款', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '輸入驗證碼' });
    await expect(dialog).toBeVisible();
    await dialog.getByLabel('6 位數字').fill(GOOD_CODE);
    await dialog.getByRole('button', { name: '確認' }).click();
    await expect(page.locator('#business-section')).toContainText(
      '尾款已確認（單據 evidence_synthetic_104）'
    );
    expect(writes).toHaveLength(2);
    expect((writes[1]?.body as { idempotencyKey: string }).idempotencyKey).toBe(
      (writes[0]?.body as { idempotencyKey: string }).idempotencyKey
    );
  });

  test('新模式：取消驗證碼就不送出（320 寬的小手機）', async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width: 320, height: 568 });
    const { writes } = await openBusiness(page, {
      mode: 'server',
      enrolled: true,
      verifiedUntil: null
    });
    await page.getByLabel('尾款單據編號').fill('evidence_synthetic_105');
    await page.getByRole('button', { name: '確認尾款', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '輸入驗證碼' });
    await expect(dialog.getByRole('button', { name: '確認' })).toBeInViewport();
    await page.screenshot({
      path: testInfo.outputPath('step-up-dialog-320.png'),
      fullPage: false
    });
    await dialog.getByRole('button', { name: '取消' }).click();
    await expect(dialog).toBeHidden();
    await expect(page.locator('#business-section')).toContainText(
      '已取消，沒有送出。'
    );
    expect(writes).toHaveLength(0);
  });

  test('新模式還沒設定：直接說明要找負責人，並可用許可碼設定', async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width: 375, height: 812 });
    const { writes, stepUpCalls } = await openBusiness(page, {
      mode: 'server',
      enrolled: false,
      verifiedUntil: null
    });
    const panel = page.locator('[data-step-up-panel]');
    await expect(panel).toContainText('你還沒有設定驗證碼');
    await page.getByLabel('尾款單據編號').fill('evidence_synthetic_106');
    await page.getByRole('button', { name: '確認尾款', exact: true }).click();
    await expect(page.locator('[data-step-up-dialog]')).toHaveCount(0);
    await expect(page.locator('#business-section')).toContainText(
      '請找負責人當面設定'
    );
    expect(writes).toHaveLength(0);

    await panel.getByLabel('設定許可碼').fill('permitsyntheticalpha01');
    await panel.getByRole('button', { name: '開始設定' }).click();
    await expect(panel.locator('[data-step-up-key]')).toHaveText(
      'ABCD EFGH IJKL MNOP QRST UVWX YZ23 4567'
    );
    await expect(
      panel.getByRole('link', { name: '在這支手機的驗證器開啟' })
    ).toHaveAttribute('href', /^otpauth:\/\//);
    await page.screenshot({
      path: testInfo.outputPath('step-up-setup-key-375.png'),
      fullPage: false
    });
    // 打錯：錯誤寫在區塊裡（手機上狀態列可能在螢幕外），金鑰還在、可以再填。
    await panel.getByLabel('驗證器上現在的 6 位數字').fill('111111');
    await panel.getByRole('button', { name: '完成設定' }).click();
    await expect(panel.locator('.field-error')).toContainText('數字不對');
    await expect(panel.locator('.field-error')).toBeInViewport();
    await page.screenshot({
      path: testInfo.outputPath('step-up-setup-wrong-375.png'),
      fullPage: false
    });
    await expect(panel.locator('[data-step-up-key]')).not.toHaveText('');
    await panel.getByLabel('驗證器上現在的 6 位數字').fill('135 790');
    await panel.getByRole('button', { name: '完成設定' }).click();
    await expect(panel.locator('.field-error')).toBeHidden();
    await expect(
      page.locator('#business-content > .form-status')
    ).toContainText('之後做刪除、匯出這類操作，輸入驗證器上的 6 位數字就好');
    await expect(panel.locator('[data-step-up-key]')).toHaveText('');
    const confirm = stepUpCalls.findLast((call) =>
      call.path.endsWith('/enrollment/confirm')
    );
    expect(confirm?.body).toEqual({
      permit: 'permitsyntheticalpha01',
      code: '135790'
    });
    // 新模式設定不需要 Google 重新登入。
    expect(confirm?.headers['x-reauth-id-token']).toBeUndefined();
    expect(await googleReauths(page)).toBe(0);
  });

  test('舊模式只有負責人給的連結才看得到設定，送出前照舊 Google 重新登入', async ({
    page
  }) => {
    const { stepUpCalls } = await openBusiness(
      page,
      { mode: 'firebase', enrolled: false, verifiedUntil: null },
      { search: '?stepUpSetup=1' }
    );
    const panel = page.locator('[data-step-up-panel]');
    await expect(panel).toBeVisible();
    await panel.getByLabel('設定許可碼').fill('permitsyntheticalpha02');
    await panel.getByRole('button', { name: '重新登入並開始設定' }).click();
    await expect(panel.locator('[data-step-up-key]')).not.toHaveText('');
    const start = stepUpCalls.find((call) =>
      call.path.endsWith('/enrollment/start')
    );
    expect(start?.headers['x-reauth-id-token']).toBe('synthetic-fresh-token');
    expect(await googleReauths(page)).toBe(1);
    expect(statusReads(stepUpCalls)).toBe(1);
  });

  test('負責人給的連結但查不到模式：模組自己再查一次，其餘照舊', async ({
    page
  }) => {
    const modules = stepUpModuleRequests(page);
    const { stepUpCalls, writes } = await openBusiness(page, undefined, {
      search: '?stepUpSetup=1'
    });
    await expect.poll(() => statusReads(stepUpCalls)).toBe(2);
    expect(modules).not.toEqual([]);
    await page.getByLabel('尾款單據編號').fill('evidence_synthetic_109');
    await page.getByRole('button', { name: '重新登入並確認尾款' }).click();
    await expect(page.locator('#business-section')).toContainText('尾款已確認');
    expect(await googleReauths(page)).toBe(1);
    expect(writes[0]?.headers['x-reauth-id-token']).toBe(
      'synthetic-fresh-token'
    );
  });
});

// 每 30 秒看一次「到幾點」過了沒。過了，這一塊會變矮，下面的分頁鈕跟著往上移。
test('按著「驗收」時剛好過了驗證的時間：分頁鈕不動，那一下照樣算數', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.clock.setFixedTime(new Date('2026-10-20T10:00:00+08:00'));
  // 每 30 秒那一次由測試自己觸發，才剛好落在按著的時候。
  await page.addInitScript(() => {
    const real = window.setInterval.bind(window);
    window.setInterval = ((run: () => void, ms: number, ...rest: unknown[]) => {
      if (ms === 30_000) Object.assign(window, { everyHalfMinute: run });
      return real(run, ms, ...rest);
    }) as typeof window.setInterval;
  });
  await openBusiness(page, {
    mode: 'server',
    enrolled: true,
    verifiedUntil: '2026-10-20T10:05:00+08:00'
  });
  const panel = page.locator('#business-section .event-panel').first();
  await expect(panel).toContainText('10:05');
  const tab = page
    .locator('#business-section')
    .getByRole('button', { name: '驗收', exact: true });
  const press = await pressOn(page, tab, '滑鼠');
  const clicks = await watchClicks(page, tab);
  const before = await tab.boundingBox();
  await page.clock.setFixedTime(new Date('2026-10-20T10:06:00+08:00'));
  await press.down();
  // 按很久，那一刻來了不只一次。
  for (let time = 0; time < 3; time += 1)
    await page.evaluate(() =>
      (window as unknown as { everyHalfMinute: () => void }).everyHalfMinute()
    );
  await settle(page);
  expect(await tab.boundingBox()).toEqual(before);
  await expect(panel).toContainText('10:05');
  await press.up();
  expect(await clicks()).toEqual([true]);
  await expect(panel).not.toContainText('10:05');
});
