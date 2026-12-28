import type { Request } from '@playwright/test';
import { expect, test } from './support/test';

import { styled } from './support/patient.js';
import {
  BOOKING,
  CALENDAR_REVIEW,
  THEMES,
  WORKBENCH
} from './support/surfaces.js';
import { login, showPanel } from './support/workbench.js';

// 稽核證據（D1.1／D2.1／D2.3／D3.3／E4.5）與登記簿 D12、LAY-B3 的兩條缺的斷言。
// 下面的數字是「基線」：要改它們，先在登記簿登記，再改這裡。

test.describe('D3.3 關鍵任務的步數與必填欄位數', () => {
  test('患者預約：3 步、5 個必填欄位、1 個勾選閘門', async ({ page }) => {
    await page.goto('/booking');
    // 改這個數字要先登記。
    await expect(page.locator('[data-booking-step]')).toHaveCount(3);
    await expect(page.locator('.booking-stepper li')).toHaveCount(3);
    await expect(page.locator('#patient-booking-form [required]')).toHaveCount(
      5
    );
    // 測試版本確認由程式把關，不帶 required 屬性；告知不用勾選
    // （OWNER-ANSWERS-2026-12-17）。
    await expect(page.locator('#synthetic-confirmation')).toHaveCount(1);
    await expect(page.locator('#privacy-consent')).toHaveCount(0);
  });

  test('櫃台建立預約：6 個必填欄位', async ({ page }) => {
    await login(page);
    await showPanel(page, 'booking-section');
    await expect(page.locator('#booking-form')).toBeVisible();
    // 改這個數字要先登記。第 6 個是告知方式（OWNER-S1S4-2026-12-09 O1）。
    await expect(page.locator('#booking-form [required]')).toHaveCount(6);
  });
});

test.describe('E4.5 公開頁網路請求清單', () => {
  for (const [name, url] of [
    ['booking', '/booking'],
    ['privacy', '/privacy'],
    ['404', '/404.html']
  ] as const) {
    test(`${name}：沒有第三方請求`, async ({ page }, testInfo) => {
      const log: Array<{ url: string; type: string; thirdParty: boolean }> = [];
      let origin = '';
      page.on('request', (request: Request) => {
        const target = request.url();
        if (/^(data|blob):/.test(target)) return;
        log.push({
          url: target,
          type: request.resourceType(),
          thirdParty: origin !== '' && new URL(target).origin !== origin
        });
      });
      await page.goto(url);
      origin = new URL(page.url()).origin;
      await page.waitForLoadState('networkidle');
      for (const entry of log)
        entry.thirdParty = new URL(entry.url).origin !== origin;
      await testInfo.attach(`requests-${name}.json`, {
        body: JSON.stringify(log, null, 2),
        contentType: 'application/json'
      });
      // 允許清單＝同源。現況若有第三方，這裡會失敗並在附件列出。
      expect(log.filter((entry) => entry.thirdParty)).toEqual([]);
    });
  }
});

test.describe('D2.1／D2.3 三主題 × 三介面截圖（附到報告，不比對）', () => {
  for (const surface of [BOOKING, WORKBENCH, CALENDAR_REVIEW]) {
    for (const theme of THEMES) {
      test(`${surface.id}@${theme}：390 與 1280`, async ({
        page
      }, testInfo) => {
        await page.setViewportSize({ width: 390, height: 844 });
        await surface.open(page, theme);
        for (const width of [390, 1280]) {
          await page.setViewportSize({ width, height: 900 });
          await testInfo.attach(`${surface.id}-${theme}-${width}.png`, {
            body: await page.screenshot({ fullPage: true }),
            contentType: 'image/png'
          });
        }
      });
    }
  }
});

test.describe('登記簿規則', () => {
  // D12：預約頁按鈕保留膠囊外形，登記為患者端變體（register 2026-12-02）。
  test('D12 預約頁的按鈕是膠囊外形', async ({ page }) => {
    await BOOKING.open(page, 'light');
    const buttons = await page.locator('.button:visible').evaluateAll((els) =>
      els.map((el) => {
        const box = el.getBoundingClientRect();
        return {
          id: el.id || el.textContent?.trim().slice(0, 20) || '',
          height: box.height,
          radius: parseFloat(getComputedStyle(el).borderTopLeftRadius)
        };
      })
    );
    expect(buttons.length).toBeGreaterThan(0);
    // 膠囊：圓角至少是高度的一半（token 是 99rem，遠大於此）。
    expect(buttons.filter((b) => b.radius < b.height / 2)).toEqual([]);
  });

  // LAY-B3（art-layout-standard.md；標準第 14 項「768 寬算窄版，單欄寬度有 40em 上限」）。
  test('LAY-B3 768 寬：預約頁文字欄不超過 40em', async ({ page }) => {
    await page.setViewportSize({ width: 768, height: 1024 });
    await page.goto('/booking');
    await styled(page, 'patient-brand');
    await page.evaluate(() =>
      document
        .querySelectorAll<HTMLElement>('[data-booking-step]')
        .forEach((step) => {
          step.hidden = false;
        })
    );
    const { fontSize, widths } = await page.evaluate(() => {
      const fields = [
        ...document.querySelectorAll<HTMLElement>(
          '#patient-name, #patient-phone, #patient-note'
        )
      ];
      return {
        fontSize: parseFloat(getComputedStyle(document.body).fontSize),
        widths: fields.map((f) => f.getBoundingClientRect().width)
      };
    });
    expect(widths).toHaveLength(3);
    // 40em 以頁面基準字級換算；這裡的 em 用 body 字級。
    for (const width of widths)
      expect(width).toBeLessThanOrEqual(40 * fontSize);
  });
});
