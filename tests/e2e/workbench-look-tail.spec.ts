import type { Locator, Page } from '@playwright/test';
import { expect, test } from './support/test';
import { serve, taipeiDay as realDay, visit } from './support/followup';
import { textLines } from './support/line-breaks';
import { doubleText, settle } from './support/text-size';
import {
  login,
  openRescheduleFromCard,
  settingsReady,
  showPanel,
  waitForScrollIdle,
  type WorkbenchRole
} from './support/workbench';

// 工作臺排版與操作的收尾：每一條量的是畫面上真正的位置，不是樣式表寫了什麼。

// 週日休診：今天是週日就用週一，本週頁才看得到這一天。
const taipeiDay = () =>
  realDay(new Date(`${realDay()}T00:00Z`).getUTCDay() === 0 ? 1 : 0);
const at = (time: string) =>
  new Date(`${taipeiDay()}T${time}:00+08:00`).toISOString();

const booking = (id: string, name: string, time: string, extra = {}) =>
  visit(id, {
    startsAt: at(time),
    endsAt: at(time),
    patient: { name, phone: '0912345678', birthMonthDay: '05-20' },
    ...extra
  });

const DAY = () => [
  booking('appointment_1', '劉建國', '13:30', { status: 'confirmed' }),
  booking('appointment_2', '蔡雅婷', '14:30', { status: 'arrived' }),
  booking('appointment_3', '陳小安', '15:00', { status: 'confirmed' }),
  booking('appointment_4', '黃俊傑', '16:00', { status: 'confirmed' })
];

async function openStaff(
  page: Page,
  {
    width = 390,
    height = width < 600 ? 844 : 800,
    role = 'front',
    seed = {}
  }: {
    width?: number;
    height?: number;
    role?: WorkbenchRole;
    seed?: Parameters<typeof serve>[1];
  } = {}
) {
  await page.setViewportSize({ width, height });
  await page.clock.setFixedTime(new Date(at('14:05')));
  await serve(page, { rows: DAY(), ...seed });
  await login(page, role, { path: '/staff?internalTestBooking=1' });
  await expect(page.locator('#sync-text')).toContainText('14:05');
}

const row = (page: Page, name: string, list = '#today-list') =>
  page.locator(`${list} [data-appointment-card]`).filter({ hasText: name });

const box = (target: Locator) =>
  target.evaluate((node) => {
    const { x, y, width, height, right, bottom } = node.getBoundingClientRect();
    return { x, y, width, height, right, bottom };
  });

const color = (target: Locator) =>
  target.evaluate((node) => getComputedStyle(node).color);

test.describe('改期的月曆', () => {
  for (const theme of ['light', 'warm', 'dark'])
    test(`${theme}：不能約的日子和「建立預約」一樣淡，不和內文一樣黑`, async ({
      page
    }) => {
      await openStaff(page);
      await page.evaluate(
        (name) => (document.documentElement.dataset.theme = name),
        theme
      );
      const form = await openRescheduleFromCard(page, row(page, '陳小安'));
      const away = form.locator('.sc-day.is-empty').first();
      await expect(away).toBeVisible();
      const moved = await color(away);
      expect(moved).not.toBe(await color(page.locator('body')));
      // 展開的卡片是漸層底：卡片裡的次要文字照舊用正文色。
      const muted = row(page, '陳小安').locator('.appt-phone');
      expect(await color(muted)).toBe(await color(page.locator('body')));

      await showPanel(page, 'booking-section');
      await page.getByRole('radio', { name: '初診' }).check();
      const empty = page.locator('#slots .sc-day.is-empty').first();
      await expect(empty).toBeVisible();
      expect(moved).toBe(await color(empty));
    });

  const CALENDAR = /\/slot-pickers[^/]*\.js/;
  /** 月曆的程式先扣住：`release` 之後才載得到。 */
  async function holdCalendar(page: Page) {
    let release!: () => void;
    const held = new Promise<void>((done) => (release = done));
    await page.route(CALENDAR, async (route) => {
      await held;
      await route.continue();
    });
    return release;
  }
  const place = (page: Page, form: Locator) =>
    form.evaluate((panel) => {
      const y = (node: Element | null | undefined) =>
        Math.round(node?.getBoundingClientRect().top ?? NaN);
      return {
        scroll: Math.round(window.scrollY),
        who: y(panel.querySelector('input[type="radio"]')),
        send: y(panel.querySelector('[type="submit"]')),
        card: y(panel.closest('[data-appointment-card]'))
      };
    });

  for (const [where, width, percent] of [
    ['今天', 390, 100],
    ['今天', 1280, 100],
    ['今天', 390, 200],
    ['今天', 320, 100],
    ['找預約', 390, 100],
    ['找預約', 1280, 100]
  ] as const)
    test(`${where} ${width} 寬${percent === 200 ? '、文字 200%' : ''}：按「改期」只動一次，月曆載好後頁面和按鈕都不動`, async ({
      page
    }) => {
      const release = await holdCalendar(page);
      await openStaff(page, { width });
      if (percent === 200) await doubleText(page);
      const list = where === '今天' ? '#today-list' : '#appointments';
      if (where === '找預約') await showPanel(page, 'appointments-section');
      const card = row(page, '黃俊傑', list);
      // 電腦上今天頁的「改期」就在那一列；手機與找預約在展開的卡片裡。
      if (where === '今天' && width === 1280)
        await card.locator('.appt-move').click();
      else await openRescheduleFromCard(page, card);
      const form = card.locator('[data-reschedule-form]');
      await waitForScrollIdle(page);
      await expect(form.getByText('載入月曆中…')).toBeVisible();
      const before = await place(page, form);
      release();
      const day = form.locator('[data-slot-day][tabindex="0"]');
      await expect(day).toBeFocused();
      await waitForScrollIdle(page);
      expect(await place(page, form)).toEqual(before);
      // 焦點進了月曆，那一天也看得到。文字 200% 的表單比畫面高，先看到的是表單開頭。
      if (percent === 100) await expect(day).toBeInViewport();
      else await expect(form.locator('.appt-panel-who')).toBeInViewport();
    });

  for (const [width, percent] of [
    [390, 100],
    [1280, 100],
    [390, 200]
  ] as const)
    test(`建立預約 ${width} 寬${percent === 200 ? '、文字 200%' : ''}：月曆載好後，下面的欄位和按鈕不動`, async ({
      page
    }) => {
      await openStaff(page, { width });
      const release = await holdCalendar(page);
      await showPanel(page, 'booking-section');
      const form = page.locator('#booking-form');
      await expect(form.getByText('載入月曆中…')).toBeVisible();
      if (percent === 200) await doubleText(page);
      await settle(page);
      const at = () =>
        form.evaluate((node) =>
          ['#booking-patient', '#booking-items', '[type="submit"]'].map(
            (part) =>
              Math.round(
                node.querySelector(part)!.getBoundingClientRect().top +
                  window.scrollY
              )
          )
        );
      const before = await at();
      release();
      await expect(form.locator('.sc:not(.is-hold)')).toBeVisible();
      await settle(page);
      expect(await at()).toEqual(before);
    });

  test('月曆載不到：留的高度收回，「重試」看得到，按了就好', async ({
    page
  }) => {
    let broken = true;
    await page.route(/\/slot-calendar[^/]*\.css/, (route) =>
      broken ? route.abort() : route.continue()
    );
    await openStaff(page);
    const form = await openRescheduleFromCard(page, row(page, '黃俊傑'));
    const retry = form.getByRole('button', { name: '重試' });
    await expect(retry).toBeInViewport();
    const host = form.locator('[data-slot-host]');
    expect((await box(host)).height).toBeLessThan(120);
    broken = false;
    await retry.click();
    await expect(form.locator('[data-slot-day][tabindex="0"]')).toBeVisible();
  });

  for (const [width, percent] of [
    [390, 100],
    [1280, 100],
    [390, 200]
  ] as const)
    test(`約回診 ${width} 寬${percent === 200 ? '、文字 200%' : ''}：選了「需要回診」就留好月曆的高度，載好後按鈕不動`, async ({
      page
    }) => {
      const release = await holdCalendar(page);
      await openStaff(page, {
        width,
        seed: {
          rows: [
            visit('appointment_a', {
              patient: { name: '方冠廷', phone: '0912345678' }
            })
          ]
        }
      });
      if (percent === 200) await doubleText(page);
      await showPanel(page, 'follow-up-section');
      await page.getByRole('button', { name: '登錄回診' }).first().click();
      const form = page.locator('.followup-form').first();
      await form.locator('select[name="status"]').selectOption('required');
      await expect(form.getByText('載入月曆中…')).toBeAttached();
      await settle(page);
      const send = form.locator('[type="submit"]');
      const look = async () => ({
        send: Math.round((await box(send)).y),
        scroll: await page.evaluate(() => Math.round(window.scrollY))
      });
      const before = await look();
      release();
      await expect(form.locator('[data-slot-day][tabindex="0"]')).toBeVisible();
      await settle(page);
      expect(await look()).toEqual(before);
    });
});

test('今天，390 寬、文字 200%：兩位之間比同一位裡面隔得開，中間有一條線', async ({
  page
}) => {
  await openStaff(page);
  await doubleText(page);
  const gaps = await page.locator('#today-list').evaluate((list) => {
    const rows = [...list.querySelectorAll('.appt-list > .appt-row')].filter(
      (item) => item.getClientRects().length > 0
    );
    const shown = (item: Element) =>
      [
        ...item.querySelectorAll(
          '.appt-time, .appt-name-text, .appt-kindline, .appt-status, .appt-phone, .appt-consultant, .appt-act'
        )
      ]
        .filter((part) => part.getClientRects().length > 0)
        .map((part) => part.getBoundingClientRect())
        .sort((a, b) => a.top - b.top);
    const parts = rows.map(shown);
    return {
      inside: Math.max(
        ...parts.flatMap((boxes) =>
          boxes.slice(1).map((next, index) => next.top - boxes[index]!.bottom)
        )
      ),
      between: Math.min(
        ...parts
          .slice(1)
          .map((boxes, index) => boxes[0]!.top - parts[index]!.at(-1)!.bottom)
      ),
      lines: rows.map(
        (item, index) =>
          index === 0 ||
          !item.previousElementSibling?.matches('.appt-row') ||
          parseFloat(getComputedStyle(item).borderTopWidth) > 0
      )
    };
  });
  expect(gaps.between).toBeGreaterThan(gaps.inside * 1.5);
  expect(gaps.lines).not.toContain(false);
});

test.describe('營業時間的橫條', () => {
  async function add(page: Page, day: string, from: string, to: string) {
    await page.locator(`#weekday-${day}`).check();
    await page.locator('#weekly-start').fill(from);
    await page.locator('#weekly-end').fill(to);
    await page.locator('#weekly-form button[type="submit"]').click();
    const bar = page.locator(`#schedule-weekly [data-weekly-row^="${day}:"]`, {
      hasText: `${from}–${to}`
    });
    await expect(bar).toBeVisible();
    return bar;
  }

  /** 色塊真正畫在哪裡（鐘點），從截圖的顏色讀。 */
  async function painted(page: Page, bar: Locator) {
    await bar.scrollIntoViewIfNeeded();
    await page.mouse.move(0, 0);
    const track = await box(bar.locator('xpath=..'));
    const frame = await box(bar);
    const shot = await page.screenshot({
      clip: { x: track.x, y: frame.bottom - 5, width: track.width, height: 3 }
    });
    return page.evaluate(async (source) => {
      const image = await createImageBitmap(
        new Blob([Uint8Array.from(atob(source), (c) => c.charCodeAt(0))])
      );
      const context = new OffscreenCanvas(image.width, image.height).getContext(
        '2d'
      )!;
      context.drawImage(image, 0, 0);
      const { data } = context.getImageData(0, 1, image.width, 1);
      // 淡彩有顏色，沒開的底是灰的：看紅綠藍差多少。
      const tint = [...Array(image.width).keys()].map((x) => {
        const rgb = [...data.slice(x * 4, x * 4 + 3)];
        return Math.max(...rgb) - Math.min(...rgb) > 9;
      });
      // 外框的線只有一兩點寬，不算色塊。
      const tinted = [...tint.keys()].filter(
        (x) =>
          (tint[x] && tint[x + 1] && tint[x + 2] && tint[x + 3]) ||
          (tint[x] && tint[x - 1] && tint[x - 2] && tint[x - 3])
      );
      const hour = (x: number) => 9 + (x / image.width) * 12;
      return { from: hour(tinted[0]!), to: hour(tinted.at(-1)! + 1) };
    }, shot.toString('base64'));
  }

  for (const width of [320, 390, 1280])
    test(`${width} 寬：兩小時的時段，色塊照真正的起訖，字和外框放得下`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await login(page, 'admin');
      await showPanel(page, 'schedule-section');
      await settingsReady(page);
      for (const [day, from, to, start, end] of [
        ['1', '10:00', '12:00', 10, 12],
        ['2', '19:00', '21:00', 19, 21]
      ] as const) {
        const bar = await add(page, day, from, to);
        const at = await painted(page, bar);
        expect(Math.abs(at.from - start)).toBeLessThan(0.25);
        expect(Math.abs(at.to - end)).toBeLessThan(0.25);
        const track = await box(bar.locator('xpath=..'));
        const frame = await box(bar);
        expect(frame.x).toBeGreaterThanOrEqual(track.x - 0.5);
        expect(frame.right).toBeLessThanOrEqual(track.right + 0.5);
        expect(frame.height).toBeGreaterThanOrEqual(44);
        expect(
          await bar.evaluate((node) => node.scrollWidth - node.clientWidth)
        ).toBeLessThanOrEqual(0);
      }
    });

  for (const width of [320, 390])
    test(`${width} 寬：同一天兩段，外框不互相蓋住，刪除鍵和自己那一段同一行`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await login(page, 'admin');
      await showPanel(page, 'schedule-section');
      await settingsReady(page);
      const morning = await box(await add(page, '1', '10:00', '12:00'));
      expect(morning.height).toBeGreaterThanOrEqual(44);
      await add(page, '1', '14:00', '17:00');
      const bars = page.locator('[data-weekly-row^="1:"]');
      const bins = page.locator('[data-remove-weekly^="1:"]');
      const [first, second] = [await box(bars.nth(0)), await box(bars.nth(1))];
      expect(second.y >= first.bottom || second.x >= first.right).toBe(true);
      for (const index of [0, 1]) {
        const bar = await box(bars.nth(index));
        const bin = await box(bins.nth(index));
        expect(Math.abs(bar.y - bin.y)).toBeLessThanOrEqual(1);
      }
    });
});

test('登錄回診，1280 寬：灰底和欄位同寬，月份選單和「建立預約」一樣', async ({
  page
}) => {
  await openStaff(page, {
    width: 1280,
    seed: { rows: [visit('appointment_a')] }
  });
  await showPanel(page, 'follow-up-section');
  await page.getByRole('button', { name: '登錄回診' }).first().click();
  const form = page.locator('.followup-form').first();
  await form.locator('select[name="status"]').selectOption('required');
  const month = form.locator('.sc-month');
  await expect(month.locator('option').first()).toBeAttached();
  const inside = await box(form.locator('.decision-card'));
  const outside = await box(form);
  const pad = (side: number) => Math.round(side);
  expect(pad(outside.right - inside.right)).toBe(pad(inside.x - outside.x));
  const wide = (await box(month)).width;
  const look = (target: Locator) =>
    target.evaluate((node) => {
      const { fontSize, fontWeight, borderColor, justifySelf } =
        getComputedStyle(node);
      return { fontSize, fontWeight, borderColor, justifySelf };
    });
  const mine = await look(month);

  await showPanel(page, 'booking-section');
  await page.getByRole('radio', { name: '初診' }).check();
  const theirs = page.locator('#slots .sc-month');
  await expect(theirs).toBeVisible();
  expect(Math.abs(wide - (await box(theirs)).width)).toBeLessThanOrEqual(2);
  expect(mine).toEqual(await look(theirs));
});

test.describe('找預約', () => {
  const MANY = () =>
    Array.from({ length: 23 }, (_, index) =>
      booking(
        `appointment_m${index}`,
        `客人${'甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥天'[index]}`,
        '17:00',
        { status: 'confirmed' }
      )
    );

  test('320 寬：上一頁、第幾頁、下一頁排同一行，都按得到', async ({ page }) => {
    await openStaff(page, { width: 320, seed: { rows: MANY() } });
    await showPanel(page, 'appointments-section');
    const parts = ['prev', 'status', 'next'].map((name) =>
      page.locator(`#appointment-page-${name}`)
    );
    await expect(parts[1]!).toHaveText('第 1 頁，共 2 頁');
    const boxes = [];
    for (const part of parts) boxes.push(await box(part));
    const middles = boxes.map(({ y, height }) => y + height / 2);
    expect(Math.max(...middles) - Math.min(...middles)).toBeLessThan(2);
    expect(boxes[0]!.x).toBeGreaterThanOrEqual(16 - 0.5);
    expect(boxes[2]!.right).toBeLessThanOrEqual(304 + 0.5);
    for (const button of [boxes[0]!, boxes[2]!]) {
      expect(button.height).toBeGreaterThanOrEqual(44);
      expect(button.width).toBeGreaterThanOrEqual(44);
    }
  });

  for (const width of [320, 390, 1280])
    test(`${width} 寬：「由早到晚」和旁邊的選單同一種外框、左右一樣留白`, async ({
      page
    }) => {
      await openStaff(page, { width });
      await showPanel(page, 'appointments-section');
      const direction = page.locator('#appointment-sort-direction');
      const select = page.locator('#appointment-sort');
      const frame = (target: Locator) =>
        target.evaluate((node) => {
          const style = getComputedStyle(node);
          return {
            border: style.borderColor,
            height: node.getBoundingClientRect().height,
            pad: parseFloat(style.paddingLeft)
          };
        });
      const [mine, theirs] = [await frame(direction), await frame(select)];
      expect(mine.border).toBe(theirs.border);
      expect(mine.height).toBe(theirs.height);
      expect(mine.pad).toBeGreaterThanOrEqual(theirs.pad);
      expect(
        await direction.evaluate((node) => node.scrollWidth - node.clientWidth)
      ).toBeLessThanOrEqual(0);
    });

  for (const width of [360, 375, 390])
    test(`${width} 寬：狀態選「客人自己改期」時，字不被箭頭蓋住`, async ({
      page
    }) => {
      await openStaff(page, { width });
      await showPanel(page, 'appointments-section');
      const status = page.locator('#appointment-status-filter');
      await status.selectOption({ label: '客人自己改期' });
      const room = await status.evaluate((select: HTMLSelectElement) => {
        const style = getComputedStyle(select);
        const words = document.createElement('span');
        words.textContent = select.selectedOptions[0]!.text;
        words.style.cssText = `font-family:${style.fontFamily};font-size:${style.fontSize};font-weight:${style.fontWeight};position:absolute;white-space:nowrap`;
        document.body.append(words);
        const { width: text } = words.getBoundingClientRect();
        words.remove();
        return select.clientWidth - parseFloat(style.paddingLeft) - text;
      });
      // 右邊至少留一個箭頭的寬度。
      expect(room).toBeGreaterThanOrEqual(20);
    });

  for (const [width, percent] of [
    [320, 100],
    [360, 100],
    [375, 100],
    [390, 100],
    [320, 200],
    [390, 200]
  ] as const)
    test(`${width} 寬${percent === 200 ? '、文字 200%' : ''}：電話寫完整號碼，同一行，不擠出去`, async ({
      page
    }) => {
      await openStaff(page, { width });
      await showPanel(page, 'appointments-section');
      if (percent === 200) await doubleText(page);
      const list = page.locator('#appointments');
      await expect(list.locator('.appt-phone').first()).toHaveText(
        '0912345678'
      );
      const lines = await list.evaluate((root) =>
        [...root.querySelectorAll('.appt-phone, .appt-when')].flatMap(
          (part) => {
            const range = document.createRange();
            range.selectNodeContents(part);
            const rects = [...range.getClientRects()];
            const tops = new Set(rects.map((rect) => Math.round(rect.top)));
            const phone = part.matches('.appt-phone');
            const out = Math.max(...rects.map((rect) => rect.right));
            return (phone && tops.size > 1) || out > innerWidth - 15
              ? [`${part.textContent}：${tops.size} 行，右緣 ${out}`]
              : [];
          }
        )
      );
      expect(lines).toEqual([]);
      // 號碼不蓋到狀態與「打開」。
      const clash = await list.evaluate((root) =>
        [...root.querySelectorAll('.appt-line')].some((line) => {
          const parts = [
            '.appt-name-text',
            '.appt-phone',
            '.appt-when',
            '.appt-status',
            '.appt-open'
          ].map((name) => line.querySelector(name)!.getBoundingClientRect());
          return parts.some((a, index) =>
            parts
              .slice(index + 1)
              .some(
                (b) =>
                  a.left < b.right - 0.5 &&
                  b.left < a.right - 0.5 &&
                  a.top < b.bottom - 0.5 &&
                  b.top < a.bottom - 0.5
              )
          );
        })
      );
      expect(clash).toBe(false);
    });
});

test.describe('對齊', () => {
  for (const panel of ['overview', 'week-section'])
    test(`320 寬 ${panel}：重新整理和「建立預約」右邊切齊`, async ({
      page
    }) => {
      await openStaff(page, { width: 320 });
      if (panel !== 'overview') await showPanel(page, panel);
      const refresh = await box(page.locator('#sync-refresh'));
      const create = await box(page.locator(`#${panel} .today-create`));
      expect(Math.abs(refresh.right - create.right)).toBeLessThanOrEqual(1);
    });

  for (const width of [320, 390, 1280])
    test(`${width} 寬：「加一段時間到」和下面的欄位左邊切齊`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await login(page, 'admin');
      await showPanel(page, 'schedule-section');
      await settingsReady(page);
      const edge = (scope: string, words: string) =>
        page.locator(scope).evaluate((node, text) => {
          const walk = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
          while (walk.nextNode()) {
            const found = walk.currentNode.textContent!.indexOf(text);
            if (found < 0) continue;
            const range = document.createRange();
            range.setStart(walk.currentNode, found);
            range.setEnd(walk.currentNode, found + 1);
            return range.getBoundingClientRect().left;
          }
          throw new Error(`找不到「${text}」`);
        }, words);
      const chips = (await box(page.locator('.weekday-picker .st-chips'))).x;
      const title = await edge('.weekday-picker legend', '加');
      expect(Math.abs(title - chips)).toBeLessThanOrEqual(0.5);
      if (width < 600)
        expect(
          Math.abs(title - (await edge('#weekly-form .st-fields', '開')))
        ).toBeLessThanOrEqual(0.5);
    });

  test('本週，390 寬、文字 200%：「今天」換到下一行時靠左，和日期切齊', async ({
    page
  }) => {
    await openStaff(page);
    await showPanel(page, 'week-section');
    await doubleText(page);
    const heading = page.locator('#week-view .wk-daysec.is-today h3');
    const mark = heading.locator('.wk-today-mark').first();
    const [title, today] = [await box(heading), await box(mark)];
    // 真的換行了，這一條才有量到東西。
    expect(today.y).toBeGreaterThan(title.y + 20);
    expect(Math.abs(today.x - title.x)).toBeLessThanOrEqual(1);
  });
});

test('建立預約「看什麼」：320 寬、文字 200%，每一項都在一行', async ({
  page
}) => {
  await openStaff(page, { width: 320 });
  await showPanel(page, 'booking-section');
  await doubleText(page);
  await settle(page);
  const items = page.locator('#booking-items > .tag-option');
  await expect(items.filter({ hasText: '後鼻神經阻斷' })).toBeVisible();
  for (const item of await items.all())
    expect(await textLines(item)).toHaveLength(1);
});

for (const width of [320, 390])
  test(`預約頁「回診」：${width} 寬、文字 200%，在頓號後面換行`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/booking');
    const line = page.locator('[data-booking-type="follow_up"] > span').last();
    await expect(line).toBeVisible();
    await doubleText(page);
    await settle(page);
    const lines = await textLines(line);
    expect(lines.join('')).toBe('約時間、改期或取消');
    if (lines.length > 1) expect(lines).toEqual(['約時間、', '改期或取消']);
  });
