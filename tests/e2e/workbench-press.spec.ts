import type { Locator, Page } from '@playwright/test';

import { serve, visit } from './support/followup';
import { expect, test } from './support/test';
import { settle } from './support/text-size';
import { login, openCard, showPanel } from './support/workbench';

// 手按著按鈕的時候，背景更新剛好回來：畫面不動、那一下照樣算數（modules/press.js）。
// 姓名、電話、編號都是合成值。

async function openToday(page: Page) {
  await page.clock.setFixedTime(new Date('2030-10-16T14:00:00+08:00'));
  const row = (id: string, name: string, time: string) =>
    visit(id, {
      status: 'confirmed',
      startsAt: new Date(`2030-10-16T${time}:00+08:00`).toISOString(),
      endsAt: new Date(`2030-10-16T${time}:30+08:00`).toISOString(),
      patient: { name, phone: '0912345678' }
    });
  const served = await serve(page, {
    rows: [
      row('appointment_a', '王美玲', '15:00'),
      row('appointment_b', '陳志豪', '16:00')
    ]
  });
  await login(page, 'front', {
    fresh: true,
    path: '/staff?internalTestBooking=1'
  });
  await showPanel(page, 'overview');
  return served;
}

/** 按一次「重新整理」，讀到一半停住；`answer` 讓它讀完（或讀不到）。 */
async function holdRefresh(page: Page, fails: boolean) {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let reading = false;
  await page.route('**/v1/slots*', async (route) => {
    reading = true;
    await held;
    return fails ? route.abort() : route.fallback();
  });
  await page.locator('#sync-refresh').dispatchEvent('click');
  await expect.poll(() => reading).toBe(true);
  return async () => {
    const read = fails
      ? page.waitForEvent('requestfailed')
      : page.waitForResponse('**/v1/slots*');
    release();
    await read;
    await settle(page);
  };
}

type Press = { down: () => Promise<void>; up: () => Promise<void> };
type Hand = '滑鼠' | '手指' | '手指，click 晚 25ms 到';

/**
 * 在這顆按鈕中間按下、放開。手指在 Chromium 用 CDP 送真的觸控，但電腦上 pointerup 和 click
 * 幾乎同時到，看不出手機上「放開後隔一下才有 click」的問題；WebKit 也沒有 CDP。所以另外在頁面裡
 * 照手機的順序模擬（不是真的觸控）：pointerup，隔 25ms，再對那個位置當時的東西送 click。
 */
async function pressOn(
  page: Page,
  target: Locator,
  hand: Hand
): Promise<Press> {
  await target.scrollIntoViewIfNeeded();
  await settle(page);
  const box = (await target.boundingBox())!;
  const x = Math.round(box.x + box.width / 2);
  const y = Math.round(box.y + box.height / 2);
  if (hand === '滑鼠') {
    await page.mouse.move(x, y);
    return { down: () => page.mouse.down(), up: () => page.mouse.up() };
  }
  if (hand === '手指' && test.info().project.name.startsWith('chromium')) {
    const cdp = await page.context().newCDPSession(page);
    const touch = async (type: 'touchStart' | 'touchEnd') => {
      await cdp.send('Input.dispatchTouchEvent', {
        type,
        touchPoints: type === 'touchStart' ? [{ x, y }] : []
      });
    };
    return { down: () => touch('touchStart'), up: () => touch('touchEnd') };
  }
  const fire = (type: 'pointerdown' | 'pointerup') =>
    page.evaluate(
      async ([name, left, top]) => {
        const at = () => document.elementFromPoint(left, top)!;
        at().dispatchEvent(
          new PointerEvent(name, {
            bubbles: true,
            pointerId: 7,
            pointerType: 'touch'
          })
        );
        if (name === 'pointerdown') return;
        await new Promise((resolve) => setTimeout(resolve, 25));
        const button = at();
        button.closest<HTMLElement>('button, a, input')?.focus();
        button.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true })
        );
      },
      [type, x, y] as const
    );
  return { down: () => fire('pointerdown'), up: () => fire('pointerup') };
}

/** 記下 click 落在哪一顆。 */
async function watchClicks(page: Page, target: Locator) {
  await target.evaluate((node) => {
    const seen: boolean[] = [];
    Object.assign(window, { clicksOnTarget: seen });
    document.addEventListener(
      'click',
      ({ target: hit }) => seen.push(node.contains(hit as Node)),
      true
    );
  });
  return () =>
    page.evaluate(
      () => (window as unknown as { clicksOnTarget: boolean[] }).clicksOnTarget
    );
}

const line = (page: Page) => page.locator('#sync-line');
const failed = (page: Page) => page.locator('#sync-title');
const cardA = (page: Page) =>
  page.locator('#today-list [data-appointment-card="appointment_a"]');

const HANDS = [
  ['手指', 390, 844],
  ['手指，click 晚 25ms 到', 390, 844],
  ['滑鼠', 390, 844],
  ['滑鼠', 1280, 900]
] as const;

for (const [hand, width, height] of HANDS)
  test.describe(`${hand}，${width}px`, () => {
    test.use({
      viewport: { width, height },
      ...(hand !== '滑鼠' ? { hasTouch: true, isMobile: true } : {})
    });

    const ACTIONS = {
      換日: {
        target: (page: Page) => page.locator('#today-next'),
        done: (page: Page) =>
          expect(page.locator('#overview .today-head')).toContainText(
            '10月17日'
          )
      },
      到診: {
        target: (page: Page) =>
          cardA(page).locator('[data-appointment-action="arrive"]').first(),
        done: (page: Page) =>
          expect(page.locator('.confirm-dialog[open]')).toContainText('王美玲')
      }
    };
    for (const [what, fails] of [
      ['讀完', false],
      ['讀不到', true]
    ] as const)
      for (const [name, { target, done }] of Object.entries(ACTIONS))
        test(`按著「${name}」時背景更新${what}：按鈕不動，那一下照樣算數`, async ({
          page
        }) => {
          await openToday(page);
          const button = target(page);
          const press = await pressOn(page, button, hand);
          const answer = await holdRefresh(page, fails);
          const clicks = await watchClicks(page, button);
          const before = await button.boundingBox();
          await press.down();
          await answer();
          expect(await button.boundingBox()).toEqual(before);
          await press.up();
          await done(page);
          expect(await clicks()).toEqual([true]);
          // 放開之後，更新的結果照樣寫出來。
          await expect(line(page)).toHaveClass(
            fails ? /is-failed/ : /^(?!.*is-(failed|waiting))/
          );
        });

    for (const [what, fails] of [
      ['讀完', false],
      ['讀不到', true]
    ] as const)
      test(`備註打到一半時更新剛好${what}：按「儲存」照樣存得到`, async ({
        page
      }) => {
        const { posted } = await openToday(page);
        const card = cardA(page);
        await openCard(card);
        const save = card
          .locator('.notes-form')
          .getByRole('button', { name: '儲存' });
        await card.locator('.appt-note-input').fill('要輪椅');
        const press = await pressOn(page, save, hand);
        const answer = await holdRefresh(page, fails);
        const clicks = await watchClicks(page, save);
        const before = await save.boundingBox();
        await press.down();
        await answer();
        expect(await save.boundingBox()).toEqual(before);
        await press.up();
        await expect(page.locator('#status')).toContainText('備註已更新');
        expect(await clicks()).toEqual([true]);
        expect(posted.map(({ path }) => path.split('/').pop())).toEqual([
          'notes'
        ]);
      });

    test('存好的結果回來時正按著別的按鈕：那一下照樣算數', async ({ page }) => {
      await openToday(page);
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      let writing = false;
      await page.route('**/v1/bookings/*/notes', async (route) => {
        writing = true;
        await held;
        return route.fallback();
      });
      const card = cardA(page);
      await openCard(card);
      await card.locator('.appt-note-input').fill('要輪椅');
      await card
        .locator('.notes-form')
        .getByRole('button', { name: '儲存' })
        .click();
      await expect.poll(() => writing).toBe(true);
      const next = page
        .locator('#today-list [data-appointment-card="appointment_b"]')
        .locator('[data-appointment-action="arrive"]')
        .first();
      const press = await pressOn(page, next, hand);
      const clicks = await watchClicks(page, next);
      const before = await next.boundingBox();
      await press.down();
      const saved = page.waitForResponse('**/v1/bookings/*/notes');
      release();
      await saved;
      await settle(page);
      expect(await next.boundingBox()).toEqual(before);
      await press.up();
      await expect(page.locator('.confirm-dialog[open]')).toContainText(
        '陳志豪'
      );
      expect(await clicks()).toEqual([true]);
      await expect(page.locator('#status')).toContainText('備註已更新');
    });
  });

test.describe('放開的事件不見了，「現在更新不了」還是會寫出來', () => {
  test.use({ viewport: { width: 390, height: 844 } });
  const synthetic = (page: Page, type: string, pointerType = 'mouse') =>
    page.evaluate(
      ([name, kind]) =>
        document.querySelector('#today-next')!.dispatchEvent(
          name === 'contextmenu'
            ? new MouseEvent(name, { bubbles: true, cancelable: true })
            : new PointerEvent(name!, {
                bubbles: true,
                pointerId: 7,
                pointerType: kind
              })
        ),
      [type, pointerType]
    );

  for (const [what, end] of [
    ['右鍵選單', 'contextmenu'],
    ['系統收走這一下', 'pointercancel']
  ] as const)
    test(`按下後只來了${what}`, async ({ page }) => {
      await openToday(page);
      const answer = await holdRefresh(page, true);
      await synthetic(page, 'pointerdown');
      await answer();
      await expect(failed(page)).toBeHidden();
      await synthetic(page, end);
      await expect(failed(page)).toBeVisible();
    });

  test('按下後切到別的視窗', async ({ page }) => {
    await openToday(page);
    const answer = await holdRefresh(page, true);
    await synthetic(page, 'pointerdown');
    await answer();
    await expect(failed(page)).toBeHidden();
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await expect(failed(page)).toBeVisible();
  });

  test('手指放開後沒有 click（滑開了）', async ({ page }) => {
    await openToday(page);
    const answer = await holdRefresh(page, true);
    await synthetic(page, 'pointerdown', 'touch');
    await answer();
    await synthetic(page, 'pointerup', 'touch');
    await expect(failed(page)).toBeVisible();
  });

  test('用滑鼠打開下拉選單、改用鍵盤關掉', async ({ page }) => {
    await openToday(page);
    await showPanel(page, 'appointments-section');
    const select = page.locator('#appointment-status-filter');
    const box = (await select.boundingBox())!;
    const answer = await holdRefresh(page, true);
    // 系統選單會把放開的事件收走：只送按下，不送放開。
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.keyboard.press('Escape');
    await answer();
    await expect(failed(page)).toBeVisible({ timeout: 2_000 });
  });

  test('什麼放開的事件都沒有：最多停 5 秒', async ({ page }) => {
    await openToday(page);
    const answer = await holdRefresh(page, true);
    const box = (await page.locator('#today-next').boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await answer();
    await expect(failed(page)).toBeHidden();
    await expect(failed(page)).toBeVisible({ timeout: 8_000 });
  });

  test('填到一半的不會被換掉：放開後只寫說明', async ({ page }) => {
    await openToday(page);
    await openCard(cardA(page));
    const note = cardA(page).locator('.appt-note-input');
    await note.fill('要輪椅');
    const answer = await holdRefresh(page, false);
    await synthetic(page, 'pointerdown');
    await answer();
    await synthetic(page, 'contextmenu');
    await expect(page.locator('#sync-text')).toContainText(
      '有新資料，填完或取消勾選後會更新。'
    );
    await expect(note).toHaveValue('要輪椅');
  });
});

test('按「重新整理」後正按著別處，結果才回來：放開後報讀的是新的結果', async ({
  page
}) => {
  await openToday(page);
  const said = page.locator('#sync-said');
  const next = page.locator('#today-next');
  const press = await pressOn(page, next, '滑鼠');
  const answer = await holdRefresh(page, true);
  await press.down();
  await answer();
  await expect(said).toHaveText('');
  await press.up();
  await expect(said).toHaveText(/^現在更新不了。這是 14:00 的資料/);
});

test('按著的時候剛好到了每分鐘自己重畫的那一刻：按鈕不換掉，那一下照樣算數', async ({
  page
}) => {
  // 每分鐘那一次由測試自己觸發，才剛好落在按著的時候。時鐘先裝好，再包它的 setInterval。
  await page.clock.setFixedTime(new Date('2030-10-16T14:00:00+08:00'));
  await page.addInitScript(() => {
    const real = window.setInterval.bind(window);
    window.setInterval = ((run: () => void, ms: number, ...rest: unknown[]) => {
      if (ms === 60_000) Object.assign(window, { everyMinute: run });
      return real(run, ms, ...rest);
    }) as typeof window.setInterval;
  });
  await openToday(page);
  const arrive = cardA(page).locator('[data-appointment-action="arrive"]');
  const press = await pressOn(page, arrive.first(), '滑鼠');
  const clicks = await watchClicks(page, arrive.first());
  await arrive.first().evaluate((node) => node.setAttribute('data-old', ''));
  // 15:00 的王美玲過了半小時變「未到」，那一刻清單整份重畫。
  await page.clock.setFixedTime(new Date('2030-10-16T15:31:00+08:00'));
  await press.down();
  await page.evaluate(() =>
    (window as unknown as { everyMinute: () => Promise<void> }).everyMinute()
  );
  await settle(page);
  await expect(page.locator('[data-old]')).toHaveCount(1);
  await press.up();
  await expect(page.locator('.confirm-dialog[open]')).toContainText('王美玲');
  expect(await clicks()).toEqual([true]);
  await expect(page.locator('[data-old]')).toHaveCount(0);
});
