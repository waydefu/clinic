import type { Locator, Page } from '@playwright/test';

import {
  clinicDay,
  contact,
  hours,
  said,
  serve,
  taipeiAt,
  taipeiDay as realDay,
  visit
} from './support/followup';
import { CLEAR_LOOK, clearLook } from './support/clear-screen';
import { ownFace } from './support/ink';
import { paintedContrast } from './support/painted-contrast';
import { expect, test } from './support/test';
import { linesOf as phraseLines } from './support/line-breaks';
import { cutOptions, doubleText, settle } from './support/text-size';
import {
  chooseCalendarSlot,
  login,
  openCard,
  openCardMore,
  openEnded,
  panelStyled,
  settingsReady,
  showPanel,
  suppressDailyNotice,
  waitForScrollIdle,
  PASSWORDS,
  type WorkbenchRole
} from './support/workbench';

// 工作臺「一眼看懂」：數字對得起來、沒有事情的畫面、約好了與更新不了、按鈕旁邊寫清楚是誰、
// 手機上不跳動也不掉行。每一條都是 2026-12-25 評分時實際看到的問題。

/** 畫面上的今天。週日診所休息、本週頁直接看下一週，所以改用週一，哪一天跑都一樣。 */
const taipeiDay = (offset = 0) =>
  realDay(offset + (new Date(`${realDay()}T00:00Z`).getUTCDay() === 0 ? 1 : 0));
/** 畫面上的「12月31日（四）」；跨年時前面有年份。 */
const dayName = (day: string) => said(`${day}T04:00:00Z`).slice(0, -5);
/** 台北今天的某個時刻；畫面的時鐘固定在今天 14:05。 */
const at = (time: string, offset = 0) =>
  new Date(`${taipeiDay(offset)}T${time}:00+08:00`).toISOString();
const NOW = '14:05';

const booking = (
  id: string,
  name: string,
  time: string,
  status: string,
  extra: Record<string, unknown> = {}
) =>
  visit(id, {
    status,
    startsAt: at(time),
    endsAt: at(time),
    patient: { name, phone: '0912345678', birthMonthDay: '05-20' },
    ...extra
  });

const ASSIGNED = { consultantId: 'consultant_a', displayName: '方怡婷' };
const DECIDED = { followUp: { decision: 'not_required', dueAt: null } };
const DAY = () => [
  booking('appointment_1', '王美玲', '12:00', 'completed', DECIDED),
  booking('appointment_2', '張家豪', '12:30', 'completed', DECIDED),
  booking('appointment_3', '李佩珊', '13:00', 'no_show'),
  booking('appointment_4', '劉建國', '13:30', 'cancelled'),
  booking('appointment_5', '蔡雅婷', '14:30', 'arrived'),
  booking('appointment_6', '陳小安', '15:00', 'confirmed'),
  booking('appointment_7', '黃俊傑', '16:00', 'confirmed')
];

async function openStaff(
  page: Page,
  seed: Parameters<typeof serve>[1] = {},
  {
    width = 390,
    role = 'front',
    time = NOW
  }: { width?: number; role?: WorkbenchRole; time?: string } = {}
) {
  await page.setViewportSize({ width, height: width < 600 ? 844 : 800 });
  await page.clock.setFixedTime(new Date(at(time)));
  const server = await serve(page, seed);
  await login(page, role, {
    fresh: true,
    path: '/staff?internalTestBooking=1'
  });
  await expect(page.locator('#sync-text')).toContainText(time);
  await panelStyled(page, 'overview');
  return server;
}

const row = (page: Page, name: string, list = '#today-list') =>
  page.locator(`${list} [data-appointment-card]`).filter({ hasText: name });

/**
 * 同一刻量每一個元件的位置。要互相比的一定一次量完：分幾次量，中間頁面捲了一下（像改期的月曆
 * 載好、焦點移過去）就會差出幾百 px。
 */
const boxes = async (...targets: [Locator, ...Locator[]]) => {
  const nodes = [];
  for (const target of targets) nodes.push(await target.elementHandle());
  return targets[0].page().evaluate(
    (all) =>
      all.map((node) => {
        if (node === null || node.getClientRects().length === 0)
          throw new Error('畫面上沒有這個元件。');
        const { x, y, width, height, right, bottom } =
          node.getBoundingClientRect();
        return { x, y, width, height, right, bottom };
      }),
    nodes
  );
};
const box = async (target: Locator) => (await boxes(target))[0]!;

/** 畫面上真的分成幾行、每一行寫什麼。 */
const linesOf = (locator: Locator) =>
  locator.evaluate((node) => {
    const lines: { bottom: number; text: string }[] = [];
    const words = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    while (words.nextNode()) {
      const part = words.currentNode as Text;
      for (let at = 0; at < part.length; at += 1) {
        const range = document.createRange();
        range.setStart(part, at);
        range.setEnd(part, at + 1);
        const { bottom, width } = range.getBoundingClientRect();
        if (width === 0) continue;
        const last = lines.at(-1);
        if (last && Math.abs(last.bottom - bottom) < 8)
          last.text += part.data[at];
        else lines.push({ bottom, text: part.data[at]! });
      }
    }
    return lines.map(({ text }) => text.trim());
  });

/** 兩個元件在同一行：上下範圍重疊超過較矮那個的一半。 */
async function sameLine(one: Locator, other: Locator) {
  const [a, b] = await boxes(one, other);
  const overlap = Math.min(a.bottom, b.bottom) - Math.max(a.y, b.y);
  return overlap > Math.min(a.height, b.height) / 2;
}

/** 主要的那顆排在最後、也在最右邊：和確認框一樣，鍵盤順序就是看到的順序。 */
async function expectPrimaryLast(actions: Locator, name: string) {
  const buttons = actions.getByRole('button');
  await expect(buttons.last()).toHaveText(name);
  // 這一頁的樣式可能剛載入：等排好再比。
  await expect(async () => {
    const places = await Promise.all((await buttons.all()).map(box));
    expect(places.length).toBeGreaterThan(1);
    const last = places.at(-1)!;
    for (const other of places.slice(0, -1))
      expect(last.y >= other.bottom - 1 || last.x >= other.right).toBe(true);
    expect(last.right).toBeGreaterThanOrEqual(
      Math.max(...places.map(({ right }) => right)) - 1
    );
  }).toPass({ timeout: 5000 });
}

async function fillNewPatient(page: Page, name = '游雅琪') {
  await page.locator('#booking-kind [value="initial"]').check();
  await page.locator('#booking-name').fill(name);
  await page.locator('#booking-phone').fill('0933222111');
  await page.locator('#booking-birth-month').fill('5');
  await page.locator('#booking-birth-day').fill('20');
  await page.locator('#booking-nationality [value="domestic"]').check();
  await page.locator('#booking-notice-channel [value="front_desk"]').check();
  await page.locator('#booking-items [data-booking-item]').first().check();
  await chooseCalendarSlot(page.locator('#slots'));
}

test.describe('今天頁與本週頁的數字', () => {
  test('爽約不算進位數、另外標；兩頁同一個數字', async ({ page }) => {
    await openStaff(page, { rows: DAY() }, { width: 1280 });
    const summary = page.locator('#today-summary');
    await expect(page.locator('#confirmed-count')).toHaveText('5');
    await expect(summary).toContainText('5 位，看完 2，在等 1，另有爽約 1');
    await showPanel(page, 'week-section');
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('#week-view .wk-daysec.is-today')).toContainText(
      '5 位，另有爽約 1'
    );
  });

  test('已結束收成一行，按了才展開，重讀資料後照樣開著', async ({ page }) => {
    await openStaff(page, { rows: DAY() });
    const fold = page.locator('#today-list [data-ended]');
    await expect(fold.locator('summary')).toHaveText('已結束 4 位');
    await expect(row(page, '王美玲')).toBeHidden();
    await expect(row(page, '蔡雅婷')).toBeVisible();
    // 第一位還沒看的，不用捲就看得到整列。
    const first = await box(row(page, '蔡雅婷'));
    expect(first.bottom).toBeLessThan(844);

    await openEnded(page);
    await expect(row(page, '王美玲')).toBeVisible();
    await expect(row(page, '李佩珊')).toContainText('爽約');
    await page.locator('#sync-refresh').click();
    await expect(page.locator('#sync-refresh')).toBeEnabled();
    await expect(row(page, '王美玲')).toBeVisible();
    await fold.locator('summary').click();
    await expect(row(page, '王美玲')).toBeHidden();
  });

  for (const width of [320, 375, 1280])
    test(`${width}px 已結束的人還有事沒做：收起來的那一行寫出件數`, async ({
      page
    }) => {
      const rows: ReturnType<typeof booking>[] = DAY();
      rows[0] = booking('appointment_1', '王美玲', '12:00', 'completed');
      rows[2] = booking('appointment_3', '李佩珊', '13:00', 'no_show', {
        identityReviewRequired: true
      });
      await openStaff(page, { rows }, { width });
      const line = page.locator('#today-list [data-ended] > summary');
      await expect(line).toHaveText(
        '已結束 4 位（1 位還沒登錄回診，1 位待櫃台確認）'
      );
      await expect(row(page, '王美玲')).toBeHidden();
      // 字都在框裡；放不下時整段換行，每一段自己不斷開。
      const [frame, ...parts] = await boxes(
        line,
        ...(await line.locator('.appt-todo').all())
      );
      for (const { right, bottom, height } of parts) {
        expect(right).toBeLessThanOrEqual(frame.right);
        expect(bottom).toBeLessThanOrEqual(frame.bottom);
        expect(height).toBeLessThan(30);
      }
      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth -
            document.documentElement.clientWidth
        )
      ).toBe(0);
    });

  test('卡片開著時記了爽約：收起卡片後，他還在「已結束」裡看得到', async ({
    page
  }) => {
    const server = await openStaff(page, {
      rows: [...DAY(), booking('appointment_9', '林志明', '13:50', 'confirmed')]
    });
    const card = row(page, '林志明');
    await openCard(card);
    await card.locator('[data-appointment-action="no_show"]').click();
    await page
      .locator('.confirm-dialog .button:not(.button-secondary)')
      .click();
    const ended = page.locator('#today-list [data-ended]');
    await expect(ended.filter({ hasText: '林志明' })).toHaveCount(1);
    await expect(card).toBeVisible();
    if ((await card.getAttribute('class'))?.includes('is-open'))
      await card.locator('.appt-name').click();
    await expect(card).not.toHaveClass(/is-open/);
    // 別的櫃台動了另一筆：清單重畫。
    server.rows.find((item) => item.appointmentId === 'appointment_7')!.status =
      'arrived';
    await page.locator('#sync-refresh').click();
    await expect(row(page, '黃俊傑')).toContainText('已到診');
    await expect(card).toBeVisible();
  });

  test('已到診的：到了預約時間「爽約」自己出現，不用重開卡片', async ({
    page
  }) => {
    await openStaff(page, { rows: DAY() }, { time: '14:29' });
    const card = row(page, '蔡雅婷');
    await openCard(card);
    const noShow = card.locator('[data-appointment-action="no_show"]');
    await expect(noShow).toBeHidden();
    await expect(card).not.toContainText('預約開始後才能標記爽約');
    await page.clock.setFixedTime(new Date(at('14:31')));
    await page.clock.runFor(61_000);
    await expect(noShow).toBeVisible();
    await expect(noShow).not.toHaveAttribute('aria-disabled');
  });

  for (const [panel, view] of [
    ['overview', '#today-list'],
    ['week-section', '#week-view']
  ] as const)
    test(`每分鐘自己重畫：鍵盤停在哪一位就還在哪一位（${view}）`, async ({
      page
    }) => {
      // 15:00 的陳小安過了半小時變「未到」，那一刻整份會重畫。
      await openStaff(page, { rows: DAY() }, { width: 1280, time: '15:29' });
      await showPanel(page, panel);
      const person = page
        .locator(
          `${view} :is([data-week-event], [data-appointment-card] button)`
        )
        .filter({ hasText: '黃俊傑' })
        .first();
      await person.focus();
      await expect(person).toBeFocused();
      await person.evaluate((node) => node.setAttribute('data-html-old', ''));
      await page.clock.setFixedTime(new Date(at('15:31')));
      await page.clock.runFor(61_000);
      await expect(page.locator(`${view} [data-html-old]`)).toHaveCount(0);
      await expect(person).toBeFocused();
    });

  test('自己重畫：手機「可約…」停在後面那天，還是那一天，再按就開那天', async ({
    page
  }) => {
    await openStaff(page, { rows: DAY() });
    // 看下週：週三到週六每天都有可約的，哪一天跑都一樣。
    let more = 0;
    await page.route('**/v1/slots**', (route) =>
      route.fulfill({
        json: {
          slots: Array.from({ length: 14 + more }, (_, day) => ({
            slotId: `slot_free_${day}`,
            kind: 'follow_up',
            startsAt: at(day < 14 ? '18:00' : '19:00', day % 14),
            endsAt: at(day < 14 ? '18:30' : '19:30', day % 14),
            available: true
          }))
        }
      })
    );
    await page.locator('#sync-refresh').click();
    await showPanel(page, 'week-section');
    await page.locator('#week-next').click();
    const days = page.locator('#week-view .wk-free');
    await expect(days).toHaveCount(4);
    const later = days.nth(1).locator('summary');
    await later.focus();
    await expect(later).toBeFocused();
    await later.evaluate((node) => node.setAttribute('data-html-old', ''));
    // 背景更新讀到新的時段，整週重畫。
    more = 14;
    await page.clock.runFor(121_000);
    await expect(later).toContainText('回診 2');
    await expect(page.locator('#week-view [data-html-old]')).toHaveCount(0);
    await expect(later).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(days.nth(1)).toHaveAttribute('open', '');
    await expect(page.locator('#week-view .wk-free[open]')).toHaveCount(1);
  });

  test('本週沒有預約的日子只有一行', async ({ page }) => {
    await openStaff(page, { rows: [] });
    await showPanel(page, 'week-section');
    const empty = page.locator('#week-view .wk-daysec.is-none');
    await expect(empty.first()).toBeVisible();
    for (const day of await empty.all()) {
      await expect(day).toContainText(/沒有(預約|可約的時段)/);
      await expect(day.locator('.wk-meta')).toHaveCount(1);
      await expect(day.locator('.wk-rows')).toHaveCount(0);
    }
  });
});

test.describe('本週頁：能約的時間與可以按的範圍', () => {
  for (const width of [320, 390])
    test(`手機展開一天就看得到哪些時間可約、哪些不開放（${width}px）`, async ({
      page
    }) => {
      // 這一週一定有能約的時段：週五、週六跑時，「現在＋兩三天」已經是下一週。
      await openStaff(
        page,
        { rows: DAY(), followUpSlotAt: taipeiAt(clinicDay(), '18:00') },
        { width }
      );
      await showPanel(page, 'week-section');
      const free = page.locator('#week-view .wk-free').first();
      const more = free.locator('summary');
      await expect(more).toContainText(/可約初診\s\d+、回診\s\d+/);
      expect((await box(more)).height).toBeGreaterThanOrEqual(44);
      await expect(free.locator('p').first()).toBeHidden();
      await more.click();
      await expect(free).toContainText(/可約(初診|回診)：\d\d:\d\d/);
      await expect(free).toContainText(/(初診|回診)不開放：\d\d:\d\d/);
      // 重畫（更新資料）以後照樣開著。
      await page.locator('#sync-refresh').click();
      await expect(page.locator('#sync-refresh')).toBeEnabled();
      await expect(free.locator('p').first()).toBeVisible();
      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth -
            document.documentElement.clientWidth
        )
      ).toBeLessThanOrEqual(0);
    });

  test('電腦版的客人格上下 44px 都按得到；緊接著別人時不搶隔壁', async ({
    page
  }) => {
    await openStaff(
      page,
      {
        rows: [
          booking('appointment_1', '獨自客', '15:00', 'confirmed'),
          booking('appointment_2', '前一位', '17:30', 'confirmed'),
          booking('appointment_3', '後一位', '18:00', 'confirmed')
        ]
      },
      { width: 1280 }
    );
    await showPanel(page, 'week-section');
    const cell = (name: string) =>
      page.locator('#week-view [data-week-event]').filter({ hasText: name });
    await cell('後一位').scrollIntoViewIfNeeded();
    const hit = async (name: string, beyond: number) => {
      const place = await box(cell(name));
      const x = place.x + place.width / 2;
      return page.evaluate(
        ([left, top]) =>
          document
            .elementFromPoint(left!, top!)
            ?.closest('[data-week-event]')
            ?.textContent?.trim() ?? '',
        [x, beyond < 0 ? place.y + beyond : place.bottom + beyond]
      );
    };
    expect((await box(cell('獨自客'))).height).toBeLessThan(44);
    expect(await hit('獨自客', -5)).toContain('獨自客');
    expect(await hit('獨自客', 5)).toContain('獨自客');
    expect(await hit('前一位', 5)).toContain('後一位');
    expect(await hit('後一位', -5)).toContain('前一位');
  });
});

test.describe('本週頁的顏色', () => {
  for (const width of [390, 1280])
    test(`底色是時段、和今天頁同一種；初診與回診只用文字和欄位分，不畫粗線（${width}px）`, async ({
      page
    }) => {
      await openStaff(
        page,
        {
          rows: [
            booking('appointment_1', '初診客', '16:00', 'confirmed'),
            booking('appointment_2', '回診客', '16:15', 'confirmed', {
              bookingKind: 'follow_up'
            }),
            booking('appointment_3', '晚上客', '18:00', 'confirmed')
          ]
        },
        { width }
      );
      const look = async (target: Locator) => ({
        tint: await target.evaluate(ownFace),
        ...(await target.evaluate((node) => {
          const style = getComputedStyle(node);
          return {
            font: style.fontFamily,
            bar:
              style.borderInlineStartWidth === '4px' &&
              style.borderInlineStartColor !== 'rgba(0, 0, 0, 0)'
          };
        }))
      });
      const today = await look(row(page, '初診客').locator('.appt-time'));
      const evening = await look(row(page, '晚上客').locator('.appt-time'));
      await showPanel(page, 'week-section');
      const event = (name: string) =>
        page.locator('#week-view [data-week-event]').filter({ hasText: name });
      // 手機上色的是時間塊，電腦版是整個預約塊。
      const block = (name: string) =>
        width < 1024 ? event(name).locator('.wk-time') : event(name);
      const initial = await look(block('初診客'));
      const follow = await look(block('回診客'));
      expect(initial.tint).toBe(today.tint);
      expect(follow.tint).toBe(today.tint);
      expect((await look(block('晚上客'))).tint).toBe(evening.tint);
      expect(evening.tint).not.toBe(today.tint);
      // 電腦版看欄位標題（已經寫著「回診」）；手機是淺色小標籤。兩邊都不畫粗線。
      if (width < 1024) {
        const kind = (name: string) => event(name).locator('.wk-kind');
        await expect(kind('初診客')).toHaveCSS(
          'background-color',
          'rgba(0, 0, 0, 0)'
        );
        await expect(kind('回診客')).not.toHaveCSS(
          'background-color',
          'rgba(0, 0, 0, 0)'
        );
        expect((await look(kind('回診客'))).bar).toBe(false);
      } else {
        const edges = (name: string) =>
          event(name).evaluate((node) => {
            const { borderLeftWidth, borderRightWidth, boxShadow } =
              getComputedStyle(node);
            return { borderLeftWidth, borderRightWidth, boxShadow };
          });
        const plain = await edges('初診客');
        expect(plain.borderLeftWidth).toBe(plain.borderRightWidth);
        expect(await edges('回診客')).toEqual(plain);
        await expect(
          page.locator('#week-view').getByText('回診', { exact: true }).first()
        ).toBeVisible();
      }
      // 手機的時間塊和今天頁同一種數字字體，也一樣高。
      if (width < 1024) {
        expect(initial.font).toBe(today.font);
        expect((await box(block('初診客'))).height).toBeGreaterThanOrEqual(44);
        await expect(event('回診客')).toContainText('回診');
      }
    });
});

test.describe('沒有預約、約好了與更新不了', () => {
  test('今天沒有預約：樹、大字、小字置中，沒有外框，窄螢幕與放大文字都不破版', async ({
    page
  }) => {
    await openStaff(page);
    const clear = page.locator('#next-up [data-clear]');
    await expect(clear.locator('strong')).toHaveText(/^今天沒有(預約|門診)$/);
    // 原本橫幅上的日期與可約幾個時段都還在。
    await expect(clear).toContainText(dayName(taipeiDay()));
    await expect(page.locator('#next-up .is-banner')).toHaveCount(0);
    for (const [width, height] of [
      [320, 568],
      [390, 844],
      [844, 390],
      [1280, 800]
    ] as const) {
      await page.setViewportSize({ width, height });
      await expect
        .poll(() => clearLook(clear), `${width}×${height}`)
        .toEqual(CLEAR_LOOK);
    }
    // 手機第一屏看得到完整的樹和字：不用捲，也沒被底部的列擋住。
    for (const [width, height] of [
      [360, 640],
      [375, 667],
      [390, 844]
    ] as const) {
      await page.setViewportSize({ width, height });
      const below = () =>
        page.evaluate(() => {
          const nav = [...document.querySelectorAll('nav')].find(
            (item) =>
              getComputedStyle(item).position === 'fixed' &&
              item.getClientRects().length > 0
          )!;
          const note = document.querySelector(
            '#next-up [data-clear]'
          )!.lastElementChild!;
          return (
            nav.getBoundingClientRect().top -
            note.getBoundingClientRect().bottom
          );
        });
      await expect.poll(below, `${width}×${height}`).toBeGreaterThanOrEqual(0);
    }
    await doubleText(page);
    await expect.poll(() => clearLook(clear), '200%').toEqual(CLEAR_LOOK);
    await expect(page.locator('#next-up button')).toHaveCount(0);
    await expect(page.locator('#today-list')).toHaveText('');
    await expect(
      page.locator('#today-section, #overview').first()
    ).not.toContainText('這天沒有');
  });

  test('今天沒有預約：小字寫日期與可約幾個時段', async ({ page }) => {
    await openStaff(page);
    await page.route('**/v1/slots**', (route) =>
      route.fulfill({
        json: {
          slots: ['16:00', '16:15', '16:30'].map((time, index) => ({
            slotId: `slot_today_${index}`,
            kind: 'initial',
            startsAt: at(time),
            available: true
          }))
        }
      })
    );
    await page.evaluate(() => document.getElementById('sync-refresh')?.click());
    await expect(
      page.locator('#next-up [data-clear] > span > span')
    ).toHaveText([dayName(taipeiDay()), '可約 3 個時段']);
  });

  test('約好了：橫幅寫哪一天幾點、誰；電話欄沒有閃過紅字；「看這一筆」直接打開', async ({
    page
  }) => {
    const server = await openStaff(page);
    await showPanel(page, 'booking-section');
    await fillNewPatient(page);
    // 清單一有剛建立的那一筆，舊版會把它當成「已經有預約」而在電話下面閃一下紅字。
    await page.route('**/v1/bookings', async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      const body = route.request().postDataJSON();
      server.rows.push(
        visit('appointment_followup_new', {
          status: 'confirmed',
          startsAt: hours(48),
          endsAt: hours(48.5),
          slotId: body.slotId,
          patient: { name: '游雅琪', phone: '0933222111' }
        })
      );
      return route.fulfill({
        status: 201,
        json: {
          appointmentId: 'appointment_followup_new',
          status: 'confirmed',
          startsAt: hours(48),
          endsAt: hours(48.5)
        }
      });
    });
    await page.evaluate(() => {
      const seen: string[] = [];
      Object.assign(window, { seen });
      const form = document.querySelector('#booking-form')!;
      new MutationObserver(() => {
        const note = form.querySelector(
          '.booking-phone-known, #booking-phone-hint'
        );
        const shown = [...form.querySelectorAll('p, span')].find(
          (item) =>
            /已經有預約/.test(item.textContent ?? '') &&
            (item as HTMLElement).getClientRects().length > 0
        );
        if (shown !== undefined) seen.push(shown.textContent ?? '');
        void note;
      }).observe(form, {
        subtree: true,
        childList: true,
        attributes: true,
        characterData: true
      });
    });
    await page.locator('#booking-form button[type="submit"]').click();
    const done = page.locator('#booking-done');
    await expect(done.locator('.is-banner .next-up-lead')).toHaveText(
      `約好了，${said(hours(48)).slice(0, -5)}`
    );
    await expect(done.locator('.next-up-time')).toHaveText(/^\d\d:\d\d$/);
    await expect(done.locator('.next-up-name')).toHaveText('游雅琪');
    expect(
      await page.evaluate(() => (window as unknown as { seen: string[] }).seen)
    ).toEqual([]);

    await done.getByRole('button', { name: '看這一筆' }).click();
    const card = row(page, '游雅琪', '#appointments');
    await expect(card).toHaveClass(/is-open/);
    await expect(card.locator('.appt-detail')).toBeVisible();
  });

  test('要追的回診都處理完了：小字寫下一位要追的日期，下面不再各說一次沒有', async ({
    page
  }) => {
    await openStaff(page, {
      contacts: [
        contact('appointment_later', {
          lastOutcome: 'call_later',
          lastOutcomeAt: at('10:00', -1),
          nextCallOn: taipeiDay(6)
        })
      ]
    });
    await showPanel(page, 'follow-up-section');
    const banner = page.locator('#follow-up-summary [data-clear]');
    await expect(banner).toContainText('要追的回診都處理完了');
    await expect(banner).toContainText('要打電話的 0 位');
    await expect(banner).toContainText(
      `下一位要追的：${dayName(taipeiDay(6))}`
    );
    await expect(page.locator('#follow-up-workflow')).toBeHidden();
    await expect(page.locator('#follow-up-pending')).toBeHidden();
  });

  test('一進來就是回診頁：都處理完了照樣有樣式', async ({ page }) => {
    await openStaff(page);
    await page.goto('/staff?internalTestBooking=1#follow-up-section');
    await page.reload();
    const banner = page.locator('#follow-up-summary [data-clear]');
    await expect(banner).toContainText('要追的回診都處理完了');
    await expect.poll(() => clearLook(banner)).toEqual(CLEAR_LOOK);
  });

  test('還有過了時間沒處理的，就不說都處理完了', async ({ page }) => {
    await openStaff(page, {
      contacts: [
        contact('appointment_c', {
          reason: 'overdue',
          status: 'confirmed',
          startsAt: at('10:00', -2)
        })
      ]
    });
    await showPanel(page, 'follow-up-section');
    await expect(page.locator('#contact-list')).toContainText('合成客人c');
    await expect(page.locator('#follow-up-summary [data-clear]')).toHaveCount(
      0
    );
  });

  test('打完最後一通：只剩都處理完了，焦點在回診標題', async ({ page }) => {
    await openStaff(page, { contacts: [contact('appointment_a')] });
    await showPanel(page, 'follow-up-section');
    await page
      .locator('#contact-list')
      .getByRole('button', { name: '聯絡到了' })
      .click();
    await expect(page.locator('#follow-up-summary [data-clear]')).toContainText(
      '要追的回診都處理完了'
    );
    await expect(page.locator('#contact-section')).toBeHidden();
    await expect(page.locator('#follow-up-heading')).toBeFocused();
  });

  test('更新不了的時候不說都處理完了', async ({ page }) => {
    await openStaff(page);
    await showPanel(page, 'follow-up-section');
    const banner = page.locator('#follow-up-summary [data-clear]');
    await expect(banner).toBeVisible();
    await page.route('**/v1/bookings**', (route) =>
      route.fulfill({
        status: 503,
        json: { error: { code: 'SERVICE_UNAVAILABLE' } }
      })
    );
    await page.locator('#sync-refresh').click();
    await expect(page.locator('#sync-line')).toContainText('現在更新不了');
    await expect(banner).toHaveCount(0);
  });

  for (const theme of ['light', 'warm', 'dark'])
    test(`更新不了：紅框寫明這是幾點的資料，讀得清楚（${theme}）`, async ({
      page
    }) => {
      await openStaff(page, { rows: DAY() });
      await page.evaluate((name) => {
        document.documentElement.dataset.theme = name;
      }, theme);
      await page.route('**/v1/**', (route) =>
        route.fulfill({
          status: 503,
          json: { error: { code: 'SERVICE_UNAVAILABLE' } }
        })
      );
      await page.locator('#sync-refresh').click();
      const line = page.locator('#sync-line');
      await expect(line).toContainText('現在更新不了');
      await expect(line).toContainText(`這是 ${NOW} 的資料，可能不是最新的。`);
      await expect(
        line.getByRole('button', { name: '重新整理資料' })
      ).toBeVisible();
      // 舊資料照樣看得到。
      await expect(row(page, '蔡雅婷')).toBeVisible();
      const contrast = await line.evaluate((element) => {
        const canvas = document.createElement('canvas').getContext('2d', {
          willReadFrequently: true
        })!;
        const luminance = (color: string) => {
          canvas.fillStyle = color;
          canvas.fillRect(0, 0, 1, 1);
          const [r, g, b] = [...canvas.getImageData(0, 0, 1, 1).data]
            .slice(0, 3)
            .map((part) => part / 255)
            .map((part) =>
              part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4
            );
          return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
        };
        const back = luminance(getComputedStyle(element).backgroundColor);
        return ['#sync-title', '#sync-text'].map((id) => {
          const ink = luminance(
            getComputedStyle(element.querySelector(id)!).color
          );
          return (Math.max(ink, back) + 0.05) / (Math.min(ink, back) + 0.05);
        });
      });
      for (const ratio of contrast) expect(ratio).toBeGreaterThanOrEqual(4.5);
    });
});

test.describe('回診頁', () => {
  test('同一位也在要聯絡的清單裡：名單晚到，那一句也會寫上去', async ({
    page
  }) => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const seed = {
      contacts: [
        contact('appointment_v', {
          target: { kind: 'follow_up', id: 'patient_appointment_v' },
          reason: 'follow_up_unbooked',
          status: 'completed'
        })
      ],
      rows: [
        visit('appointment_v', {
          followUp: { decision: 'required', dueAt: null, current: true }
        })
      ]
    };
    await page.setViewportSize({ width: 390, height: 844 });
    await page.clock.setFixedTime(new Date(at(NOW)));
    await serve(page, seed);
    await page.route('**/v1/contacts', async (route) => {
      await held;
      await route.fallback();
    });
    await login(page, 'front', {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    await showPanel(page, 'follow-up-section');
    await expect(page.locator('#follow-up-pending-list')).toContainText(
      '合成客人看診'
    );
    release();
    await expect(page.locator('#follow-up-pending-list')).toContainText(
      '還有 1 位也沒約回診，在「要聯絡的客人」裡。'
    );
  });

  test('件數和名單對得起來：過了時間的另外放，今天要打的標在名字旁', async ({
    page
  }) => {
    await openStaff(page, {
      contacts: [
        contact('appointment_a', {
          nextCallOn: taipeiDay(),
          lastOutcome: 'no_answer',
          lastOutcomeAt: at('10:00', -1)
        }),
        contact('appointment_b'),
        contact('appointment_d', { nextCallOn: taipeiDay(3) }),
        contact('appointment_c', {
          reason: 'overdue',
          status: 'confirmed',
          startsAt: at('10:00', -2)
        })
      ]
    });
    await showPanel(page, 'follow-up-section');
    await expect(page.locator('#follow-up-summary button')).toHaveText([
      '要打 2',
      '另有過了時間 1'
    ]);
    const list = page.locator('#contact-list');
    await expect(list.locator('.contact-aside')).toHaveText([
      '過了時間還沒處理的'
    ]);
    // 過了時間的改不了誰在追：沒有人的只是灰字，沒有框、不加粗，和下拉分得開。
    const fixed = list
      .locator('.contact-row')
      .filter({ hasText: '合成客人c' })
      .locator('.contact-owner');
    await expect(fixed).toHaveText('誰在追：還沒指派');
    expect(
      await fixed.evaluate((node) =>
        // 裡面每一層都看，樣子只能有這一種。
        [
          ...new Set(
            [node, ...node.querySelectorAll('*')].map((part) => {
              const look = getComputedStyle(part);
              return `${look.fontWeight} ${look.borderTopWidth} ${look.backgroundColor}`;
            })
          )
        ]
      )
    ).toEqual(['400 0px rgba(0, 0, 0, 0)']);
    // 「之後再打」今天不用處理：排在整頁最後，在「還沒登錄」「還沒約」之後。
    const last = page.locator('#contact-later');
    await expect(last.locator('.subsection-title')).toHaveText('之後再打');
    // 標籤自己分得開，整頁不用再解釋哪些不算在內。
    await expect(page.locator('#follow-up-section')).not.toContainText('不算');
    const [above, later] = await boxes(
      page.locator('#follow-up-pending'),
      last
    );
    expect(later.y - above.bottom).toBeGreaterThanOrEqual(24);
    const first = list.locator('.contact-row').filter({ hasText: '合成客人a' });
    const mark = first.locator('.contact-who .contact-today');
    await expect(mark).toHaveText('約好今天打');
    expect(await sameLine(first.locator('.contact-who b'), mark)).toBe(true);
    // 每一位的排法一樣：「上次」一行、「誰在追」自己一行。
    for (const name of ['合成客人a', '合成客人b']) {
      const one = list.locator('.contact-row').filter({ hasText: name });
      expect(
        await sameLine(
          one.locator('.contact-meta > span').first(),
          one.locator('.contact-owner').filter({ visible: true })
        ),
        name
      ).toBe(false);
    }
  });

  test('側欄的姓名、職稱各一行，不從字中間拆開', async ({ page }) => {
    await openStaff(page, {}, { width: 1280 });
    const lines = page.locator('#current-account-label > span');
    await expect(lines).toHaveCount(2);
    for (const line of await lines.all())
      expect(
        await line.evaluate((node) => {
          const range = document.createRange();
          range.selectNodeContents(node);
          return new Set([...range.getClientRects()].map(({ top }) => top))
            .size;
        })
      ).toBe(1);
  });

  test('下次哪天打：焦點框細一階、貼著欄位，對兩側底色仍有 3', async ({
    page
  }) => {
    await openStaff(page, { contacts: [contact('appointment_a')] });
    await showPanel(page, 'follow-up-section');
    for (const theme of ['light', 'warm', 'dark']) {
      await page.evaluate((value) => {
        document.documentElement.dataset.theme = value;
      }, theme);
      const open = page.getByRole('button', { name: '沒接', exact: true });
      await open.first().click();
      const field = page.locator('[data-contact-form] input[type="date"]');
      await expect(field).toBeFocused();
      await expect(field).toHaveCSS('outline-width', '2px');
      await expect(field).toHaveCSS('outline-offset', '0px');
      const contrast = await field.evaluate((node) => {
        const context = document.createElement('canvas').getContext('2d')!;
        const luminance = (color: string) => {
          context.fillStyle = color;
          context.fillRect(0, 0, 1, 1);
          return [...context.getImageData(0, 0, 1, 1).data]
            .slice(0, 3)
            .map((value) => value / 255)
            .map((value) =>
              value <= 0.04045
                ? value / 12.92
                : ((value + 0.055) / 1.055) ** 2.4
            )
            .reduce(
              (sum, value, index) =>
                sum + value * [0.2126, 0.7152, 0.0722][index]!,
              0
            );
        };
        const style = getComputedStyle(node);
        const line = luminance(style.outlineColor);
        let around: Element = node.parentElement!;
        while (getComputedStyle(around).backgroundColor === 'rgba(0, 0, 0, 0)')
          around = around.parentElement!;
        return [node, around].map((ground) => {
          const back = luminance(getComputedStyle(ground).backgroundColor);
          return (Math.max(line, back) + 0.05) / (Math.min(line, back) + 0.05);
        });
      });
      for (const ratio of contrast) expect(ratio).toBeGreaterThan(3);
      await page.getByRole('button', { name: '先不要' }).last().click();
    }
  });

  test('沒選日期就記下：紅字緊貼在日期欄位下面', async ({ page }) => {
    await openStaff(page, { contacts: [contact('appointment_a')] });
    await showPanel(page, 'follow-up-section');
    await page.locator('.contact-row [data-contact-more]').click();
    await page
      .getByRole('button', { name: '之後再打', exact: true })
      .first()
      .click();
    const form = page.locator('[data-contact-form]');
    await form.getByRole('button', { name: '記下，之後再打' }).click();
    const error = form.locator('.field-error');
    await expect(error).toBeVisible();
    const [field, note] = await boxes(
      form.locator('input[name="nextCallOn"]'),
      error
    );
    expect(note.y - field.bottom).toBeGreaterThanOrEqual(0);
    expect(note.y - field.bottom).toBeLessThan(24);
    expect(Math.abs(note.x - field.x)).toBeLessThanOrEqual(1);
  });

  for (const width of [320, 375, 1280])
    test(`「聯絡到了」每一位都在同一個位置，「約回診」另起一行靠最右（${width}px）`, async ({
      page
    }) => {
      await openStaff(
        page,
        {
          contacts: [
            contact('appointment_a'),
            contact('patient_a', {
              reason: 'follow_up_unbooked',
              target: { kind: 'follow_up', id: 'patient_a' }
            })
          ]
        },
        { width }
      );
      await showPanel(page, 'follow-up-section');
      const rows = page.locator('#contact-list .contact-row');
      await expect(rows).toHaveCount(2);
      // 哪一位在前面看日期；有「約回診」的那一位另外找。
      const books = rows.filter({
        has: page.getByRole('button', { name: /約回診$/ })
      });
      const plain = rows.filter({
        hasNot: page.getByRole('button', { name: /約回診$/ })
      });
      const outcomes = (item: Locator) =>
        item
          .locator('[data-contact-outcome]:not([data-contact-outcome="book"])')
          .filter({ visible: true })
          .evaluateAll((all) => {
            const row = all[0]!.closest('.contact-row')!;
            const top = all[0]!.getBoundingClientRect().top;
            return all.map((one) => {
              const at = one.getBoundingClientRect();
              return {
                text: one.textContent,
                right: Math.round(row.getBoundingClientRect().right - at.right),
                width: Math.round(at.width),
                line: Math.round(at.top - top)
              };
            });
          });
      const usual = await outcomes(plain);
      // 手機上少用的兩顆在「更多」裡。
      expect(usual.map(({ text }) => text)).toEqual([
        ...(width === 1280 ? ['不要再聯絡', '之後再打'] : []),
        '沒接',
        '聯絡到了'
      ]);
      expect(await outcomes(books)).toEqual(usual);
      expect(new Set(usual.map(({ line }) => line)).size).toBe(1);
      const reached = books.locator('[data-contact-outcome="reached"]');
      const book = books.locator('[data-contact-outcome="book"]');
      const [above, main] = await boxes(reached, book);
      expect(main.y - above.bottom).toBeGreaterThanOrEqual(7);
      expect(Math.abs(main.right - above.right)).toBeLessThanOrEqual(1);
      expect(Math.abs(main.x - above.x)).toBeLessThanOrEqual(1);
      // 今天沒有要打的：一顆漸層都沒有，「聯絡到了」「約回診」都是白底。
      for (const button of [
        book,
        reached,
        plain.locator('[data-contact-outcome="reached"]')
      ])
        expect(await button.evaluate(ownFace)).toBe('none');
    });
});

test.describe('預約卡片', () => {
  for (const theme of ['light', 'warm', 'dark'])
    test(`打開的卡片，每顆按鈕的字對真正的底色都有 4.5（${theme}）`, async ({
      page
    }) => {
      await page.addInitScript(
        (value) => localStorage.setItem('beauessence_theme', value),
        theme
      );
      await openStaff(
        page,
        {
          rows: [
            ...DAY(),
            booking('appointment_8', '林志明', '13:15', 'confirmed')
          ]
        },
        { role: 'admin' }
      );
      const card = row(page, '林志明');
      await openCard(card);
      for (const width of [390, 1280]) {
        await page.setViewportSize({ width, height: 900 });
        for (const name of ['爽約', '取消預約', '更多'])
          await expect(card.getByText(name, { exact: true })).toBeVisible();
        const parts = card
          .locator('.appt-detail :is(a, button:enabled, summary, .tag-option)')
          .filter({ visible: true });
        const low: string[] = [];
        for (const part of await parts.all()) {
          await part.evaluate((node) =>
            node.scrollIntoView({ block: 'center', behavior: 'instant' })
          );
          const ratio = await paintedContrast(page, part);
          if (ratio < 4.5)
            low.push(`${width} ${await part.innerText()} ${ratio.toFixed(2)}`);
        }
        expect(await parts.count()).toBeGreaterThan(5);
        expect(low).toEqual([]);
      }
    });

  for (const width of [320, 390, 1280])
    test(`主要的按鈕都在最右邊、排在最後（${width}px）`, async ({ page }) => {
      await openStaff(
        page,
        { rows: DAY(), contacts: [contact('appointment_a')] },
        { width }
      );
      await showPanel(page, 'appointments-section');
      const card = row(page, '黃俊傑', '#appointments');
      await openCard(card);
      await card.getByRole('button', { name: '取消預約' }).click();
      await expectPrimaryLast(
        card.locator('[data-appointment-form="cancel"] .appt-panel-actions'),
        '確認取消'
      );
      await card.getByRole('button', { name: '不要取消' }).click();
      await card.locator('[data-card-reschedule]').click();
      const form = card.locator('[data-reschedule-form]');
      await expect(form.locator('[data-sc-month]')).toBeVisible();
      await expectPrimaryLast(form.locator('.appt-panel-actions'), '確認改期');
      // 還沒選完也按得下去，會說缺什麼。
      await form.getByRole('button', { name: '確認改期' }).click();
      await expect(form.locator('.appt-error').first()).not.toBeEmpty();
      await form.getByRole('button', { name: '不改期' }).click();

      await showPanel(page, 'follow-up-section');
      const call = page.locator('#contact-list .contact-row').first();
      await expectPrimaryLast(call.locator('.contact-acts'), '聯絡到了');
      for (const [open, send] of [
        ['沒接', '記下沒接'],
        ['之後再打', '記下，之後再打']
      ]) {
        // 手機上「之後再打」在「更多」裡。
        if (open === '之後再打' && width < 1280)
          await call.locator('[data-contact-more]').click();
        await call.getByRole('button', { name: open, exact: true }).click();
        await expectPrimaryLast(call.locator('[data-contact-form]'), send!);
      }

      await showPanel(page, 'booking-section');
      await fillNewPatient(page);
      await page.locator('#booking-form button[type="submit"]').click();
      await expectPrimaryLast(
        page.locator('#booking-done .booking-done-acts'),
        '看這一筆'
      );
    });

  for (const touched of [true, false])
    test(`改期的月曆載入較慢：${touched ? '已經在選「是誰要改的」就不搶走焦點' : '沒有人動，焦點照樣進月曆'}`, async ({
      page
    }) => {
      await openStaff(page, { rows: DAY() }, { width: 1280 });
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      await page.route(/\/slot-calendar[^/]*\.css/, async (route) => {
        await held;
        await route.continue();
      });
      const asked = page.waitForRequest(/\/slot-calendar[^/]*\.css/);
      const card = row(page, '黃俊傑');
      await card.getByRole('button', { name: '改期' }).first().click();
      await asked;
      const form = card.locator('[data-reschedule-form]');
      const who = form.getByRole('radio', { name: '客人要改的' });
      await expect(who).toBeVisible();
      const day = form.locator('[data-slot-host] [tabindex="0"]').first();
      await expect(day).toHaveCount(0);
      if (touched) await who.focus();
      release();
      await expect(day).toBeVisible();
      await expect(touched ? who : day).toBeFocused();
    });

  test('改期的月曆載入較慢：已經去寫備註，焦點不被搶走', async ({ page }) => {
    await openStaff(page, { rows: DAY() }, { width: 1280 });
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route(/\/slot-calendar[^/]*\.css/, async (route) => {
      await held;
      await route.continue();
    });
    const card = row(page, '黃俊傑');
    await card.getByRole('button', { name: '改期' }).first().click();
    const note = card.locator('.appt-note-input');
    await note.focus();
    release();
    await expect(
      card.locator('[data-slot-host] [tabindex="0"]').first()
    ).toBeVisible();
    await expect(note).toBeFocused();
  });

  for (const moved of [true, false])
    test(`本週展開一筆載入較慢：${moved ? '已經按到別處就不搶走焦點' : '沒有人動，焦點到「收起」'}`, async ({
      page
    }) => {
      await openStaff(page, { rows: DAY() }, { width: 1280 });
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      await page.route(/\/appointment-card[^/]*\.js/, async (route) => {
        await held;
        await route.continue();
      });
      await showPanel(page, 'week-section');
      const asked = page.waitForRequest(/\/appointment-card[^/]*\.js/);
      await page
        .locator('#week-view [data-week-event]')
        .filter({ hasText: '黃俊傑' })
        .click();
      await asked;
      const next = page.locator('#week-section .today-nav button').last();
      if (moved) await next.focus();
      release();
      const close = page.locator('#week-view .wk-close');
      await expect(close).toBeVisible();
      await expect(page.locator('#week-view .appt-note-input')).toBeVisible();
      await expect(moved ? next : close).toBeFocused();
    });

  test('自己存的備註不會說成別人改的', async ({ page }) => {
    const server = await openStaff(page, { rows: DAY() });
    // 和真的伺服器一樣：沒選的常用備註、清空的字，重讀清單時沒有那一欄。
    await page.route('**/v1/bookings?*', (route) => {
      for (const item of server.rows) {
        if (item.noteTags?.length === 0) delete item.noteTags;
        if (item.noteText === '') delete item.noteText;
      }
      return route.fallback();
    });
    const card = row(page, '陳小安');
    await openCard(card);
    await card.locator('.appt-note-input').fill('太太陪同');
    await card.getByRole('button', { name: '儲存', exact: true }).click();
    await expect(page.locator('#status')).toContainText('備註');
    await page.locator('#sync-refresh').click();
    await expect(page.locator('#sync-refresh')).toBeEnabled();
    await expect(card.locator('.appt-note-input')).toHaveValue('太太陪同');
    // 再存成空的：伺服器回來沒有這一欄，也不算別人改過。
    await card.locator('.appt-note-input').fill('');
    await card.getByRole('button', { name: '儲存', exact: true }).click();
    await page.locator('#sync-refresh').click();
    await expect(page.locator('#sync-refresh')).toBeEnabled();
    await expect(card).toHaveClass(/is-open/);
    await expect(card).not.toContainText('別人改過');
  });

  test('改期選了日期，再用鍵盤翻到別的月份：又寫「還沒選日期」', async ({
    page
  }) => {
    // 和伺服器一樣沒有預約上限：每個月 28 日各一個時段，翻到哪個月就讀哪個月。
    const months = [taipeiDay(0), taipeiDay(31)].map((day) => day.slice(0, 7));
    await openStaff(page, { rows: DAY() });
    await page.route('**/v1/slots**', (route) => {
      const month = new URL(route.request().url()).searchParams.get('month');
      const read = month === null ? months : [month];
      return route.fulfill({
        json: {
          slots: read.map((name) => ({
            slotId: `slot_${name}`,
            kind: 'initial',
            startsAt: `${name}-28T06:00:00.000Z`,
            available: true
          })),
          months: read,
          lastMonth: null
        }
      });
    });
    const reread = page.waitForResponse('**/v1/slots**');
    await page.evaluate(() => document.getElementById('sync-refresh')?.click());
    await reread;
    const card = row(page, '陳小安');
    await openCard(card);
    await card.locator('[data-card-reschedule]').click();
    const form = card.locator('form[data-reschedule-form]');
    const hint = form.locator('[data-reschedule-hint]');
    const month = form.locator('[data-sc-month]');
    await form.locator('[data-slot-day]:not(.is-empty)').first().click();
    await expect(hint).toHaveText('還沒選時間，還沒選是誰要改的');
    const opened = await month.inputValue();
    await page.keyboard.press('PageDown');
    await expect(month).not.toHaveValue(opened);
    await expect(hint).toHaveText('還沒選日期，還沒選是誰要改的');
    await page.keyboard.press('PageUp');
    await expect(month).toHaveValue(opened);
    await expect(hint).toHaveText('還沒選時間，還沒選是誰要改的');
    // 方向鍵走到下個月也一樣。
    for (let step = 0; step < 5; step += 1)
      await page.keyboard.press('ArrowDown');
    await expect(month).not.toHaveValue(opened);
    await expect(hint).toHaveText('還沒選日期，還沒選是誰要改的');
  });

  // 原生的深色方框是實心灰塊，看起來像停用。
  test('深色主題：沒選的方框和圓圈是空心，勾了、只選一部分照原生的畫', async ({
    page
  }) => {
    await page.addInitScript(() =>
      localStorage.setItem('beauessence_theme', 'dark')
    );
    await openStaff(page, { rows: DAY() });
    await showPanel(page, 'appointments-section');
    const look = (box: Locator) =>
      box.evaluate((node) => {
        const { appearance, backgroundColor, borderRadius, borderTopWidth } =
          getComputedStyle(node);
        return { appearance, backgroundColor, borderRadius, borderTopWidth };
      });
    const HOLLOW = {
      appearance: 'none',
      backgroundColor: 'rgba(0, 0, 0, 0)',
      borderRadius: '4px',
      borderTopWidth: '2px'
    };
    const CIRCLE = { ...HOLLOW, borderRadius: '50%' };
    const all = page.locator('#appointment-select-all');
    const one = page.locator('.row-select').first();
    expect(await look(one)).toEqual(HOLLOW);
    expect(await look(all)).toEqual(HOLLOW);
    const before = await one.boundingBox();
    await one.check();
    // 勾了大小和位置都不動；「全選」變成只選了一部分，那一橫是原生畫的。
    expect((await look(one)).appearance).toBe('auto');
    expect(await one.boundingBox()).toEqual(before);
    expect(await all.evaluate((node) => node.matches(':indeterminate'))).toBe(
      true
    );
    expect((await look(all)).appearance).toBe('auto');
    await one.uncheck();
    // 卡片裡「是誰要取消的」兩個圓圈也一樣。
    const card = row(page, '陳小安', '#appointments');
    await openCard(card);
    await card.locator('[data-appointment-action="cancel"]').click();
    const who = card.locator('[data-appointment-form="cancel"] [type="radio"]');
    for (const circle of await who.all())
      expect(await look(circle)).toEqual(CIRCLE);
    await who.first().check();
    expect((await look(who.first())).appearance).toBe('auto');
    expect(await look(who.last())).toEqual(CIRCLE);
  });

  test('取消預約：還沒選是誰要取消就寫出來，選了收起來，按鈕照樣能按', async ({
    page
  }) => {
    await openStaff(page, { rows: DAY() });
    const card = row(page, '陳小安');
    await openCard(card);
    await card.locator('[data-appointment-action="cancel"]').click();
    const form = card.locator('[data-appointment-form="cancel"]');
    const hint = form.getByText('還沒選是誰要取消的');
    await expect(hint).toBeVisible();
    const send = form.getByRole('button', { name: '確認取消', exact: true });
    await expect(send).toBeEnabled();
    const ink = () => send.evaluate((node) => getComputedStyle(node).color);
    const pale = await ink();
    // 沒選就按：紅字寫在選項旁，按鈕旁那一句收起來，不說兩次。
    await send.click();
    await expect(form.getByLabel('客人要取消的')).toBeFocused();
    await expect(form.locator('[data-card-error]')).toContainText('請先選');
    await expect(hint).toBeHidden();
    await form.getByLabel('客人要取消的').check();
    await expect(form.locator('[data-card-error]')).toBeEmpty();
    await expect(hint).toBeHidden();
    expect(await ink()).not.toBe(pale);
  });

  for (const [panel, open] of [
    ['overview', '[data-appointment-open]'],
    ['week-section', '[data-week-event]'],
    ['appointments-section', '[data-appointment-open]']
  ] as const)
    for (const width of [320, 390, 1280])
      test(`改期、取消的表單直接開在按鈕下面（${panel}，${width}px）`, async ({
        page
      }) => {
        await openStaff(page, { rows: DAY() }, { width, role: 'admin' });
        await showPanel(page, panel);
        const section = page.locator(`#${panel}`);
        await section
          .locator(`${open}:visible`)
          .filter({ hasText: '黃俊傑' })
          .or(row(page, '黃俊傑', `#${panel}`).locator(`${open}:visible`))
          .first()
          .click();
        const card = section.locator('.is-open:has(.appt-detail)');
        await expect(card).toBeVisible();
        for (const [button, form, close] of [
          [
            card.locator(
              ':is([data-card-reschedule], [data-appointment-action="reschedule"]):visible'
            ),
            card.locator('[data-reschedule-form]'),
            '不改期'
          ],
          [
            card.locator('[data-appointment-action="cancel"]:visible'),
            card.locator('[data-appointment-form="cancel"]'),
            '不要取消'
          ]
        ] as const) {
          await button.click();
          await expect(form).toBeVisible();
          await waitForScrollIdle(page);
          const [from, to] = await boxes(button, form);
          expect(to.y - from.bottom, close).toBeGreaterThanOrEqual(0);
          expect(to.y - from.bottom, close).toBeLessThanOrEqual(26);
          // 看得到的順序就是鍵盤的順序。
          expect(
            await button.evaluate(
              (node, other) =>
                (node.compareDocumentPosition(other as Node) &
                  Node.DOCUMENT_POSITION_FOLLOWING) >
                0,
              await form.elementHandle()
            )
          ).toBe(true);
          await form.getByRole('button', { name: close }).click();
          await expect(button).toBeFocused();
        }
      });

  test('按了「不改期」：背景更新照常換上新資料，不說「填完後會更新」', async ({
    page
  }) => {
    await openStaff(page, { rows: DAY() });
    await showPanel(page, 'appointments-section');
    const card = row(page, '黃俊傑', '#appointments');
    await openCard(card);
    await card.locator('[data-card-reschedule]').click();
    const form = card.locator('[data-reschedule-form]');
    await expect(form.locator('[data-sc-month]')).toHaveValue(/^\d{4}-\d{2}$/);
    await form.getByRole('button', { name: '不改期' }).click();
    await expect(form).toBeHidden();
    await page.clock.setFixedTime(new Date(at('14:35')));
    await page.locator('#sync-refresh').click();
    await expect(page.locator('#sync-text')).toHaveText(
      /^(?!.*有新資料).*14:35$/
    );
  });

  test('按了「不改期」再打開：年份與月份還在，還缺什麼照實寫', async ({
    page
  }) => {
    await openStaff(page, { rows: DAY() });
    await showPanel(page, 'appointments-section');
    const card = row(page, '黃俊傑', '#appointments');
    await openCard(card);
    const open = card.locator('[data-card-reschedule]');
    const form = card.locator('[data-reschedule-form]');
    const month = form.locator('[data-sc-month]');
    const hint = form.locator('[data-reschedule-hint]');
    await open.click();
    await expect(month).toHaveValue(/^\d{4}-\d{2}$/);
    const shown = await month.inputValue();
    await form.getByRole('radio', { name: '客人要改的' }).check();
    await expect(hint).toHaveText('還沒選日期');
    await form.getByRole('button', { name: '不改期' }).click();
    await expect(form).toBeHidden();
    await open.click();
    await expect(form.getByRole('radio', { checked: true })).toHaveCount(0);
    await expect(month).toHaveValue(shown);
    await expect(hint).toHaveText('還沒選日期，還沒選是誰要改的');
  });

  for (const [width, zoom] of [
    [320, false],
    [390, true],
    [320, true]
  ] as const)
    test(`「改回還沒到診」：按鈕整顆看得到，「還沒到診」不從中間斷行（${width}px，文字 ${zoom ? 200 : 100}%）`, async ({
      page
    }) => {
      await openStaff(page, { rows: DAY() }, { role: 'admin', width });
      await showPanel(page, 'appointments-section');
      if (zoom) await doubleText(page);
      const card = row(page, '蔡雅婷', '#appointments');
      await openCard(card);
      const whole = async (...parts: Locator[]) => {
        for (const part of parts) {
          await part.scrollIntoViewIfNeeded();
          const lines = await linesOf(part);
          expect(lines.some((text) => text.includes('還沒到診'))).toBe(true);
          const { x, right } = await box(part);
          expect(x).toBeGreaterThanOrEqual(0);
          expect(right).toBeLessThanOrEqual(width);
          expect(
            await part.evaluate((node) => node.scrollWidth - node.clientWidth)
          ).toBeLessThanOrEqual(0);
        }
      };
      const open = card.locator('[data-appointment-action="revert_arrival"]');
      await expect(open).toHaveText('改回還沒到診');
      await whole(open);
      await open.click();
      const panel = card.locator('[data-appointment-form="revert"]');
      const send = panel.locator('button[type="submit"]');
      await expect(send).toHaveText('改回還沒到診');
      await whole(panel.locator('label'), send);
    });

  for (const [width, zoom] of [
    [320, false],
    [390, true],
    [320, true]
  ] as const)
    test(`「完成看診（未帶卡）」：括號整段一起換行，確認框也是（${width}px，文字 ${zoom ? 200 : 100}%）`, async ({
      page
    }) => {
      await openStaff(page, { rows: DAY() }, { role: 'admin', width });
      await showPanel(page, 'appointments-section');
      if (zoom) await doubleText(page);
      const card = row(page, '蔡雅婷', '#appointments');
      await openCard(card);
      const whole = async (part: Locator) => {
        await part.scrollIntoViewIfNeeded();
        const lines = await linesOf(part);
        expect(lines.some((text) => text.includes('（未帶卡）'))).toBe(true);
        const { x, right } = await box(part);
        expect(x).toBeGreaterThanOrEqual(0);
        expect(right).toBeLessThanOrEqual(width);
      };
      const button = card.locator(
        '[data-appointment-action="complete_without_card"]'
      );
      await expect(button).toHaveAccessibleName('完成看診（未帶卡）');
      await whole(button);
      await button.click();
      const dialog = page.locator('.confirm-dialog');
      await expect(dialog).toBeVisible();
      const title = dialog.locator('.confirm-dialog-title');
      // 最窄又放大時標題整段比一行還寬：可以在裡面斷，但問號不會自己掉到下一行。
      if (width === 320 && zoom)
        expect((await linesOf(title)).at(-1)).toMatch(/）？$/);
      else await whole(title);
      await whole(dialog.locator('.button-primary'));
    });

  for (const [name, open, form, close] of [
    [
      '取消',
      '[data-appointment-action="cancel"]',
      '[data-appointment-form="cancel"]',
      '不要取消'
    ],
    [
      '注意',
      '[data-appointment-action="flag_set"]',
      '[data-appointment-form="flag"]',
      '先不加'
    ],
    [
      '改回還沒到診',
      '[data-appointment-action="revert_arrival"]',
      '[data-appointment-form="revert"]',
      '不改回'
    ]
  ] as const)
    test(`「${name}」填到一半收起來再打開：欄位和說明都和第一次打開一樣`, async ({
      page
    }) => {
      await openStaff(page, { rows: DAY() }, { role: 'admin' });
      await showPanel(page, 'appointments-section');
      const card = row(
        page,
        name === '改回還沒到診' ? '蔡雅婷' : '陳小安',
        '#appointments'
      );
      await openCard(card);
      const button = card.locator(open);
      const panel = card.locator(form);
      const start = async () => {
        await button.click();
        await expect(panel).toBeVisible();
      };
      /** 看得到的字和每一欄現在的值。 */
      const shown = () =>
        panel.evaluate((node: HTMLElement) => [
          node.innerText,
          ...[
            ...node.querySelectorAll<HTMLInputElement | HTMLSelectElement>(
              'input, select'
            )
          ].map((field) =>
            field instanceof HTMLInputElement && field.type === 'radio'
              ? field.checked
              : field.value
          )
        ]);
      const fillIn = async () => {
        if (name === '取消') await panel.getByLabel('客人要取消的').check();
        else if (name === '注意') await panel.getByRole('textbox').fill('怕痛');
        else await panel.locator('select').selectOption({ index: 1 });
      };
      await start();
      const first = await shown();
      await fillIn();
      expect(await shown()).not.toEqual(first);
      await panel.getByRole('button', { name: close }).click();
      await expect(panel).toBeHidden();
      await start();
      expect(await shown()).toEqual(first);
      // 整張卡片收起來再打開也一樣。
      await fillIn();
      await card.locator('[data-appointment-open]:visible').first().click();
      await page
        .locator('.confirm-dialog')
        .getByRole('button', { name: '不存，收起來' })
        .click();
      await expect(panel).toHaveCount(0);
      await openCard(card);
      await start();
      expect(await shown()).toEqual(first);
    });

  test('手機改期開到一半先存備註：動作整排換新，表單留在按鈕下面，選好的還在', async ({
    page
  }) => {
    await openStaff(page, { rows: DAY() });
    const card = row(page, '陳小安');
    await openCard(card);
    await card.locator('[data-card-reschedule]').click();
    const form = card.locator('[data-reschedule-form]');
    await expect(form.locator('[data-slot-day]').first()).toBeVisible();
    const who = form.getByRole('radio', { name: '客人要改的' });
    await who.check();
    await card.locator('.appt-note-input').fill('要輪椅');
    await card.getByRole('button', { name: '儲存', exact: true }).click();
    await expect(page.locator('#status')).toContainText('備註已更新');
    await expect(form).toBeVisible();
    await expect(who).toBeChecked();
    const [from, to] = await boxes(
      card.locator('[data-card-reschedule]'),
      form
    );
    expect(to.y - from.bottom).toBeLessThanOrEqual(26);
    expect(to.y - from.bottom).toBeGreaterThanOrEqual(0);
  });

  for (const width of [320, 1280])
    test(`改期沒填完：確認鍵淡色但按得到，焦點到漏的那一欄、紅字在旁邊（${width}px）`, async ({
      page
    }) => {
      const server = await openStaff(page, { rows: DAY() }, { width });
      await showPanel(page, 'appointments-section');
      const card = row(page, '黃俊傑', '#appointments');
      await openCard(card);
      await card.locator('[data-card-reschedule]').click();
      const form = card.locator('[data-reschedule-form]');
      const send = form.getByRole('button', { name: '確認改期' });
      const hint = form.locator('[data-reschedule-hint]');
      const look = () => send.evaluate(ownFace);
      const days = form
        .locator('[data-slot-day]:not([aria-disabled="true"])')
        .filter({ visible: true });
      await expect(days.first()).toBeVisible();
      expect(await look()).toBe('none');
      // 換主題時顏色會慢慢變：關掉，量到的才是最後的顏色。
      await send.evaluate((node) => (node.style.transition = 'none'));
      // 只量得到畫面裡的：字型較寬時，320 寬的按鈕會在畫面下面。
      await send.evaluate((node) =>
        node.scrollIntoView({ block: 'center', behavior: 'instant' })
      );
      for (const theme of ['dark', 'warm', 'light']) {
        await page.evaluate(
          (name) => document.documentElement.setAttribute('data-theme', name),
          theme
        );
        expect(await paintedContrast(page, send), theme).toBeGreaterThanOrEqual(
          4.5
        );
      }
      await expect(send).toBeEnabled();
      await expect(hint).toBeVisible();

      // 兩樣都漏：先帶到前面那一欄，兩處都寫；按鈕旁不再說一次。
      await send.click();
      await expect(form.getByRole('radio').first()).toBeFocused();
      await expect(form.locator('[data-card-error]')).toHaveText(
        '請先選是客人要改，還是診所要改。'
      );
      const slotError = form.locator('[data-slot-error]');
      await expect(slotError).toHaveText('請先選日期。');
      await expect(hint).toBeHidden();
      await form.getByRole('radio', { name: '診所要改的' }).check();
      await expect(form.locator('[data-card-error]')).toBeEmpty();

      // 只漏日期：焦點在月曆，紅字在月曆上面。
      await send.click();
      const day = form.locator('[data-slot-day][tabindex="0"]');
      await expect(day).toBeFocused();
      const [said, picked] = await boxes(slotError, day);
      expect(said.bottom).toBeLessThanOrEqual(picked.y);
      await days.last().click();
      await expect(slotError).toBeEmpty();
      await expect(hint).toHaveText('還沒選時間');

      // 只漏時間：焦點在第一個時間。
      await send.click();
      await expect(slotError).toHaveText('請先選時間。');
      const time = form.locator('[data-select-slot]').first();
      await expect(time).toBeFocused();
      expect(await look()).toBe('none');
      await time.click();
      await expect(slotError).toBeEmpty();
      expect(await look()).not.toBe('none');
      expect(server.posted).toEqual([]);
    });

  test('取消與改期的面板寫明是誰、哪一天幾點；月曆不凸出面板', async ({
    page
  }) => {
    await openStaff(page, { rows: DAY() });
    const card = row(page, '陳小安');
    await openCard(card);
    const who = /陳小安 \d+月\d+日（.）15:00/;
    await card.locator('[data-card-reschedule]').click();
    const reschedule = card.locator('form[data-reschedule-form]');
    await expect(reschedule.locator('.appt-panel-who')).toHaveText(who);
    const month = reschedule.locator('[data-sc-month]');
    await expect(month).toBeVisible();
    const [panel, calendar, said] = await boxes(
      reschedule,
      reschedule.locator('.slot-host'),
      reschedule.locator('.appt-panel-who')
    );
    expect(calendar.x).toBeGreaterThanOrEqual(panel.x);
    expect(calendar.right).toBeLessThanOrEqual(panel.right);
    expect(Math.abs(calendar.x - said.x)).toBeLessThanOrEqual(1);
    await card.getByRole('button', { name: '不改期' }).click();
    await card.locator('[data-appointment-action="cancel"]').first().click();
    const cancel = card.locator('[data-appointment-form="cancel"]');
    await expect(cancel.locator('.appt-panel-who')).toHaveText(who);
  });

  test('刪除收在「更多」裡；確認視窗第一句就是不能復原', async ({ page }) => {
    await openStaff(page, { rows: DAY() }, { role: 'admin' });
    const card = row(page, '陳小安');
    await openCard(card);
    const remove = card.locator('[data-appointment-action="delete"]');
    await expect(remove).toBeHidden();
    await openCardMore(card);
    await expect(remove).toBeVisible();
    await remove.click();
    await expect(
      page.locator('dialog.confirm-dialog .confirm-dialog-message')
    ).toHaveText(/^刪了就不能復原。/);
  });

  for (const width of [375, 1280])
    test(`按「更多」：那顆和同一排的按鈕都留在原位，焦點不動（${width}px）`, async ({
      page
    }) => {
      await openStaff(page, { rows: DAY() }, { role: 'admin', width });
      const card = row(page, '陳小安');
      await openCard(card);
      const more = card.locator('[data-card-more] > summary');
      const cancel = card.locator('[data-appointment-action="cancel"]').first();
      await more.scrollIntoViewIfNeeded();
      const place = async () => {
        const [a, b] = await boxes(more, cancel);
        return [a.x - b.x, a.y - b.y, a.right - a.x, b.bottom - b.y].map(
          Math.round
        );
      };
      const before = await place();
      await more.focus();
      await page.keyboard.press('Enter');
      const remove = card.locator('[data-appointment-action="delete"]');
      await expect(remove).toBeVisible();
      expect(await place()).toEqual(before);
      await expect(more).toBeFocused();
      const [button, below] = await boxes(more, remove);
      expect(below.y).toBeGreaterThan(button.bottom);
      expect(below.x).toBeGreaterThanOrEqual(0);
      expect(below.right).toBeLessThanOrEqual(width);
      await page.keyboard.press('Tab');
      await expect(remove).toBeFocused();
    });

  // 原本「更多」照樣開著：紅色的「刪除紀錄」緊貼在取消或改期表單的上面。
  test('打開取消或改期表單：「更多」收起來，不留著「刪除紀錄」', async ({
    page
  }) => {
    await openStaff(page, { rows: DAY() }, { role: 'admin', width: 375 });
    const card = row(page, '陳小安');
    await openCard(card);
    const remove = card.locator('[data-appointment-action="delete"]');
    for (const [name, form, back] of [
      ['取消預約', '[data-appointment-form="cancel"]', '不要取消'],
      ['改期', '[data-reschedule-form]', '不改期']
    ] as const) {
      await openCardMore(card);
      await expect(remove).toBeVisible();
      const opener = card
        .locator('.appt-actions, .appt-risk, [data-card-actions]')
        .getByRole('button', { name, exact: true })
        .first();
      await opener.click();
      await expect(card.locator(form)).toBeVisible();
      await expect(remove).toBeHidden();
      await card.getByRole('button', { name: back }).click();
      await expect(opener).toBeFocused();
    }
  });

  test('找預約：「清除條件」和同一排的按鈕同高、對齊', async ({ page }) => {
    await openStaff(page, { rows: DAY() }, { width: 1280 });
    await showPanel(page, 'appointments-section');
    await page.locator('#appointment-search').fill('陳小安');
    const clear = page.locator('#appointment-filter-reset');
    await expect(clear).toBeVisible();
    const [a, b] = await boxes(
      clear,
      page.locator('#appointment-sort-direction')
    );
    expect([a.y, a.bottom].map(Math.round)).toEqual(
      [b.y, b.bottom].map(Math.round)
    );
  });

  test('有沒存的內容要收起來：危險的那顆寫明「不存」', async ({ page }) => {
    await openStaff(page, { rows: DAY() });
    const card = row(page, '陳小安');
    await openCard(card);
    await card.locator('.appt-note-input').fill('還沒存');
    await row(page, '黃俊傑')
      .locator('[data-appointment-open]')
      .first()
      .click();
    const dialog = page.getByRole('dialog');
    await expect(
      dialog.getByRole('button', { name: '不存，收起來' })
    ).toBeVisible();
    await dialog.getByRole('button', { name: '繼續填' }).click();
    await expect(card.locator('.appt-note-input')).toHaveValue('還沒存');
  });

  for (const width of [375, 1280])
    test(`爽約、取消預約和一般動作分開，不能按的原因緊鄰爽約（${width}px）`, async ({
      page
    }) => {
      await openStaff(page, { rows: DAY() }, { width, role: 'admin' });
      const card = row(page, '黃俊傑');
      await openCard(card);
      const risk = card.locator('.appt-risk');
      await expect(risk.getByRole('button')).toHaveText(['爽約', '取消預約']);
      const [noShow, cancel, hint, print, group] = await boxes(
        risk.getByRole('button', { name: '爽約' }),
        risk.getByRole('button', { name: '取消預約' }),
        risk.getByText('預約開始後才能標記爽約'),
        card.getByRole('button', { name: '列印到診單' }),
        risk
      );
      if (width === 375) {
        // 手機：換到線下面一排；說明在爽約正上方，取消的表單才能緊接在按鈕下面。
        expect(group.y).toBeGreaterThanOrEqual(print.bottom);
        expect(hint.bottom).toBeLessThanOrEqual(noShow.y);
        expect(noShow.y - hint.bottom).toBeLessThan(16);
        expect(Math.abs(hint.x - noShow.x)).toBeLessThanOrEqual(1);
      } else {
        expect(group.x).toBeGreaterThan(print.right);
        expect(hint.right).toBeLessThanOrEqual(noShow.x);
        expect(noShow.x - hint.right).toBeLessThan(16);
      }
      expect(cancel.x).toBeGreaterThan(noShow.right);
    });

  for (const width of [375, 1280])
    test(`全選框和每一列的勾選框同一直線（${width}px）`, async ({ page }) => {
      await openStaff(page, { rows: DAY() }, { width });
      await showPanel(page, 'appointments-section');
      const [all, one] = await boxes(
        page.locator('#appointment-select-all'),
        page.locator('#appointments .row-select').first()
      );
      const middle = ({ x, right }: typeof all) => (x + right) / 2;
      expect(Math.abs(middle(all) - middle(one))).toBeLessThanOrEqual(1);
    });

  test('備註的提示字比打進去的字淡，對底色仍有 4.5', async ({ page }) => {
    await openStaff(page, { rows: DAY() });
    const card = row(page, '黃俊傑');
    await openCard(card);
    // 換主題時顏色會慢慢變：關掉，量到的才是最後的顏色。
    await card.locator('.appt-note-input').evaluate((input) => {
      input.style.transition = 'none';
    });
    for (const theme of ['light', 'warm', 'dark']) {
      await page.evaluate(
        (name) => document.documentElement.setAttribute('data-theme', name),
        theme
      );
      const [hint, typed] = await card
        .locator('.appt-note-input')
        .evaluate((input) => {
          const pen = document.createElement('canvas').getContext('2d', {
            willReadFrequently: true
          })!;
          const luminance = (color: string) => {
            pen.fillStyle = color;
            pen.fillRect(0, 0, 1, 1);
            const [r, g, b] = [...pen.getImageData(0, 0, 1, 1).data].map(
              (part) => {
                const value = part / 255;
                return value <= 0.03928
                  ? value / 12.92
                  : ((value + 0.055) / 1.055) ** 2.4;
              }
            );
            return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
          };
          const field = getComputedStyle(input);
          const ratio = (color: string) => {
            const [a, b] = [
              luminance(color),
              luminance(field.backgroundColor)
            ].sort((x, y) => y - x);
            return (a! + 0.05) / (b! + 0.05);
          };
          return [
            ratio(getComputedStyle(input, '::placeholder').color),
            ratio(field.color)
          ];
        });
      expect(hint, theme).toBeGreaterThanOrEqual(4.5);
      expect(hint, theme).toBeLessThan(typed * 0.8);
    }
  });

  test('已到診的客人：不再寫「開始後才能記」', async ({ page }) => {
    await openStaff(page, { rows: DAY() });
    const card = row(page, '蔡雅婷');
    await openCard(card);
    await expect(card.locator('.appt-detail')).not.toContainText('開始後才能');
    await expect(
      card.locator('[data-appointment-action="no_show"]:visible')
    ).toHaveCount(0);
  });

  test('還不能記到診的說明不貼著按鈕；「更多」沒打開時箭頭朝下', async ({
    page
  }) => {
    const later = booking('appointment_8', '周怡君', '15:00', 'confirmed');
    later.startsAt = at('15:00', 1);
    later.endsAt = at('15:30', 1);
    await openStaff(page, { rows: [later] }, { role: 'admin' });
    await showPanel(page, 'appointments-section');
    const card = row(page, '周怡君', '#appointments');
    await openCard(card);
    const [said, arrive] = await boxes(
      card.getByText('看診當天才能記到診'),
      card.locator('[data-appointment-action="arrive"]').first()
    );
    const apart = Math.max(
      said.y - arrive.bottom,
      arrive.y - said.bottom,
      said.x - arrive.right,
      arrive.x - said.right
    );
    expect(apart).toBeGreaterThanOrEqual(6);
    const caret = card.locator('[data-card-more] > summary .appt-caret svg');
    await expect(caret).toHaveCSS('transform', 'none');
    await openCardMore(card);
    await expect(caret).not.toHaveCSS('transform', 'none');
  });

  test('手機上指派選單旁邊寫「諮詢師」，電話寫完整號碼', async ({ page }) => {
    await openStaff(page, { rows: DAY() });
    const card = row(page, '陳小安');
    await expect(card.locator('.consultant-label')).toBeVisible();
    await expect(card.locator('.consultant-label')).toHaveText('諮詢師');
    await expect(card.locator('.appt-phone')).toHaveText('0912345678');
  });
});

test.describe('手機第一屏與找預約', () => {
  /** 一般的一天：上面有公告、下一位、已結束，還有一位未到和兩位要打的電話。 */
  const BUSY = () => ({
    rows: [
      ...DAY(),
      booking('appointment_8', '林志明', '13:15', 'confirmed', {
        consultant: ASSIGNED
      }),
      booking('appointment_9', '吳淑芬', '17:15', 'confirmed')
    ],
    contacts: [contact('appointment_a'), contact('appointment_b')]
  });

  for (const [width, percent] of [
    [320, 100],
    [320, 200],
    [390, 100],
    [390, 200]
  ] as const)
    test(`公告的測試提示整組換行（${width}px，文字 ${percent}%）`, async ({
      page
    }) => {
      await openStaff(page, BUSY(), { width });
      const notice = page.locator('#operations-announcement');
      await expect(notice).toContainText(
        '目前為測試版本，輸入的資料會送到診所的測試伺服器。'
      );
      if (percent !== 100) await doubleText(page);
      for (const words of [
        '測試中',
        '測試版本，',
        '輸入的資料',
        '會送到',
        '診所的',
        '測試伺服器。'
      ])
        expect(await phraseLines(page, '#operations-announcement', words)).toBe(
          1
        );
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth
        )
      ).toBeLessThanOrEqual(0);
    });

  test('今天頁 375×812：第一屏看得到兩位完整的客人，每一位的資訊都在', async ({
    page
  }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await openStaff(page, BUSY(), { width: 375 });
    await page.setViewportSize({ width: 375, height: 812 });
    await expect(page.locator('#operations-announcement')).toBeVisible();
    await expect(page.locator('#next-up')).toContainText('陳小安');
    await expect(page.locator('#today-list [data-ended]')).toBeVisible();
    const pills = page.locator('#overview .today-sub');
    await expect(pills).toContainText('未到');
    await expect(pills).toContainText('回診');

    const tabs = page.locator('#workspace-navigation');
    const rows = page.locator(
      '#today-list [data-appointment-card]:not([data-ended] *)'
    );
    for (const index of [0, 1]) {
      const guest = rows.nth(index);
      const [whole, bar] = await boxes(guest, tabs);
      expect(whole.bottom).toBeLessThanOrEqual(bar.y);
      for (const part of [
        '.appt-time',
        '.appt-name',
        '.appt-phone',
        '.appt-what',
        '.appt-status',
        '.appt-consultant'
      ])
        await expect(guest.locator(part)).toBeVisible();
      await expect(
        guest.getByRole('button', { name: /到診|完成看診/ })
      ).toBeVisible();
    }
    // 人數、未到、回診同一行；更新時間在標題旁邊，不另外佔一行。
    expect(
      await sameLine(pills.getByText('未到'), pills.getByText('回診'))
    ).toBe(true);
    expect(
      await sameLine(page.locator('#today-summary'), pills.getByText('未到'))
    ).toBe(true);
    expect(
      await sameLine(
        page.locator('#sync-text'),
        page.locator('#overview-heading')
      )
    ).toBe(true);
    expect((await box(pills)).height).toBeLessThan(56);
    // 有爽約的日子人數那句比較長，讓給膠囊之後最多兩行，斷在逗號後面，不從半句斷開。
    const said = await linesOf(page.locator('#today-summary'));
    expect(said.length).toBeLessThanOrEqual(2);
    for (const line of said.slice(0, -1)) expect(line).toMatch(/，$/);
    // 只剩圖示的重新整理，名稱照樣唸得出來。
    await expect(
      page.getByRole('button', { name: '重新整理資料' })
    ).toBeVisible();
  });

  test('更新不了 375×812：紅框兩行、按鈕在旁邊，第一屏仍有一位完整的客人', async ({
    page
  }) => {
    await openStaff(page, BUSY(), { width: 375 });
    await page.setViewportSize({ width: 375, height: 812 });
    await page.route('**/v1/**', (route) =>
      route.fulfill({
        status: 503,
        json: { error: { code: 'SERVICE_UNAVAILABLE' } }
      })
    );
    await page.locator('#sync-refresh').click();
    const title = page.locator('#sync-title');
    await expect(title).toBeVisible();
    const text = page.locator('#sync-text');
    await expect(text).toContainText(`這是 ${NOW} 的資料`);
    const again = page.getByRole('button', { name: '重新整理資料' });
    const [first, second, button] = await boxes(title, text, again);
    // 標題一行、說明一行，按鈕跨在兩行右邊。
    expect(second.bottom - first.y).toBeLessThan(56);
    expect(button.y).toBeLessThan(second.y);
    expect(button.x).toBeGreaterThan(Math.max(first.right, second.right) - 1);
    expect(button.height).toBeGreaterThanOrEqual(44);
    const guest = page
      .locator('#today-list [data-appointment-card]:not([data-ended] *)')
      .first();
    const [whole, tabs] = await boxes(
      guest,
      page.locator('#workspace-navigation')
    );
    expect(whole.bottom).toBeLessThanOrEqual(tabs.y);
  });

  /** 選單裡，選著的字右邊到箭頭之間還有幾 px（箭頭連右邊的留白約 20px）。 */
  const besideArrow = (select: Locator) =>
    select.evaluate((node: HTMLSelectElement) => {
      const style = getComputedStyle(node);
      const pen = document.createElement('canvas').getContext('2d')!;
      pen.font = `${style.fontSize} ${style.fontFamily}`;
      return (
        node.clientWidth -
        parseFloat(style.paddingLeft) -
        parseFloat(style.paddingRight) -
        20 -
        pen.measureText(node.selectedOptions[0]!.text).width
      );
    });

  test('今天頁：「到診」和諮詢師選單隔開，選單的字不貼到箭頭', async ({
    page
  }) => {
    await openStaff(page, BUSY(), { width: 375 });
    const guest = row(page, '陳小安');
    const select = guest.locator('.consultant-select');
    await expect(select).toBeVisible();
    // 中間隔著「諮詢師」三個字，再多就把下一位推出第一屏。
    const [act, picker] = await boxes(
      guest.getByRole('button', { name: '到診' }),
      select
    );
    const gap = picker.y - act.bottom;
    expect(gap).toBeGreaterThanOrEqual(20);
    expect(gap).toBeLessThanOrEqual(28);
    for (const one of await page
      .locator('#today-list .consultant-select:visible')
      .all())
      expect(await besideArrow(one)).toBeGreaterThanOrEqual(6);
  });

  for (const width of [320, 375, 390])
    test(`找預約：更新時間和標題同一排，重新整理只留圖示（${width}px）`, async ({
      page
    }) => {
      await openStaff(page, { rows: DAY() }, { width });
      await showPanel(page, 'appointments-section');
      const refresh = page.getByRole('button', { name: '重新整理資料' });
      const title = page.locator('#appointments-heading');
      const tools = page.locator('#appointments-section .find-tools');
      await expect(page.locator('#sync-text')).toContainText('更新於 14:05');
      expect(await sameLine(title, refresh)).toBe(true);
      const { width: wide, height } = await box(refresh);
      expect(wide).toBeGreaterThanOrEqual(44);
      expect(wide).toBeLessThan(64);
      expect(height).toBeGreaterThanOrEqual(44);
      // 放得下的寬度，標題底下就是搜尋，不再多一排。
      if (width > 320) {
        const [search, again] = await boxes(tools, refresh);
        expect(search.y - again.bottom).toBeLessThan(height);
      }
      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth -
            document.documentElement.clientWidth
        )
      ).toBeLessThanOrEqual(0);
    });

  for (const width of [320, 375, 1280])
    test(`每一頁都在標題旁邊寫幾點更新，重新整理是同一顆圖示鈕（${width}px）`, async ({
      page
    }) => {
      await openStaff(page, { rows: DAY() }, { width, role: 'admin' });
      const refresh = page.getByRole('button', { name: '重新整理資料' });
      const looks = new Set<string>();
      for (const [panel, title] of [
        ['overview', '#overview-heading'],
        ['week-section', '#week-heading'],
        ['follow-up-section', '#follow-up-heading'],
        ['appointments-section', '#appointments-heading'],
        ['booking-section', '#booking-heading'],
        ['schedule-section', '#schedule-heading'],
        ['accounts-section', '#accounts-heading']
      ] as const) {
        await showPanel(page, panel);
        await expect(page.locator('#sync-line'), panel).toBeVisible();
        await expect(page.locator(`${title} + #sync-line`)).toHaveCount(1);
        // 本週的日期等資料來了才寫上去，寫好才量。
        if (panel === 'week-section')
          await expect(page.locator('#week-range')).not.toBeEmpty();
        // 窄螢幕是日期自己換行，更新時間仍在標題旁邊。
        const [at, text, name] = await boxes(
          refresh,
          page.locator('#sync-text'),
          page.locator(title)
        );
        expect(at.y, panel).toBeLessThan(name.bottom);
        expect(at.x, panel).toBeGreaterThan(name.right);
        expect(at.x - text.right, panel).toBeGreaterThanOrEqual(4);
        expect(at.x - text.right, panel).toBeLessThan(16);
        expect(at.width).toBeGreaterThanOrEqual(44);
        expect(at.height).toBeGreaterThanOrEqual(44);
        looks.add(`${Math.round(at.width)}×${Math.round(at.height)}`);
        expect(
          await page.evaluate(
            () =>
              document.documentElement.scrollWidth -
              document.documentElement.clientWidth
          ),
          panel
        ).toBeLessThanOrEqual(0);
      }
      expect([...looks]).toHaveLength(1);
    });

  test('今天頁手機：日期與動作一組、狀況一組，組和組之間拉開', async ({
    page
  }) => {
    await openStaff(page, BUSY());
    const [nav, summary, pill, banner, ended, create] = await boxes(
      page.locator('#overview .today-nav'),
      page.locator('#today-summary'),
      page.locator('#task-list a').last(),
      page.locator('#next-up'),
      page.locator('#today-list [data-ended] summary'),
      page.locator('#overview .today-create')
    );
    // 人數和膠囊同一行。掉到下一行時組內就有上下距離，和組間一樣寬就分不出組。
    expect(summary.y).toBeGreaterThanOrEqual(pill.y - 1);
    expect(summary.bottom).toBeLessThanOrEqual(pill.bottom + 1);
    const within = Math.max(0, pill.y - summary.bottom);
    for (const between of [
      Math.min(pill.y, summary.y) - nav.bottom,
      banner.y - Math.max(pill.bottom, summary.bottom)
    ]) {
      expect(between).toBeGreaterThan(within + 4);
      expect(between).toBeGreaterThanOrEqual(8);
    }
    // 橫幅和下面的框不相貼。
    expect(ended.y - banner.bottom).toBeGreaterThanOrEqual(8);
    for (const part of [summary, banner, ended])
      expect(Math.abs(part.x - nav.x)).toBeLessThanOrEqual(1);
    for (const part of [pill, banner, ended])
      expect(Math.abs(part.right - create.right)).toBeLessThanOrEqual(1);
  });

  // 每天都看的那句：沒有爽約的日子，和膠囊同一行時仍然只有一行。
  for (const width of [375, 390])
    test(`今天頁手機：沒有爽約的日子，人數那句不折行（${width}px）`, async ({
      page
    }) => {
      const { rows, contacts } = BUSY();
      await openStaff(
        page,
        { rows: rows.filter(({ status }) => status !== 'no_show'), contacts },
        { width }
      );
      const summary = page.locator('#today-summary');
      await expect(summary).toHaveText('7 位，看完 2，在等 1');
      await expect(page.locator('#task-list')).toContainText('回診');
      expect(await linesOf(summary)).toHaveLength(1);
      expect(await sameLine(summary, page.locator('#task-list a').last())).toBe(
        true
      );
    });

  test('找預約：說明一行，第一位客人更早出現', async ({ page }) => {
    await openStaff(page, { rows: DAY() }, { width: 375 });
    await showPanel(page, 'appointments-section');
    const summary = page.locator('#appointment-result-summary');
    await expect(summary).toHaveText(
      /^找到 \d+ 筆。從今天列起，打字可找過去一週的。$/
    );
    expect((await box(summary)).height).toBeLessThan(32);
    expect((await box(summary)).right).toBeLessThanOrEqual(375);
    // 整句都看得到，沒有收起來只給報讀的尾巴：手機和電腦是同一句。
    // 裡面只有不拆行的件數（.nowrap）和換行點。
    const hidden = summary.locator(':not(.nowrap, wbr)');
    await expect(hidden).toHaveCount(0);
    // 打了字也一樣是一行。
    await page.locator('#appointment-search').fill('陳');
    await expect(summary).toHaveText(
      /^找到 \d+ 筆。一週前的只列還沒處理完的。$/
    );
    expect((await box(summary)).height).toBeLessThan(32);
    await expect(hidden).toHaveCount(0);
  });

  // 批次列黏在底部、自己佔一格：捲到底時停在換頁列後面。以前空位留在清單裡面，換頁列在
  // 清單後面，勾了一筆就整列被蓋住，捲到底也看不到。
  for (const [name, width, height, big] of [
    ['375', 375, 812, false],
    ['320', 320, 640, false],
    ['375，文字 200%', 375, 812, true],
    ['橫放 812×375', 812, 375, false]
  ] as const)
    test(`找預約：勾選之後，捲到底仍按得到「下一頁」（${name}）`, async ({
      page
    }) => {
      const rows = Array.from({ length: 25 }, (_, index) =>
        booking(
          `appointment_${index}`,
          '王美玲',
          `${9 + Math.floor(index / 3)}:${['00', '20', '40'][index % 3]}`.padStart(
            5,
            '0'
          ),
          'confirmed'
        )
      );
      await openStaff(page, { rows }, { width });
      await page.setViewportSize({ width, height });
      await showPanel(page, 'appointments-section');
      if (big) await doubleText(page);
      await page.locator('[data-appointment-select]').first().check();
      const bar = page.locator('#appointment-batch-bar');
      const next = page.locator('#appointment-page-next');
      // 只選了一筆，和按了「取消預約」多出「是誰要取消的」：條變高時也不蓋住。
      for (const taller of [false, true]) {
        if (taller) {
          await page.locator('#appointment-batch-cancel').click();
          await expect(page.locator('#appointment-batch-who')).toBeVisible();
        }
        const reached = await next.evaluate(async (button) => {
          // 剛放大文字或多出選項的那一格，版面還在換：等兩格再捲。
          await new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve))
          );
          const root = document.documentElement;
          window.scrollTo({ top: root.scrollHeight, behavior: 'instant' });
          // 字很大時條比較高，捲到底換頁列會在上緣外：往回捲到它剛好整顆露出來。
          const above = Math.min(0, button.getBoundingClientRect().top - 4);
          window.scrollBy({ top: above, behavior: 'instant' });
          const { left, right, top, bottom } = button.getBoundingClientRect();
          return [top + 4, (top + bottom) / 2, bottom - 4].map((y) =>
            button.contains(document.elementFromPoint((left + right) / 2, y))
          );
        });
        expect(reached).toEqual([true, true, true]);
        await expect(bar).toBeInViewport();
      }
      // 在看得到的那個位置直接按下去：工具自己的 click 會先捲到別處。
      const at = await box(next);
      await page.mouse.click(at.x + at.width / 2, at.y + at.height / 2);
      await expect(page.locator('#appointment-page-status')).toContainText(
        '第 2 頁'
      );
    });

  // 只放大文字時，批次的條有大半個畫面高：不能蓋住要勾的下一筆，也不能蓋住「重試」。
  for (const width of [320, 390])
    test(`找預約：文字放大兩倍，勾了一筆還勾得到下一筆，也按得到「重試」（${width}px）`, async ({
      page
    }) => {
      const rows = ['15:00', '15:30', '16:00'].map((time, index) =>
        booking(`appointment_${index}`, '王美玲', time, 'confirmed')
      );
      await openStaff(page, { rows }, { width });
      await showPanel(page, 'appointments-section');
      await doubleText(page);
      const picks = page.locator('[data-appointment-select]');
      /** 用真的座標按：被別的東西蓋住就按不到。 */
      const press = async (target: Locator) => {
        await target.evaluate((node) =>
          node.scrollIntoView({ block: 'center', behavior: 'instant' })
        );
        await settle(page);
        const at = await box(target);
        await page.mouse.click(at.x + at.width / 2, at.y + at.height / 2);
      };
      await press(picks.nth(0));
      await press(picks.nth(1));
      await expect(picks.nth(0)).toBeChecked();
      await expect(picks.nth(1)).toBeChecked();
      await page.route('**/v1/bookings/*/cancel', (route) => route.abort());
      const cancel = page.locator('#appointment-batch-cancel');
      await press(cancel);
      await press(page.locator('#appointment-batch-who input').first());
      await press(cancel);
      await page.locator('.confirm-dialog[open] .button-danger').click();
      const again = page.locator('#status').getByRole('button');
      await expect(again).toBeVisible();
      await again.focus();
      await settle(page);
      const reached = await again.evaluate((node) => {
        const { x, y, width, height, bottom } = node.getBoundingClientRect();
        const frame = document.querySelector('#status')!;
        return {
          hit: [y + 4, y + height / 2, bottom - 4].map((at) =>
            node.contains(document.elementFromPoint(x + width / 2, at))
          ),
          // 按鈕的下緣和紅框的底留有空間。
          room: frame.getBoundingClientRect().bottom - bottom
        };
      });
      expect(reached.hit).toEqual([true, true, true]);
      expect(reached.room).toBeGreaterThanOrEqual(8);
    });

  test('找預約：沒讀到的提醒不收起來，手機上整段看得到', async ({ page }) => {
    await openStaff(
      page,
      { rows: DAY(), backlog: { overdue: 'unread' } },
      { width: 375 }
    );
    await showPanel(page, 'appointments-section');
    await page.locator('#appointment-search').fill('陳');
    const summary = page.locator('#appointment-result-summary');
    await expect(summary).toContainText('這次沒有讀到');
    expect((await box(summary)).height).toBeGreaterThan(40);
    expect(
      await summary.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)
    ).toBe(true);
  });

  for (const width of [375, 390])
    test(`找預約：狀態、掛號別、排序收成一列（${width}px）`, async ({
      page
    }) => {
      await openStaff(page, { rows: DAY() }, { width });
      await showPanel(page, 'appointments-section');
      const status = page.locator('#appointment-status-filter');
      for (const id of [
        '#appointment-kind-filter',
        '#appointment-sort',
        '#appointment-sort-direction'
      ])
        expect(await sameLine(status, page.locator(id))).toBe(true);
      // 選著的字沒有被切掉。
      for (const id of ['#appointment-status-filter', '#appointment-sort'])
        expect(
          await page
            .locator(id)
            .evaluate((node) => node.scrollWidth <= node.clientWidth)
        ).toBe(true);
      for (const id of [
        '#appointment-status-filter',
        '#appointment-kind-filter',
        '#appointment-sort'
      ])
        expect(await besideArrow(page.locator(id)), id).toBeGreaterThanOrEqual(
          4
        );
    });

  for (const [width, big] of [
    [320, false],
    [320, true],
    [390, true],
    [1280, true]
  ] as const)
    test(`找預約：篩選的欄名看得完整，不疊到隔壁（${width}px${big ? '、文字兩倍' : ''}）`, async ({
      page
    }) => {
      await openStaff(page, { rows: DAY() }, { width });
      await showPanel(page, 'appointments-section');
      if (big) await doubleText(page);
      const tools = page.locator('.find-tools');
      await expect(tools.getByLabel('初診或回診')).toBeVisible();
      // 每一格篩選的欄名：左右都在自己那一欄裡，而且不折行。
      expect(
        await tools.locator('label:has(select)').evaluateAll((labels) =>
          labels.flatMap((label) => {
            const name = [...label.childNodes].find(
              (node) => node.nodeType === 3 && node.textContent!.trim() !== ''
            );
            if (name === undefined) return [];
            const range = document.createRange();
            range.selectNodeContents(name);
            const own = label.getBoundingClientRect();
            const lines = [...range.getClientRects()];
            const inside = lines.every(
              ({ left, right }) =>
                left >= own.left - 1 &&
                right <= own.right + 1 &&
                right <= innerWidth
            );
            return inside && lines.length === 1 ? [] : [name.textContent];
          })
        )
      ).toEqual([]);
      const spots = await tools
        .locator('label:visible, button:visible')
        .evaluateAll((nodes) =>
          nodes.map((node) => node.getBoundingClientRect().toJSON())
        );
      for (const [at, one] of spots.entries())
        for (const other of spots.slice(at + 1))
          expect(
            one.right <= other.left + 1 ||
              other.right <= one.left + 1 ||
              one.bottom <= other.top + 1 ||
              other.bottom <= one.top + 1
          ).toBe(true);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth - innerWidth
        )
      ).toBeLessThanOrEqual(0);
    });

  for (const [panel, list] of [
    ['overview', '#today-list'],
    ['appointments-section', '#appointments']
  ] as const)
    test(`電腦上把字放大到 200%：${list} 每一格不重疊、不超出清單`, async ({
      page
    }) => {
      await openStaff(page, BUSY(), { width: 1280 });
      await doubleText(page);
      await showPanel(page, panel);
      await expect(row(page, '陳小安', list)).toBeVisible();
      const wrong = () =>
        page
          .locator(`${list} .appt-line:visible`)
          .evaluateAll((lines, host) => {
            const edge = document
              .querySelector(host)!
              .getBoundingClientRect().right;
            return lines.flatMap((line) => {
              const parts = [...line.children]
                .map((node) => ({
                  name: node.className,
                  at: node.getBoundingClientRect()
                }))
                .filter(({ at }) => at.width > 0 && at.height > 0);
              return parts.flatMap(({ name, at }, index) => [
                ...(at.right > edge + 1 ? [`${name} 超出`] : []),
                ...parts
                  .slice(index + 1)
                  .filter(
                    (other) =>
                      at.left < other.at.right - 1 &&
                      other.at.left < at.right - 1 &&
                      at.top < other.at.bottom - 1 &&
                      other.at.top < at.bottom - 1
                  )
                  .map((other) => `${name} 蓋到 ${other.name}`)
              ]);
            });
          }, list);
      // 等它排好再看。
      await expect.poll(wrong).toEqual([]);
      // 「下一位」的內容也留在自己的框裡。
      if (panel === 'overview') {
        const [tel, open] = await boxes(
          page.locator('#next-up .next-up-tel'),
          page.locator('#next-up .next-up-open')
        );
        expect(tel.right).toBeLessThanOrEqual(open.right);
      }
    });

  test('找預約打開一筆：整張對齊畫面上緣，「到診」整列寬，其他動作降一級', async ({
    page
  }) => {
    await openStaff(page, BUSY(), { width: 375 });
    await showPanel(page, 'appointments-section');
    // 上面那一張先開著：收起來時底下整段會往上跳。
    await openCard(row(page, '張家豪', '#appointments'));
    const card = row(page, '黃俊傑', '#appointments');
    await openCard(card);
    await waitForScrollIdle(page);
    const top = await card.evaluate((node) => node.getBoundingClientRect().top);
    expect(top).toBeGreaterThanOrEqual(0);
    expect(top).toBeLessThanOrEqual(24);
    // 最上面那一點是這一筆，不是黏住的東西。
    expect(
      await card.locator('.appt-when').evaluate((node) => {
        const { x, y, width, height } = node.getBoundingClientRect();
        return node.contains(
          document.elementFromPoint(x + width / 2, y + height / 2)
        );
      })
    ).toBe(true);
    const detail = await box(card.locator('.appt-detail'));
    const arrive = card.locator('.appt-primary').getByRole('button', {
      name: '到診'
    });
    expect((await box(arrive)).width).toBeGreaterThan(detail.width - 2);
    const weight = (target: Locator) =>
      target.evaluate((node) => Number(getComputedStyle(node).fontWeight));
    expect(
      await weight(card.locator('.appt-actions [data-card-reschedule]'))
    ).toBeLessThan(await weight(arrive));
  });

  for (const width of [1024, 1280])
    test(`今天頁電腦版打開的卡片從姓名那一欄開始，右緣和剛按的按鈕對齊（${width}px）`, async ({
      page
    }) => {
      await openStaff(page, { rows: DAY() }, { width });
      const card = row(page, '黃俊傑');
      await openCard(card);
      const [name, detail, arrive] = await boxes(
        card.locator('.appt-name').first(),
        card.locator('.appt-detail'),
        card.locator('.appt-act').first()
      );
      expect(Math.abs(detail.x - name.x)).toBeLessThanOrEqual(2);
      expect(Math.abs(detail.right - arrive.right)).toBeLessThanOrEqual(2);
    });

  for (const width of [1024, 1280])
    test(`電腦版打開的卡片靠右成一塊，左右對齊不排成階梯（${width}px）`, async ({
      page
    }) => {
      await openStaff(
        page,
        {
          rows: [
            ...DAY(),
            booking('appointment_8', '林志明', '17:15', 'confirmed', {
              patientNote: '睡覺打呼很久了，想先了解有哪些方式'
            })
          ]
        },
        { width }
      );
      await showPanel(page, 'appointments-section');
      const card = row(page, '林志明', '#appointments');
      await openCard(card);
      const close = card.getByRole('button', { name: '收起' });
      // 每一塊看得到的內容從哪裡開始、到哪裡結束；和「收起」、整行同一刻量。
      const at = await card.evaluate(
        (node, button) => {
          const part = (name: string) => {
            const shown = [...node.querySelector(name)!.children]
              .map((child) => child.getBoundingClientRect())
              .filter(({ width: wide }) => wide > 0);
            return {
              left: Math.min(...shown.map(({ left }) => left)),
              right: Math.max(...shown.map(({ right }) => right))
            };
          };
          const line = node.querySelector('.appt-line')!;
          const { left, width: wide } = line.getBoundingClientRect();
          return {
            facts: part('.appt-facts-host'),
            primary: part('.appt-primary'),
            notes: part('.appt-notes'),
            actions: part('.appt-actions'),
            close: button!.getBoundingClientRect().right,
            line: { left, width: wide }
          };
        },
        await close.elementHandle()
      );
      for (const { right } of [at.primary, at.notes, at.actions])
        expect(Math.abs(right - at.close)).toBeLessThanOrEqual(2);
      for (const { left } of [at.facts, at.notes])
        expect(Math.abs(left - at.actions.left)).toBeLessThanOrEqual(2);
      // 不從最左邊起頭：左邊留白，靠近剛按的「收起」。
      expect(at.actions.left).toBeGreaterThan(
        at.line.left + at.line.width * 0.15
      );
      // 留言和「到診」同一行。
      expect(
        await sameLine(
          card.locator('.appt-facts-host'),
          card.locator('.appt-primary')
        )
      ).toBe(true);
    });

  for (const width of [390, 1280])
    test(`找不到客人：說明不矛盾，接著就能建立預約，打的字不進網址（${width}px）`, async ({
      page
    }) => {
      await openStaff(page, { rows: DAY() }, { width });
      await showPanel(page, 'appointments-section');
      const create = page.locator('#appointments + .find-create');
      await expect(create).toBeHidden();
      const hint = await page
        .locator('#appointment-result-summary')
        .innerText();
      expect(hint).toContain('從今天列起，打字可找過去一週的');
      expect(hint).not.toContain('要找以前的');
      await page.locator('#appointment-search').fill('0988000000');
      await expect(page.locator('#appointments')).toContainText(
        '一週前的只列還沒處理完的'
      );
      await expect(create).toBeVisible();
      await create.click();
      await expect(page.locator('#booking-form')).toBeVisible();
      expect(page.url()).not.toContain('0988000000');
    });
});

test.describe('諮詢師與時間底色', () => {
  const assigned = () => [
    booking('appointment_1', '蔡雅婷', '14:30', 'arrived', {
      consultant: ASSIGNED
    }),
    booking('appointment_2', '陳小安', '15:00', 'confirmed', {
      consultant: ASSIGNED
    }),
    booking('appointment_3', '林怡君', '18:15', 'confirmed')
  ];
  for (const [width, doubled] of [
    [320, false],
    [375, false],
    [390, false],
    [1280, false],
    [1280, true]
  ] as const)
    test(`指派好的諮詢師名字看得完整，旁邊寫著「諮詢師」（${width}px${doubled ? '，文字兩倍' : ''}）`, async ({
      page
    }) => {
      await openStaff(page, { rows: assigned() }, { width });
      if (doubled) await doubleText(page);
      for (const name of ['蔡雅婷', '陳小安']) {
        const select = row(page, name).locator('.consultant-select');
        await expect(select).toBeVisible();
        // 名字的寬度放得進下拉（扣掉右邊的箭頭）。
        const room = await select.evaluate((node: HTMLSelectElement) => {
          const style = getComputedStyle(node);
          const pen = new OffscreenCanvas(1, 1).getContext('2d')!;
          pen.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
          const word = pen.measureText(
            node.selectedOptions[0]!.textContent.trim()
          ).width;
          const inner =
            node.clientWidth -
            Number.parseFloat(style.paddingInlineStart) -
            Number.parseFloat(style.paddingInlineEnd);
          return inner - word;
        });
        expect(room, name).toBeGreaterThanOrEqual(width < 600 ? 8 : 14);
        const label = page
          .locator('#today-list')
          .getByText('諮詢師', { exact: true });
        expect(
          (await label.all()).length > 0 &&
            (
              await Promise.all((await label.all()).map((l) => l.isVisible()))
            ).some(Boolean)
        ).toBe(true);
      }
      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth -
            document.documentElement.clientWidth
        )
      ).toBeLessThanOrEqual(0);
    });

  for (const width of [320, 340, 375, 390, 430])
    test(`指派了誰、還沒指派，每一列的排法都一樣（${width}px）`, async ({
      page
    }) => {
      const phone = '0912345678';
      await openStaff(
        page,
        {
          rows: [
            booking('appointment_1', '蔡雅婷', '14:30', 'confirmed', {
              consultant: ASSIGNED
            }),
            booking('appointment_2', '陳小安', '15:00', 'confirmed')
          ]
        },
        { width }
      );
      const layout = async (name: string) => {
        const card = row(page, name);
        const [top, kind, tel, ...parts] = await boxes(
          card.locator('.appt-act'),
          card.locator('.appt-kindline'),
          card.getByText(phone, { exact: true }),
          card.locator('.consultant-label'),
          card.locator('.consultant-select'),
          card.locator('.appt-phone')
        );
        // 電話緊接在初診下面，不被旁邊的選單往下推。
        expect(tel.y - kind.bottom, name).toBeLessThan(8);
        return parts.map(({ x, y, right, bottom }) =>
          [x, y - top.y, right, bottom - top.y].map(Math.round)
        );
      };
      expect(await layout('陳小安')).toEqual(await layout('蔡雅婷'));
    });

  test('電腦版文字放大到兩倍：今天、打開的卡片、找預約都不超出畫面', async ({
    page
  }) => {
    await openStaff(page, { rows: assigned() }, { width: 1280 });
    await doubleText(page);
    const outside = () =>
      page.evaluate(() => {
        const room = document.documentElement.clientWidth;
        return [
          ...document.querySelectorAll('main :is(button, a, p, span, select)')
        ]
          .filter((node) => node.getClientRects().length > 0)
          .filter((node) => node.getBoundingClientRect().right > room + 1)
          .map((node) => node.textContent?.trim().slice(0, 12));
      });
    expect(await outside()).toEqual([]);
    await openCard(row(page, '陳小安'));
    expect(await outside()).toEqual([]);
    await showPanel(page, 'appointments-section');
    await expect(page.locator('#appointments .appt-row').first()).toBeVisible();
    expect(await outside()).toEqual([]);
  });

  for (const panel of ['overview', 'week-section'])
    test(`時間底色在清單下面寫著是下午還是晚上，只寫有出現的（${panel}）`, async ({
      page
    }) => {
      await openStaff(page, { rows: assigned() });
      await showPanel(page, panel);
      const key = page.locator(`#${panel} .tone-key`);
      await expect(key).toHaveText('時間的底色下午晚上');
      const colour = (target: Locator) => target.evaluate(ownFace);
      const time =
        panel === 'overview'
          ? row(page, '林怡君').locator('.appt-time')
          : page
              .locator('#week-view [data-week-event]')
              .filter({ hasText: '林怡君' })
              .locator('.wk-time');
      expect(await colour(key.locator('.is-mist'))).toBe(await colour(time));
    });

  for (const width of [768, 1024, 1280])
    test(`「爽約」的說明一行寫完，動作鈕旁邊沒有孤立的直線（${width}px）`, async ({
      page
    }) => {
      await openStaff(page, { rows: DAY() }, { width });
      const card = row(page, '陳小安');
      await openCard(card);
      const risk = card.locator('.appt-risk');
      await expect(risk).toHaveCSS('border-inline-start-width', '0px');
      expect(
        await linesOf(risk.getByText('預約開始後才能標記爽約'))
      ).toHaveLength(1);
    });
});

test.describe('手機版面', () => {
  for (const width of [320, 375, 390])
    test(`文字放大到兩倍，時間小方塊的字不頂到左右邊框（${width}px）`, async ({
      page
    }) => {
      await openStaff(page, { rows: DAY() }, { width });
      await doubleText(page);
      await openEnded(page);
      const room = await page
        .locator('#today-list .appt-time:visible')
        .evaluateAll((chips) =>
          chips.map((chip) => {
            const text = document.createRange();
            // 前面有只給報讀的「下午」，不算。
            text.selectNode(chip.lastChild!);
            const [word, frame] = [text, chip].map((part) =>
              part.getBoundingClientRect()
            );
            return Math.min(
              word!.left - frame!.left,
              frame!.right - word!.right
            );
          })
        );
      expect(room.length).toBeGreaterThanOrEqual(5);
      expect(Math.min(...room)).toBeGreaterThanOrEqual(8);
    });

  for (const width of [360, 375, 390, 430])
    test(`找預約的欄位名各自分開，讀起來不像一句（${width}px）`, async ({
      page
    }) => {
      await openStaff(page, { rows: DAY() }, { width });
      await showPanel(page, 'appointments-section');
      const words = await page
        .locator('#appointment-filters label')
        .evaluateAll((labels) =>
          labels.map((label) => {
            const text = document.createRange();
            text.selectNode(label.firstChild!);
            const { left, right, top } = text.getBoundingClientRect();
            return { left, right, top, name: label.firstChild!.textContent };
          })
        );
      const close = words.flatMap((one, at) => {
        const next = words[at + 1];
        return next && Math.abs(next.top - one.top) < 4
          ? next.left - one.right < 12
            ? [`${one.name}${next.name}：${next.left - one.right}px`]
            : []
          : [];
      });
      expect(close).toEqual([]);
    });

  // 諮詢師、誰在追、狀態、年份與月份：選單裡的每一個選項都要看得完整。
  for (const [width, percent] of [
    [320, 100],
    [320, 200],
    [390, 200],
    [768, 200],
    // 側欄收窄：主題選單也在這裡。
    [769, 100],
    [769, 200],
    [820, 100],
    [820, 200],
    [961, 100],
    [961, 200],
    [1024, 100],
    [1024, 200],
    [1280, 100],
    [1280, 200]
  ] as const)
    test(`下拉選單的字不被切掉（${width}px，文字 ${percent}%）`, async ({
      page
    }) => {
      const seed = {
        rows: [
          booking('appointment_1', '王小明', '09:00', 'confirmed', {
            consultant: ASSIGNED
          }),
          ...DAY()
        ],
        contacts: [contact('appointment_a')]
      };
      await openStaff(page, seed, { width });
      if (percent > 100) await doubleText(page, percent);
      const cut: string[] = [];
      for (const panel of [
        'overview',
        'follow-up-section',
        'appointments-section',
        'booking-section'
      ]) {
        await showPanel(page, panel);
        await waitForScrollIdle(page);
        for (const more of await page
          .locator(`#${panel} [data-contact-more]:visible`)
          .all())
          await more.click();
        cut.push(
          ...(await cutOptions(page.locator('body'))).map(
            (text) => `${panel}：${text}`
          )
        );
      }
      expect(cut).toEqual([]);
    });

  for (const width of [320, 340, 375, 390])
    test(`「建立預約」的送出鍵不拆成兩行（${width}px，文字 200%）`, async ({
      page
    }) => {
      await openStaff(page, {}, { width });
      await showPanel(page, 'booking-section');
      await doubleText(page);
      const send = page.locator('#booking-dock > button');
      await expect(send).toBeVisible();
      const lines = await send.evaluate((button) => {
        const words = document.createRange();
        words.selectNodeContents(button);
        return new Set(
          [...words.getClientRects()].map(({ top }) => Math.round(top))
        ).size;
      });
      expect(lines).toBe(1);
    });

  for (const width of [320, 375, 390]) {
    test(`看別天時「回到今天」跟著日期、「建立預約」和翻日期同一行（${width}px）`, async ({
      page
    }) => {
      const tomorrow = booking('appointment_8', '周怡君', '15:00', 'confirmed');
      tomorrow.startsAt = at('15:00', 1);
      tomorrow.endsAt = at('15:30', 1);
      await openStaff(page, { rows: [...DAY(), tomorrow] }, { width });
      await page.locator('#today-next').click();
      const back = page.locator('#today-back');
      await expect(back).toBeVisible();
      const create = page.locator('#overview .today-head a', {
        hasText: '建立預約'
      });
      expect(await sameLine(page.locator('#today-next'), create)).toBe(true);
      const [heading, today, next] = await boxes(
        page.locator('#overview .today-head h2'),
        back,
        page.locator('#today-next')
      );
      expect(today.x).toBeGreaterThanOrEqual(heading.x);
      expect(today.y).toBeLessThan(heading.bottom);
      expect(today.bottom).toBeLessThanOrEqual(next.y);
      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth -
            document.documentElement.clientWidth
        )
      ).toBeLessThanOrEqual(0);
    });

    test(`更新時間不折行；未到、回診和人數同一行（${width}px）`, async ({
      page
    }) => {
      await openStaff(
        page,
        {
          rows: [
            ...DAY(),
            booking('appointment_8', '林志明', '13:15', 'confirmed')
          ],
          contacts: [contact('appointment_a')]
        },
        { width }
      );
      const pills = page.locator('#task-list');
      await expect(pills).toContainText('未到');
      await expect(pills).toContainText('回診');
      const summary = page.locator('#today-summary');
      for (const name of ['未到', '回診待辦'])
        expect(
          await sameLine(
            summary,
            pills.getByRole('link', { name: new RegExp(name) })
          ),
          name
        ).toBe(true);
      for (const [panel, title] of [
        ['overview', '#overview-heading'],
        ['week-section', '#week-heading'],
        ['follow-up-section', '#follow-up-heading'],
        ['appointments-section', '#appointments-heading']
      ] as const) {
        await showPanel(page, panel);
        const time = page.locator('#sync-text');
        await expect(time).toContainText('更新於 14:05');
        // 一行字：高度不到兩行，和標題同一排。
        expect((await box(time)).height, panel).toBeLessThan(32);
        expect(await sameLine(page.locator(title), time), panel).toBe(true);
      }
    });

    test(`文字放大到兩倍：標題一行、日期一行，不從括號中間斷（${width}px）`, async ({
      page
    }) => {
      await openStaff(page, { rows: DAY() }, { width });
      await doubleText(page);
      const lines = await page
        .locator('#overview-heading')
        .evaluate((heading) => {
          // 只量字：包字的那一層比字高，混在一起會多算一行。
          const tops = (node: Node) => {
            const texts = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
            const bottoms = new Set<number>();
            while (texts.nextNode()) {
              const range = document.createRange();
              range.selectNodeContents(texts.currentNode);
              for (const { width, bottom } of range.getClientRects())
                if (width > 1) bottoms.add(Math.round(bottom / 8));
            }
            return [...bottoms];
          };
          const date = document.getElementById('overview-date')!;
          return {
            text: date.textContent,
            date: tops(date).length,
            below:
              date.getBoundingClientRect().top >=
              heading.firstElementChild!.getBoundingClientRect().bottom - 8
          };
        });
      expect(lines.text).toMatch(/（.）/);
      expect(lines.date).toBe(1);
      expect(lines.below).toBe(true);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth - innerWidth
        )
      ).toBeLessThanOrEqual(0);
    });

    test(`諮詢師名單的「停用」和名字${width < 360 ? '緊接著上下兩行' : '同一行'}（${width}px）`, async ({
      page
    }) => {
      await openStaff(page, {}, { width, role: 'admin' });
      await showPanel(page, 'accounts-section');
      await settingsReady(page);
      const person = page.locator('#accounts-section .consultant-row').first();
      const name = person.getByLabel('諮詢師姓名');
      await expect(name).toHaveValue('合成諮詢師甲');
      const stop = person.getByRole('button', { name: '停用' });
      if (width >= 360) return expect(await sameLine(name, stop)).toBe(true);
      // 320 寬放不下六個字：名字自己一行，按鈕緊接在下面，下一位在線的另一邊。
      const [text, button] = [await box(name), await box(stop)];
      expect(button.y - text.bottom).toBeGreaterThanOrEqual(0);
      expect(button.y - text.bottom).toBeLessThanOrEqual(12);
    });
  }

  test('諮詢師名單電腦版：姓名、狀態、動作排在一起、對齊成欄，左緣對齊標題', async ({
    page
  }) => {
    await openStaff(page, {}, { width: 1280, role: 'admin' });
    await showPanel(page, 'accounts-section');
    await settingsReady(page);
    const people = page.locator('#accounts-section .consultant-row');
    const heading = page.getByRole('heading', { name: '諮詢師', exact: true });
    const columns = [];
    for (const person of await people.all()) {
      const name = person.getByLabel('諮詢師姓名');
      const inset = await name.evaluate((node) => {
        const style = getComputedStyle(node);
        return (
          parseFloat(style.paddingLeft) + parseFloat(style.borderLeftWidth)
        );
      });
      const [title, field, state, toggle, rename] = await boxes(
        heading,
        name,
        person.locator('.st-mute'),
        person.locator('[data-consultant-toggle]'),
        person.getByRole('button', { name: '改名' })
      );
      expect(Math.abs(field.x + inset - title.x)).toBeLessThanOrEqual(1);
      // 三樣之間沒有一大段空白。
      expect(state.x - rename.right).toBeLessThan(48);
      expect(toggle.x - state.right).toBeLessThan(96);
      columns.push([rename.x, state.x, toggle.x].map(Math.round));
    }
    expect(columns.length).toBeGreaterThan(1);
    for (const column of columns) expect(column).toEqual(columns[0]);
  });

  test('找預約寫明從今天列起；打了字就換成別的說明', async ({ page }) => {
    await openStaff(page, { rows: DAY() });
    await showPanel(page, 'appointments-section');
    const summary = page.locator('#appointment-result-summary');
    await expect(summary).toContainText('從今天列起');
    await page.locator('#appointment-search').fill('陳');
    await expect(summary).not.toContainText('從今天列起');
  });

  for (const width of [375, 1280])
    test(`網路慢的時候，資料回來不會把畫面往下推（${width}px）`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: width < 600 ? 844 : 800 });
      await page.clock.setFixedTime(new Date(at(NOW)));
      // 用一整天的量，加上要打的電話與一筆過了時間還沒處理的：提醒膠囊也會出現。
      await serve(page, {
        rows: [
          ...DAY(),
          booking('appointment_9', '林志明', '13:15', 'confirmed'),
          ...['16:30', '17:15', '18:30', '19:00'].map((time, index) =>
            booking(`appointment_1${index}`, '吳淑芬', time, 'confirmed')
          )
        ],
        contacts: [contact('appointment_a'), contact('appointment_b')]
      });
      await page.route('**/v1/**', async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 1200));
        await route.fallback();
      });
      await page.addInitScript(() => {
        const shifts = { total: 0 };
        Object.assign(window, { shifts });
        new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            const shift = entry as PerformanceEntry & {
              value: number;
              hadRecentInput: boolean;
            };
            if (!shift.hadRecentInput) shifts.total += shift.value;
          }
        }).observe({ type: 'layout-shift', buffered: true });
      });
      // 每次讀取都要 1.2 秒，登入等得比平常久。
      await suppressDailyNotice(page);
      await page.goto('/staff?internalTestBooking=1');
      await page.locator('#login-account').fill('front');
      await page.locator('#login-password').fill(PASSWORDS.front);
      await page.locator('#login-view button[type="submit"]').click();
      await expect(page.locator('#login-view')).toBeHidden({ timeout: 15_000 });
      await expect(row(page, '陳小安')).toBeVisible({ timeout: 15_000 });
      await expect(page.locator('#next-up')).toContainText('陳小安');
      // 後面才回來的（回診、諮詢師名單）也等完，再看總共動了多少。
      await page.waitForLoadState('networkidle');
      await waitForScrollIdle(page);
      const total = await page.evaluate(
        () => (window as unknown as { shifts: { total: number } }).shifts.total
      );
      // 標準是 0.1；修好後量到 0.03 以下，修之前 0.08。訂 0.06，才擋得住退回去。
      expect(total).toBeLessThanOrEqual(0.06);
    });
});
