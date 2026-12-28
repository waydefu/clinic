import type { Page } from '@playwright/test';

import { SaveAnnouncementRequestSchema } from '../../packages/contracts/dist/index.js';
import { nets, start } from './support/lost-answer';
import { expect, test } from './support/test';
import { showPanel } from './support/workbench';

// 設定頁說的話要和真的結果一樣。資料都是合成值。
test.use({ viewport: { width: 1280, height: 900 } });

type Draft = { status: string; title: string; body: string; revision: number };
/** 和伺服器一樣：用真的契約解析、比版本；`lose` 是存好以後不回答，`dead` 是連讀也讀不到。 */
async function serveAnnouncement(page: Page) {
  await start(page);
  const server = {
    stored: {
      status: 'draft',
      title: '合成公告',
      body: '合成內容。',
      revision: 1
    },
    lose: false,
    dead: false,
    saves: 0,
    reads: 0,
    keys: new Map<string, Draft>()
  };
  await page.route('**/v1/announcement**', (route) => {
    if (server.dead) return route.abort('internetdisconnected');
    if (route.request().method() === 'GET') {
      server.reads += 1;
      return route.fulfill({ json: server.stored });
    }
    const parsed = SaveAnnouncementRequestSchema.safeParse(
      route.request().postDataJSON()
    );
    if (!parsed.success)
      return route.fulfill({
        status: 400,
        json: { error: { code: 'VALIDATION_FAILED' } }
      });
    const { status, title, body, expectedRevision, idempotencyKey } =
      parsed.data;
    const before = server.keys.get(idempotencyKey);
    if (before !== undefined) return route.fulfill({ json: before });
    if (expectedRevision !== server.stored.revision)
      return route.fulfill({
        status: 409,
        json: { error: { code: 'CONFLICT' } }
      });
    server.saves += 1;
    server.stored = { status, title, body, revision: expectedRevision + 1 };
    server.keys.set(idempotencyKey, server.stored);
    if (server.lose) {
      server.lose = false;
      return route.abort('connectionreset');
    }
    return route.fulfill({ json: server.stored });
  });
  await page.locator('#sync-refresh').click();
  await showPanel(page, 'communications-section');
  await expect(page.locator('#announcement-title')).toHaveValue('合成公告');
  return server;
}
const save = (page: Page) =>
  page.locator('#announcement-form button[type="submit"]').click();
const said = (page: Page) => page.locator('#announcement-form-status');

test('b 上一次存了沒收到回答，改一個字再存：不說別人改過', async ({ page }) => {
  const server = await serveAnnouncement(page);
  await page.locator('#announcement-body').fill('合成內容二。');
  server.lose = true;
  await save(page);
  await expect.poll(() => server.saves).toBe(1);
  await expect(said(page)).toBeVisible();
  await page.locator('#announcement-body').fill('合成內容三。');
  await save(page);
  await page.waitForTimeout(800);
  await expect(page.locator('#announcement-form')).not.toContainText('別人');
});

for (const [status, words] of [
  ['published', '已發布'],
  ['draft', '草稿，客人看不到']
] as const)
  test(`c 別人剛存的那一版要寫出是「${words}」`, async ({ page }) => {
    const server = await serveAnnouncement(page);
    server.stored = {
      status,
      title: '別的主管',
      body: '別的內容。',
      revision: 2
    };
    await page.locator('#announcement-body').fill('我寫的。');
    await save(page);
    await expect(page.locator('#announcement-theirs')).toBeVisible();
    await expect(page.locator('#announcement-theirs')).toContainText(words);
  });

test('d 離開再進公告頁：沒改過就換成最新的', async ({ page }) => {
  const server = await serveAnnouncement(page);
  await showPanel(page, 'overview');
  server.stored = {
    status: 'published',
    title: '隔天的公告',
    body: '隔天。',
    revision: 2
  };
  await showPanel(page, 'communications-section');
  await expect(page.locator('#announcement-title')).toHaveValue('隔天的公告');
});

test('d 離開再進公告頁：改過的留著，並列出最新那一版', async ({ page }) => {
  const server = await serveAnnouncement(page);
  await page.locator('#announcement-body').fill('我打到一半。');
  await showPanel(page, 'overview');
  const leave = page.locator('.confirm-dialog[open]');
  if (await leave.isVisible())
    await leave.locator('.confirm-dialog-actions button').first().click();
  server.stored = {
    status: 'published',
    title: '隔天的公告',
    body: '隔天。',
    revision: 2
  };
  await showPanel(page, 'overview');
  await showPanel(page, 'communications-section');
  await expect(page.locator('#announcement-body')).toHaveValue('我打到一半。');
  await expect(page.locator('#announcement-form')).toContainText('隔天的公告');
});

test('e 內容只有空白：說標題和內容都要填', async ({ page }) => {
  await serveAnnouncement(page);
  await page.locator('#announcement-body').fill('   ');
  await save(page);
  await expect(said(page)).toHaveText(
    '標題和內容都要填。不想讓客人看到，請把狀態改成草稿。'
  );
});

test('f 公告存好了沒收到回答：重讀後照實說已儲存', async ({ page }) => {
  const server = await serveAnnouncement(page);
  await page.locator('#announcement-body').fill('合成內容二。');
  server.lose = true;
  await save(page);
  await expect(said(page)).toContainText('公告已存成草稿');
});

test('f 公告存好了、連讀也讀不到：說不確定', async ({ page }) => {
  const server = await serveAnnouncement(page);
  await page.locator('#announcement-body').fill('合成內容二。');
  await page.route('**/v1/announcement', (route) => {
    server.dead = true;
    return route.abort('connectionreset');
  });
  await save(page);
  await expect(said(page)).toContainText('不確定有沒有');
  await expect(said(page)).toContainText('請按「重試」，不會做兩次。');
});

async function openSchedule(page: Page, closures: object[] = []) {
  await start(page);
  if (closures.length > 0) {
    const schedule = await page.evaluate(async () => {
      const response = await fetch('/v1/schedule');
      return response.json();
    });
    schedule.schedule.closures = closures;
    await page.route('**/v1/schedule', (route) =>
      route.fulfill({ json: schedule })
    );
    await page.locator('#sync-refresh').click();
  }
  await showPanel(page, 'schedule-section');
  await expect(page.locator('#closure-form')).toBeVisible();
}
const addHoliday = async (page: Page) => {
  await page.locator('#exception-date').fill('2030-12-31');
  await page.locator('#exception-kind').selectOption('closed');
  await page.locator('#date-exception-form button[type="submit"]').click();
};

test('f 營業時間發布了沒收到回答：重讀後照實說已發布', async ({ page }) => {
  await openSchedule(page);
  await addHoliday(page);
  Object.assign(nets.get(page)!, { lose: 'drop', only: /publish/ });
  await page.locator('#publish-schedule').click();
  await page
    .locator('.confirm-dialog[open] .confirm-dialog-actions button')
    .last()
    .click();
  await expect(page.locator('#schedule-toolbar-status')).toContainText(
    '營業時間已發布'
  );
});

test('g 手動加的和 Google 來的一模一樣，刪掉一段：看差異寫得出來', async ({
  page
}) => {
  const same = {
    date: '2030-12-30',
    startLocalTime: '13:00',
    endLocalTime: '14:00',
    reason: 'meeting'
  };
  await openSchedule(page, [
    same,
    { ...same, calendarBlockId: 'block_opaque_01' }
  ]);
  await expect(page.locator('[data-remove-closure]')).toHaveCount(2);
  const google = page
    .locator('[data-closure-row]')
    .filter({ hasText: 'Google' });
  await google.locator('[data-remove-closure]').click();
  await page
    .locator('.confirm-dialog[open] .confirm-dialog-actions button')
    .last()
    .click();
  await expect(page.locator('[data-remove-closure]')).toHaveCount(1);
  await expect(page.locator('#schedule-diff-list')).toContainText('拿掉', {
    useInnerText: false
  });
  await expect(page.locator('#schedule-diff-list')).toContainText(
    'Google 日曆'
  );
});

test('h 加一天本來就有的休診：說本來就有了', async ({ page }) => {
  await openSchedule(page);
  await addHoliday(page);
  await expect(page.locator('#date-exception-form-status')).toContainText(
    '加好了'
  );
  await addHoliday(page);
  await expect(page.locator('#date-exception-form-status')).toContainText(
    '這個時間本來就有了'
  );
});
test('h 加一段本來就有的不開放：說本來就有了', async ({ page }) => {
  await openSchedule(page);
  for (let round = 0; round < 2; round += 1) {
    await page.locator('#closure-date').fill('2030-12-30');
    await page.locator('#closure-start').fill('13:00');
    await page.locator('#closure-end').fill('14:00');
    await page.locator('#closure-form button[type="submit"]').click();
    await expect(page.locator('#closure-form-status')).toContainText(
      round === 0 ? '已加入草稿' : '這個時間本來就有了'
    );
  }
});
test('h 加一個本來就有的固定不開放時間：說本來就有了', async ({ page }) => {
  await openSchedule(page);
  await page.locator('#blocked-initial').fill('13:00');
  await page
    .locator('form[data-blocked-kind="initial"] button[type="submit"]')
    .click();
  await expect(page.locator('#blocked-times-form-status')).toContainText(
    '這個時間本來就有了'
  );
});

test('h 同一段不開放、只換原因：說換掉了，不說加好了', async ({ page }) => {
  await openSchedule(page);
  for (const reason of ['meeting', 'leave']) {
    await page.locator('#closure-date').fill('2030-12-30');
    await page.locator('#closure-start').fill('15:00');
    await page.locator('#closure-end').fill('17:30');
    await page.locator('#closure-reason').selectOption(reason);
    await page.locator('#closure-form button[type="submit"]').click();
    await expect(page.locator('[data-closure-row]')).toContainText(
      reason === 'meeting' ? '會議' : '休假'
    );
  }
  // 只差原因：不先跳確認框。
  await expect(page.locator('.confirm-dialog[open]')).toHaveCount(0);
  await expect(page.locator('[data-remove-closure]')).toHaveCount(1);
  await expect(page.locator('#closure-form-status')).toHaveText(
    /^12月30日（一）15:00–17:30 ?原本的「會議」已換成「休假」，還沒發布。$/
  );
});
