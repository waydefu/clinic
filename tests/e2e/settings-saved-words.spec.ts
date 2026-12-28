import type { Page } from '@playwright/test';

import { SaveAnnouncementRequestSchema } from '../../packages/contracts/dist/index.js';
import { nets, start } from './support/lost-answer';
import { expect, test } from './support/test';
import { showPanel } from './support/workbench';

// 設定頁存好以後說的話要和真的結果一樣。資料都是合成值。
test.use({ viewport: { width: 1280, height: 900 } });

for (const [what, title, body] of [
  ['內容最後多按一次換行', '合成公告二', '合成內容二。\n'],
  ['標題尾端有空白', '合成公告二 ', '合成內容二。']
] as const)
  test(`公告${what}：存一次就說已儲存`, async ({ page }) => {
    await start(page);
    let stored = {
      status: 'draft',
      title: '合成公告',
      body: '合成內容。',
      revision: 1
    };
    let saves = 0;
    // 和伺服器一樣用真的契約解析：頭尾空白會被拿掉。
    await page.route('**/v1/announcement**', (route) => {
      if (route.request().method() === 'GET')
        return route.fulfill({ json: stored });
      const { status, title, body } = SaveAnnouncementRequestSchema.parse(
        route.request().postDataJSON()
      );
      saves += 1;
      stored = { status, title, body, revision: stored.revision + 1 };
      return route.fulfill({ json: stored });
    });
    await page.locator('#sync-refresh').click();
    await showPanel(page, 'communications-section');
    await expect(page.locator('#announcement-title')).toHaveValue('合成公告');
    await page.locator('#announcement-status').selectOption('published');
    await page.locator('#announcement-title').fill(title);
    await page.locator('#announcement-body').fill(body);
    await page.locator('#announcement-form button[type="submit"]').click();
    await expect.poll(() => saves).toBe(1);
    await expect(page.locator('#announcement-form-status')).toContainText(
      '公告已儲存'
    );
  });

const days = (page: Page) =>
  page
    .locator('[data-remove-exception]')
    .evaluateAll((nodes) =>
      nodes.map((node) => (node as HTMLElement).dataset['removeException'])
    );
async function addClosed(page: Page, date: string) {
  await page.locator('#exception-date').fill(date);
  await page.locator('#exception-kind').selectOption('closed');
  await page.locator('#date-exception-form button[type="submit"]').click();
  await expect(page.locator('#date-exception-form-status')).toBeVisible();
}

test('同一台電腦兩個分頁都加休診：先加的那一天不會不見又沒有說', async ({
  page
}) => {
  await start(page);
  await showPanel(page, 'schedule-section');
  const other = await page.context().newPage();
  await start(other);
  await showPanel(other, 'schedule-section');
  await addClosed(page, '2030-12-31');
  await addClosed(other, '2030-12-30');
  const words = await other.locator('#date-exception-form-status').innerText();
  await page.locator('#sync-refresh').click();
  await expect
    .poll(() => days(page))
    .toContain('2030-12-30')
    .catch(() => {});
  // 兩天都在，或後加的那一個分頁說了「另一個分頁改過」；兩樣都沒有就是默默不見。
  const kept = (await days(page)).includes('2030-12-31');
  expect(kept || words.includes('另一個分頁')).toBe(true);
});

test('刪一段營業時間時網路斷了：草稿其實改了，不說沒刪', async ({ page }) => {
  await start(page);
  await showPanel(page, 'schedule-section');
  const drafted = () =>
    page.evaluate(
      () =>
        Object.values({ ...window.localStorage })
          .map((text) => {
            try {
              return JSON.parse(text)?.scheduleMeta?.draftEdited;
            } catch {
              return undefined;
            }
          })
          .find((value) => value !== undefined) === true
    );
  const box = page.locator('[data-remove-weekly]').first();
  await expect(box).toBeVisible();
  nets.get(page)!.dead = true;
  await box.click();
  await page
    .locator('.confirm-dialog[open] .confirm-dialog-actions button')
    .last()
    .click();
  await expect(page.locator('#status')).toBeVisible();
  const said = await page.locator('#status').innerText();
  // 說沒刪就真的沒刪；刪了就不能說沒刪。
  expect({
    saysNot: said.includes('未刪除'),
    drafted: await drafted()
  }).toEqual({ saysNot: false, drafted: true });
});
