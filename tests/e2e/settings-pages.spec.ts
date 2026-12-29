import type { Locator, Page } from '@playwright/test';
import { expect, test } from './support/test';

import { serve, visit } from './support/followup.js';
import { ownFace } from './support/ink.js';
import {
  STORAGE_KEY,
  login,
  settingsReady,
  showPanel
} from './support/workbench.js';
import { initialState } from '../../apps/web/public/modules/state-schema.js';
import { doubleText, settle } from './support/text-size.js';

// 設定各頁的新版面：膠囊新增與刪除、390 與 320×200% 文字不跑出自己的框。

/**
 * 沒存成的那一句，頂端和欄位旁邊哪一處現在看得到：在畫面裡、頭尾都沒有被別的東西蓋住。一處都
 * 沒有，就是失敗了而畫面沒說。字比框長、要在框裡往下捲的（有箭頭），寫明「還有」。
 */
const whereSaid = async (beside: Locator) => {
  await settle(beside.page());
  const seen: string[] = [];
  for (const [name, line] of [
    ['頂端', beside.page().locator('#status')],
    ['旁邊', beside]
  ] as const) {
    const how = await line.evaluate((node) => {
      const { left, top, right, bottom, height } = node.getBoundingClientRect();
      const hit = (y: number) =>
        node.contains(document.elementFromPoint((left + right) / 2, y));
      if (
        height <= 2 ||
        top < 0 ||
        bottom > innerHeight ||
        !hit(top + 2) ||
        !hit(bottom - 2)
      )
        return undefined;
      return node.hasAttribute('data-more') ? '（還有）' : '';
    });
    if (how !== undefined) seen.push(name + how);
  }
  return seen;
};
/** 至少一處整句看得到。 */
const wholeSeen = async (beside: Locator) =>
  (await whereSaid(beside)).filter((where) => !where.endsWith('（還有）'));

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

test('選到的星期與分類是淺底加勾，不和主要按鈕用同一個漸層', async ({
  page
}) => {
  await login(page);
  const look = (chip: Locator) =>
    Promise.all([
      chip.evaluate(ownFace),
      chip.evaluate((node) => getComputedStyle(node, '::before').content)
    ]);
  await page.goto('/staff#schedule-section');
  await settingsReady(page);
  const day = page.locator('#schedule-section .weekday-picker .st-chip').nth(3);
  await day.click();
  await expect(day.locator('input')).toBeChecked();
  expect(await look(day)).toEqual(['none', '""']);
  await showPanel(page, 'audit-section');
  await settingsReady(page);
  expect(
    await look(page.locator('#audit-filter [aria-pressed="true"]'))
  ).toEqual(['none', '""']);
  expect(
    await look(page.locator('#audit-filter [aria-pressed="false"]').first())
  ).toEqual(['none', 'none']);
});

// 上午蜜黃、下午葉綠、晚上霧藍，和本週頁、今天頁同一套分界（12:00、17:00）。
for (const width of [320, 390, 1280])
  test(`每週橫條照實際鐘點上色，鐘點對齊格線（${width}px）`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await login(page);
    await page.goto('/staff#schedule-section');
    await settingsReady(page);
    const week = page.locator('#schedule-weekly .st-week');
    const hours = await week.locator('.st-hours').evaluate((row) => {
      const track = row
        .closest('.st-week')!
        .querySelector('.st-track')!
        .getBoundingClientRect();
      const shown = [...row.querySelectorAll('span')].filter(
        (label) => label.getClientRects().length > 0
      );
      return shown.map((label) => {
        const { left, right, width: wide } = label.getBoundingClientRect();
        return {
          hour: Number(label.textContent),
          left,
          right,
          // 這個鐘點在 9:00–21:00 的軸上該在哪裡。
          off:
            left +
            wide / 2 -
            (track.left + ((Number(label.textContent) - 9) / 12) * track.width)
        };
      });
    });
    expect(hours.length).toBeGreaterThanOrEqual(3);
    expect(hours.map(({ hour }) => hour)).toContain(12);
    for (const [index, label] of hours.entries()) {
      expect(Math.abs(label.off)).toBeLessThanOrEqual(1.5);
      if (index > 0)
        expect(label.left - hours[index - 1]!.right).toBeGreaterThanOrEqual(8);
    }

    // 橫條真正畫出來的顏色，和三個時段的淡彩比：最接近哪一種。
    const wed = week.getByRole('button', { name: '改週三 12:00–20:00' });
    const sat = week.getByRole('button', { name: '改週六 10:00–18:00' });
    await wed.scrollIntoViewIfNeeded();
    const paints = async (bar: Locator, from: number, to: number) => {
      const area = (await bar.boundingBox())!;
      const shot = await page.screenshot({ clip: area });
      return page.evaluate(
        async ([source, start, end]) => {
          const image = await createImageBitmap(
            new Blob([Uint8Array.from(atob(source), (c) => c.charCodeAt(0))])
          );
          const context = new OffscreenCanvas(
            image.width,
            image.height
          ).getContext('2d')!;
          context.drawImage(image, 0, 0);
          const root = getComputedStyle(document.documentElement);
          const tints = ['honey', 'leaf', 'mist'].flatMap((name) =>
            ['1', '2'].map((step) => {
              // 淡彩是十六進位色：在另一塊畫布上畫一點，再讀回來。
              const dot = new OffscreenCanvas(1, 1).getContext('2d')!;
              dot.fillStyle = root
                .getPropertyValue(`--tint-${name}-${step}`)
                .trim();
              dot.fillRect(0, 0, 1, 1);
              const rgb = [...dot.getImageData(0, 0, 1, 1).data];
              return { name, rgb };
            })
          );
          const at = (hour: number) => {
            const x = Math.min(
              image.width - 3,
              Math.max(2, ((hour - start) / (end - start)) * image.width)
            );
            // 條的下緣：避開中間的時間字。
            const [r, g, b] = context.getImageData(
              x,
              image.height - 4,
              1,
              1
            ).data;
            return tints
              .map(({ name, rgb }) => ({
                name,
                far: Math.hypot(rgb[0]! - r!, rgb[1]! - g!, rgb[2]! - b!)
              }))
              .sort((one, two) => one.far - two.far)[0]!.name;
          };
          return [10.5, 11.5, 12.2, 13, 16.5, 17.5, 19.5]
            .filter((hour) => hour > start && hour < end)
            .map((hour) => `${hour} ${at(hour)}`);
        },
        [shot.toString('base64'), from, to] as const
      );
    };
    expect(await paints(wed, 12, 20)).toEqual([
      '12.2 leaf',
      '13 leaf',
      '16.5 leaf',
      '17.5 mist',
      '19.5 mist'
    ]);
    expect(await paints(sat, 10, 18)).toEqual([
      '10.5 honey',
      '11.5 honey',
      '12.2 leaf',
      '13 leaf',
      '16.5 leaf',
      '17.5 mist'
    ]);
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

test('文字放大 200% 時，不開放時段的「加入」不拆成兩行', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);
  await page.goto('/staff#schedule-section');
  await settingsReady(page);
  await doubleText(page);
  const lines = await page
    .locator('#blocked-times-form button[type="submit"]')
    .evaluateAll((all) =>
      all.map((button) => {
        const text = document.createRange();
        text.selectNodeContents(button);
        return new Set([...text.getClientRects()].map((box) => box.top)).size;
      })
    );
  expect(lines).toEqual([1, 1]);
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
    // 和已經有的時段重疊：說是週幾，不只說「不可重疊」。
    await page.locator('label:has(#weekday-3)').click();
    await submit.click();
    await expect(status).toContainText(
      '還沒加入：週三已經有和 12:00–20:00 重疊的時段。'
    );
    await page.locator('label:has(#weekday-3)').click();
    await page.locator('label:has(#weekday-1)').click();
    await page.locator('#weekly-start').fill('09:00');
    await page.locator('#weekly-end').fill('11:00');
    await submit.click();
    await expect(status).toContainText('週一 09:00–11:00 加好了，還沒發布。');
    await expect(page.locator('#weekly-form input:checked')).toHaveCount(0);
    await expect(page.locator('#schedule-dock')).toBeVisible();
    await page.locator('#discard-schedule').click();
    await page
      .locator('.confirm-dialog')
      .getByRole('button', { name: '捨棄草稿' })
      .click();
    await expect(page.locator('#schedule-dock')).toBeHidden();
  });

  for (const width of [320, 1280])
    test(`按已經有的時段就能改時間，不用刪掉再加（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await login(page);
      await page.goto('/staff#schedule-section');
      await settingsReady(page);
      const bar = (hours: string) =>
        page.getByRole('button', { name: `改週三 ${hours}`, exact: true });
      const start = page.locator('#weekly-start');
      const status = page.locator('#weekly-form-status');
      const save = page.getByRole('button', { name: '改成這個時間' });
      expect((await bar('12:00–20:00').boundingBox())!.height).toBeGreaterThan(
        43.9
      );
      // 先不改：什麼都沒動，表單變回「加入」。
      await bar('12:00–20:00').click();
      await expect(start).toBeFocused();
      await expect(start).toHaveValue('12:00');
      await expect(page.locator('#weekly-end')).toHaveValue('20:00');
      await expect(page.locator('#weekday-3')).toBeHidden();
      if (width === 1280)
        // 「改週三 …」和時間欄同一列，字要對齊。
        expect(
          await page.evaluate(() => {
            const middle = (box: DOMRect) => box.top + box.height / 2;
            const text = document.createRange();
            text.selectNodeContents(
              document.querySelector('#weekly-edit-what')!
            );
            return Math.abs(
              middle(text.getBoundingClientRect()) -
                middle(
                  document
                    .querySelector('#weekly-start')!
                    .getBoundingClientRect()
                )
            );
          })
        ).toBeLessThan(2);
      // 「先不改」在前、「改成這個時間」在後；文字兩倍也不超出畫面。
      await doubleText(page);
      const [leave, run] = [
        (await page.getByRole('button', { name: '先不改' }).boundingBox())!,
        (await save.boundingBox())!
      ];
      expect(run.x + run.width).toBeLessThanOrEqual(width);
      expect(
        run.x >= leave.x + leave.width || run.y >= leave.y + leave.height
      ).toBe(true);
      await doubleText(page, 100);
      await page.getByRole('button', { name: '先不改' }).click();
      await expect(bar('12:00–20:00')).toBeFocused();
      await expect(page.locator('#weekday-3')).toBeVisible();
      await expect(page.locator('#schedule-dock')).toBeHidden();
      // 結束比開始早：說清楚，不送。
      await bar('12:00–20:00').click();
      await page.locator('#weekly-end').fill('11:00');
      await save.click();
      await expect(status).toContainText('還沒改：結束時間要晚於開始時間。');
      await page.locator('#weekly-end').fill('19:00');
      await save.click();
      await expect(status).toContainText('週三改成 12:00–19:00 了，還沒發布。');
      await expect(status).toBeVisible();
      await expect(bar('12:00–19:00')).toBeFocused();
      await expect(bar('12:00–20:00')).toHaveCount(0);
      await expect(page.locator('#schedule-dock')).toBeVisible();
      await expect(
        page.locator('#weekly-form button[type="submit"]')
      ).toHaveText('加入');
    });

  test('改時段改到一半按「先不改」：紅字一起收掉；那一天沒有時段了，焦點回到標題', async ({
    page
  }) => {
    await login(page);
    await page.goto('/staff#schedule-section');
    await settingsReady(page);
    const status = page.locator('#weekly-form-status');
    const leave = page.getByRole('button', { name: '先不改' });
    const bar = page.getByRole('button', {
      name: '改週三 12:00–20:00',
      exact: true
    });
    await bar.click();
    await page.locator('#weekly-end').fill('11:00');
    await page.getByRole('button', { name: '改成這個時間' }).click();
    await expect(status).toContainText('還沒改：結束時間要晚於開始時間。');
    await leave.click();
    await expect(page.locator('#weekly-form button[type="submit"]')).toHaveText(
      '加入'
    );
    await expect(status).toBeHidden();
    await expect(page.locator('#status')).toBeEmpty();
    await expect(bar).toBeFocused();

    // 正在改的那一段被刪掉，那天沒有別段。
    await bar.click();
    await page
      .getByRole('button', { name: '刪除週三 12:00–20:00', exact: true })
      .click();
    await page
      .locator('.confirm-dialog')
      .getByRole('button', { name: /刪除/ })
      .click();
    await expect(bar).toHaveCount(0);
    await leave.focus();
    await page.keyboard.press('Enter');
    const title = page.getByRole('heading', { name: '每週固定時段' });
    await expect(title).toBeFocused();
    // 標題不是可以按的東西，用鍵盤也不畫框。
    expect(
      await title.evaluate((node) => {
        const { boxShadow, outlineStyle } = getComputedStyle(node);
        return [node.matches(':focus-visible'), outlineStyle, boxShadow];
      })
    ).toEqual([true, 'none', 'none']);
  });

  test('改時段出現紅字，不按「先不改」直接改另一段：上下兩句都收掉；別的訊息留著', async ({
    page
  }) => {
    await login(page);
    await page.goto('/staff#schedule-section');
    await settingsReady(page);
    const said = page.locator('#weekly-form-status');
    const top = page.locator('#status');
    const change = async (name: string) => {
      await page.getByRole('button', { name, exact: true }).click();
      await expect(
        page.getByRole('button', { name: '改成這個時間' })
      ).toBeVisible();
    };
    const wrong = async () => {
      await page.locator('#weekly-end').fill('11:00');
      await page.getByRole('button', { name: '改成這個時間' }).click();
      await expect(said).toContainText('還沒改：結束時間要晚於開始時間。');
    };
    await change('改週三 12:00–20:00');
    await wrong();
    await expect(top).toContainText('還沒改：結束時間要晚於開始時間。');
    await change('改週四 12:00–20:00');
    await expect(said).toBeHidden();
    await expect(top).toBeEmpty();

    // 最上面已經換成別件事的訊息：只收掉表單旁邊那一句。
    await wrong();
    await top.evaluate((node) => {
      node.textContent = '目前沒有網路。';
    });
    await change('改週三 12:00–20:00');
    await expect(said).toBeHidden();
    await expect(top).toHaveText('目前沒有網路。');
  });

  test('按「先不改」只收掉改時段的那一句，頁面最上面別的訊息留著', async ({
    page
  }) => {
    await login(page);
    await page.goto('/staff#schedule-section');
    await settingsReady(page);
    const said = page.locator('#weekly-form-status');
    await page
      .getByRole('button', { name: '改週三 12:00–20:00', exact: true })
      .click();
    await page.locator('#weekly-end').fill('11:00');
    await page.getByRole('button', { name: '改成這個時間' }).click();
    await expect(said).toBeVisible();
    // 紅字還在的時候，最上面換成別件事的訊息。
    await page.locator('#status').evaluate((node) => {
      node.textContent = '目前沒有網路。';
    });
    await page.getByRole('button', { name: '先不改' }).click();
    await expect(said).toBeHidden();
    await expect(page.locator('#status')).toHaveText('目前沒有網路。');
  });

  test('時間沒改就按「改成這個時間」：收起表單，不說改好了，也沒有東西要發布', async ({
    page
  }) => {
    await login(page);
    await page.goto('/staff#schedule-section');
    await settingsReady(page);
    const bar = page.getByRole('button', {
      name: '改週三 12:00–20:00',
      exact: true
    });
    await bar.click();
    await page.getByRole('button', { name: '改成這個時間' }).click();
    await expect(bar).toBeFocused();
    await expect(page.locator('#weekly-form button[type="submit"]')).toHaveText(
      '加入'
    );
    await expect(page.locator('#weekly-form-status')).toBeHidden();
    await expect(page.locator('#schedule-dock')).toBeHidden();
    await expect(page.locator('#status')).toBeEmpty();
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
    // 換掉之前先問：寫出原本是什麼、要換成什麼。
    const ask = page.locator('.confirm-dialog[open]');
    await expect(ask).toContainText(
      '12月29日（日）原本是加開 10:00–12:00，要換成加開 14:00–17:00 嗎？'
    );
    // 按取消：清單不變，填好的也還在。
    await ask.getByRole('button', { name: '取消', exact: true }).click();
    await expect(ask).toBeHidden();
    await expect(status).toContainText('這一天加好了，還沒發布。');
    await expect(page.locator('#schedule-diff-list')).toContainText(
      '加開 10:00–12:00'
    );
    await expect(page.locator('#exception-date')).toHaveValue('2030-12-29');
    await expect(page.locator('#exception-kind')).toHaveValue('extra_open');
    await expect(page.locator('#exception-start')).toHaveValue('14:00');
    await expect(page.locator('#exception-end')).toHaveValue('17:00');
    await submit.click();
    await ask.getByRole('button', { name: '換成新的' }).click();
    await expect(status).toContainText(
      '12月29日（日）原本的「加開 10:00–12:00」已換成「加開 14:00–17:00」，還沒發布。'
    );
    // 內容完全一樣就不用問。
    await submit.click();
    await expect(status).toContainText('這一天加好了，還沒發布。');
    await expect(ask).toBeHidden();
    // 加開換成休診也要問。
    await page.locator('#exception-kind').selectOption('closed');
    await submit.click();
    await expect(ask).toContainText(
      '12月29日（日）原本是加開 14:00–17:00，要換成休診嗎？'
    );
    await ask.getByRole('button', { name: '取消', exact: true }).click();

    await page.locator('#closure-date').fill('2030-12-30');
    await page.locator('#closure-start').fill('13:00');
    await page.locator('#closure-end').fill('14:00');
    await page.locator('#closure-reason').selectOption('meeting');
    await page.locator('#closure-form button[type="submit"]').click();
    await expect(page.locator('#schedule-diff-list')).toContainText(
      '12月30日（一） 13:00–14:00 不開放（會議）'
    );
  });

  for (const [width, doubled] of [
    [320, false],
    [390, true],
    [1280, false]
  ] as const)
    test(`確認框：放棄在左（上下排時在上）、執行在右（在下），Tab 順序一樣（${width}px${doubled ? '，文字兩倍' : ''}）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await login(page);
      await page.goto('/staff#schedule-section');
      await settingsReady(page);
      if (doubled) await doubleText(page);
      await page.locator('[data-remove-weekly="3:0"]').click();
      const buttons = page.locator('.confirm-dialog-actions button');
      await expect(buttons).toHaveCount(2);
      await expect(buttons.last()).toHaveText('刪除');
      const [leave, run] = [
        (await buttons.first().boundingBox())!,
        (await buttons.last().boundingBox())!
      ];
      expect(
        run.x >= leave.x + leave.width || run.y >= leave.y + leave.height
      ).toBe(true);
      // 一打開停在放棄鍵，下一站才是執行鍵。
      await expect(buttons.first()).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(buttons.last()).toBeFocused();
    });

  // #864 r1-web-8
  test('發布被擋之後又改一段、但沒存成：擋下發布的原因還在；存成了才拿掉', async ({
    page
  }) => {
    await serve(page);
    await page.route('**/v1/schedule/publish', (route) =>
      route.fulfill({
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
    await showPanel(page, 'schedule-section');
    await settingsReady(page);
    const add = page.locator('#date-exception-form button[type="submit"]');
    await page.locator('#exception-date').fill('2030-12-31');
    await page.locator('#exception-kind').selectOption('closed');
    await add.click();
    await page.locator('#publish-schedule').click();
    await page.getByRole('button', { name: '發布營業時間' }).click();
    const blocked = page.locator('#schedule-publish-blocked');
    await expect(blocked).toContainText('12/31 14:00');

    // 時間填反，存不進去。
    await page.locator('#exception-date').fill('2030-12-30');
    await page.locator('#exception-kind').selectOption('extra_open');
    await page.locator('#exception-start').fill('15:00');
    await page.locator('#exception-end').fill('14:00');
    await add.click();
    await expect(page.locator('#date-exception-form-status')).toContainText(
      '還沒加入：結束時間要晚於開始時間。'
    );
    // 換頁再回來會重畫。
    await showPanel(page, 'overview');
    await showPanel(page, 'schedule-section');
    await expect(blocked).toContainText('12/31 14:00');

    await page.locator('#exception-end').fill('16:00');
    await add.click();
    await expect(page.locator('#date-exception-form-status')).toContainText(
      '這一天加好了'
    );
    await expect(blocked).toBeHidden();
  });

  // 同一件事只看得到一次、只唸一次；藏起來的是頂端的那一句，不是「還被擋著的這段時間」。
  test.describe('發布被擋的那一句', () => {
    const SERVER =
      '有 1 筆預約落在要關閉的時段（12/31 14:00），已到診的請先按完成，其他請先改期或取消。';
    const SAID = `還不能發布：${SERVER}`;
    const spaced = (text: string) => text.replaceAll('\u00a0', ' ').trim();
    async function open(page: Page, width: number, percent = 100) {
      await page.setViewportSize({ width, height: 844 });
      const answers = { offline: false };
      await serve(page, {
        rows: [
          visit('appointment_a', {
            status: 'confirmed',
            startsAt: '2030-10-16T06:00:00.000Z',
            endsAt: '2030-10-16T06:30:00.000Z'
          })
        ]
      });
      await page.route('**/v1/schedule/publish', (route) =>
        answers.offline
          ? route.abort()
          : route.fulfill({
              status: 409,
              json: {
                error: {
                  code: 'CONFLICT',
                  reason: 'SCHEDULE_ORPHANS_APPOINTMENTS',
                  message: SERVER
                }
              }
            })
      );
      await page.clock.setFixedTime(new Date('2030-10-16T14:00:00+08:00'));
      await login(page, 'admin', {
        fresh: true,
        path: '/staff?internalTestBooking=1'
      });
      await showPanel(page, 'schedule-section');
      await settingsReady(page);
      await page.locator('#exception-date').fill('2030-12-31');
      await page.locator('#exception-kind').selectOption('closed');
      await page.locator('#date-exception-form button[type="submit"]').click();
      await expect(page.locator('#publish-schedule')).toBeEnabled();
      if (percent > 100) await doubleText(page, percent);
      await settle(page);
      return answers;
    }
    /** 用真的滑鼠座標按：locator.click() 會自己先捲，看不出是不是頁面在跳。 */
    const publishAt = async (page: Page) => {
      const box = (await page.locator('#publish-schedule').boundingBox())!;
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await page.getByRole('button', { name: '發布營業時間' }).click();
    };
    const publish = async (page: Page) => {
      await publishAt(page);
      await expect(page.locator('#publish-schedule')).toBeEnabled();
    };
    const blocked = (page: Page) => page.locator('#schedule-publish-blocked');
    const beside = (page: Page) => page.locator('#schedule-toolbar-status');
    const top = (page: Page) => page.locator('#status');
    /** 頂端的訊息看得到（不是縮成只給報讀的 1px）。 */
    const topShown = async (page: Page) =>
      ((await top(page).boundingBox())?.height ?? 0) > 1;

    for (const [width, percent] of [
      [1280, 100],
      [390, 100],
      [1280, 200],
      [390, 200]
    ] as const)
      for (const place of ['在中間', '捲到底'] as const)
        test(`只看得到一次、只唸一次，「發布」不離開原來的位置（${width}px，文字 ${percent}%，${place}）`, async ({
          page
        }) => {
          await open(page, width, percent);
          await page.evaluate(
            (down) => window.scrollTo(0, down),
            place === '捲到底' ? 1e6 : 300
          );
          await settle(page);
          const button = page.locator('#publish-schedule');
          const seen = page.locator('#weekly-form');
          const before = [await button.boundingBox(), await seen.boundingBox()];
          await publish(page);
          await expect(blocked(page)).toBeVisible();
          await settle(page);
          expect(spaced(await blocked(page).innerText())).toBe(SAID);
          await expect(beside(page)).toBeHidden();
          expect(await topShown(page)).toBe(false);
          // 唸得到的地方只有一個有這句話。
          const live = page
            .locator('[aria-live], [role="alert"], [role="status"]')
            .filter({ hasText: '已到診的請先按完成' });
          await expect(live).toHaveCount(1);
          await expect(top(page)).toContainText('已到診的請先按完成');
          await expect(button).toBeFocused();
          const after = [await button.boundingBox(), await seen.boundingBox()];
          expect(Math.abs(after[0]!.x - before[0]!.x)).toBeLessThanOrEqual(1);
          expect(
            Math.abs(
              after[0]!.y + after[0]!.height - before[0]!.y - before[0]!.height
            )
          ).toBeLessThanOrEqual(1);
          if (place === '在中間')
            expect(Math.abs(after[1]!.y - before[1]!.y)).toBeLessThanOrEqual(1);
        });

    for (const width of [320, 390])
      test(`文字放大兩倍，條要在裡面捲：看得出還有字，兩顆按鈕一直按得到（${width}px）`, async ({
        page
      }) => {
        await open(page, width, 200);
        await publish(page);
        await expect(blocked(page)).toBeVisible();
        await settle(page);
        const dock = page.locator('#schedule-dock');
        const more = () =>
          dock
            .locator('.st-dock-actions')
            .evaluate(
              (node) => getComputedStyle(node, '::before').content !== 'none'
            );
        /** 中間真的按得到，沒有被別的東西（底部選單、黏著的按鈕）蓋住。 */
        const hit = (target: Locator) =>
          target.evaluate((node) => {
            const { x, y, width, height } = node.getBoundingClientRect();
            const at = document.elementFromPoint(x + width / 2, y + height / 2);
            return at !== null && node.contains(at);
          });
        const discard = page.locator('#discard-schedule');
        const send = page.locator('#publish-schedule');
        const difference = dock.locator('#schedule-diff > summary');
        // 原因從第一個字開始看；下面還有，最後一行淡掉。
        expect(await dock.evaluate((node) => node.scrollTop)).toBe(0);
        expect(await more()).toBe(true);
        expect([await hit(discard), await hit(send)]).toEqual([true, true]);
        // 手指在條裡面往下捲：看得到「看差異」，淡掉的那一段收起來。
        const area = (await dock.boundingBox())!;
        await page.mouse.move(area.x + area.width / 2, area.y + 60);
        await page.mouse.wheel(0, 2000);
        await expect.poll(more).toBe(false);
        expect(await hit(difference)).toBe(true);
        expect([await hit(discard), await hit(send)]).toEqual([true, true]);
        // 鍵盤：從頭走一次，三顆都停得到，停到的那一顆不被蓋住。
        await dock.evaluate((node) => (node.scrollTop = 0));
        await difference.focus();
        await expect.poll(() => hit(difference)).toBe(true);
        await page.keyboard.press('Tab');
        await expect(discard).toBeFocused();
        expect(await hit(discard)).toBe(true);
        await page.keyboard.press('Tab');
        await expect(send).toBeFocused();
        expect(await hit(send)).toBe(true);
      });

    test('一般字級：條放得下，沒有淡掉的那一段', async ({ page }) => {
      await open(page, 320);
      await publish(page);
      await expect(blocked(page)).toBeVisible();
      await settle(page);
      await expect(page.locator('#schedule-dock')).not.toHaveAttribute(
        'data-more'
      );
    });

    /** 記號自己一欄：每一行的左緣都一樣，記號那一欄至少一個字寬。 */
    const aligned = async (box: Locator) => {
      const { lines, edge, size } = await box.evaluate((node) => {
        const range = document.createRange();
        const left = new Map<number, number>();
        const walk = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
        while (walk.nextNode()) {
          const text = walk.currentNode as Text;
          if (text.parentElement!.closest('button')) continue;
          for (let at = 0; at < text.length; at += 1) {
            range.setStart(text, at);
            range.setEnd(text, at + 1);
            for (const one of range.getClientRects()) {
              if (!one.width) continue;
              const line = Math.round(one.bottom / 8);
              left.set(line, Math.min(left.get(line) ?? 1e9, one.left));
            }
          }
        }
        return {
          lines: [...left.values()],
          edge: node.getBoundingClientRect().left,
          size: Number.parseFloat(getComputedStyle(node).fontSize)
        };
      });
      expect(lines.length).toBeGreaterThan(1);
      for (const left of lines)
        expect(Math.abs(left - lines[0]!)).toBeLessThanOrEqual(1);
      // 記號那一欄至少一個字寬。
      expect(lines[0]! - edge).toBeGreaterThan(size);
    };

    for (const [width, percent] of [
      [320, 100],
      [390, 200],
      [1280, 200]
    ] as const)
      test(`「還沒加入」、公告讀不到：驚嘆號自己一欄，每一行都對齊（${width}px，文字 ${percent}%）`, async ({
        page
      }) => {
        await open(page, width, percent);
        const wrong = page.locator('#date-exception-form-status');
        await page.locator('#exception-kind').selectOption('extra_open');
        await page.locator('#exception-start').fill('15:00');
        await page.locator('#exception-end').fill('14:00');
        await page
          .locator('#date-exception-form button[type="submit"]')
          .click();
        await expect(wrong).toContainText('還沒加入');
        // 寬的時候一行放得下：把那一格收窄，才看得到第二行。
        await wrong.evaluate((node) => (node.style.width = '9em'));
        await aligned(wrong);
        await page.route('**/v1/announcement**', (route) =>
          route.fulfill({ status: 503, json: {} })
        );
        await showPanel(page, 'communications-section');
        const unread = page.locator('#announcement-form-status');
        await expect(unread).toContainText('公告暫時讀不到');
        await unread.evaluate((node) => (node.style.width = '9em'));
        await aligned(unread);
      });

    // 伺服器因為別的原因不收（例如另一位主管剛發布過）：和被預約擋住同一種做法。
    const TAKEN = '營業時間剛被別人更新，請重新整理後再發布。';
    const refuse = (page: Page) =>
      page.route('**/v1/schedule/publish', (route) =>
        route.fulfill({
          status: 409,
          json: { error: { code: 'CONFLICT', message: TAKEN } }
        })
      );
    for (const [width, percent] of [
      [320, 100],
      [390, 100],
      [390, 200],
      [1280, 100]
    ] as const)
      test(`別的原因沒發布：只看得到底部那一塊，頂端只給報讀（${width}px，文字 ${percent}%）`, async ({
        page
      }) => {
        await open(page, width, percent);
        await refuse(page);
        await publish(page);
        await expect(blocked(page)).toBeVisible();
        expect(spaced(await blocked(page).innerText())).toBe(
          `未發布：${TAKEN}`
        );
        await expect(beside(page)).toBeHidden();
        expect(await topShown(page)).toBe(false);
        await expect(top(page)).toContainText(TAKEN);
        await expect(
          page
            .locator('[aria-live], [role="alert"], [role="status"]')
            .filter({ hasText: TAKEN })
        ).toHaveCount(1);
        await expect(page.locator('#publish-schedule')).toBeFocused();
      });

    test('別的原因沒發布：換頁再回來還看得到；改了內容才收掉，再按照常寫；下一句照常看得到', async ({
      page
    }) => {
      await open(page, 390);
      await refuse(page);
      await publish(page);
      await showPanel(page, 'overview');
      await showPanel(page, 'schedule-section');
      await expect(blocked(page)).toContainText(TAKEN);
      await expect(blocked(page)).toBeVisible();
      await page.locator('#exception-date').fill('2030-12-30');
      await page.locator('#date-exception-form button[type="submit"]').click();
      const added = page.locator('#date-exception-form-status');
      await expect(added).toContainText('這一天加好了');
      await expect(blocked(page)).toBeHidden();
      await expect(top(page)).toContainText('這一天加好了');
      expect(await topShown(page)).toBe(true);
      await publish(page);
      await expect(blocked(page)).toContainText(TAKEN);
      await expect(blocked(page)).toBeVisible();
      expect(await topShown(page)).toBe(false);
    });

    /** 按「發布」以後，讀到的都是別人發布的新版；以前還是原本那一版，草稿才不會先被換掉。 */
    const takenByOthers = async (page: Page) => {
      const schedule = structuredClone(initialState().schedule);
      let taken = false;
      page.on('request', (request) => {
        if (request.url().endsWith('/v1/schedule/publish')) taken = true;
      });
      await page.route('**/v1/schedule', (route) =>
        !taken
          ? route.fallback()
          : route.fulfill({
              json: {
                publishedVersion: 99,
                publishedAt: '2030-10-16T05:00:00.000Z',
                schedule
              }
            })
      );
    };
    const REPLACED = '別人先發布了新版，你剛才改的沒有留下，請重新修改。';
    for (const [width, percent] of [
      [390, 100],
      [320, 200],
      [1280, 100]
    ] as const)
      test(`別人先發布了新版，草稿換掉了：說剛才改的沒有留下，按「知道了」就收掉（${width}px，文字 ${percent}%）`, async ({
        page
      }) => {
        await open(page, width, percent);
        await refuse(page);
        await takenByOthers(page);
        await publishAt(page);
        await expect(blocked(page)).toContainText(REPLACED);
        await expect(blocked(page)).not.toContainText('重新整理');
        // 沒有東西可以放棄或發布：只剩「知道了」，焦點停在上面，不用捲就按得到。
        const seen = page
          .locator('#schedule-dock')
          .getByRole('button', { name: '知道了' });
        await expect(page.locator('#schedule-dock button:visible')).toHaveCount(
          1
        );
        await expect(seen).toBeFocused();
        await expect(seen).toBeInViewport({ ratio: 1 });
        // 唸出來的也是這一句，看得到的只有一處。
        await expect(top(page)).toHaveText(REPLACED);
        expect(await topShown(page)).toBe(false);
        // 換頁、重新整理都還在，按了才收掉，之後不再出現。
        await showPanel(page, 'overview');
        await showPanel(page, 'schedule-section');
        await page.locator('#sync-refresh').press('Enter');
        await settle(page);
        await expect(blocked(page)).toContainText(REPLACED);
        await seen.click();
        await expect(page.locator('#schedule-dock')).toBeHidden();
        await expect(page.locator('#schedule-heading')).toBeFocused();
        await expect(top(page)).toBeEmpty();
        await page.locator('#sync-refresh').click();
        await settle(page);
        await expect(page.locator('#schedule-dock')).toBeHidden();
      });

    test('等「發布」的回答時，背景先讀到別人的新版：照樣說剛才改的沒有留下', async ({
      page
    }) => {
      await open(page, 390);
      await refuse(page);
      await takenByOthers(page);
      const held = Promise.withResolvers<void>();
      const asked = Promise.withResolvers<void>();
      await page.route('**/v1/schedule/publish', async (route) => {
        asked.resolve();
        await held.promise;
        await route.fallback();
      });
      await publishAt(page);
      await asked.promise;
      const read = page.waitForResponse('**/v1/consultants');
      await page.locator('#sync-refresh').press('Enter');
      await read;
      await settle(page);
      held.resolve();
      await expect(blocked(page)).toContainText(REPLACED);
      await expect(top(page)).toHaveText(REPLACED);
    });

    const refresh = (page: Page) =>
      page.evaluate(() => document.getElementById('sync-refresh')?.click());
    /** 重讀完（換上了，或等著換上）。 */
    const readOver = (page: Page) =>
      expect(page.locator('#sync-said')).not.toBeEmpty();
    /** 讀到的營業時間由測試決定；`sent` 是真的送出去的發布。 */
    const others = async (page: Page) => {
      const mine = structuredClone(initialState().schedule);
      const now = { publishedVersion: 1, schedule: mine };
      const sent: { expectedVersion: number; schedule: unknown }[] = [];
      await page.route('**/v1/schedule', (route) =>
        route.fulfill({
          json: { ...now, publishedAt: '2030-10-16T05:00:00.000Z' }
        })
      );
      await page.route('**/v1/schedule/publish', (route) => {
        const body = route.request().postDataJSON();
        sent.push(body);
        // 和伺服器一樣：版本不對就不收。
        if (body.expectedVersion !== now.publishedVersion)
          return route.fulfill({
            status: 409,
            json: { error: { code: 'CONFLICT', message: TAKEN } }
          });
        now.publishedVersion += 1;
        now.schedule = body.schedule;
        return route.fulfill({
          json: {
            publishedVersion: now.publishedVersion,
            publishedAt: '2030-10-16T06:00:00.000Z'
          }
        });
      });
      const publishTheirs = () => {
        now.publishedVersion += 1;
        now.schedule = structuredClone(mine);
        now.schedule.weeklyAvailability =
          now.schedule.weeklyAvailability.slice(1);
      };
      // 存草稿以後的那次重讀先讀完，下面按的才是新的一次。
      await refresh(page);
      await readOver(page);
      return { now, sent, publishTheirs };
    };
    /** 自己改的沒有發布出去，也沒有把別人的再發布一次；畫面說剛才改的沒有留下。 */
    const saysReplaced = async (page: Page) => {
      await expect(blocked(page)).toContainText(REPLACED);
      await expect(blocked(page)).toBeVisible();
      await expect(top(page)).toHaveText(REPLACED);
      expect(await topShown(page)).toBe(false);
      await expect(
        page.locator('#schedule-dock').getByRole('button', { name: '知道了' })
      ).toBeFocused();
    };

    test('確認框開著時別人先發布了：不送出，說剛才改的沒有留下', async ({
      page
    }) => {
      await open(page, 390);
      const { now, sent, publishTheirs } = await others(page);
      await page.locator('#publish-schedule').click();
      const dialog = page.locator('.confirm-dialog');
      await expect(dialog).toBeVisible();
      publishTheirs();
      await refresh(page);
      await expect(page.locator('#schedule-exceptions')).not.toContainText(
        '12月31日'
      );
      await dialog.getByRole('button', { name: '發布營業時間' }).click();
      await saysReplaced(page);
      expect(sent).toEqual([]);
      expect(now.publishedVersion).toBe(2);
      // 中間沒有再重讀：按「知道了」照樣整塊收掉，不留兩顆不能按的按鈕。
      await page
        .locator('#schedule-dock')
        .getByRole('button', { name: '知道了' })
        .click();
      await expect(page.locator('#schedule-dock')).toBeHidden();
      await expect(page.locator('#schedule-heading')).toBeFocused();
    });

    test('確認框開著時背景重讀過、但沒有別人發布：照常送出按下去那一刻的內容', async ({
      page
    }) => {
      await open(page, 390);
      const { sent } = await others(page);
      await page.locator('#publish-schedule').click();
      const read = page.waitForResponse('**/v1/consultants');
      await refresh(page);
      await read;
      await settle(page);
      await page.getByRole('button', { name: '發布營業時間' }).click();
      await expect(top(page)).toContainText('營業時間已發布');
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        expectedVersion: 1,
        schedule: { dateExceptions: [{ date: '2030-12-31', kind: 'closed' }] }
      });
    });

    test('游標停在欄位裡、別人的新版還沒換上：按「發布」不會把別人的再發布一次', async ({
      page
    }) => {
      await open(page, 390);
      const { now, sent, publishTheirs } = await others(page);
      await page.locator('#exception-date').focus();
      publishTheirs();
      const read = page.waitForResponse('**/v1/consultants');
      await refresh(page);
      await read;
      await expect(page.locator('#sync-text')).toContainText('有新資料');
      await publishAt(page);
      await saysReplaced(page);
      expect(now.publishedVersion).toBe(2);
      for (const { expectedVersion } of sent) expect(expectedVersion).toBe(1);
    });

    test('背景讀到別人的新版、還差最後一個回答時按「發布」：伺服器不收，也說剛才改的沒有留下', async ({
      page
    }) => {
      await open(page, 390);
      const { sent, publishTheirs } = await others(page);
      const last = Promise.withResolvers<void>();
      const asked = Promise.withResolvers<void>();
      await page.route('**/v1/consultants', async (route) => {
        asked.resolve();
        await last.promise;
        await route.fallback();
      });
      const refused = Promise.withResolvers<void>();
      await page.route('**/v1/schedule/publish', async (route) => {
        await refused.promise;
        await route.fallback();
      });
      publishTheirs();
      await refresh(page);
      await asked.promise;
      await settle(page);
      const sending = page.waitForRequest('**/v1/schedule/publish');
      await publishAt(page);
      await sending;
      last.resolve();
      await readOver(page);
      refused.resolve();
      await saysReplaced(page);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.expectedVersion).toBe(1);
    });

    test('送出途中背景先讀到別人的新版、比伺服器的回答晚到：最後還是說剛才改的沒有留下', async ({
      page
    }) => {
      await open(page, 390);
      const { publishTheirs } = await others(page);
      const books = Promise.withResolvers<void>();
      const last = Promise.withResolvers<void>();
      const asked = Promise.withResolvers<void>();
      const sending = Promise.withResolvers<void>();
      await page.route('**/v1/bookings?*', async (route) => {
        await books.promise;
        await route.fallback();
      });
      await page.route('**/v1/consultants', async (route) => {
        asked.resolve();
        await last.promise;
        await route.fallback();
      });
      const answer = Promise.withResolvers<void>();
      await page.route('**/v1/schedule/publish', async (route) => {
        sending.resolve();
        await answer.promise;
        await route.fallback();
      });
      publishTheirs();
      const read = page.waitForResponse('**/v1/schedule');
      await refresh(page);
      await read;
      await publishAt(page);
      await sending.promise;
      books.resolve();
      await asked.promise;
      answer.resolve();
      await expect(blocked(page)).toContainText(TAKEN);
      last.resolve();
      await expect(blocked(page)).toContainText(REPLACED);
    });

    test('別人剛好發布了一樣的內容：說不用再發布，不是什麼都不說', async ({
      page
    }) => {
      await open(page, 390);
      const { now } = await others(page);
      const asked = Promise.withResolvers<void>();
      const held = Promise.withResolvers<void>();
      await page.route('**/v1/schedule/publish', async (route) => {
        now.publishedVersion += 1;
        now.schedule = route.request().postDataJSON().schedule;
        asked.resolve();
        await held.promise;
        await route.fallback();
      });
      await publishAt(page);
      await asked.promise;
      const read = page.waitForResponse('**/v1/consultants');
      await refresh(page);
      await read;
      await settle(page);
      held.resolve();
      await expect(top(page)).toHaveText(
        '已經有一樣的營業時間發布了，不用再發布。'
      );
      expect(await topShown(page)).toBe(true);
      await expect(page.locator('#schedule-dock')).toBeHidden();
      await expect(page.locator('#schedule-heading')).toBeFocused();
      await expect(page.locator('#schedule-heading')).toBeInViewport();
    });

    const SAME = '已經有一樣的營業時間發布了，不用再發布。';
    /** 別的分頁捨棄了草稿：本機存的草稿是兩個分頁共用的。 */
    const discardElsewhere = (page: Page) =>
      page.evaluate((key) => {
        const state = JSON.parse(localStorage.getItem(key)!);
        state.scheduleDraft = state.schedule;
        Object.assign(state.scheduleMeta, {
          draftDirty: false,
          draftEdited: false
        });
        localStorage.setItem(key, JSON.stringify(state));
      }, STORAGE_KEY);

    /**
     * 按了發布、伺服器不收，最後看到的只看「有沒有人發布、發布了什麼」，不看誰先到，也不看等的
     * 時候草稿有沒有被捨棄。12 格都會發生；捨棄只可能是別的分頁做的（這一頁等的時候
     * 「放棄」不能按，另一條測試守著）。
     *
     * | 有沒有人發布   | 草稿 | 最後那一句       | 底部             | 焦點     |
     * | -------------- | ---- | ---------------- | ---------------- | -------- |
     * | 發布了一樣的   | 都一樣 | 不用再發布     | 收掉             | 標題     |
     * | 發布了不一樣的 | 都一樣 | 沒有留下       | 只有「知道了」   | 知道了   |
     * | 沒有人發布     | 還在 | 伺服器的原因     | 在，兩顆都能按   | 發布     |
     * | 沒有人發布     | 捨棄 | 伺服器的原因，在頂端 | 收掉         | 頂端那句 |
     */
    for (const theirs of ['一樣的', '不一樣的', '沒有人發布'] as const)
      for (const discarded of [false, true])
        for (const first of ['伺服器先回', '重讀先到'] as const)
          test(`發布沒收下：${theirs === '沒有人發布' ? theirs : `別人發布了${theirs}`}、${discarded ? '等的時候別的分頁捨棄了草稿' : '草稿還在'}、${first}`, async ({
            page
          }) => {
            await open(page, 390);
            const { now, publishTheirs } = await others(page);
            const asked = Promise.withResolvers<void>();
            const answer = Promise.withResolvers<void>();
            await page.route('**/v1/schedule/publish', async (route) => {
              const { schedule } = route.request().postDataJSON();
              if (theirs === '一樣的')
                Object.assign(now, { publishedVersion: 2, schedule });
              if (theirs === '不一樣的') publishTheirs();
              asked.resolve();
              await answer.promise;
              if (theirs !== '沒有人發布') return route.fallback();
              await route.fulfill({
                status: 409,
                json: {
                  error: {
                    code: 'CONFLICT',
                    reason: 'SCHEDULE_ORPHANS_APPOINTMENTS',
                    message: SERVER
                  }
                }
              });
            });
            await publishAt(page);
            await asked.promise;
            if (discarded) await discardElsewhere(page);
            const last = Promise.withResolvers<void>();
            if (first === '伺服器先回') {
              await page.route('**/v1/consultants', async (route) => {
                await last.promise;
                await route.fallback();
              });
              answer.resolve();
              // 還沒重讀：先照實寫伺服器的原因。
              await expect(blocked(page)).toContainText(
                theirs === '沒有人發布' ? SERVER : TAKEN
              );
              last.resolve();
            } else {
              const read = page.waitForResponse('**/v1/consultants');
              await refresh(page);
              await read;
              await settle(page);
              answer.resolve();
            }
            const dock = page.locator('#schedule-dock');
            const button = page.locator('#publish-schedule');
            if (theirs === '一樣的') {
              await expect(top(page)).toHaveText(SAME);
              await expect(dock).toBeHidden();
              await expect(page.locator('#schedule-heading')).toBeFocused();
              expect(await topShown(page)).toBe(true);
            } else if (theirs === '不一樣的') await saysReplaced(page);
            else {
              if (discarded) await expect(dock).toBeHidden();
              else await expect(button).toBeFocused();
              await settle(page);
              expect(spaced(await top(page).innerText())).toBe(SAID);
              expect(await topShown(page)).toBe(discarded);
              if (discarded) await expect(top(page)).toBeFocused();
              else {
                expect(spaced(await blocked(page).innerText())).toBe(SAID);
                await expect(button).toBeEnabled();
                await expect(page.locator('#discard-schedule')).toBeEnabled();
              }
            }
            // 後面再重讀也不會變；做成的那種話，按「重新整理」本來就會收掉。
            await expect(top(page)).toHaveAttribute(
              'data-state',
              theirs === '一樣的' ? 'success' : 'error'
            );
            const said = await top(page).innerText();
            await refresh(page);
            await readOver(page);
            await settle(page);
            expect(await top(page).innerText()).toBe(
              theirs === '一樣的' ? '' : said
            );
          });

    test('發布與捨棄一次只做一件：等回應時另一顆不能按，「重試」也收起來', async ({
      page
    }) => {
      const answers = await open(page, 390);
      const send = page.locator('#publish-schedule');
      const discard = page.locator('#discard-schedule');
      let asked = Promise.withResolvers<void>();
      let answer = Promise.withResolvers<void>();
      await page.route('**/v1/schedule/publish', async (route) => {
        asked.resolve();
        await answer.promise;
        await route.fallback();
      });
      await publishAt(page);
      await asked.promise;
      await expect(discard).toBeDisabled();
      // 背景重讀重畫了也一樣。
      await refresh(page);
      await readOver(page);
      await settle(page);
      await expect(discard).toBeDisabled();
      await expect(send).toBeDisabled();
      answers.offline = true;
      answer.resolve();
      const retry = beside(page).getByRole('button', { name: '重試' });
      await expect(retry).toBeVisible();
      await expect(discard).toBeEnabled();
      // 按「重試」的那一次也一樣。
      asked = Promise.withResolvers<void>();
      answer = Promise.withResolvers<void>();
      await retry.click();
      await asked.promise;
      await expect(discard).toBeDisabled();
      answer.resolve();
      await expect(retry).toBeVisible();
      await expect(discard).toBeEnabled();
      // 捨棄還沒做完：「發布」不能按，「重試」也不在了。
      const slots = Promise.withResolvers<void>();
      await page.route('**/v1/slots*', async (route) => {
        await slots.promise;
        await route.fallback();
      });
      await discard.click();
      await page.getByRole('button', { name: '捨棄草稿' }).click();
      await expect(send).toBeDisabled();
      await expect(retry).toHaveCount(0);
      slots.resolve();
      await expect(top(page)).toHaveText('未發布營業時間變更已捨棄。');
      await expect(page.locator('#schedule-dock')).toBeHidden();
    });

    test('確認框開著時別的分頁捨棄了草稿：照人確認的送出，不說已經有一樣的', async ({
      page
    }) => {
      await open(page, 390);
      const { now, sent } = await others(page);
      await page.locator('#publish-schedule').click();
      const dialog = page.locator('.confirm-dialog');
      await expect(dialog).toBeVisible();
      await discardElsewhere(page);
      await refresh(page);
      await expect(page.locator('#schedule-exceptions')).not.toContainText(
        '12月31日'
      );
      await dialog.getByRole('button', { name: '發布營業時間' }).click();
      await expect(top(page)).toContainText('營業時間已發布');
      expect(sent).toHaveLength(1);
      expect(now.publishedVersion).toBe(2);
      await expect(page.locator('#schedule-exceptions')).toContainText(
        '12月31日'
      );
      await expect(page.locator('#schedule-dock')).toBeHidden();
    });

    test('確認框開著時已經有一樣的發布了：不再送出，底部收掉，焦點回到標題', async ({
      page
    }) => {
      await open(page, 390);
      const { now, sent } = await others(page);
      await page.locator('#publish-schedule').click();
      const dialog = page.locator('.confirm-dialog');
      await expect(dialog).toBeVisible();
      now.publishedVersion = 2;
      now.schedule = await page.evaluate(
        (key) => JSON.parse(localStorage.getItem(key)!).scheduleDraft,
        STORAGE_KEY
      );
      await refresh(page);
      await expect(page.locator('#schedule-draft-status')).toHaveText(
        '已改為其他主管發布的新版'
      );
      await dialog.getByRole('button', { name: '發布營業時間' }).click();
      await expect(top(page)).toHaveText(
        '已經有一樣的營業時間發布了，不用再發布。'
      );
      expect(await topShown(page)).toBe(true);
      await expect(page.locator('#schedule-dock')).toBeHidden();
      await expect(page.locator('#schedule-heading')).toBeFocused();
      expect(sent).toEqual([]);
    });

    test('確認框開著時按了上一頁，別人也先發布了：那一頁看得到剛才改的沒有留下', async ({
      page
    }) => {
      await open(page, 390);
      const { sent, publishTheirs } = await others(page);
      await page.locator('#publish-schedule').click();
      const dialog = page.locator('.confirm-dialog');
      await expect(dialog).toBeVisible();
      await page.evaluate(() => {
        window.location.hash = 'audit-section';
      });
      await expect(page.locator('#audit-section')).toBeVisible();
      publishTheirs();
      await refresh(page);
      await expect(page.locator('#schedule-draft-status')).toHaveText(
        '已改為其他主管發布的新版'
      );
      await dialog.getByRole('button', { name: '發布營業時間' }).click();
      await expect(top(page)).toHaveText(`營業時間：${REPLACED}`);
      expect(await topShown(page)).toBe(true);
      await expect(top(page)).toBeFocused();
      expect(sent).toEqual([]);
      await showPanel(page, 'schedule-section');
      await expect(blocked(page)).toContainText(REPLACED);
      expect(await topShown(page)).toBe(false);
    });

    test('斷線後按「重試」，別人已經發布了一樣的：說不用再發布，底部收掉', async ({
      page
    }) => {
      await open(page, 390);
      const { now } = await others(page);
      let offline = true;
      await page.route('**/v1/schedule/publish', (route) => {
        if (!offline) return route.fallback();
        offline = false;
        now.publishedVersion = 2;
        now.schedule = route.request().postDataJSON().schedule;
        return route.abort();
      });
      await publishAt(page);
      const retry = beside(page).getByRole('button', { name: '重試' });
      await expect(retry).toBeVisible();
      await refresh(page);
      await expect(page.locator('#publish-schedule')).toBeDisabled();
      await retry.click();
      await expect(top(page)).toHaveText(
        '已經有一樣的營業時間發布了，不用再發布。'
      );
      expect(await topShown(page)).toBe(true);
      await expect(page.locator('#schedule-dock')).toBeHidden();
    });

    test('發布成了但沒收到回應，別人接著又發布，再按「重試」：說現在用的是新版', async ({
      page
    }) => {
      await open(page, 390);
      const { now, publishTheirs } = await others(page);
      let answered = false;
      await page.route('**/v1/schedule/publish', (route) => {
        if (answered)
          // 同一把鍵再送一次，伺服器回的是第一次的結果。
          return route.fulfill({
            json: {
              publishedVersion: 2,
              publishedAt: '2030-10-16T06:00:00.000Z'
            }
          });
        answered = true;
        now.publishedVersion = 2;
        now.schedule = route.request().postDataJSON().schedule;
        return route.abort();
      });
      await publishAt(page);
      const retry = beside(page).getByRole('button', { name: '重試' });
      await expect(retry).toBeVisible();
      publishTheirs();
      await retry.click();
      await expect(top(page)).toHaveText(
        '你的營業時間已發布，之後其他主管又發布了新版，現在用的是新版。'
      );
      expect(await topShown(page)).toBe(true);
      await expect(page.locator('#schedule-dock')).toBeHidden();
      await expect(page.locator('#schedule-exceptions')).not.toContainText(
        '12月31日'
      );
    });

    test('被擋後按「捨棄草稿」、讀時段時斷線：恢復以後不說成別人發布過', async ({
      page
    }) => {
      await open(page, 390);
      await publish(page);
      await expect(blocked(page)).toBeVisible();
      let offline = true;
      await page.route('**/v1/slots*', (route) =>
        offline ? route.abort() : route.fallback()
      );
      await page.locator('#discard-schedule').click();
      await page.getByRole('button', { name: '捨棄草稿' }).click();
      await expect(top(page)).toContainText('未能捨棄');
      offline = false;
      await refresh(page);
      await expect(page.locator('#schedule-exceptions')).not.toContainText(
        '12月31日'
      );
      await settle(page);
      await expect(blocked(page)).toBeHidden();
      await expect(page.locator('#schedule-dock')).toBeHidden();
      await expect(page.getByText('別人先發布了新版')).toHaveCount(0);
    });

    for (const what of ['換成新的', '刪除'] as const)
      test(`確認框開著時別人改了同一天，再按「${what}」：不動別人的，請人再看一次`, async ({
        page
      }) => {
        await open(page, 390);
        const { now } = await others(page);
        // 已經發布出去的休診。
        now.publishedVersion = 2;
        now.schedule = structuredClone(now.schedule);
        now.schedule.dateExceptions = [
          { date: '2030-12-25', kind: 'closed', intervals: [] }
        ];
        const list = page.locator('#schedule-exceptions');
        const reads = async (text: string) => {
          await refresh(page);
          await expect(list).toContainText(text, { timeout: 1000 });
        };
        await expect(() => reads('12月25日')).toPass();
        if (what === '刪除')
          await page.locator('[data-remove-exception="2030-12-25"]').click();
        else {
          await page.locator('#exception-date').fill('2030-12-25');
          await page.locator('#exception-kind').selectOption('extra_open');
          await page.locator('#exception-start').fill('21:00');
          await page.locator('#exception-end').fill('22:00');
          await page
            .locator('#date-exception-form button[type="submit"]')
            .click();
        }
        const dialog = page.locator('.confirm-dialog');
        await expect(dialog).toContainText('12月25日');
        now.publishedVersion = 3;
        now.schedule = structuredClone(now.schedule);
        now.schedule.dateExceptions = [
          {
            date: '2030-12-25',
            kind: 'extra_open',
            intervals: [{ startLocalTime: '08:00', endLocalTime: '09:00' }]
          }
        ];
        await expect(() => reads('08:00–09:00')).toPass();
        await dialog.getByRole('button', { name: what }).click();
        await expect(top(page)).toContainText('這一天剛剛被改過，請再看一次。');
        await expect(list).toContainText('08:00–09:00');
        await expect(page.locator('#publish-schedule')).toBeHidden();
      });

    test('按了發布就換到別頁，才收到不能發布：那一頁看得到原因；回營業時間只看得到一次', async ({
      page
    }) => {
      await open(page, 390);
      const held = Promise.withResolvers<void>();
      const asked = Promise.withResolvers<void>();
      await page.route('**/v1/schedule/publish', async (route) => {
        asked.resolve();
        await held.promise;
        await route.fallback();
      });
      await publishAt(page);
      await asked.promise;
      await showPanel(page, 'overview');
      held.resolve();
      // 在別頁看到的，要寫出說的是營業時間。
      await expect(top(page)).toContainText('12/31 14:00');
      expect(spaced(await top(page).innerText())).toBe(`營業時間${SAID}`);
      expect(await topShown(page)).toBe(true);
      await showPanel(page, 'schedule-section');
      expect(spaced(await blocked(page).innerText())).toBe(SAID);
      await expect(blocked(page)).toBeVisible();
      await expect(beside(page)).toBeHidden();
      expect(await topShown(page)).toBe(false);
    });

    /** 底部那一塊黏著，原因的第一行看得到、沒有被蓋住；放不下的有箭頭，在裡面往下捲。 */
    const dockSays = (page: Page) =>
      page.locator('#schedule-dock').evaluate((dock) => {
        const why = dock.querySelector('#schedule-publish-blocked')!;
        const words = document.createRange();
        words.selectNodeContents(why);
        const line = [...words.getClientRects()].find((one) => one.width > 1)!;
        const at = (y: number) =>
          why.contains(document.elementFromPoint(line.left + 2, y));
        return (
          getComputedStyle(dock).position === 'sticky' &&
          at(line.top + 2) &&
          at(line.bottom - 2) &&
          (dock.scrollHeight - dock.clientHeight <= 1 ||
            dock.hasAttribute('data-more'))
        );
      });

    // 鍵盤把畫面推矮的瀏覽器，也是畫面變矮（390×400）。
    for (const percent of [100, 200])
      test(`被擋以後轉來轉去、鍵盤彈出又收起：頂端和底部一直剛好一處看得到，也不會再唸一次（文字 ${percent}%）`, async ({
        page
      }) => {
        await open(page, 390, percent);
        await publish(page);
        await expect(blocked(page)).toBeVisible();
        await settle(page);
        // 報讀的地方一改寫就會再唸：從這裡起不能再動。
        await top(page).evaluate((node) => {
          new MutationObserver(() =>
            node.setAttribute('data-test-rewritten', '')
          ).observe(node, {
            characterData: true,
            childList: true,
            subtree: true
          });
        });
        const where = async () => {
          const top = (await whereSaid(blocked(page))).some((one) =>
            one.startsWith('頂端')
          );
          return [top && '頂端', (await dockSays(page)) && '底部'].filter(
            Boolean
          );
        };
        expect(await where()).toEqual(['底部']);
        for (const [width, height, said] of [
          [667, 375, '頂端'],
          [390, 844, '底部'],
          [390, 400, '頂端'],
          [390, 844, '底部'],
          [844, 390, '底部'],
          [568, 320, '頂端'],
          [320, 568, '頂端'],
          [390, 844, '底部']
        ] as const) {
          await page.setViewportSize({ width, height });
          expect(await where(), `${width}×${height}`).toEqual([said]);
        }
        await expect(
          page
            .locator('[aria-live], [role="alert"], [role="status"]')
            .filter({ hasText: '已到診的請先按完成' })
        ).toHaveCount(1);
        await expect(top(page)).not.toHaveAttribute('data-test-rewritten');
      });

    for (const [width, height] of [
      [667, 375],
      [740, 360],
      [568, 320]
    ] as const)
      test(`手機橫放、文字 200%，按「發布」被擋：頂端看得到為什麼（${width}×${height}）`, async ({
        page
      }) => {
        await open(page, 390, 200);
        await page.setViewportSize({ width, height });
        await settle(page);
        // 用鍵盤按：頂端與底部選單之間只剩一顆按鈕高，測試工具自己捲不準。
        await page.locator('#publish-schedule').press('Enter');
        await page.getByRole('button', { name: '發布營業時間' }).press('Enter');
        await expect(top(page)).toContainText('12/31 14:00');
        await expect(page.locator('#publish-schedule')).toBeEnabled();
        expect((await whereSaid(blocked(page))).join()).toContain('頂端');
      });

    // 手機橫放：底部那一塊不黏著，會捲出畫面。
    for (const meanwhile of ['捲到最上面', '換到別頁再回來'] as const)
      test(`手機橫放，等「發布」的回答時${meanwhile}：還是看得到為什麼沒發布`, async ({
        page
      }) => {
        await open(page, 390);
        await page.setViewportSize({ width: 667, height: 375 });
        await settle(page);
        const held = Promise.withResolvers<void>();
        const asked = Promise.withResolvers<void>();
        await page.route('**/v1/schedule/publish', async (route) => {
          asked.resolve();
          await held.promise;
          await route.fallback();
        });
        await page.locator('#publish-schedule').click();
        await page.getByRole('button', { name: '發布營業時間' }).click();
        await asked.promise;
        const toTop = () =>
          page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
        if (meanwhile === '捲到最上面') await toTop();
        else await showPanel(page, 'overview');
        held.resolve();
        await expect(top(page)).toContainText('12/31 14:00');
        if (meanwhile !== '捲到最上面')
          await showPanel(page, 'schedule-section');
        await toTop();
        await settle(page);
        expect(await topShown(page)).toBe(true);
        await expect(top(page)).toBeInViewport({ ratio: 1 });
      });

    test('按了發布就換到別頁，才斷線：那一頁看得到原因，回營業時間按得到「重試」', async ({
      page
    }) => {
      const answers = await open(page, 390);
      answers.offline = true;
      const held = Promise.withResolvers<void>();
      const asked = Promise.withResolvers<void>();
      await page.route('**/v1/schedule/publish', async (route) => {
        asked.resolve();
        await held.promise;
        await route.fallback();
      });
      await publishAt(page);
      await asked.promise;
      await showPanel(page, 'overview');
      held.resolve();
      await expect(top(page)).toContainText('營業時間未發布：');
      expect(await topShown(page)).toBe(true);
      answers.offline = false;
      await showPanel(page, 'schedule-section');
      await beside(page).getByRole('button', { name: '重試' }).click();
      await expect(blocked(page)).toContainText('12/31 14:00');
      await expect(beside(page)).toBeHidden();
      expect(await topShown(page)).toBe(false);
    });

    test('放大文字、頂端那一句太長：看得出還能往下捲，捲到底箭頭就收掉', async ({
      page
    }) => {
      await open(page, 390, 200);
      const held = Promise.withResolvers<void>();
      const asked = Promise.withResolvers<void>();
      await page.route('**/v1/schedule/publish', async (route) => {
        asked.resolve();
        await held.promise;
        await route.fallback();
      });
      await publishAt(page);
      await asked.promise;
      await showPanel(page, 'overview');
      held.resolve();
      await expect(top(page)).toContainText('營業時間還不能發布');
      const arrow = () =>
        top(page).evaluate((node) => {
          const look = getComputedStyle(node, '::after');
          return look.content === 'none' ? 0 : Number.parseFloat(look.width);
        });
      await expect.poll(arrow).toBeGreaterThan(8);
      await top(page).evaluate((node) => node.scrollTo(0, 1e6));
      await expect.poll(arrow).toBe(0);
    });

    test('放大文字、沒發布成：原因和「看差異」不用捲就看得到，字不疊在一起', async ({
      page
    }) => {
      await open(page, 390, 200);
      const chip = page.locator('#schedule-draft-status');
      const [size, line] = await chip.evaluate((node) => {
        const look = getComputedStyle(node);
        return [look.fontSize, look.lineHeight].map(Number.parseFloat);
      });
      expect(line! / size!).toBeGreaterThanOrEqual(1.4);
      await refuse(page);
      await publish(page);
      await expect(blocked(page)).toContainText(TAKEN);
      await settle(page);
      const see = page.locator('#schedule-diff summary');
      const [button, actions] = [
        (await see.boundingBox())!,
        (await page.locator('.st-dock-actions').boundingBox())!
      ];
      expect(button.y + button.height).toBeLessThanOrEqual(actions.y + 1);
      await see.click();
      await expect(page.locator('#schedule-diff-list')).toBeVisible();
    });

    test.describe('存草稿還沒有結果時', () => {
      /** 存草稿、捨棄都要重讀時段才算完：先扣住，`lost` 是第幾次讀要斷線。 */
      const holdSaves = async (page: Page, lost: number[] = []) => {
        const gate = Promise.withResolvers<void>();
        let reads = 0;
        await page.route('**/v1/slots*', async (route) => {
          reads += 1;
          const fails = lost.includes(reads);
          await gate.promise;
          return fails ? route.abort() : route.fallback();
        });
        return gate;
      };
      const addDay = async (page: Page) => {
        await page.locator('#exception-date').fill('2030-12-30');
        await page
          .locator('#date-exception-form button[type="submit"]')
          .click();
      };
      const addTime = async (page: Page) => {
        await page.locator('#blocked-initial').fill('14:00');
        await page
          .locator('[data-blocked-kind="initial"] button[type="submit"]')
          .click();
      };
      const removeSlot = async (page: Page) => {
        await page
          .locator('#schedule-weekly [data-remove-weekly]')
          .first()
          .click();
        await dialog(page).getByRole('button', { name: '刪除' }).click();
      };
      const days = (page: Page) => page.locator('#schedule-exceptions');
      const times = (page: Page) => page.locator('#blocked-initial-list');
      const week = (page: Page) =>
        page.locator('#schedule-weekly [data-remove-weekly]');
      const dialog = (page: Page) => page.locator('.confirm-dialog');
      const send = (page: Page) => page.locator('#publish-schedule');
      const confirmed = (page: Page) =>
        page.getByRole('button', { name: '發布營業時間' }).click();
      /** 已經排上隊的都做完了。 */
      const saved = (page: Page) =>
        expect(page.getByText('儲存中…')).toHaveCount(0);

      for (const what of ['加入', '刪除'] as const)
        test(`按「${what}」還沒存完就按「發布」：發布的一定包含它`, async ({
          page
        }) => {
          await open(page, 390);
          const { sent } = await others(page);
          const slots = await week(page).count();
          const gate = await holdSaves(page);
          await (what === '加入' ? addDay(page) : removeSlot(page));
          await expect(page.getByText('儲存中…')).toBeVisible();
          const box = (await send(page).boundingBox())!;
          await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
          await settle(page);
          const asked = await dialog(page).isVisible();
          gate.resolve();
          await (what === '加入'
            ? expect(days(page)).toContainText('12月30日')
            : expect(week(page)).toHaveCount(slots - 1));
          await saved(page);
          if (!asked) await send(page).click();
          await confirmed(page);
          await expect(top(page)).toContainText('營業時間已發布');
          expect(sent).toHaveLength(1);
          const { dateExceptions, weeklyAvailability } = sent[0]!
            .schedule as ReturnType<typeof initialState>['schedule'];
          expect(dateExceptions.map(({ date }) => date)).toEqual(
            what === '加入' ? ['2030-12-30', '2030-12-31'] : ['2030-12-31']
          );
          expect(
            weeklyAvailability.flatMap(({ intervals }) => intervals)
          ).toHaveLength(what === '加入' ? slots : slots - 1);
        });

      for (const second of ['加入', '刪除'] as const)
        test(`連著做兩筆（第二筆是「${second}」）：兩筆都在，焦點在後按的那一顆`, async ({
          page
        }) => {
          await open(page, 390);
          await others(page);
          const slots = await week(page).count();
          const gate = await holdSaves(page);
          await addDay(page);
          await (second === '加入' ? addTime(page) : removeSlot(page));
          gate.resolve();
          await expect(days(page)).toContainText('12月30日');
          await (second === '加入'
            ? expect(times(page)).toContainText('14:00')
            : expect(week(page)).toHaveCount(slots - 1));
          await saved(page);
          await settle(page);
          await expect(days(page)).toContainText('12月30日');
          await expect(days(page)).toContainText('12月31日');
          await expect(send(page)).toBeEnabled();
          if (second === '加入')
            await expect(
              page.locator(
                '[data-blocked-kind="initial"] button[type="submit"]'
              )
            ).toBeFocused();
        });

      test('第一筆沒存成、第二筆存好了：照樣說第一筆沒存成，發布的沒有它；按「重試」就兩筆都在', async ({
        page
      }) => {
        await open(page, 390);
        const { sent } = await others(page);
        const gate = await holdSaves(page, [1]);
        await addDay(page);
        await addTime(page);
        gate.resolve();
        await expect(times(page)).toContainText('14:00');
        await saved(page);
        await settle(page);
        const note = page.locator('#date-exception-form-status');
        await expect(note).toContainText('還沒加入：');
        await expect(top(page)).toContainText('還沒加入：');
        expect(await topShown(page)).toBe(true);
        await expect(days(page)).not.toContainText('12月30日');
        await note.getByRole('button', { name: '重試' }).click();
        await expect(note).toHaveText('這一天加好了，還沒發布。');
        await expect(top(page)).toHaveText('這一天加好了，還沒發布。');
        await expect(days(page)).toContainText('12月30日');
        await expect(times(page)).toContainText('14:00');
        await saved(page);
        await send(page).click();
        await confirmed(page);
        await expect(top(page)).toContainText('營業時間已發布');
        const said = JSON.stringify(sent[0]!.schedule);
        expect(said).toContain('2030-12-30');
        expect(said).toContain('14:00');
      });

      test('兩筆都沒存成：看得出是兩筆', async ({ page }) => {
        await open(page, 390);
        await others(page);
        const gate = await holdSaves(page, [1, 2]);
        await addDay(page);
        await addTime(page);
        gate.resolve();
        await expect(top(page)).toContainText('前一筆也沒存成');
        await expect(page.locator('#blocked-times-form-status')).toContainText(
          '還沒加入：'
        );
        await expect(days(page)).not.toContainText('12月30日');
        await expect(times(page)).not.toContainText('14:00');
        await expect(send(page)).toBeEnabled();
      });

      const PUBLISHING = '還沒加入：正在發布營業時間，請稍候。';
      const DISCARDING = '還沒加入：正在捨棄還沒發布的修改，請稍候。';
      const day = (page: Page) =>
        page.locator('#date-exception-form button[type="submit"]');
      /** 沒有收下，也說了為什麼：頂端和按的那個地方都看得到，填的還在，焦點不動。 */
      const notTaken = async (page: Page, text: string) => {
        await expect(page.locator('#date-exception-form-status')).toHaveText(
          text
        );
        await expect(top(page)).toHaveText(text);
        expect(await topShown(page)).toBe(true);
        await expect(page.locator('#exception-date')).toHaveValue('2030-12-30');
        await expect(day(page)).toBeFocused();
        await expect(day(page)).toHaveText('加入');
      };

      test('發布還沒有結果，從兩張表單各加一筆：先不收，發布好了再按就加進去', async ({
        page
      }) => {
        await open(page, 390);
        const { now } = await others(page);
        const answer = Promise.withResolvers<void>();
        await page.route('**/v1/schedule/publish', async (route) => {
          await answer.promise;
          await route.fallback();
        });
        await publishAt(page);
        await expect(send(page)).toHaveText('發布中…');
        const gate = await holdSaves(page);
        await addTime(page);
        await addDay(page);
        const said = await page
          .locator('#date-exception-form-status')
          .textContent();
        answer.resolve();
        await expect.poll(() => now.publishedVersion).toBe(2);
        await settle(page);
        gate.resolve();
        await saved(page);
        await expect(page.getByText('發布中…')).toHaveCount(0);
        await settle(page);
        await expect(page.getByText('已被其他主管發布新版本')).toHaveCount(0);
        expect(said).toBe(PUBLISHING);
        await expect(top(page)).toContainText('營業時間已發布');
        await expect(page.locator('#blocked-initial')).toHaveValue('14:00');
        await day(page).click();
        await expect(days(page)).toContainText('12月30日');
        await page
          .locator('[data-blocked-kind="initial"] button[type="submit"]')
          .click();
        await expect(times(page)).toContainText('14:00');
        await saved(page);
        await expect(send(page)).toBeEnabled();
      });

      test('捨棄還沒有結果就按「加入」：先不收；斷線以後再加，「重試」不會把它一起捨棄', async ({
        page
      }) => {
        await open(page, 390);
        await others(page);
        const gate = await holdSaves(page, [1]);
        await page.locator('#discard-schedule').click();
        await page.getByRole('button', { name: '捨棄草稿' }).click();
        await expect(page.getByText('捨棄中…')).toBeVisible();
        await addDay(page);
        const said = await page
          .locator('#date-exception-form-status')
          .textContent();
        gate.resolve();
        await expect(page.getByText('捨棄中…')).toHaveCount(0);
        await saved(page);
        await settle(page);
        // 「重試」在的話，草稿裡就不能有後來才加的那一筆。
        const retry = beside(page).getByRole('button', { name: '重試' });
        await expect(retry).toBeVisible();
        await expect(days(page)).not.toContainText('12月30日');
        expect(said).toBe(DISCARDING);
        await day(page).click();
        await expect(days(page)).toContainText('12月30日');
        await expect(retry).toHaveCount(0);
      });

      test('發布還沒有結果就按「加入」，發布斷線：不會有還沒存完卻能按的「重試」', async ({
        page
      }) => {
        const answers = await open(page, 390);
        answers.offline = true;
        const answer = Promise.withResolvers<void>();
        await page.route('**/v1/schedule/publish', async (route) => {
          await answer.promise;
          await route.fallback();
        });
        await publishAt(page);
        await expect(send(page)).toHaveText('發布中…');
        const gate = await holdSaves(page);
        await addDay(page);
        answer.resolve();
        await expect(beside(page)).toContainText('未發布：');
        await expect(page.getByText('儲存中…')).toHaveCount(0);
        const retry = beside(page).getByRole('button', { name: '重試' });
        await expect(retry).toBeEnabled();
        // 「重試」的那一次也一樣。
        const again = Promise.withResolvers<void>();
        await page.route('**/v1/schedule/publish', async (route) => {
          await again.promise;
          await route.fallback();
        });
        await retry.click();
        await expect(send(page)).toHaveText('發布中…');
        await addDay(page);
        await notTaken(page, PUBLISHING);
        again.resolve();
        await expect(retry).toBeEnabled();
        gate.resolve();
      });

      test('發布的回答到的那一刻正按著「加入」：照樣先不收，「重試」不會少一筆', async ({
        page
      }) => {
        const answers = await open(page, 390);
        answers.offline = true;
        const answer = Promise.withResolvers<void>();
        await page.route('**/v1/schedule/publish', async (route) => {
          await answer.promise;
          await route.fallback();
        });
        await publishAt(page);
        await expect(send(page)).toHaveText('發布中…');
        await page.locator('#exception-date').fill('2030-12-30');
        await day(page).scrollIntoViewIfNeeded();
        await day(page).hover();
        await page.mouse.down();
        const lost = page.waitForEvent('requestfailed', (request) =>
          request.url().includes('/v1/schedule/publish')
        );
        answer.resolve();
        await lost;
        await settle(page);
        const gate = await holdSaves(page);
        await page.mouse.up();
        await expect(beside(page)).toContainText('未發布：');
        await expect(page.getByText('儲存中…')).toHaveCount(0);
        gate.resolve();
      });

      test('發布斷線後改別的、還沒存完：「重試」不能按，不會發布少一筆的', async ({
        page
      }) => {
        const answers = await open(page, 390);
        answers.offline = true;
        await publish(page);
        const retry = beside(page).getByRole('button', { name: '重試' });
        await expect(retry).toBeEnabled();
        const gate = await holdSaves(page);
        await addDay(page);
        await expect(retry).toBeDisabled();
        await expect(send(page)).toBeDisabled();
        await expect(send(page)).toHaveText('發布');
        gate.resolve();
        await expect(days(page)).toContainText('12月30日');
        await expect(retry).toHaveCount(0);
      });
    });

    test('存草稿時斷線、別人先發布了，再按「重試」：不會拿新的版本號存舊的內容', async ({
      page
    }) => {
      await open(page, 390);
      const { sent, publishTheirs } = await others(page);
      await page.locator('#discard-schedule').click();
      await page.getByRole('button', { name: '捨棄草稿' }).click();
      await expect(top(page)).toContainText('已捨棄');
      let offline = true;
      await page.route('**/v1/slots*', (route) =>
        offline ? route.abort() : route.fallback()
      );
      await page.locator('#exception-date').fill('2030-12-30');
      await page.locator('#date-exception-form button[type="submit"]').click();
      const note = page.locator('#date-exception-form-status');
      await expect(note).toContainText('還沒加入');
      offline = false;
      publishTheirs();
      const days = page.locator('#schedule-weekly [data-remove-weekly]');
      const before = await days.count();
      await expect(async () => {
        await refresh(page);
        await settle(page);
        expect(await days.count()).toBeLessThan(before);
      }).toPass();
      const theirs = await days.count();
      await note.getByRole('button', { name: '重試' }).click();
      await expect(note).toContainText('營業時間已被其他主管發布新版本');
      await expect(days).toHaveCount(theirs);
      await expect(page.locator('#publish-schedule')).toBeHidden();
      expect(sent).toEqual([]);
    });

    for (const next of ['發布成功', '捨棄'] as const)
      test(`被擋之後${next}：底部的「還不能發布」跟著收掉`, async ({
        page
      }) => {
        await open(page, 390);
        await publish(page);
        await expect(blocked(page)).toBeVisible();
        // 頂端寫出「已…」的那一刻底部就要收好；之後的背景重讀也會重畫，不能靠它收掉。
        const left = page.evaluate(
          () =>
            new Promise<boolean>((resolve) => {
              const said = document.querySelector('#status')!;
              const why = document.querySelector('#schedule-publish-blocked')!;
              new MutationObserver(() => {
                if (/已(發布|捨棄)/.test(said.textContent))
                  resolve(why.checkVisibility());
              }).observe(said, { childList: true });
            })
        );
        if (next === '捨棄') {
          await page.locator('#discard-schedule').click();
          await page.getByRole('button', { name: '捨棄草稿' }).click();
          await expect(top(page)).toContainText('已捨棄');
        } else {
          await page.route('**/v1/schedule/publish', (route) =>
            route.fulfill({
              json: {
                publishedVersion: 2,
                publishedAt: '2030-10-16T06:00:00.000Z'
              }
            })
          );
          await publishAt(page);
          await expect(top(page)).toContainText('營業時間已發布');
        }
        expect(await left).toBe(false);
        await expect(page.locator('#schedule-dock')).toBeHidden();
      });

    test('還被擋著：別的動作寫的話照常看得到', async ({ page }) => {
      await open(page, 390);
      await publish(page);
      await expect(blocked(page)).toBeVisible();
      expect(await topShown(page)).toBe(false);
      // 又加一段，沒存成：頂端和那個按鈕旁邊都寫。
      await page.locator('#exception-date').fill('2030-12-30');
      await page.locator('#exception-kind').selectOption('extra_open');
      await page.locator('#exception-start').fill('15:00');
      await page.locator('#exception-end').fill('14:00');
      await page.locator('#date-exception-form button[type="submit"]').click();
      const wrong = '還沒加入：結束時間要晚於開始時間。';
      await expect(page.locator('#date-exception-form-status')).toHaveText(
        wrong
      );
      await expect(top(page)).toHaveText(wrong);
      expect(await topShown(page)).toBe(true);
      await expect(blocked(page)).toBeVisible();
      // 只寫頂端的動作，在別頁。
      await publish(page);
      expect(await topShown(page)).toBe(false);
      await showPanel(page, 'overview');
      await page
        .locator('#today-list [data-appointment-action="arrive"]')
        .click();
      await page.locator('.confirm-dialog[open] button').last().click();
      await expect(top(page)).toContainText('已記錄到診');
      expect(await topShown(page)).toBe(true);
    });

    test('再按一次發布：又被擋就再唸一次；斷線就收掉，照平常的寫', async ({
      page
    }) => {
      const answers = await open(page, 1280);
      const said: string[] = [];
      await page.exposeFunction('heard', (text: string) => said.push(text));
      await top(page).evaluate((node) =>
        new MutationObserver(() =>
          (window as unknown as { heard(text: string): void }).heard(
            node.textContent
          )
        ).observe(node, { childList: true })
      );
      await publish(page);
      await publish(page);
      await expect(blocked(page)).toBeVisible();
      expect(said.filter((text) => text !== '').map(spaced)).toEqual([
        '正在發布營業時間，請稍候。',
        SAID,
        '正在發布營業時間，請稍候。',
        SAID
      ]);
      answers.offline = true;
      await publish(page);
      await expect(blocked(page)).toBeHidden();
      await expect(top(page)).toContainText('未發布：');
      await expect(beside(page)).toContainText('未發布：');
      expect(await topShown(page)).toBe(true);
    });
  });

  for (const [name, form] of [
    ['weekly', '#weekly-form'],
    ['exception', '#date-exception-form'],
    ['closure', '#closure-form']
  ] as const)
    test(`結束沒有晚於開始：兩格都畫紅框、連到說明；改對就拿掉（${name}）`, async ({
      page
    }) => {
      await login(page);
      await showPanel(page, 'schedule-section');
      await settingsReady(page);
      if (name === 'weekly')
        await page.locator('.weekday-picker input').first().check();
      else await page.locator(`#${name}-date`).fill('2030-12-30');
      if (name === 'exception')
        await page.locator('#exception-kind').selectOption('extra_open');
      const start = page.locator(`#${name}-start`);
      const end = page.locator(`#${name}-end`);
      const plain = await end.evaluate(
        (node) => getComputedStyle(node).borderColor
      );
      await start.fill('15:00');
      await end.fill('14:00');
      const height = (await end.boundingBox())!.height;
      await page.locator(`${form} button[type="submit"]`).click();
      for (const field of [start, end]) {
        await expect(field).toHaveAttribute('aria-invalid', 'true');
        await expect(field).toHaveAccessibleDescription(
          /結束時間要晚於開始時間/
        );
      }
      expect(
        await end.evaluate((node) => getComputedStyle(node).borderColor)
      ).not.toBe(plain);
      expect((await end.boundingBox())!.height).toBe(height);
      // 還是不對：留著；改對了兩格一起拿掉。
      await end.fill('14:30');
      await expect(start).toHaveAttribute('aria-invalid', 'true');
      await end.fill('16:00');
      for (const field of [start, end])
        await expect(field).not.toHaveAttribute('aria-invalid');
    });

  for (const [name, start, end, empty] of [
    ['開始', '', '12:00', ['start']],
    ['結束', '09:00', '', ['end']],
    ['兩格都', '', '', ['start', 'end']]
  ] as const)
    test(`加開${name}沒填：請人填，只標沒填的那一格；填好就拿掉`, async ({
      page
    }) => {
      await login(page);
      await showPanel(page, 'schedule-section');
      await settingsReady(page);
      await page.locator('#exception-date').fill('2030-12-30');
      await page.locator('#exception-kind').selectOption('extra_open');
      await page.locator('#exception-start').fill(start);
      await page.locator('#exception-end').fill(end);
      const add = page.locator('#date-exception-form button[type="submit"]');
      const note = page.locator('#date-exception-form-status');
      await add.click();
      await expect(note).toHaveText('還沒加入：請填開始和結束時間。');
      const red = page.locator('#date-exception-form [aria-invalid="true"]');
      expect(
        await red.evaluateAll((nodes) => nodes.map(({ id }) => id.slice(10)))
      ).toEqual(empty);
      await expect(red.first()).toHaveAccessibleDescription(
        /請填開始和結束時間/
      );
      await page.locator('#exception-start').fill('09:00');
      await page.locator('#exception-end').fill('12:00');
      await expect(red).toHaveCount(0);
      await add.click();
      await expect(note).toContainText('這一天加好了');
    });

  test('加開填錯後改選「休診」：紅框和那一句都收掉，改回加開也不再出現', async ({
    page
  }) => {
    await login(page);
    await showPanel(page, 'schedule-section');
    await settingsReady(page);
    const kind = page.locator('#exception-kind');
    const add = page.locator('#date-exception-form button[type="submit"]');
    const note = page.locator('#date-exception-form-status');
    const red = page.locator('#date-exception-form [aria-invalid="true"]');
    await page.locator('#exception-date').fill('2030-12-30');
    await kind.selectOption('extra_open');
    await page.locator('#exception-start').fill('15:00');
    await page.locator('#exception-end').fill('14:00');
    await add.click();
    await expect(red).toHaveCount(2);
    await kind.selectOption('closed');
    await expect(note).toBeHidden();
    await add.click();
    await expect(note).toContainText('這一天加好了');
    await kind.selectOption('extra_open');
    await expect(red).toHaveCount(0);
    // 剛才加好的那一句是別件事，留著。
    await expect(note).toContainText('這一天加好了');
  });

  test('公告讀到了才有表單；還在讀時打的字，讀不到也留著看得到；填錯看得到原因', async ({
    page
  }) => {
    await serve(page);
    let fails = true;
    const wait = Promise.withResolvers<void>();
    await page.route('**/v1/announcement**', async (route) => {
      await wait.promise;
      return fails
        ? route.fulfill({ status: 503, json: {} })
        : route.fulfill({
            json: { status: 'draft', title: '', body: '', revision: 1 }
          });
    });
    await login(page, 'admin', {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    await showPanel(page, 'communications-section');
    const title = page.locator('#announcement-title');
    const note = page.locator('#announcement-form-status');
    await title.fill('先打的字😀');
    wait.resolve();
    await expect(note).toContainText('公告暫時讀不到');
    await expect(title).toHaveValue('先打的字😀');
    await expect(title).toBeVisible();
    fails = false;
    await showPanel(page, 'audit-section');
    await showPanel(page, 'communications-section');
    const save = page.locator('#announcement-form button[type="submit"]');
    await expect(save).toBeEnabled();
    await page.locator('#announcement-body').fill('內容');
    await save.click();
    await expect(note).toContainText('標題不能有');
    await expect(page.locator('#status')).toContainText('標題不能有');
    expect(await wholeSeen(note)).not.toEqual([]);
  });

  /** 把按鈕捲到貼著看得到的最底下，再往上 `up`；回傳按得到的那一點。 */
  const lifted = (button: Locator, up: number) =>
    button.evaluate((node, lift) => {
      const floor = () =>
        Math.min(
          innerHeight,
          ...['#schedule-dock', '#workspace-navigation']
            .map((name) => document.querySelector<HTMLElement>(name)!)
            .filter(
              (one) =>
                one.offsetHeight > 0 &&
                ['sticky', 'fixed'].includes(getComputedStyle(one).position) &&
                one.getBoundingClientRect().top > innerHeight / 3
            )
            .map((one) => one.getBoundingClientRect().top)
        );
      for (let again = 0; again < 3; again += 1)
        scrollBy({
          top: node.getBoundingClientRect().bottom - floor() + lift,
          behavior: 'instant'
        });
      const box = node.getBoundingClientRect();
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      return {
        x,
        y,
        // 手指按得到：沒有捲出上緣，也沒有被黏在頂端的東西蓋住。
        here: node.contains(document.elementFromPoint(x, y)),
        // 頁面最上面的按鈕捲不到底部：從捲得到的最低處按起。
        off: scrollY && Math.abs(box.bottom - floor() + lift)
      };
    }, up);
  for (const [width, percent] of [
    [390, 200],
    [1280, 100]
  ] as const)
    test(`加「特別的日子」時別人先發布了：按鈕貼著底部也看得到為什麼沒加入（${width}px，文字 ${percent}%）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await serve(page);
      const now = {
        publishedVersion: 1,
        publishedAt: '2030-10-16T05:00:00.000Z',
        schedule: structuredClone(initialState().schedule)
      };
      await page.route('**/v1/schedule', (route) =>
        route.fulfill({ json: now })
      );
      await login(page, 'admin', {
        fresh: true,
        path: '/staff?internalTestBooking=1'
      });
      await showPanel(page, 'schedule-section');
      await settingsReady(page);
      const day = page.locator('#exception-date');
      const button = page.locator('#date-exception-form button[type="submit"]');
      await day.fill('2030-12-31');
      await button.click();
      await expect(page.locator('#publish-schedule')).toBeEnabled();
      await day.fill('2030-12-30');
      if (percent > 100) await doubleText(page, percent);
      await settle(page);
      now.publishedVersion = 2;
      now.schedule.weeklyAvailability.shift();
      const at = await lifted(button, 0);
      expect(at.here).toBe(true);
      await page.mouse.click(at.x, at.y);
      const line = page.locator('#date-exception-form-status');
      await expect(line).toContainText('還沒加入：營業時間已被其他主管發布');
      // 沒存成以後會再讀一次，別人的新版換上來。
      await expect(page.locator('#schedule-exceptions')).not.toContainText(
        '12月31日'
      );
      expect(await wholeSeen(line)).not.toEqual([]);
    });

  // 失敗了，畫面一定要說：不管按的時候按鈕在畫面的哪裡、之後畫面怎麼變。
  /** 公告：存的時候別人先存了一版。 */
  const takenAnnouncement = async (page: Page) => {
    let taken = false;
    await page.route('**/v1/announcement**', (route) => {
      if (route.request().method() === 'GET')
        return route.fulfill({
          json: {
            status: 'draft',
            title: taken ? '別人的標題' : '原本的標題',
            body: '內容',
            revision: taken ? 2 : 1
          }
        });
      taken = true;
      return route.fulfill({
        status: 409,
        json: { error: { code: 'CONFLICT', message: '版本不對' } }
      });
    });
  };
  for (const [width, height] of [
    [1366, 650],
    [1280, 600],
    [1280, 680]
  ] as const)
    test(`在公告標題按 Enter，別人先改過了：重讀完還是看得到沒存成（${width}×${height}）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height });
      await serve(page);
      await takenAnnouncement(page);
      await login(page, 'admin', {
        fresh: true,
        path: '/staff?internalTestBooking=1'
      });
      await showPanel(page, 'communications-section');
      const title = page.locator('#announcement-title');
      await expect(title).toHaveValue('原本的標題');
      await title.fill('我寫的標題');
      await title.press('Enter');
      const line = page.locator('#announcement-form-status');
      await expect(line).toContainText('別人剛改過公告。');
      // 游標還在欄位裡：重讀完不換上，標題旁多一行，整頁往下推。
      await expect(page.locator('#sync-text')).toContainText('有新資料');
      expect(await wholeSeen(line)).not.toEqual([]);
    });

  for (const [width, height] of [
    [1280, 720],
    [1366, 650]
  ] as const)
    test(`在每週時段按 Enter，別人先發布了：重讀完還是看得到沒加入（${width}×${height}）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height });
      await serve(page);
      const now = {
        publishedVersion: 1,
        publishedAt: '2030-10-16T05:00:00.000Z',
        schedule: structuredClone(initialState().schedule)
      };
      await page.route('**/v1/schedule', (route) =>
        route.fulfill({ json: now })
      );
      await login(page, 'admin', {
        fresh: true,
        path: '/staff?internalTestBooking=1'
      });
      await showPanel(page, 'schedule-section');
      await settingsReady(page);
      await page.locator('#exception-date').fill('2030-12-31');
      await page.locator('#date-exception-form button[type="submit"]').click();
      await expect(page.locator('#publish-schedule')).toBeEnabled();
      await page
        .locator('#schedule-section .weekday-picker .st-chip')
        .first()
        .click();
      await page.locator('#weekly-start').fill('09:00');
      await page.locator('#weekly-end').fill('10:00');
      now.publishedVersion = 2;
      now.schedule.weeklyAvailability.pop();
      await page.locator('#weekly-end').press('Enter');
      const line = page.locator('#weekly-form-status');
      await expect(line).toContainText('還沒加入：營業時間已被其他主管發布');
      await expect(page.locator('#sync-text')).toContainText('有新資料');
      expect(await wholeSeen(line)).not.toEqual([]);
    });

  for (const [width, height, percent] of [
    [390, 844, 100],
    [390, 844, 200],
    [1280, 844, 100],
    [1280, 844, 200],
    [667, 375, 200]
  ] as const)
    for (const draft of [false, true])
      for (const what of ['加入', '儲存公告'] as const)
        test(`按鈕貼著畫面底部時按「${what}」沒存成：頂端或旁邊至少一處整句看得到（${width}×${height}，文字 ${percent}%，${draft ? '有' : '沒有'}草稿）`, async ({
          page
        }) => {
          await page.setViewportSize({ width, height });
          await serve(page);
          await takenAnnouncement(page);
          await login(page, 'admin', {
            fresh: true,
            path: '/staff?internalTestBooking=1'
          });
          await showPanel(page, 'schedule-section');
          await settingsReady(page);
          if (draft) {
            await page.locator('#exception-date').fill('2030-12-31');
            await page
              .locator('#date-exception-form button[type="submit"]')
              .click();
            await expect(page.locator('#publish-schedule')).toBeEnabled();
          }
          const form =
            what === '加入'
              ? page.locator('[data-blocked-kind="initial"]')
              : page.locator('#announcement-form');
          if (what === '加入')
            await page.locator('#blocked-initial').fill('10:15');
          else {
            await showPanel(page, 'communications-section');
            await expect(page.locator('#announcement-title')).toHaveValue(
              '原本的標題'
            );
          }
          if (percent > 100) await doubleText(page, percent);
          await settle(page);
          const button = form.locator('button[type="submit"]');
          const line = page.locator(
            what === '加入'
              ? '#blocked-times-form-status'
              : '#announcement-form-status'
          );
          // 第一次貼著底部，之後每次往上 40px。
          for (let up = 0; up <= 320; up += 40) {
            await expect(button).toBeEnabled();
            const at = await lifted(button, up);
            if (up === 0) {
              expect(at.off).toBeLessThan(2);
              expect(at.here).toBe(true);
            }
            // 已經捲到頁面最底，或按鈕捲出上緣：沒有更上面的位置了。
            else if (at.off >= 2 || !at.here) break;
            const refused =
              what === '儲存公告' &&
              page.waitForResponse(
                (answer) =>
                  answer.url().includes('/v1/announcement') &&
                  answer.request().method() !== 'GET'
              );
            await page.mouse.click(at.x, at.y);
            await refused;
            await expect(line).toContainText(
              what === '加入' ? '還沒加入：' : '別人剛改過公告。'
            );
            await expect(button).toBeEnabled();
            // 手機橫放又放大兩倍，一行只有十幾個字：頂端的框裡往下捲，有箭頭。
            const seen = height < 400 ? whereSaid : wholeSeen;
            expect(await seen(line), `往上 ${up}px`).not.toEqual([]);
          }
        });

  test('按「儲存公告」後換到別頁，沒存成、也讀不到別人那一版：那一頁一直看得到原因', async ({
    page
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await serve(page);
    const saving = Promise.withResolvers<void>();
    const saved = Promise.withResolvers<void>();
    const reading = Promise.withResolvers<void>();
    let taken = false;
    await page.route('**/v1/announcement**', async (route) => {
      if (route.request().method() !== 'GET') {
        saving.resolve();
        await saved.promise;
        taken = true;
        return route.fulfill({
          status: 409,
          json: { error: { code: 'CONFLICT', message: '版本不對' } }
        });
      }
      if (!taken)
        return route.fulfill({
          json: { status: 'draft', title: '標題', body: '內容', revision: 1 }
        });
      await reading.promise;
      return route.fulfill({ status: 503, json: {} });
    });
    await login(page, 'admin', {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    const top = page.locator('#status');
    await showPanel(page, 'communications-section');
    await expect(page.locator('#announcement-title')).toHaveValue('標題');
    await page.locator('#announcement-form button[type="submit"]').click();
    await saving.promise;
    await showPanel(page, 'audit-section');
    saved.resolve();
    await expect(top).toContainText('你寫的還在');
    expect((await top.boundingBox())!.height).toBeGreaterThan(1);
    reading.resolve();
    await expect(top).toContainText('現在讀不到最新內容');
    expect((await top.boundingBox())!.height).toBeGreaterThan(1);
    await expect(top).toBeInViewport({ ratio: 1 });
  });

  for (const [where, percent] of [
    ['點進標題還沒打字', 100],
    ['捲到下面', 100],
    ['捲到下面', 200]
  ] as const)
    test(`公告還在讀時${where}，這時讀不到：看得到原因，不把人趕走（文字 ${percent}%）`, async ({
      page
    }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await serve(page);
      const wait = Promise.withResolvers<void>();
      await page.route('**/v1/announcement**', async (route) => {
        await wait.promise;
        return route.fulfill({ status: 503, json: {} });
      });
      await login(page, 'admin', {
        fresh: true,
        path: '/staff?internalTestBooking=1'
      });
      await showPanel(page, 'communications-section');
      await settingsReady(page);
      const title = page.locator('#announcement-title');
      const top = page.locator('#status');
      if (percent > 100) await doubleText(page, percent);
      if (where === '捲到下面')
        await page.evaluate(() =>
          window.scrollTo({ top: 1e6, behavior: 'instant' })
        );
      else await title.click();
      wait.resolve();
      await expect(top).toContainText('公告暫時讀不到');
      if (where === '捲到下面') {
        // 表單收起來，頁面變短：那一句整句在畫面上就只寫那裡，不然寫在頂端。
        await expect(title).toBeHidden();
        await settle(page);
        const seen = page.locator(
          percent > 100 ? '#status' : '#announcement-form-status'
        );
        await expect(seen).toBeInViewport({ ratio: 1 });
        expect((await top.boundingBox())!.height > 1).toBe(percent > 100);
        return;
      }
      await expect(top).toBeInViewport({ ratio: 1 });
      expect((await top.boundingBox())!.height).toBeGreaterThan(1);
      await expect(title).toBeFocused();
      await page.keyboard.type('接著打的字');
      await expect(title).toHaveValue('接著打的字');
    });

  test('示範模式兩個分頁：另一頁先發布了，照說明放棄草稿再改，就能發布', async ({
    page,
    context
  }) => {
    await login(page);
    const other = await context.newPage();
    const add = async (tab: Page, date: string) => {
      await tab.locator('#exception-date').fill(date);
      await tab.locator('#date-exception-form button[type="submit"]').click();
      await expect(tab.locator('#publish-schedule')).toBeEnabled();
    };
    const publish = async (tab: Page) => {
      await tab.locator('#publish-schedule').click();
      await tab.getByRole('button', { name: '發布營業時間' }).click();
    };
    for (const tab of [page, other]) {
      await tab.goto('/staff#schedule-section');
      await settingsReady(tab);
    }
    // 新開的分頁會先跳當天的提醒。
    const notice = other.locator('.confirm-dialog.is-notice');
    await notice.getByRole('button').click();
    await expect(notice).toBeHidden();
    await add(other, '2030-12-30');
    await add(page, '2030-12-31');
    await publish(page);
    await expect(page.locator('#status')).toContainText('營業時間已發布');
    await publish(other);
    const why = other.locator('#schedule-publish-blocked');
    await expect(why).toContainText('請先放棄草稿再改');
    await other.locator('#discard-schedule').click();
    await other.getByRole('button', { name: '捨棄草稿' }).click();
    await expect(why).toBeHidden();
    await add(other, '2030-12-30');
    await publish(other);
    await expect(other.locator('#status')).toContainText('營業時間已發布');
  });

  test('套用維護的確認框開著時頁面重畫：照按下去那一刻填的送出', async ({
    page
  }) => {
    await login(page);
    await showPanel(page, 'communications-section');
    await settingsReady(page);
    await page.locator('#maintenance-enabled').check();
    await page.locator('#maintenance-title').fill('合成維護標題');
    await page.locator('#maintenance-form button[type="submit"]').click();
    const dialog = page.locator('.confirm-dialog');
    await expect(dialog).toBeVisible();
    // 按了瀏覽器的上一頁、又回來：欄位換回原本存的。
    for (const hash of ['audit-section', 'communications-section'])
      await page.evaluate((next) => {
        window.location.hash = next;
      }, hash);
    await expect(page.locator('#maintenance-enabled')).not.toBeChecked();
    await dialog.getByRole('button', { name: '套用維護模式' }).click();
    await expect(page.locator('#maintenance-title')).toHaveValue(
      '合成維護標題'
    );
    await expect(page.locator('#maintenance-enabled')).toBeChecked();
  });

  test('公告讀不到：換到別頁就收掉，回來再讀一次；別的錯誤照舊留著', async ({
    page
  }) => {
    await serve(page);
    let reads = 0;
    await page.route('**/v1/announcement**', (route) => {
      reads += 1;
      return route.fulfill({ status: 503, json: {} });
    });
    await login(page, 'admin', {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    const top = page.locator('#status');
    await showPanel(page, 'communications-section');
    await expect(top).toContainText('公告暫時讀不到');
    // 只在那一塊看得到一次；空的表單會被當成真的沒有公告，收起來。
    await expect(page.locator('#announcement-form-status')).toBeVisible();
    expect((await top.boundingBox())!.height).toBe(1);
    await expect(page.locator('#announcement-title')).toBeHidden();
    await expect(page.locator('#announcement-preview')).toBeHidden();
    const before = reads;
    await showPanel(page, 'audit-section');
    await expect(top).toBeEmpty();
    await showPanel(page, 'communications-section');
    await expect(top).toContainText('公告暫時讀不到');
    expect(reads).toBeGreaterThan(before);
    await showPanel(page, 'schedule-section');
    await settingsReady(page);
    await page.locator('#weekly-form button[type="submit"]').click();
    await expect(top).toContainText('先選要加到週幾');
    await showPanel(page, 'audit-section');
    await expect(top).toContainText('先選要加到週幾');
  });

  for (const [width, percent] of [
    [320, 100],
    [390, 200],
    [390, 100],
    [1280, 100]
  ] as const)
    test(`諮詢師名單：再長的名字也看得到全部，停用的確認框寫出是哪一位（${width}px，文字 ${percent}%）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 844 });
      const served = await serve(page);
      const LONG = '歐陽合成諮詢師很長的名字一共二十個字甲乙';
      served.roster[0]!.displayName = LONG;
      await login(page, 'admin', {
        fresh: true,
        path: '/staff?internalTestBooking=1'
      });
      await showPanel(page, 'accounts-section');
      await settingsReady(page);
      if (percent > 100) await doubleText(page, percent);
      const row = page.locator('#accounts-section .consultant-row').first();
      const name = row.locator('.roster-name');
      const field = row.getByLabel('諮詢師姓名');
      await expect(name).toHaveText(LONG);
      await expect(field).toHaveValue(LONG);
      // 每一個字都在那一格裡面，沒有切掉，也沒有伸到按鈕上。
      const seen = await row.evaluate((node) => {
        const text = node.querySelector('.roster-name')!;
        const range = document.createRange();
        range.selectNodeContents(text);
        const box = (one: Element) => one.getBoundingClientRect();
        const buttons = [...node.querySelectorAll('button')].map(box);
        const lines = [...range.getClientRects()];
        return {
          inside: lines.every(
            (line) =>
              line.left >= box(node).left - 1 &&
              line.right <= box(node).right + 1 &&
              buttons.every(
                (button) =>
                  line.right <= button.left ||
                  line.bottom <= button.top ||
                  line.top >= button.bottom
              )
          ),
          own: buttons.every(
            (button) => button.top >= Math.max(...lines.map((l) => l.bottom))
          ),
          wide: document.documentElement.scrollWidth - innerWidth,
          mark: getComputedStyle(text).textOverflow
        };
      });
      expect(seen).toEqual({
        inside: true,
        own: width === 320 || percent > 100,
        wide: 0,
        mark: 'clip'
      });
      // 點名字就是改名字；打的字跟著換，離開也看得到。
      await name.scrollIntoViewIfNeeded();
      const at = (await name.boundingBox())!;
      await page.mouse.click(at.x + 10, at.y + at.height / 2);
      await expect(field).toBeFocused();
      await expect(name).toBeHidden();
      await field.fill('許小雯');
      await field.blur();
      await expect(name).toHaveText('許小雯');
      await expect(name).toBeVisible();
      await row.getByRole('button', { name: '停用' }).click();
      await expect(page.locator('.confirm-dialog')).toContainText(LONG);
    });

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

test('營業時間：刪除是垃圾桶，說得出刪哪一天；版本號不顯示', async ({
  page
}) => {
  await login(page);
  await page.goto('/staff#schedule-section');
  await settingsReady(page);
  const remove = page.locator('.st-day .st-x');
  expect(await remove.count()).toBeGreaterThan(0);
  for (const button of await remove.all()) {
    // 垃圾桶有蓋子（橫的一劃）和桶身；叉叉只有兩條斜線。
    expect(await button.locator('svg path').first().getAttribute('d')).toMatch(
      /^M5 7h14/
    );
    await expect(button).toHaveAccessibleName(/^刪除/);
  }
  await expect(page.locator('#schedule-version-chip')).toHaveText('已發布');
  expect(await page.locator('#schedule-section').innerText()).not.toMatch(
    /第\s*\d+\s*版/
  );
});

test('營業時間手機：四段設定之間有一條粗的分隔', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);
  await page.goto('/staff#schedule-section');
  await settingsReady(page);
  const blocks = page.locator('#draft-schedule > .st-block');
  await expect(blocks).toHaveCount(4);
  const edges = await blocks.evaluateAll((all) =>
    all.map((node) => {
      const { borderTopWidth, paddingTop, marginTop } = getComputedStyle(node);
      return [borderTopWidth, paddingTop, marginTop].map(parseFloat);
    })
  );
  for (const [line, inside, outside] of edges.slice(1)) {
    expect(line).toBeGreaterThanOrEqual(6);
    expect(inside).toBeGreaterThanOrEqual(16);
    expect(outside).toBeGreaterThanOrEqual(16);
  }
});

for (const width of [320, 390])
  test(`營業時間放大到兩倍：時間完整、不碰到刪除鍵（${width}px）`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await login(page);
    await page.goto('/staff#schedule-section');
    await settingsReady(page);
    await doubleText(page);
    const days = page.locator('.st-day:has(.st-x)');
    expect(await days.count()).toBeGreaterThan(0);
    const bad = await days.evaluateAll((all) =>
      all.flatMap((day) => {
        const [x, track] = ['.st-x', '.st-track'].map((selector) =>
          day.querySelector(selector)!.getBoundingClientRect()
        );
        return [...day.querySelectorAll('.st-track > *')].flatMap((bar) => {
          const range = document.createRange();
          range.selectNodeContents(bar);
          const text = range.getBoundingClientRect();
          const hits =
            text.right > x!.left - 4 &&
            text.left < x!.right &&
            text.bottom > x!.top &&
            text.top < x!.bottom;
          return hits || text.right > track!.right + 1 ? [bar.textContent] : [];
        });
      })
    );
    expect(bad).toEqual([]);
  });

for (const width of [390, 1280])
  test(`諮詢師：第一句說能做什麼；「停用」是紅字白底，和「改名」分得出來（${width}px）`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await serve(page);
    await login(page, 'admin', {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    await showPanel(page, 'accounts-section');
    await settingsReady(page);
    await expect(
      page.locator('#accounts-section .section-description').first()
    ).toHaveText(/^在這裡新增、改名或停用諮詢師。/);
    const person = page.locator('#accounts-section .consultant-row').first();
    const look = async (name: string) => {
      const button = person.getByRole('button', { name });
      return {
        face: await button.evaluate(ownFace),
        ...(await button.evaluate((node) => {
          const { backgroundColor, color } = getComputedStyle(node);
          return { backgroundColor, color };
        }))
      };
    };
    const [rename, stop] = [await look('改名'), await look('停用')];
    expect(stop.color).not.toBe(rename.color);
    const [red, green, blue] = stop.color.match(/[\d.]+/g)!.map(Number);
    expect(red).toBeGreaterThan(green! + 60);
    expect(red).toBeGreaterThan(blue! + 60);
    // 不是一塊紅色：底和「改名」一樣。
    expect(stop.backgroundColor).toBe(rename.backgroundColor);
    expect(stop.face).toBe('none');
  });
