import { expect, test } from '@playwright/test';

import { serve } from './support/followup.js';
import {
  STORAGE_KEY,
  login,
  settingsReady,
  showPanel
} from './support/workbench.js';
import { initialState } from '../../apps/web/public/modules/state-schema.js';
import { doubleText } from './support/text-size.js';

// 設定各頁的新版面：膠囊新增與刪除、390 與 320×200% 文字不跑出自己的框。

test.describe('營業時間的膠囊', () => {
  test('初診不開放時間可加可刪，加入後出現發布列', async ({ page }) => {
    await login(page);
    await page.goto('/staff#schedule-section');
    await settingsReady(page);
    await page.locator('#blocked-initial').fill('10:30');
    await page
      .locator(
        '#blocked-times-form [data-blocked-kind="initial"] button[type="submit"]'
      )
      .click();
    const chip = page.locator('[data-blocked-row="initial:10:30"]');
    await expect(chip).toBeVisible();
    await expect(page.locator('#schedule-dock')).toBeVisible();
    await page.locator('[data-remove-blocked="initial:10:30"]').click();
    await page
      .locator('.confirm-dialog')
      .getByRole('button', { name: '刪除' })
      .click();
    await expect(chip).toHaveCount(0);
  });
});

for (const [label, width, height, zoom] of [
  ['390', 390, 844, false],
  ['320 x 200%', 320, 640, true]
] as const)
  for (const hash of [
    'schedule-section',
    'accounts-section',
    'communications-section',
    'audit-section'
  ])
    test(`${hash} 每段文字都在自己的框裡 (${label})`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await login(page);
      await page.goto(`/staff#${hash}`);
      await settingsReady(page);
      if (zoom) await doubleText(page);
      await page.waitForTimeout(300);
      const bad = await page.evaluate((id) => {
        const root = document.getElementById(id)!;
        const out: string[] = [];
        for (const el of root.querySelectorAll<HTMLElement>('*')) {
          if (
            ['INPUT', 'SELECT', 'TEXTAREA', 'svg', 'path'].includes(
              el.tagName
            ) ||
            el.classList.contains('visually-hidden')
          )
            continue;
          if (el.closest('[hidden], details:not([open]) > :not(summary)'))
            continue;
          const r = el.getBoundingClientRect();
          if (r.width === 0) continue;
          if (el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0)
            out.push(
              `${el.tagName}.${el.className} sw=${el.scrollWidth} cw=${el.clientWidth} ${(el.textContent ?? '').trim().slice(0, 12)}`
            );
          if (r.right > window.innerWidth + 1)
            out.push(`out ${el.tagName}.${el.className}`);
        }
        return out;
      }, hash);
      expect(bad).toEqual([]);
    });

// 逐項確認：舊版有的操作，新版面都還在而且送得出去。
test.describe('設定頁既有操作都還在', () => {
  test('新增每週時段、放棄草稿', async ({ page }) => {
    await login(page);
    await page.goto('/staff#schedule-section');
    await settingsReady(page);
    // 星期幾一個都不預選：先選了的會在加的時候撞到已經有的時段。
    await expect(page.locator('#weekly-form input:checked')).toHaveCount(0);
    const status = page.locator('#weekly-form-status');
    const submit = page.locator('#weekly-form button[type="submit"]');
    // 和已經有的時段重疊：說是星期幾，不只說「不可重疊」。
    await page.locator('label:has(#weekday-3)').click();
    await submit.click();
    await expect(status).toContainText(
      '還沒加入：星期三已經有和 12:00–20:00 重疊的時段。'
    );
    await page.locator('label:has(#weekday-3)').click();
    await page.locator('label:has(#weekday-1)').click();
    await page.locator('#weekly-start').fill('09:00');
    await page.locator('#weekly-end').fill('11:00');
    await submit.click();
    await expect(status).toContainText('星期一 09:00–11:00 加好了，還沒發布。');
    await expect(page.locator('#weekly-form input:checked')).toHaveCount(0);
    await expect(page.locator('#schedule-dock')).toBeVisible();
    await page.locator('#discard-schedule').click();
    await page
      .locator('.confirm-dialog')
      .getByRole('button', { name: '捨棄草稿' })
      .click();
    await expect(page.locator('#schedule-dock')).toBeHidden();
  });

  // #864 web-booking-modules-11、web-other-modules-11
  test('同一天換掉原本的安排會說出來；只改不開放的原因也列在差異裡', async ({
    page
  }) => {
    await login(page);
    await page.goto('/staff#schedule-section');
    await settingsReady(page);
    const status = page.locator('#date-exception-form-status');
    const submit = page.locator('#date-exception-form button[type="submit"]');
    await page.locator('#exception-date').fill('2030-12-29');
    await page.locator('#exception-kind').selectOption('extra_open');
    await page.locator('#exception-start').fill('10:00');
    await page.locator('#exception-end').fill('12:00');
    await submit.click();
    await expect(status).toContainText('這一天加好了，還沒發布。');
    await page.locator('#exception-start').fill('14:00');
    await page.locator('#exception-end').fill('17:00');
    await submit.click();
    await expect(status).toContainText(
      '12月29日（日）原本的「加開 10:00–12:00」已換成「加開 14:00–17:00」，還沒發布。'
    );

    await page.locator('#closure-date').fill('2030-12-30');
    await page.locator('#closure-start').fill('13:00');
    await page.locator('#closure-end').fill('14:00');
    await page.locator('#closure-reason').selectOption('meeting');
    await page.locator('#closure-form button[type="submit"]').click();
    await expect(page.locator('#schedule-diff-list')).toContainText(
      '12月30日（一） 13:00–14:00 不開放（會議）'
    );
  });

  // #864 r1-web-8
  test('確認刪除時那一段已經被換掉：不會刪到別段，也說出來', async ({
    page
  }) => {
    await serve(page);
    const schedule = structuredClone(initialState().schedule);
    const saturday = {
      weekday: 6,
      intervals: [
        { startLocalTime: '09:00', endLocalTime: '12:00' },
        { startLocalTime: '14:00', endLocalTime: '17:00' }
      ]
    };
    schedule.weeklyAvailability = [
      ...schedule.weeklyAvailability.filter((item) => item.weekday !== 6),
      saturday
    ];
    let version = 1;
    await page.route('**/v1/schedule', (route) =>
      route.fulfill({
        json: {
          publishedVersion: version,
          publishedAt: '2030-01-01T00:00:00.000Z',
          schedule
        }
      })
    );
    await login(page, 'admin', {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    await showPanel(page, 'schedule-section');
    await settingsReady(page);
    await page.locator('[data-remove-weekly="6:1"]').click();
    const dialog = page.locator('.confirm-dialog');
    await expect(dialog).toContainText('14:00–17:00');
    // 確認框開著時，另一位主管發布了新的：星期六變成別的兩段。
    version = 2;
    saturday.intervals = [
      { startLocalTime: '08:00', endLocalTime: '09:00' },
      { startLocalTime: '10:00', endLocalTime: '12:00' }
    ];
    await page.evaluate(() => document.getElementById('sync-refresh')?.click());
    await expect(page.locator('#schedule-weekly')).toContainText('08:00–09:00');
    await dialog.getByRole('button', { name: '刪除' }).click();
    await expect(page.locator('#schedule-toolbar-status')).toContainText(
      '這段已經不在了，請再看一次。'
    );
    await expect(page.locator('#schedule-weekly')).toContainText('10:00–12:00');
  });

  test('帳號停用與恢復、授權碼新增、發布紀錄新增', async ({ page }) => {
    await login(page);
    await page.goto('/staff#accounts-section');
    await settingsReady(page);
    await page.locator('#account-label').fill('測試櫃台');
    await page.locator('#account-form button[type="submit"]').click();
    const row = page.locator('#account-list [data-account-row]').last();
    await expect(row).toContainText('測試櫃台');
    await row.locator('[data-account-toggle]').click();
    await page
      .locator('.confirm-dialog')
      .getByRole('button', { name: '變更狀態' })
      .click();
    await expect(
      page.locator('#account-list [data-account-row]').last()
    ).toContainText('停用');
    await page.locator('#delegation-label').fill('櫃台甲');
    await page.locator('#delegation-secret').fill('synthetic-secret-code');
    await page.locator('#delegation-form button[type="submit"]').click();
    await expect(page.locator('#delegation-form-status')).toContainText(
      '已新增並啟用'
    );
    await expect(page.locator('#delegation-secret')).toHaveValue('');

    await page.goto('/staff#communications-section');
    await settingsReady(page);
    await page.locator('#release-version').fill('v_test');
    await page.locator('#release-summary').fill('調整公告');
    await page.locator('#release-form button[type="submit"]').click();
    await expect(page.locator('#release-list')).toContainText('調整公告');
  });

  test('日曆同步失敗後的死信可以重新排入', async ({ page }) => {
    await login(page);
    await page.goto('/staff#audit-section');
    await settingsReady(page);
    await page.evaluate((key) => {
      const state = JSON.parse(localStorage.getItem(key) ?? '{}');
      state.outboxJobs = [
        {
          id: 'outbox_seed',
          type: 'calendar_projection_requested',
          appointmentId: 'appointment_seed',
          appointmentStatus: 'booked',
          status: 'pending'
        }
      ];
      localStorage.setItem(key, JSON.stringify(state));
    }, STORAGE_KEY);
    await page.reload();
    await settingsReady(page);
    await page.locator('#audit-section details summary').click();
    await page.locator('#outbox-fail-next').check();
    await page.locator('#outbox-simulate').click();
    await page.locator('[data-outbox-requeue]').click();
    await expect(page.locator('#outbox-form-status')).toContainText('重新排入');
    await expect(page.locator('[data-outbox-requeue]')).toHaveCount(0);
  });

  test('暫停預約頁要確認才套用；清除測試資料要確認才會重新載入', async ({
    page
  }) => {
    await login(page);
    await page.goto('/staff#communications-section');
    await settingsReady(page);
    await page.locator('#maintenance-enabled').check();
    await page.locator('#maintenance-form button[type="submit"]').click();
    await page
      .locator('.confirm-dialog')
      .getByRole('button', { name: '套用維護模式' })
      .click();
    await expect(page.locator('#maintenance-form-status')).toContainText(
      '維護模式目前生效中'
    );
    await page
      .locator('#communications-section details summary')
      .last()
      .click();
    const reloaded = page.waitForEvent('load');
    await page.locator('#reset-state').click();
    await page
      .locator('.confirm-dialog')
      .getByRole('button', { name: '清除全部測試資料' })
      .click();
    await reloaded;
  });
});
