import type { Locator, Page, Route } from '@playwright/test';

import { serve, visit } from './support/followup';
import { pressOn, watchClicks } from './support/press';
import { expect, test } from './support/test';
import { settle } from './support/text-size';
import {
  chooseWho,
  login,
  openCard,
  showAllAppointments,
  showPanel
} from './support/workbench';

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

test('按著成功的訊息時剛好滿六秒：放開才離開頂端', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  // 時鐘先裝好，再包它的 setTimeout。
  await page.clock.setFixedTime(new Date('2030-10-16T14:00:00+08:00'));
  await page.addInitScript(() => {
    const real = window.setTimeout.bind(window);
    window.setTimeout = ((run: () => void, ms?: number, ...rest: unknown[]) => {
      if (ms !== 6_000) return real(run, ms, ...rest);
      Object.assign(window, { sixSeconds: run });
      return 0;
    }) as typeof window.setTimeout;
  });
  await openToday(page);
  const card = cardA(page);
  await openCard(card);
  await card.locator('.appt-note-input').fill('要輪椅');
  await card
    .locator('.notes-form')
    .getByRole('button', { name: '儲存' })
    .click();
  const status = page.locator('#status');
  await expect(status).toContainText('備註已更新');
  await status.dispatchEvent('pointerdown', { pointerId: 7 });
  await page.evaluate(() =>
    (window as unknown as { sixSeconds: () => void }).sixSeconds()
  );
  await expect(status).not.toHaveAttribute('data-settled');
  await status.dispatchEvent('pointercancel', { pointerId: 7 });
  await expect(status).toHaveAttribute('data-settled');
});

// 送出還沒回來時清單重畫，畫面上換成新的一顆：那一顆也要是「處理中…」，不能再按一次。
test.describe('送出途中清單重畫', () => {
  test.use({ viewport: { width: 1280, height: 900 } });
  const BUSY = [{ text: '處理中…', disabled: true }];
  const look = (buttons: Locator) =>
    buttons.evaluateAll((nodes) =>
      nodes.map((node) => ({
        text: node.textContent?.trim(),
        disabled: (node as HTMLButtonElement).disabled
      }))
    );
  const inToday = (page: Page, id = 'a') =>
    page.locator(`#today-list [data-appointment-card="appointment_${id}"]`);
  const arriveOf = (page: Page) =>
    inToday(page).locator('[data-appointment-action="arrive"]');
  const confirm = (page: Page) =>
    page.locator('.confirm-dialog[open] button').last().click();

  /** 扣住符合的寫入；`answer` 決定怎麼回，之後的照常收下。`sent` 是送了幾次。 */
  async function holdSend(page: Page, url: string) {
    const answered = Promise.withResolvers<void>();
    let reply: ((route: Route) => Promise<void>) | undefined;
    const held = {
      sent: 0,
      reached: () => expect.poll(() => held.sent).toBe(1),
      answer: async (how?: (route: Route) => Promise<void>) => {
        reply = how;
        answered.resolve();
        await expect(page.locator('#status')).not.toContainText('請稍候');
        await settle(page);
      }
    };
    await page.route(url, async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      held.sent += 1;
      if (held.sent > 1) return route.fallback();
      await answered.promise;
      return reply === undefined ? route.fallback() : reply(route);
    });
    return held;
  }
  /** 別台改了別筆、這一頁超過 30 秒沒更新：回到這個分頁就重讀，等 `button` 換成新的一顆。 */
  async function redraw(page: Page, button: Locator) {
    const old = (await button.elementHandle())!;
    await page.clock.setFixedTime(new Date('2030-10-16T14:00:40+08:00'));
    await page.evaluate(() =>
      document.dispatchEvent(new Event('visibilitychange'))
    );
    await expect
      .poll(() => old.evaluate((node) => node.isConnected))
      .toBe(false);
    await settle(page);
  }

  test('確認框開著時背景更新，再按確認：畫面上那一顆在處理中，只送一次', async ({
    page
  }) => {
    await openToday(page);
    const held = await holdSend(page, '**/v1/bookings/*/arrive');
    await arriveOf(page).click();
    await expect(page.locator('.confirm-dialog[open]')).toBeVisible();
    await redraw(page, arriveOf(page));
    await confirm(page);
    await held.reached();
    expect(await look(arriveOf(page))).toEqual(BUSY);
    await held.answer();
    await expect(page.locator('#status')).toContainText('已記錄到診');
    await expect(inToday(page)).toContainText('已到診');
    expect(held.sent).toBe(1);
  });

  test('換到別頁再回來，來回兩次都還在處理中', async ({ page }) => {
    await openToday(page);
    const held = await holdSend(page, '**/v1/bookings/*/arrive');
    await arriveOf(page).click();
    await confirm(page);
    await held.reached();
    for (let round = 0; round < 2; round += 1) {
      await showPanel(page, 'week-section');
      await showPanel(page, 'overview');
      expect(await look(arriveOf(page))).toEqual(BUSY);
    }
    await held.answer();
    expect(held.sent).toBe(1);
  });

  test('沒做成後重畫，再按「重試」：看得到的那一顆在處理中；又沒做成就換回原本的字', async ({
    page
  }) => {
    await openToday(page);
    const answers: PromiseWithResolvers<void>[] = [];
    await page.route('**/v1/bookings/*/arrive', async (route) => {
      const answer = Promise.withResolvers<void>();
      answers.push(answer);
      await answer.promise;
      return route.fulfill({
        status: 503,
        json: { error: { code: 'SERVICE_UNAVAILABLE' } }
      });
    });
    const retry = page.locator('#status .inline-retry');
    await arriveOf(page).click();
    await confirm(page);
    await expect.poll(() => answers.length).toBe(1);
    answers[0]!.resolve();
    await expect(retry).toBeVisible();
    await redraw(page, arriveOf(page));
    await retry.click();
    // 結果不明時會先查一次有沒有做成，再送：等到又送了一次。
    await expect.poll(() => answers.length).toBeGreaterThan(1);
    expect(await look(arriveOf(page))).toEqual(BUSY);
    answers.at(-1)!.resolve();
    await expect(retry).toBeVisible();
    await settle(page);
    expect(await look(arriveOf(page))).toEqual([
      { text: '到診', disabled: false }
    ]);
    // 重試再沒做成，也說得出是哪一位。
    await expect(page.locator('#status')).toContainText(
      /^王美玲 10月16日（三）15:00：/
    );
  });

  test('回診頁「不用回診」送出途中打開另一位的表單：還在更新中', async ({
    page
  }) => {
    const done = (id: string, extra = {}) =>
      visit(id, {
        startsAt: '2030-10-16T02:00:00.000Z',
        endsAt: '2030-10-16T02:30:00.000Z',
        ...extra
      });
    await page.clock.setFixedTime(new Date('2030-10-16T14:00:00+08:00'));
    await serve(page, {
      rows: [
        done('appointment_c'),
        done('appointment_d', {
          followUp: { decision: 'required', dueAt: null, current: true }
        })
      ]
    });
    await login(page, 'front', {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    await showPanel(page, 'follow-up-section');
    const no = page.locator('[data-follow-up-cancel="appointment_d"]:visible');
    const held = await holdSend(page, '**/v1/bookings/*/follow-up');
    await no.click();
    await confirm(page);
    await held.reached();
    await page.locator('[data-followup-toggle="appointment_c"]').click();
    await settle(page);
    expect(await look(no)).toEqual([{ text: '更新中…', disabled: true }]);
    await held.answer();
    await expect(page.locator('#status')).toContainText('已改為不用回診');
  });

  // 同一位的「不用回診」在卡片和回診頁各有一顆：從哪一邊按，另一邊都不能再送一次。
  for (const from of ['卡片', '回診頁'] as const)
    test(`從${from}按「不用回診」還在送：另一邊的那一顆也在更新中，別的照樣可以按`, async ({
      page
    }) => {
      const waiting = (id: string, name: string, time: string) =>
        visit(id, {
          startsAt: `2030-10-16T${time}:00.000Z`,
          endsAt: `2030-10-16T${time}:30.000Z`,
          patient: { name, phone: '0912345678' },
          followUp: { decision: 'required', dueAt: null, current: true }
        });
      await page.clock.setFixedTime(new Date('2030-10-16T14:00:00+08:00'));
      await serve(page, {
        rows: [
          waiting('appointment_a', '王美玲', '02:00'),
          waiting('appointment_b', '陳志豪', '03:00')
        ]
      });
      await login(page, 'front', {
        fresh: true,
        path: '/staff?internalTestBooking=1'
      });
      const inCard = page.locator('#appointments .is-open');
      const inQueue = (id: string) =>
        page.locator(
          `#follow-up-pending-list [data-followup-pending-row="appointment_${id}"]`
        );
      const no = (scope: Locator) => scope.locator('[data-follow-up-cancel]');
      const rest = (scope: Locator) =>
        scope.locator('[data-follow-up-edit], [data-follow-up-book]');
      const openFound = async () => {
        await showPanel(page, 'appointments-section');
        await showAllAppointments(page);
        await openCard(
          page.locator('#appointments [data-appointment-card="appointment_a"]')
        );
      };
      const held = await holdSend(page, '**/v1/bookings/*/follow-up');
      const BUSY_NO = [{ text: '更新中…', disabled: true }];
      if (from === '卡片') await openFound();
      else await showPanel(page, 'follow-up-section');
      await no(from === '卡片' ? inCard : inQueue('a')).click();
      await confirm(page);
      await held.reached();
      if (from === '卡片') await showPanel(page, 'follow-up-section');
      else await openFound();
      const other = from === '卡片' ? inQueue('a') : inCard;
      await expect(no(other)).toBeVisible();
      expect(await look(no(other))).toEqual(BUSY_NO);
      // 「調整」「約回診」不是同一件事；別人的更不能跟著鎖。
      const free = [rest(other)];
      if (from === '卡片') free.push(no(inQueue('b')), rest(inQueue('b')));
      for (const buttons of free) {
        await expect(buttons).not.toHaveCount(0);
        for (const { disabled } of await look(buttons))
          expect(disabled).toBe(false);
      }
      await held.answer();
      await expect(page.locator('#status')).toContainText('已改為不用回診');
      expect(held.sent).toBe(1);
    });

  test('兩位接連送出：等的那一句說得出是哪一位；換成結果時，眼前的按鈕不跳', async ({
    page
  }) => {
    await page.setViewportSize({ width: 320, height: 844 });
    await openToday(page);
    const send = (id: string) =>
      inToday(page, id).locator('[data-appointment-action="arrive"]');
    const held = await holdSend(page, '**/v1/bookings/appointment_a/arrive');
    const heldB = await holdSend(page, '**/v1/bookings/appointment_b/arrive');
    await send('a').click();
    await confirm(page);
    await held.reached();
    await expect(page.locator('#status')).toHaveText(
      '王美玲 10月16日（三）15:00：正在更新預約狀態，請稍候。'
    );
    await send('b').click();
    await confirm(page);
    await heldB.reached();
    await expect(page.locator('#status')).toHaveText(
      '陳志豪 10月16日（三）16:00：正在更新預約狀態，請稍候。'
    );
    // 捲到清單那裡：頂端的訊息已經在畫面上面，換一句時下面不動。
    await page.evaluate(() => window.scrollTo(0, 400));
    await settle(page);
    const row = inToday(page, 'b').locator('.appt-name');
    const before = (await row.boundingBox())!.y;
    await held.answer((route) =>
      route.fulfill({
        status: 409,
        json: {
          error: { code: 'CONFLICT', message: '這筆資料剛改過。' }
        }
      })
    );
    await expect(page.locator('#status')).toContainText('王美玲');
    await settle(page);
    expect(Math.abs((await row.boundingBox())!.y - before)).toBeLessThanOrEqual(
      1
    );
    await heldB.answer();
  });

  test('甲的取消還在送，打開乙的取消：乙的「確認取消」照樣可以按', async ({
    page
  }) => {
    await openToday(page);
    await showPanel(page, 'appointments-section');
    await showAllAppointments(page);
    const card = (id: string) =>
      page.locator(`#appointments [data-appointment-card="appointment_${id}"]`);
    const send = (id: string) =>
      card(id).locator(
        '[data-appointment-form="cancel"] button[type="submit"]'
      );
    const held = await holdSend(page, '**/v1/bookings/appointment_a/cancel');
    await openCard(card('a'));
    await card('a').locator('[data-appointment-action="cancel"]').click();
    await chooseWho(card('a').locator('[data-appointment-form="cancel"]'));
    await send('a').click();
    await held.reached();
    expect(await look(send('a'))).toEqual([
      { text: '取消中…', disabled: true }
    ]);
    await card('b').locator('[data-appointment-open]').first().click();
    await confirm(page);
    await expect(card('b')).toHaveClass(/is-open/);
    await card('b').locator('[data-appointment-action="cancel"]').click();
    expect(await look(send('b'))).toEqual([
      { text: '確認取消', disabled: false }
    ]);
    await held.answer();
    await expect(page.locator('#status')).toContainText('王美玲');
    expect(await look(send('b'))).toEqual([
      { text: '確認取消', disabled: false }
    ]);
  });

  test('重畫後那一顆本來就停用：結束後字換回來，還是停用', async ({ page }) => {
    await openToday(page);
    const held = await holdSend(page, '**/v1/bookings/*/arrive');
    await arriveOf(page).click();
    await confirm(page);
    await held.reached();
    // 現在沒有哪一顆畫出來就是停用的：放一顆做同一件事、本來就停用的在重畫不到的地方。
    await page.evaluate(() => {
      const twin = document.createElement('div');
      twin.id = 'twin';
      twin.dataset['appointmentCard'] = 'appointment_a';
      const button = document
        .querySelector('#today-list [data-appointment-action="arrive"]')!
        .cloneNode() as HTMLButtonElement;
      button.textContent = '到診';
      button.disabled = true;
      delete button.dataset['busy'];
      twin.append(button);
      document.querySelector('#main-content')!.append(twin);
    });
    const twin = page.locator('#twin button');
    await expect(twin).toHaveText('處理中…');
    await held.answer();
    expect(await look(twin)).toEqual([{ text: '到診', disabled: true }]);
  });
});
