// 發布被擋之後頁面停在哪裡：量數字，不拍圖（第三批第 5 項）。合成資料。
/* eslint-disable */
// @ts-nocheck
import process from 'node:process';
import { expect, test } from '../e2e/support/test';
import { serve } from '../e2e/support/followup';
import { doubleText, settle } from '../e2e/support/text-size';
import {
  login,
  settingsReady,
  showPanel,
  waitForScrollIdle
} from '../e2e/support/workbench';

for (const [width, percent] of [
  [320, 100],
  [390, 100],
  [1280, 100],
  [320, 200],
  [390, 200]
])
  test(`停在哪裡 ${width} ${percent}`, async ({ page }) => {
    await page.setViewportSize({ width, height: width < 600 ? 844 : 900 });
    await page.clock.setFixedTime(new Date('2026-12-28T06:05:00Z'));
    await serve(page, { rows: [] });
    await page.route('**/v1/schedule/publish', (route) =>
      route.request().method() === 'GET'
        ? route.fallback()
        : route.fulfill({
            status: 409,
            json: {
              error: {
                code: 'CONFLICT',
                reason: 'SCHEDULE_ORPHANS_APPOINTMENTS',
                message: '有 1 筆預約落在要關閉的時段（12/31 14:00）。'
              }
            }
          })
    );
    await login(page, 'admin', {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    if (percent > 100) await doubleText(page, percent);
    await showPanel(page, 'schedule-section');
    await settingsReady(page);
    await page.locator('#exception-date').fill('2026-12-31');
    await page.locator('#exception-kind').selectOption('closed');
    await page.locator('#date-exception-form button[type="submit"]').click();
    await waitForScrollIdle(page);
    await settle(page);
    const look = () =>
      page.evaluate(() => {
        const box = (q) => {
          const n = document.querySelector(q);
          if (!n || n.hidden) return null;
          const b = n.getBoundingClientRect();
          return [Math.round(b.top), Math.round(b.bottom)];
        };
        const dock = document.querySelector('#schedule-dock');
        const by = (q) => {
          const n = document.querySelector(q);
          const b = n.getBoundingClientRect();
          const hit = document.elementFromPoint(
            b.x + b.width / 2,
            b.y + b.height / 2
          );
          return hit === n || n.contains(hit);
        };
        return {
          捲到: Math.round(scrollY),
          原因: box('#schedule-publish-blocked'),
          發布: box('#publish-schedule'),
          按得到: [by('#discard-schedule'), by('#publish-schedule')],
          條: box('#schedule-dock'),
          裡面還能捲: dock.scrollHeight - dock.clientHeight,
          選單上緣: Math.round(
            document
              .querySelector('#workspace-navigation')
              .getBoundingClientRect().top
          )
        };
      });
    const before = await look();
    await page.evaluate(() => {
      window.__log = [];
      const add = (w) => window.__log.push(w + ' ' + Math.round(scrollY));
      addEventListener('scroll', () => add('捲'), true);
      for (const t of ['pointerdown', 'click'])
        addEventListener(
          t,
          (e) =>
            add(
              t + ' ' + (e.target.id || e.target.textContent.trim().slice(0, 8))
            ),
          true
        );
      for (const k of ['scrollTo', 'scrollBy']) {
        const o = window[k];
        window[k] = function (...a) {
          add(
            k +
              JSON.stringify(a) +
              new Error().stack
                .split('\n')
                .slice(2, 5)
                .map((l) => l.trim().split('/').pop())
                .join('<')
          );
          return o.apply(window, a);
        };
      }
    });
    if (process.env.HAND)
      await page.locator('#publish-schedule').dispatchEvent('click');
    else await page.locator('#publish-schedule').click();
    await page.getByRole('button', { name: '發布營業時間' }).click();
    await expect(page.locator('#schedule-publish-blocked')).toContainText(
      '12/31'
    );
    await waitForScrollIdle(page);
    await settle(page);
    const after = await look();
    if (process.env.LOG)
      console.log('BAR', (await page.evaluate(() => window.__log)).join(' | '));
    await page
      .locator('#schedule-publish-blocked')
      .evaluate((n) =>
        n.scrollIntoView({ block: 'center', behavior: 'instant' })
      );
    await settle(page);
    console.log(
      'BAR',
      width,
      percent,
      JSON.stringify({
        按之前: before.捲到,
        被擋之後: after,
        腳本再捲到中間: (await look()).捲到
      })
    );
  });
