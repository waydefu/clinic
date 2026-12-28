import type { Page } from '@playwright/test';

import { FLOWS, MORE, nets, start, type Flow } from './support/lost-answer';
import { expect, test } from './support/test';
import { showAllAppointments, showPanel } from './support/workbench';

// 伺服器已經做好、回答卻沒收到（或收到讀不懂的回答）：畫面要說不確定，不能說沒做到，也不能
// 說做好了；清單立刻重讀；再按「重試」是同一把識別碼，不會做兩次。資料都是合成值。
const ALL: Record<string, Flow> = { ...FLOWS, ...MORE };
// 說「沒做到」的各種寫法；「不確定有沒有…」不算。
const DENIES =
  /(?:未(?:更新|更正|取消|改期|改回|加上|儲存|刪除|發布)|(?<!有)沒有(?:記下|拿掉|改成|存到|建立)|都未處理)/;

test.use({ viewport: { width: 1280, height: 900 } });
test.setTimeout(60_000);

const said = (page: Page) =>
  page.evaluate(() =>
    [
      ...document.querySelectorAll<HTMLElement>(
        '#status, #booking-form-status, #schedule-toolbar-status, #announcement-form-status, #booking-done'
      )
    ]
      .filter((node) => node.checkVisibility() && node.innerText.trim() !== '')
      .map((node) => node.innerText.replace(/\s+/g, ' ').trim())
      .join(' ∥ ')
  );
const idle = (page: Page) =>
  expect
    .poll(() => page.locator('[data-busy="true"]').count(), { timeout: 15_000 })
    .toBe(0);

async function send(page: Page, name: string, how: 'drop' | 'cut' | 'empty') {
  const flow = ALL[name]!;
  await start(page);
  await showPanel(page, flow.panel);
  if (flow.panel === 'appointments-section') await showAllAppointments(page);
  const net = nets.get(page)!;
  Object.assign(net, {
    lose: how,
    // 斷線：連後面的重讀也讀不到，畫面沒有別的方法知道結果。
    deadAfterLoss: how === 'drop',
    only: flow.panel === 'schedule-section' ? /publish/ : undefined
  });
  await flow.send(page);
  await expect.poll(() => net.sent.length).toBeGreaterThan(0);
  await idle(page);
  return net;
}

for (const name of Object.keys(ALL)) {
  test(`回答遺失說不確定，重試不會做兩次：${name}`, async ({ page }) => {
    const net = await send(page, name, 'drop');
    await expect.poll(() => said(page)).toContain('不確定');
    expect(await said(page)).not.toMatch(DENIES);
    net.dead = false;
    const before = net.sent.length;
    await page
      .locator('.inline-retry')
      .filter({ visible: true })
      .first()
      .click();
    const confirm = page.locator(
      '.confirm-dialog[open] .confirm-dialog-actions button'
    );
    if (/兩筆/.test(name)) await confirm.last().click();
    await expect.poll(() => net.sent.length).toBeGreaterThan(before);
    await idle(page);
    const first = net.sent[0]!;
    const again = net.sent.filter(
      (item) => item.path === first.path && item.applied
    );
    expect(again).toHaveLength(1);
  });

  for (const how of ['cut', 'empty'] as const)
    test(`回答${how === 'cut' ? '斷在一半' : '是空的'}，不說做好了：${name}`, async ({
      page
    }) => {
      const net = await send(page, name, how);
      const reads = net.gets.length;
      await expect.poll(() => said(page)).toContain('不確定');
      expect(await said(page)).not.toMatch(DENIES);
      if (flow(name).panel !== 'communications-section')
        await expect.poll(() => net.gets.length).toBeGreaterThan(reads);
    });
}

function flow(name: string) {
  return ALL[name]!;
}
