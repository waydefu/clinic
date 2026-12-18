import { expect, test } from '@playwright/test';
import { ROLES } from '../../packages/domain/src/roles.js';
import { CANDIDATE_ROLE_PERMISSIONS } from '../../apps/api/src/platform/authorization/rbac.js';
import { suppressDailyNotice } from './support/workbench.js';

// 開機競態：伺服器身分（/v1/calendar-session/me）比 /state 晚到時，直接開
// /staff#business-section 的商務分頁曾永遠停在「需連線…」的靜態句
// （CI run 48163936379 的 business-tab.spec.ts:375 flaky）。合成資料。

const ROLE = ROLES.find((role) =>
  CANDIDATE_ROLE_PERMISSIONS[role].includes('export_business_data')
);
if (ROLE === undefined)
  throw new Error('No candidate role is authorized for business data export.');

const FIREBASE_CONFIG = {
  apiKey: 'synthetic-browser-test-key',
  authDomain: 'beauessence-clinic-staging.firebaseapp.com',
  projectId: 'beauessence-clinic-staging',
  appId: '1:000000000:web:synthetic'
};

test('/me 比 /state 晚到時，直接開商務分頁仍會載入內容', async ({ page }) => {
  await suppressDailyNotice(page);
  await page.addInitScript((role) => {
    sessionStorage.setItem('calPilotCsrf', 'csrf_synthetic_test');
    sessionStorage.setItem('calPilotRole', role);
  }, ROLE);
  await page.route('**/v1/calendar-session/client-config', (route) =>
    route.fulfill({ json: FIREBASE_CONFIG })
  );
  await page.route('**/v1/calendar-session/me', async (route) => {
    // 固定讓身分晚於合成 /state（約 300 ms），不靠網路時序碰運氣。
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await route.fulfill({
      json: { actorId: 'opaque_business_staff', actorRole: ROLE }
    });
  });
  await page.route('**/v1/business-delivery/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/monthly-usage'))
      return route.fulfill({
        json: {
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
        }
      });
    return route.fulfill({
      status: 404,
      json: { error: { message: '找不到指定的資料。' } }
    });
  });

  await page.goto('/staff#business-section');
  await expect(page.locator('#business-section')).toBeVisible();
  await expect(page.locator('#business-section')).toContainText(
    '18筆新建的預約'
  );
});
