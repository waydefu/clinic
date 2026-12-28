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
    const publish = async (page: Page) => {
      const box = (await page.locator('#publish-schedule').boundingBox())!;
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await page.getByRole('button', { name: '發布營業時間' }).click();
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

    for (const [width, percent] of [
      [320, 100],
      [390, 200],
      [1280, 200]
    ] as const)
      test(`別的原因沒發布：驚嘆號自己一欄，每一行都對齊（${width}px，文字 ${percent}%）`, async ({
        page
      }) => {
        await open(page, width, percent);
        await page.route('**/v1/schedule/publish', (route) =>
          route.fulfill({
            status: 409,
            json: {
              error: {
                code: 'CONFLICT',
                message: `${'這份營業時間現在不能發布，請再看一次。'.repeat(4)}`
              }
            }
          })
        );
        await publish(page);
        const box = beside(page);
        await expect(box).toContainText('未發布');
        await settle(page);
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
