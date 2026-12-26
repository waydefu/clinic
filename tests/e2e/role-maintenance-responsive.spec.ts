import { expect, test, type Page } from '@playwright/test';

import {
  chooseCalendarSlot,
  finishVisit,
  login,
  openBooked,
  STORAGE_KEY
} from './support/workbench.js';
import { doubleText } from './support/text-size.js';

// 這份 spec 自己決定何時清空瀏覽器狀態，所以下面每個 login 都帶 `fresh: false`。
// 角色邊界的測試會先以 admin 建好資料、登出、再以 front 登入——登入時順手清掉
// localStorage 等於把前置資料一起抹掉，斷言就會找不到那筆預約。
async function resetBrowserState(page: Page): Promise<void> {
  await page.goto('/staff');
  await page.evaluate(() => window.localStorage.clear());
  await page.reload();
}

async function callSyntheticStore<T>(
  page: Page,
  path: string,
  options?: { method?: string; body?: string }
): Promise<T> {
  return page.evaluate(
    async ({ requestPath, requestOptions }) => {
      // 到診步驟會裝上 Playwright 的假時鐘，假的 performance.getEntriesByType
      // 一律回 []；打包後的 store 在頁面上有 modulepreload，從那裡找。
      const storeUrl = document.querySelector<HTMLLinkElement>(
        'link[rel="modulepreload"][href*="/store."]'
      )?.href;
      if (storeUrl === undefined)
        throw new Error('找不到打包後的 synthetic store module。');
      const { stagingRequest } = await import(storeUrl);
      return stagingRequest(requestPath, requestOptions);
    },
    { requestPath: path, requestOptions: options }
  );
}

async function createCompletedVisit(page: Page): Promise<string> {
  await page.goto('/staff#booking-section');
  await page.locator('#booking-name').fill('測試患者甲');
  await page.locator('#booking-phone').fill('0912345678');
  await page.locator('#booking-birth-month').fill('05');
  await page.locator('#booking-birth-day').fill('20');
  await page.locator('#booking-nationality [value="domestic"]').check();
  await page.locator('#booking-notice-channel [value="front_desk"]').check();
  // 療程自 2026-07-27 起可複選，且至少要一項（W5）。
  await page.locator('#booking-items [data-booking-item]').first().check();
  await chooseCalendarSlot(page.locator('#slots'));
  await page.locator('#booking-form button[type="submit"]').click();
  await openBooked(page, '測試患者甲');
  await page.locator('#appointment-status-filter').selectOption('all');
  const row = page.locator('[data-appointment-card]').first();
  const id = await row.getAttribute('data-appointment-card');
  await finishVisit(page, row);
  if (id === null) throw new Error('預約缺少 synthetic id。');
  return id;
}

test.describe('角色邊界', () => {
  test.beforeEach(async ({ page }) => {
    await resetBrowserState(page);
  });

  test('櫃台的受限導覽與治理資料不留在文件 DOM', async ({ page }) => {
    await login(page, 'front', { fresh: false });

    await expect(page.locator('[data-admin-nav]')).toHaveCount(0);
    await expect(page.locator('[data-admin-only]')).toHaveCount(0);
    await expect(page.locator('#audit-section')).toHaveCount(0);
    await expect(page.locator('#reset-state')).toHaveCount(0);
  });

  test('櫃台輸入管理區 hash 會導回首頁並取得拒絕訊息焦點', async ({ page }) => {
    await login(page, 'front', { fresh: false });
    await page.goto('/staff#accounts-section');

    await expect(page).toHaveURL(/#overview$/);
    await expect(page.locator('#status')).toContainText('沒有權限');
    expect(await page.evaluate(() => document.activeElement?.id)).toMatch(
      /^(status|overview-heading)$/
    );
  });

  test('櫃台不會下載設定頁的程式與樣式', async ({ page }) => {
    const urls: string[] = [];
    page.on('request', (request) => urls.push(request.url()));
    await login(page, 'front', { fresh: false });
    await page.goto('/staff#schedule-section');
    await expect(page).toHaveURL(/#overview$/);
    await page.waitForLoadState('networkidle');
    expect(
      urls.filter((url) => /\/(settings-page|workbench-settings)/.test(url))
    ).toEqual([]);
  });

  test('櫃台直接呼叫重設動作仍會被拒絕', async ({ page }) => {
    await login(page, 'front', { fresh: false });

    const result = await callSyntheticStore<string>(page, '/reset', {
      method: 'POST',
      body: '{}'
    }).then(
      () => 'allowed',
      (error: unknown) => (error instanceof Error ? error.message : 'denied')
    );

    expect(result).toContain('權限');
  });

  test('櫃台可在回診流程首次指派 Case，但不能直接改派', async ({ page }) => {
    await login(page, 'admin', { fresh: false });
    const appointmentId = await createCompletedVisit(page);
    await page.locator('#logout').click();
    await expect(page.locator('#login-view')).toBeVisible();
    await login(page, 'front', { fresh: false });

    await page.goto('/staff#follow-up-section');
    // 登錄回診的表單在原地展開（回診頁換版）。
    await page.getByRole('button', { name: '登錄回診' }).click();
    const followUp = page.locator(`[data-follow-up-form="${appointmentId}"]`);
    await expect(followUp).toBeVisible();
    expect(
      await followUp
        .locator('.follow-up-row-primary [name]')
        .evaluateAll((fields) =>
          fields.map((field) => field.getAttribute('name'))
        )
    ).toEqual(['medicalRecordNumber', 'status']);
    expect(
      await followUp
        .locator('.follow-up-row-secondary')
        .evaluate((row) =>
          Array.from(row.children).map((child) =>
            child.querySelector('[name]')?.getAttribute('name')
          )
        )
    ).toEqual(['managerId', 'certificateCopies', 'tags']);
    await expect(followUp.locator('.follow-up-row-notes')).toContainText(
      '自填備註'
    );
    // D10：醫師指示不預選，必須自己選。
    await followUp.locator('select[name="status"]').selectOption('required');
    await followUp
      .locator('select[name="managerId"]')
      .selectOption('manager_test_002');
    await followUp.locator('button[type="submit"]').click();
    await expect(page.locator('#status')).toContainText(
      '回診指示與個管指派已登錄'
    );
    await page.goto('/staff#case-section');
    await expect(page.locator('#case-section')).toBeVisible();
    await expect(
      page.locator(`[data-case-row="${appointmentId}"]`)
    ).toContainText('合成個管師 B');

    const result = await callSyntheticStore<string>(page, '/case-assignments', {
      method: 'POST',
      body: JSON.stringify({
        appointmentId,
        managerId: 'manager_test_001'
      })
    }).then(
      () => 'allowed',
      (error: unknown) => (error instanceof Error ? error.message : 'denied')
    );
    expect(result).toContain('權限');
    await page.reload();
    await expect(
      page.locator(`[data-case-row="${appointmentId}"]`)
    ).toContainText('合成個管師 B');
  });

  for (const width of [390, 1280])
    test(`個管：選單靠近客人名字，還沒指派是和今天頁同一種黃底，選了人就是白底（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await login(page, 'admin', { fresh: false });
      const appointmentId = await createCompletedVisit(page);
      await page.goto('/staff#case-section');
      const row = page.locator(`[data-case-row="${appointmentId}"]`);
      const select = row.getByRole('combobox');
      await expect(select).toHaveValue('');
      const honey = await page.evaluate(() => {
        const probe = document.createElement('i');
        probe.style.backgroundColor = 'var(--tint-honey-1)';
        document.body.append(probe);
        const { backgroundColor } = getComputedStyle(probe);
        probe.remove();
        return backgroundColor;
      });
      await expect(select).toHaveCSS('background-color', honey);
      // 看名字接著看選單，中間不隔一大片空白。
      const [name, menu] = [
        (await row.locator('.case-who').boundingBox())!,
        (await select.boundingBox())!
      ];
      expect(menu.x + menu.width - name.x).toBeLessThanOrEqual(620);
      await select.selectOption({ index: 1 });
      await expect(select).not.toHaveCSS('background-color', honey);
    });
});

test.describe('行動版 header 與重排', () => {
  test.beforeEach(async ({ page }) => {
    await resetBrowserState(page);
  });

  test('390px 的品牌、找預約與通知在同一列', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await login(page, 'admin', { fresh: false });

    const positions = await page.evaluate(() => {
      const brand = document.querySelector('.brand')?.getBoundingClientRect();
      const bell = document.querySelector('#nav-bell')?.getBoundingClientRect();
      const menu = document
        .querySelector('.topbar-find')
        ?.getBoundingClientRect();
      return {
        brand: brand?.top,
        bell: bell?.top,
        menu: menu?.top
      };
    });

    expect(positions.brand).toBeDefined();
    expect(
      Math.abs((positions.brand ?? 0) - (positions.bell ?? 999))
    ).toBeLessThan(12);
    expect(
      Math.abs((positions.brand ?? 0) - (positions.menu ?? 999))
    ).toBeLessThan(12);
  });

  // 盲測 12/17 第 13 項：鈴鐺多一圈框，看起來比找預約小一號。兩顆要一樣大、一樣的框。
  test('390px 的找預約與今日提醒兩顆圖示鈕一樣大、框一樣', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await login(page, 'admin', { fresh: false });
    const look = (selector: string) =>
      page.locator(selector).evaluate((node) => {
        const box = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        return {
          width: Math.round(box.width),
          height: Math.round(box.height),
          border: style.borderTopWidth,
          ring: style.boxShadow
        };
      });
    expect(await look('#nav-bell')).toEqual(
      await look('.topbar > .topbar-find')
    );
  });

  test('320px、200% 文字仍沒有頁面水平捲動', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await login(page, 'admin', { fresh: false });
    await doubleText(page);

    const overflow = await page.evaluate(() => ({
      amount:
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
      offenders: [...document.querySelectorAll<HTMLElement>('body *')]
        .map((element) => {
          const rect = element.getBoundingClientRect();
          return {
            tag: element.tagName.toLowerCase(),
            id: element.id,
            className: element.className,
            right: Math.round(rect.right),
            width: Math.round(rect.width)
          };
        })
        .filter(
          ({ right, width }) =>
            width > 0 &&
            (right > document.documentElement.clientWidth + 1 ||
              width > document.documentElement.clientWidth + 1)
        )
        .slice(0, 10)
    }));
    expect(
      overflow.amount,
      JSON.stringify(overflow.offenders)
    ).toBeLessThanOrEqual(1);
  });

  test('通知 popover 不撐高 header，Esc 關閉並把焦點還給鈴鐺', async ({
    page
  }) => {
    await login(page, 'admin', { fresh: false });
    await page.goto('/staff#booking-section');
    await page.locator('#booking-name').fill('通知測試患者');
    await page.locator('#booking-phone').fill('0912345678');
    await page.locator('#booking-birth-month').fill('05');
    await page.locator('#booking-birth-day').fill('20');
    await page.locator('#booking-nationality [value="domestic"]').check();
    await page.locator('#booking-notice-channel [value="front_desk"]').check();
    // 療程自 2026-07-27 起可複選，且至少要一項（W5）。
    await page.locator('#booking-items [data-booking-item]').first().check();
    await chooseCalendarSlot(page.locator('#slots'));
    await page.locator('#booking-form button[type="submit"]').click();
    await openBooked(page, '通知測試患者');
    // 「要求取消」這個狀態 2026-12-17 起不在提醒裡（只改畫面）；改用客人自己取消。
    await page.evaluate((key) => {
      const state = JSON.parse(window.localStorage.getItem(key) ?? 'null');
      state.appointments[0].status = 'cancelled';
      state.appointments[0].patientCancelledAt = new Date().toISOString();
      window.localStorage.setItem(key, JSON.stringify(state));
    }, STORAGE_KEY);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();

    const bell = page.locator('#nav-bell');
    await expect(bell).toHaveAttribute('aria-label', '今日提醒，1 筆未讀');
    const before = await page
      .locator('.topbar')
      .evaluate((element) => element.getBoundingClientRect().height);
    await bell.click();
    await expect(bell).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('#notification-popover')).toBeVisible();
    // 每種提醒一列（患者的電話在按進清單後的卡片上）。
    const rows = page.locator('#notification-list [data-bell-kind]');
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText('客人自己取消了');
    await expect(page.locator('#notification-list')).not.toContainText(
      /[0-9a-f]{32}|term_|_001|409：/
    );
    await expect(page.locator('#notification-list')).not.toHaveAttribute(
      'aria-live',
      /.*/
    );
    const after = await page
      .locator('.topbar')
      .evaluate((element) => element.getBoundingClientRect().height);
    expect(Math.round(after)).toBe(Math.round(before));

    await page.keyboard.press('Escape');
    await expect(page.locator('#notification-popover')).toBeHidden();
    await expect(bell).toHaveAttribute('aria-expanded', 'false');
    await expect(bell).toBeFocused();
  });

  test('常見手機直向與橫向都不產生頁面水平捲動', async ({ page }) => {
    await login(page, 'admin', { fresh: false });
    const sizes = [
      { width: 320, height: 568 },
      { width: 360, height: 800 },
      { width: 375, height: 812 },
      { width: 390, height: 844 },
      { width: 430, height: 932 },
      { width: 568, height: 320 },
      { width: 800, height: 360 },
      { width: 812, height: 375 },
      { width: 844, height: 390 },
      { width: 932, height: 430 }
    ];
    for (const size of sizes) {
      await page.setViewportSize(size);
      const overflow = await page.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth
      );
      expect(
        overflow,
        `${size.width}x${size.height} 不應有頁面水平捲動`
      ).toBeLessThanOrEqual(1);
    }
  });
});

test.describe('患者端維護隔離', () => {
  test.beforeEach(async ({ page }) => {
    await resetBrowserState(page);
    await login(page, 'admin', { fresh: false });
    await callSyntheticStore(page, '/workspace/maintenance', {
      method: 'POST',
      body: JSON.stringify({
        enabled: true,
        title: '預約系統維護中',
        body: '請稍後再回來。',
        startsAt: '',
        resumeAt: ''
      })
    });
    await page.goto('/booking');
  });

  test('維護啟用時工作流程 inert，焦點在維護標題', async ({ page }) => {
    await expect(page.locator('#patient-maintenance')).toBeVisible();
    await expect(page.locator('#patient-booking-app')).toHaveAttribute(
      'inert',
      ''
    );
    await expect(page.locator('#maintenance-page-title')).toBeFocused();
  });

  test('繞過畫面直接送出患者預約仍會被維護閘門拒絕', async ({ page }) => {
    const result = await page.evaluate(async () => {
      // 到診步驟會裝上 Playwright 的假時鐘，假的 performance.getEntriesByType
      // 一律回 []；打包後的 store 在頁面上有 modulepreload，從那裡找。
      const storeUrl = document.querySelector<HTMLLinkElement>(
        'link[rel="modulepreload"][href*="/store."]'
      )?.href;
      if (storeUrl === undefined)
        throw new Error('找不到打包後的 synthetic store module。');
      const { stagingRequest } = await import(storeUrl);
      const state = await stagingRequest('/state');
      const slot = state.slots.find(
        (item) => item.reservationId === undefined && item.kind === 'initial'
      );
      try {
        await stagingRequest('/bookings', {
          method: 'POST',
          body: JSON.stringify({
            slotId: slot.id,
            bookingKind: 'initial',
            itemIds: ['service_snoring'],
            origin: 'patient',
            patient: {
              name: '合成患者',
              phone: '0912345678',
              birthDate: '--05-20',
              nationality: 'domestic'
            }
          })
        });
        return 'allowed';
      } catch (error) {
        return error instanceof Error ? error.message : 'denied';
      }
    });

    expect(result).toContain('維護');
  });
});

test.describe('患者端行動版', () => {
  test('三步驟只標一個目前步驟，裝飾數字不重複報讀', async ({ page }) => {
    await resetBrowserState(page);
    await page.goto('/booking');
    await expect(page.locator('[data-booking-type="initial"]')).toBeVisible();

    await expect(
      page.locator('[data-step-indicator][aria-current="step"]')
    ).toHaveCount(1);
    await expect(page.locator('[data-step-indicator] > span')).toHaveCount(3);
    for (const number of await page
      .locator('[data-step-indicator] > span')
      .all())
      await expect(number).toHaveAttribute('aria-hidden', 'true');
  });

  test('常見手機直向與橫向都可重排', async ({ page }) => {
    await resetBrowserState(page);
    await page.goto('/booking');
    await expect(page.locator('[data-booking-type="initial"]')).toBeVisible();
    const sizes = [
      { width: 320, height: 568 },
      { width: 360, height: 800 },
      { width: 375, height: 812 },
      { width: 390, height: 844 },
      { width: 430, height: 932 },
      { width: 568, height: 320 },
      { width: 800, height: 360 },
      { width: 812, height: 375 },
      { width: 844, height: 390 },
      { width: 932, height: 430 }
    ];
    for (const size of sizes) {
      await page.setViewportSize(size);
      const overflow = await page.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth
      );
      expect(
        overflow,
        `${size.width}x${size.height} 不應有頁面水平捲動`
      ).toBeLessThanOrEqual(1);
    }
  });
});

test.describe('介面術語', () => {
  test('工作臺不再顯示舊稱', async ({ page }) => {
    await resetBrowserState(page);
    await login(page, 'admin', { fresh: false });
    const visibleCopy = await page.evaluate(() => document.body.textContent);

    for (const obsolete of [
      '排班',
      '管理者',
      '個案管理師',
      '手術種類',
      '已帶健保卡',
      '逐筆回診確認',
      '記錄回診決定'
    ])
      expect(visibleCopy).not.toContain(obsolete);
  });
});
