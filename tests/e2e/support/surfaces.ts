import { expect, type Page } from '@playwright/test';

import { PERMISSIONS } from '../../../apps/web/public/modules/constants.js';
import { permissionsFor } from '../../../apps/web/public/modules/permissions.js';
import { ROLES } from '../../../apps/web/public/vendor/domain/roles.js';

import { CALENDAR_NOTICE_LISTS } from './calendar-review.js';
import { login, suppressDailyNotice } from './workbench.js';

/** 稽核證據用：可在三個主題下開啟的介面。全部是合成資料。 */
export const THEMES = ['light', 'warm', 'dark'] as const;
export type Theme = (typeof THEMES)[number];

const calendarRole = ROLES.map((role) => {
  const id = `e2e-role-${role}`;
  return {
    role,
    permissions: permissionsFor({
      workspace: {
        authenticated: true,
        currentAccountId: id,
        accounts: [{ id, role, status: 'active' }]
      }
    })
  };
})
  .filter(({ permissions }) => permissions.includes(PERMISSIONS.CREATE_BOOKING))
  .sort((a, b) => a.permissions.length - b.permissions.length)[0]?.role;

if (calendarRole === undefined)
  throw new Error('No role has the canonical create-booking permission.');

// 與 theme.spec.ts 的 mockCalendarPilot 相同的合成回應（該檔未匯出）。
async function mockCalendarPilot(page: Page) {
  await suppressDailyNotice(page);
  await page.addInitScript((role) => {
    sessionStorage.setItem('calPilotCsrf', 'csrf_test_token');
    sessionStorage.setItem('calPilotRole', role as string);
  }, calendarRole);
  await page.route('**/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const json: Record<string, unknown> | unknown[] =
      path === '/v1/calendar-session/me'
        ? { actorId: 'opaque_server_staff', actorRole: calendarRole }
        : path === '/v1/calendar-session/client-config'
          ? {
              apiKey: 'test-api-key',
              authDomain: 'example.invalid',
              projectId: 'test-project',
              appId: 'test-app-id'
            }
          : path === '/v1/calendar/status'
            ? {
                health: 'healthy',
                activeSource: null,
                lastSuccessfulSyncAt: null,
                nextScheduledSyncAt: null,
                pendingCandidateCount: 0,
                conflictCount: 0,
                expiresAt: '2030-09-30T00:00:00.000Z'
              }
            : path === '/v1/calendar/candidates'
              ? [
                  {
                    candidateId: 'candidate_invalid_001',
                    kind: 'invalid_format',
                    status: 'pending',
                    displayLabel: '格式需修正',
                    startsAt: null,
                    endsAt: null,
                    sourceVersion: 1,
                    expectedVersion: 0,
                    validationErrors: ['title_format_invalid'],
                    createdAt: '2026-08-31T04:00:00.000Z',
                    before: null
                  }
                ]
              : path === '/v1/calendar/synthetic-patients'
                ? [{ patientCode: 'A17' }]
                : path === '/v1/calendar/availability'
                  ? {
                      generatedAt: '2026-08-31T04:00:00.000Z',
                      sourceVersion: 1,
                      blocks: []
                    }
                  : CALENDAR_NOTICE_LISTS.test(path)
                    ? { items: [], truncated: false }
                    : [];
    await route.fulfill({ json });
  });
}

async function openPublic(page: Page, url: string, theme: Theme) {
  await page.goto(url);
  await page.evaluate(
    (value) => window.localStorage.setItem('beauessence_theme', value),
    theme
  );
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
}

async function forceTheme(page: Page, theme: Theme) {
  await page.evaluate(
    (value) => document.documentElement.setAttribute('data-theme', value),
    theme
  );
}

export interface Surface {
  id: string;
  open: (page: Page, theme: Theme) => Promise<void>;
  /** 這個介面實際會出現的主題；隱私頁與 404 是靜態 warm、零 script（見 privacy.html 檔頭）。 */
  themes?: readonly Theme[];
}

export const BOOKING: Surface = {
  id: 'booking',
  open: async (page, theme) => {
    await openPublic(page, '/booking', theme);
    await expect(page.locator('[data-booking-type="initial"]')).toBeVisible();
  }
};

export const WORKBENCH: Surface = {
  id: 'workbench',
  open: async (page, theme) => {
    await login(page);
    await forceTheme(page, theme);
  }
};

export const CALENDAR_REVIEW: Surface = {
  id: 'calendar-review',
  open: async (page, theme) => {
    await mockCalendarPilot(page);
    await openPublic(page, '/staff?calendarPilot=1', theme);
    await expect(
      page.getByRole('heading', { name: '待確認的 Google 日曆變更' })
    ).toBeVisible();
  }
};

export const PRIVACY: Surface = {
  themes: ['warm'],
  id: 'privacy',
  open: async (page, theme) => {
    await openPublic(page, '/privacy', theme);
    await expect(
      page.getByRole('heading', { level: 1, name: /隱私權政策/ })
    ).toBeVisible();
  }
};

export const NOT_FOUND: Surface = {
  themes: ['warm'],
  id: '404',
  open: (page, theme) => openPublic(page, '/404.html', theme)
};
