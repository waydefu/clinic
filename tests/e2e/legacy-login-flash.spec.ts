import { expect, test } from './support/test';
import { suppressDailyNotice } from './support/workbench.js';

const CLIENT_CONFIG = '**/v1/calendar-session/client-config';

test.describe('legacy synthetic login flash', () => {
  test('does not expose the test-only workbench login while client-config is pending', async ({
    page
  }) => {
    let releaseConfig: (respondOk: boolean) => void = () => {
      throw new Error('client-config route was not armed');
    };
    const held = new Promise<boolean>((resolve) => {
      releaseConfig = resolve;
    });

    await page.route(CLIENT_CONFIG, async (route) => {
      const ok = await held;
      if (!ok) {
        await route.fulfill({ status: 404, json: {} });
        return;
      }
      await route.fulfill({
        json: {
          apiKey: 'test-api-key',
          authDomain: 'example.invalid',
          projectId: 'test-project',
          appId: 'test-app-id'
        }
      });
    });

    await page.goto('/staff', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => {
      const login = document.getElementById('login-view');
      const boot = document.getElementById('cal-pilot-boot-status');
      return (
        login?.hidden === false ||
        (boot !== null && boot.getClientRects().length > 0)
      );
    });

    const pendingText = await page.locator('body').innerText();
    expect(pendingText).not.toContain('登入診所工作臺');
    expect(pendingText).not.toContain('beauessence-admin');
    expect(pendingText).not.toContain('beauessence-front');
    expect(pendingText).toMatch(/正在讀取工作臺資料/);

    // 和日曆審核的載入畫面同一個樣子：標誌在中間，下面一句，整頁同一張底。
    const boot = page.locator('.cp-boot-status');
    const mark = boot.getByRole('img', { name: '一森渼 Beau Essence' });
    await expect(mark).toBeVisible();
    await expect
      .poll(() => mark.evaluate((node: HTMLImageElement) => node.naturalWidth))
      .toBeGreaterThan(0);
    const [view, logo, line] = await Promise.all(
      [boot, mark, page.locator('#cal-pilot-boot-status')].map((part) =>
        part.boundingBox()
      )
    );
    expect(view!.height).toBeGreaterThanOrEqual(page.viewportSize()!.height);
    expect(line!.y).toBeGreaterThanOrEqual(logo!.y + logo!.height);
    expect(
      Math.abs(logo!.x + logo!.width / 2 - page.viewportSize()!.width / 2)
    ).toBeLessThanOrEqual(1);
    await expect(page.locator('#login-view')).toBeHidden();

    releaseConfig(false);
    await expect(
      page.getByRole('heading', { name: '登入診所工作臺' })
    ).toBeVisible();
    await expect(boot).toBeHidden();
  });

  test('hands a staff session to the Workbench instead of the CAL-PILOT overlay', async ({
    page
  }) => {
    await suppressDailyNotice(page);
    await page.addInitScript(() => {
      sessionStorage.setItem('calPilotCsrf', 'csrf_test_token');
      sessionStorage.setItem('calPilotRole', 'manager');
    });
    await page.route('**/v1/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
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
      if (path === '/v1/calendar-session/me') {
        expect(route.request().headers()['x-csrf-token']).toBe(
          'csrf_test_token'
        );
        // /state finishes first; the real authority subscription must hydrate.
        await new Promise((resolve) => setTimeout(resolve, 250));
        await route.fulfill({
          json: { actorId: 'opaque_server_staff', actorRole: 'manager' }
        });
        return;
      }
      await route.fulfill({ status: 404, json: {} });
    });

    await page.goto('/staff');
    await expect(
      page.getByRole('heading', { name: '待確認的 Google 日曆變更' })
    ).toHaveCount(0);
    await expect(
      page.getByRole('button', { name: '用 Google 帳號登入' })
    ).toHaveCount(0);
    await expect(
      page.getByRole('heading', { name: '登入診所工作臺' })
    ).toBeHidden();
    await expect(page.locator('.calendar-pilot-root')).toHaveCount(0);
    await expect(page.locator('.app-shell')).toBeVisible();
  });
});
