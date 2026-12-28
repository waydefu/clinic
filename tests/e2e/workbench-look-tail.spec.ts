import type { Locator, Page } from '@playwright/test';
import { expect, test } from './support/test';
import { serve, taipeiDay as realDay, visit } from './support/followup';
import { textLines } from './support/line-breaks';
import { doubleText, partedNames, settle, strays } from './support/text-size';
import {
  login,
  openCard,
  openRescheduleFromCard,
  panelStyled,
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
    seed = {},
    consultant
  }: {
    width?: number;
    height?: number;
    role?: WorkbenchRole;
    seed?: Parameters<typeof serve>[1];
    consultant?: string;
  } = {}
) {
  await page.setViewportSize({ width, height });
  await page.clock.setFixedTime(new Date(at('14:05')));
  const served = await serve(page, { rows: DAY(), ...seed });
  if (consultant !== undefined) served.roster[0]!.displayName = consultant;
  await login(page, role, { path: '/staff?internalTestBooking=1' });
  await expect(page.locator('#sync-text')).toContainText('14:05');
  await panelStyled(page, 'overview');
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

for (const [width, percent] of [
  [320, 100],
  [320, 200],
  [390, 200]
] as const)
  test(`${width} 寬、文字 ${percent}%：改期、取消、加上注意的表單不比卡片寬`, async ({
    page
  }) => {
    await openStaff(page, { width, role: 'admin' });
    await showPanel(page, 'appointments-section');
    if (percent > 100) await doubleText(page, percent);
    const card = row(page, '陳小安', '#appointments');
    await openCard(card);
    for (const button of [
      '[data-card-reschedule]',
      '[data-appointment-action="cancel"]',
      '[data-appointment-action="flag_set"]'
    ]) {
      await card.locator(button).first().click();
      const panel = card.locator('.appt-panel:visible');
      await expect(panel).toHaveCount(1);
      await settle(page);
      const out = await panel.evaluate((node) => {
        const { right } = node.getBoundingClientRect();
        return [...node.querySelectorAll('*')]
          .filter((part) => part.checkVisibility())
          .filter((part) => part.getBoundingClientRect().right > right + 0.5)
          .map((part) => `${part.tagName}.${part.className}`);
      });
      expect(out).toEqual([]);
      // 日期、數字和單位、按鈕名、欄位名不拆開。
      for (const name of await panel.locator('.button').all())
        expect(await textLines(name)).toHaveLength(1);
      expect(await partedNames(page, '#appointments .appt-panel')).toEqual([]);
      expect(await strays(page, '#appointments .appt-panel')).toEqual([]);
    }
  });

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
      // 單選的字是要選的，和內文一樣清楚，不和不能約的日子同色。
      for (const name of ['客人要改的', '診所要改的'])
        expect(
          await color(form.locator('label').filter({ hasText: name }))
        ).toBe(await color(page.locator('body')));
      // 展開的卡片是漸層底：卡片裡的次要文字照舊用正文色。
      const muted = row(page, '陳小安').locator('.appt-phone');
      expect(await color(muted)).toBe(await color(page.locator('body')));

      await showPanel(page, 'booking-section');
      await page.getByRole('radio', { name: '初診' }).check();
      const empty = page.locator('#slots .sc-day.is-empty').first();
      await expect(empty).toBeVisible();
      expect(moved).toBe(await color(empty));
    });

  test('減少動態：全站的過渡都關掉，換樣子的當下就到位', async ({ page }) => {
    await openStaff(page);
    await openRescheduleFromCard(page, row(page, '黃俊傑'));
    const moving = await page.evaluate(() =>
      [...document.querySelectorAll('*')].flatMap((node) =>
        [undefined, '::before', '::after']
          .filter(
            (part) => getComputedStyle(node, part).transitionProperty !== 'none'
          )
          .map((part) => `${node.localName}.${node.className}${part ?? ''}`)
      )
    );
    expect(moving).toEqual([]);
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
      // 量畫面上的位置：頁面自己往回捲也算移動。
      await page.evaluate(() =>
        window.scrollTo({ top: 1e6, behavior: 'instant' })
      );
      await waitForScrollIdle(page);
      const at = () =>
        form.evaluate((node) => ({
          scroll: Math.round(window.scrollY),
          tops: ['#booking-patient', '#booking-items', '[type="submit"]'].map(
            (part) =>
              Math.round(node.querySelector(part)!.getBoundingClientRect().top)
          )
        }));
      const before = await at();
      expect(before.scroll).toBeGreaterThan(0);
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
    test(`約回診 ${width} 寬${percent === 200 ? '、文字 200%' : ''}：選了「需要回診」就留好月曆的高度，往下捲了才載好，頁面和按鈕都不動`, async ({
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
      // 等的時候往下捲，去填下面的欄位。
      await page.evaluate(() =>
        window.scrollTo({ top: 1e6, behavior: 'instant' })
      );
      await waitForScrollIdle(page);
      expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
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

  /** 看得到的框：字放得下時是按鈕本身，放不下時是按鈕裡面的 ::before。 */
  const faceOf = (bar: Locator) =>
    bar.evaluate((node) => {
      const whole = node.getBoundingClientRect();
      const face = getComputedStyle(node, '::before');
      if (face.content === 'none')
        return {
          bottom: whole.bottom,
          left: whole.left,
          right: whole.right,
          top: whole.top,
          round: parseFloat(getComputedStyle(node).borderBottomLeftRadius)
        };
      const own = parseFloat(getComputedStyle(node).borderTopWidth);
      const left = whole.left + own + parseFloat(face.left);
      const top = whole.top + own + parseFloat(face.top);
      return {
        bottom: top + parseFloat(face.height) + own,
        left: left - own,
        right: left + parseFloat(face.width) + own,
        round: own + parseFloat(face.borderBottomLeftRadius),
        top: top - own
      };
    });

  /** 截圖每一列的顏色；位置換回畫面上的 px：Safari 的截圖是兩倍大。 */
  type Dot = { from: number; to: number; rgb: number[] };
  const pixels = (page: Page, shot: Buffer, high: number) =>
    page.evaluate(
      async ([source, rows]) => {
        const image = await createImageBitmap(
          new Blob([Uint8Array.from(atob(source), (c) => c.charCodeAt(0))])
        );
        const canvas = document.createElement('canvas');
        canvas.width = image.width;
        canvas.height = image.height;
        const context = canvas.getContext('2d')!;
        context.drawImage(image, 0, 0);
        const scale = image.height / rows;
        return [...Array(rows).keys()].map((row) => {
          const { data } = context.getImageData(
            0,
            Math.floor((row + 0.5) * scale),
            image.width,
            1
          );
          return [...Array(image.width).keys()].map((x) => ({
            from: x / scale,
            to: (x + 1) / scale,
            rgb: [...data.slice(x * 4, x * 4 + 3)]
          }));
        });
      },
      [shot.toString('base64'), high] as const
    );

  /** 色塊和框線真正畫在哪裡（鐘點與位置），從截圖的顏色讀：看時間字下面那幾點。 */
  async function painted(page: Page, bar: Locator) {
    // 捲到畫面中間：底下黏著的「發布」那一塊蓋住的橫條，瀏覽器也算「看得到」，不會再捲。
    await bar.evaluate((node) =>
      node.scrollIntoView({ block: 'center', behavior: 'instant' })
    );
    await page.mouse.move(0, 0);
    const track = await box(bar.locator('xpath=..'));
    const frame = await faceOf(bar);
    // 拍的就是這一條，不是蓋在上面的東西。
    expect(
      await bar.evaluate(
        (node, [x, y]) => node.contains(document.elementFromPoint(x, y)),
        [
          (frame.left + frame.right) / 2,
          Math.round(frame.bottom - frame.round) - 2
        ] as const
      )
    ).toBe(true);
    // 截圖只能從整數點開始：從軸左邊那一點拍，差的零頭量的時候加回去。
    const from = Math.floor(track.x);
    const shot = await page.screenshot({
      clip: {
        x: from,
        // 圓角上面一點：框線在這裡是直的。
        y: Math.round(frame.bottom - frame.round) - 3,
        width: Math.ceil(track.x + track.width) - from,
        height: 3
      }
    });
    const [, dots] = (await pixels(page, shot, 3)) as [Dot[], Dot[], Dot[]];
    // 淡彩有顏色，沒開的底是灰的：看紅綠藍差多少。框線比淡彩和格線都深。
    const tinted = dots.filter(
      ({ rgb }) => Math.max(...rgb) - Math.min(...rgb) > 9
    );
    const lines = dots.filter(({ rgb }) => Math.max(...rgb) < 190);
    const span = (found: Dot[]) => [found[0]!.from, found.at(-1)!.to] as const;
    const seen = { lines: span(lines), tinted: span(tinted) };
    const hour = (x: number) => 9 + ((x + from - track.x) / track.width) * 12;
    return {
      from: hour(seen.tinted[0]),
      to: hour(seen.tinted[1]),
      lines: seen.lines,
      at: (clock: number) => track.x - from + ((clock - 9) / 12) * track.width
    };
  }

  /** 色塊和框線都照真正的起訖：框線差不到 1px。 */
  async function expectTrue(
    page: Page,
    bar: Locator,
    from: number,
    to: number
  ) {
    const seen = await painted(page, bar);
    expect(Math.abs(seen.from - from)).toBeLessThan(0.1);
    expect(Math.abs(seen.to - to)).toBeLessThan(0.1);
    expect(Math.abs(seen.lines[0] - seen.at(from))).toBeLessThanOrEqual(1);
    expect(Math.abs(seen.lines[1] - seen.at(to))).toBeLessThanOrEqual(1);
  }

  /** 畫面上每一條都畫在自己寫的鐘點，包括本來就有的。 */
  async function expectAllTrue(page: Page) {
    const bars = page.locator('#schedule-weekly .st-seg');
    for (const bar of await bars.all()) {
      const [from, to] = (await bar.innerText())
        .split('–')
        .map((time) => parseInt(time));
      await expectTrue(page, bar, from!, to!);
      await expectWords(bar);
    }
  }

  /** 時間字：在軸裡面；不是整個在框裡，就是整個在框外（旁邊或下面）。 */
  async function expectWords(bar: Locator) {
    const seen = await bar.evaluate(
      (node, face) => {
        const range = document.createRange();
        range.selectNodeContents(node);
        const words = range.getBoundingClientRect();
        const whole = node.getBoundingClientRect();
        const track = node.parentElement!.getBoundingClientRect();
        const inside = words.left >= face.left && words.right <= face.right;
        const beside = words.left >= face.right || words.right <= face.left;
        return {
          clear:
            beside ||
            (inside && words.bottom <= face.bottom) ||
            words.top >= face.bottom - 2,
          fits:
            words.left >= track.left - 0.5 && words.right <= track.right + 0.5,
          // 按得到的範圍包住框和字。
          pressed:
            whole.left <= Math.min(face.left, words.left) + 0.5 &&
            whole.right >= Math.max(face.right, words.right) - 0.5,
          size: Math.min(whole.width, whole.height)
        };
      },
      await faceOf(bar)
    );
    expect(seen).toMatchObject({ clear: true, fits: true, pressed: true });
    expect(seen.size).toBeGreaterThanOrEqual(44);
  }

  const openHours = async (page: Page, width: number) => {
    await page.setViewportSize({ width, height: 844 });
    await login(page, 'admin');
    await showPanel(page, 'schedule-section');
    await settingsReady(page);
  };

  /** 量之前放大文字，並把畫面拉高：貼著下緣的發布列不會剛好蓋住要量的那一條。 */
  const measureAt = async (page: Page, width: number, percent: number) => {
    await page.setViewportSize({ width, height: 2400 });
    if (percent > 100) await doubleText(page, percent);
    await settle(page);
  };

  for (const [width, percent] of [
    [320, 100],
    [360, 100],
    [390, 100],
    [768, 100],
    [1280, 100],
    [320, 200],
    [390, 200]
  ] as const)
    test(`${width} 寬、文字 ${percent}%：短時段的框線照真正的起訖，字不和框線疊在一起`, async ({
      page
    }) => {
      await openHours(page, width);
      const bars = [];
      for (const [day, from, to] of [
        ['1', 10, 12],
        ['2', 19, 21],
        ['0', 14, 15]
      ] as const)
        bars.push([
          await add(page, day, `${from}:00`, `${to}:00`),
          from,
          to
        ] as const);
      await measureAt(page, width, percent);
      for (const [bar, from, to] of bars) {
        await expectTrue(page, bar, from, to);
        await expectWords(bar);
      }
    });

  for (const [width, percent] of [
    [320, 100],
    [390, 100],
    [768, 100],
    [820, 100],
    [1040, 100],
    [1280, 100],
    [320, 200],
    [390, 200]
  ] as const)
    test(`${width} 寬、文字 ${percent}%：同一天兩段都畫在真正的鐘點，刪除鍵按得到、跟著自己那一段`, async ({
      page
    }) => {
      await openHours(page, width);
      const days = [
        [
          '1',
          [
            [10, 12],
            [14, 17]
          ]
        ],
        [
          '2',
          [
            [10, 14],
            [17, 21]
          ]
        ]
      ] as const;
      for (const [day, spans] of days)
        for (const [from, to] of spans)
          await add(page, day, `${from}:00`, `${to}:00`);
      await measureAt(page, width, percent);
      for (const [day, spans] of days) {
        const bars = page.locator(`[data-weekly-row^="${day}:"]`);
        const bins = page.locator(`[data-remove-weekly^="${day}:"]`);
        for (const [index, [from, to]] of spans.entries()) {
          await expectTrue(page, bars.nth(index), from, to);
          await expectWords(bars.nth(index));
          const bin = bins.nth(index);
          await bin.scrollIntoViewIfNeeded();
          expect(
            await bin.evaluate((node) => {
              const { height, left, top, width } = node.getBoundingClientRect();
              return node.contains(
                document.elementFromPoint(left + width / 2, top + height / 2)
              );
            })
          ).toBe(true);
          const at = await box(bin);
          const gaps = [];
          for (const each of [0, 1]) {
            const bar = await faceOf(bars.nth(each));
            gaps.push(Math.max(bar.top - at.bottom, at.y - bar.bottom, 0));
          }
          expect(gaps[index]).toBeLessThan(gaps[1 - index]!);
        }
      }
    });

  // 好幾天的班表一樣、或只有一天不同：每一條還是照自己的起訖畫，不會拿到別條的。
  for (const width of [390, 820, 1280])
    for (const changed of [false, true])
      test(`${width} 寬：好幾天同一種班表，${changed ? '兩天換了班表' : '還沒改過'}：每一條都畫在自己的鐘點`, async ({
        page
      }) => {
        await openHours(page, width);
        await measureAt(page, width, 100);
        if (changed) {
          for (const day of ['1', '2'])
            for (const [from, to] of [
              ['09:00', '12:00'],
              ['14:00', '18:00']
            ] as const)
              await add(page, day, from, to);
          await settle(page);
        }
        await expectAllTrue(page);
      });

  for (const width of [390, 1280])
    test(`${width} 寬：同一天兩段，第一段的鍵盤焦點框上下一樣完整`, async ({
      page
    }) => {
      await openHours(page, width);
      await add(page, '1', '09:00', '12:00');
      await add(page, '1', '14:00', '18:00');
      await measureAt(page, width, 100);
      const bar = page.locator('[data-weekly-row="1:0"]');
      await bar.scrollIntoViewIfNeeded();
      // 真的用鍵盤走到這一條：離開再按 Tab 回來。
      await bar.focus();
      await page.keyboard.press('Shift+Tab');
      await expect(bar).not.toBeFocused();
      await page.keyboard.press('Tab');
      await expect(bar).toBeFocused();
      await settle(page);
      expect(await bar.evaluate((node) => node.matches(':focus-visible'))).toBe(
        true
      );
      const at = await box(bar);
      // 焦點框離按鈕 3px、粗 3px：上面和下面各讀正中間那一段的 7 列。
      const ring = async (y: number) => {
        const shot = await page.screenshot({
          clip: { x: Math.round(at.x + at.width / 2), y, width: 4, height: 7 }
        });
        return (await pixels(page, shot, 7)).map((line) => line[2]!.rgb);
      };
      const color = await bar.evaluate((node) =>
        getComputedStyle(node)
          .outlineColor.match(/\d+/g)!
          .slice(0, 3)
          .map(Number)
      );
      const thick = (rows: number[][]) =>
        rows.filter((rgb) =>
          rgb.every((value, index) => Math.abs(value - color[index]!) < 12)
        ).length;
      const above = thick(await ring(Math.round(at.y) - 7));
      expect(above).toBeGreaterThanOrEqual(2);
      expect(thick(await ring(Math.round(at.bottom)))).toBeGreaterThanOrEqual(
        above
      );
    });
});

for (const width of [390, 768])
  test(`本週，${width} 寬：打開一筆，諮詢師選單不拉成整行，「收起」不被擠下去`, async ({
    page
  }) => {
    await openStaff(page, { width });
    await showPanel(page, 'week-section');
    await page.locator('[data-week-event="appointment_3"]').first().click();
    const head = page.locator('#week-view .wk-open-head');
    await expect(head.locator('[data-consultant-select]')).toBeVisible();
    await settle(page);
    const consultant = await box(head.locator('.appt-consultant'));
    const close = await box(head.locator('.wk-close'));
    // 選單只佔自己的寬度，不拉成整行；手機上「收起」就在它右邊。
    expect(consultant.width).toBeLessThan((await box(head)).width / 2);
    if (width === 390) {
      expect(close.x).toBeGreaterThanOrEqual(consultant.right);
      expect(close.y).toBeGreaterThanOrEqual(consultant.y);
      expect(close.bottom).toBeLessThanOrEqual(consultant.bottom);
    }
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
  // 選單的寬度跟著字數：兩頁開在不同月份時（12 月底約回診是 1 月）字數會差一個，
  // 量寬度前寫成同一個月份。
  const sameMonth = (target: Locator) =>
    target.evaluate((node: HTMLSelectElement) => {
      node.selectedOptions[0]!.text = '2026年12月';
    });
  await sameMonth(month);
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
  await sameMonth(theirs);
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
      // 測試開著「減少動畫」：欄寬在下一格畫面才換好。
      await settle(page);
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
    [390, 100],
    [390, 200]
  ] as const)
    test(`${width} 寬、文字 ${percent}%：諮詢師名字很長時打開一筆，整頁不比畫面寬，客人名字不被擠小`, async ({
      page
    }) => {
      await openStaff(page, {
        width,
        consultant: '合成諮詢師甲乙丙丁戊己庚辛壬癸子丑寅卯'
      });
      await showPanel(page, 'appointments-section');
      if (percent > 100) await doubleText(page, percent);
      const card = row(page, '陳小安', '#appointments');
      await openCard(card);
      await expect(card.locator('[data-consultant-select]')).toBeVisible();
      await settle(page);
      const wide = await page.evaluate(() =>
        Math.max(
          document.documentElement.scrollWidth,
          ...[...document.querySelectorAll('#appointments *')].map(
            (part) => part.getBoundingClientRect().right
          )
        )
      );
      expect(wide).toBeLessThanOrEqual(width);
      // 名字一行寫完，不蓋到電話。
      const name = await card.evaluate((node) => {
        const range = document.createRange();
        range.selectNodeContents(node.querySelector('.appt-name-text')!);
        const words = range.getBoundingClientRect();
        const phone = node.querySelector('.appt-phone')!;
        const { bottom, left, top } = phone.getBoundingClientRect();
        return (
          range.getClientRects().length === 1 &&
          (words.right <= left || words.bottom <= top || words.top >= bottom)
        );
      });
      expect(name).toBe(true);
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

// ---- 盲測找到的小瑕疵（W-20261228-blind-test-tail） ----

for (const width of [1280, 390])
  test(`營業時間「加開」：四格和「加入」排得和「某天某段不開放」一樣（${width}px）`, async ({
    page
  }) => {
    await openStaff(page, { width, role: 'admin' });
    await showPanel(page, 'schedule-section');
    await settingsReady(page);
    await page.locator('#exception-kind').selectOption('extra_open');
    const at = async (ids: string[]) => {
      const form = await box(
        page.locator(ids[0]!).locator('xpath=ancestor::form')
      );
      const cells = [];
      for (const id of ids) {
        const { x, y, width: wide } = await box(page.locator(id));
        cells.push([x - form.x, y - form.y, wide].map(Math.round));
      }
      return cells;
    };
    const add = (form: string) => `${form} button[type="submit"]`;
    // 兩張表單都是「四個欄位加一顆加入」，只差欄名。
    expect(
      await at([
        '#exception-date',
        '#exception-kind',
        '#exception-start',
        '#exception-end',
        add('#date-exception-form')
      ])
    ).toEqual(
      await at([
        '#closure-date',
        '#closure-start',
        '#closure-end',
        '#closure-reason',
        add('#closure-form')
      ])
    );
    await page.locator('#exception-kind').selectOption('closed');
    await expect(page.locator('#exception-start')).toBeHidden();
  });

test('營業時間有還沒發布的修改：標題旁不再寫「已發布」，放棄後寫回來', async ({
  page
}) => {
  await openStaff(page, { width: 1280, role: 'admin' });
  await showPanel(page, 'schedule-section');
  await settingsReady(page);
  const chip = page.locator('#schedule-version-chip');
  await expect(chip).toHaveText('已發布');
  await page.locator('#blocked-initial').fill('10:30');
  await page
    .locator(
      '#blocked-times-form [data-blocked-kind="initial"] button[type="submit"]'
    )
    .click();
  await expect(page.locator('#schedule-draft-status')).toHaveText(
    '有還沒發布的修改'
  );
  await expect(chip).toBeHidden();
  await page.locator('#discard-schedule').click();
  await page.locator('.confirm-dialog[open] button').last().click();
  await expect(page.locator('#schedule-dock')).toBeHidden();
  await expect(chip).toBeVisible();
});

/** 黏在底部的條外面一圈是什麼顏色：和頁面的底色一樣，才擋得住後面的字。 */
for (const width of [390, 1280])
  for (const theme of ['light', 'warm', 'dark'])
    test(`底部的條和選單之間不露出後面的字（${width}px，${theme}）`, async ({
      page
    }) => {
      await openStaff(page, { width, role: 'admin' });
      await page.evaluate((name) => {
        document.documentElement.dataset['theme'] = name;
      }, theme);
      const bars = {
        營業時間: async () => {
          await showPanel(page, 'schedule-section');
          await settingsReady(page);
          await page.locator('#blocked-initial').fill('10:30');
          await page
            .locator(
              '#blocked-times-form [data-blocked-kind="initial"] button[type="submit"]'
            )
            .click();
          return page.locator('#schedule-dock');
        },
        建立預約: async () => {
          await showPanel(page, 'booking-section');
          return page.locator('#booking-dock');
        },
        批次: async () => {
          await showPanel(page, 'appointments-section');
          await page
            .locator('#appointments [data-appointment-select]')
            .first()
            .check();
          return page.locator('#appointment-batch-bar');
        }
      };
      for (const [name, open] of Object.entries(bars)) {
        const bar = await open();
        await expect(bar, name).toBeVisible();
        // 在頁面最上層鋪一片洋紅，條的外圈蓋得住就看不到它。
        await page.evaluate(() => window.scrollTo(0, 0));
        await settle(page);
        const gap = await bar.evaluate((node) => {
          const below = document.createElement('i');
          below.id = 'below';
          below.style.cssText =
            'position:absolute;inset:0;height:9999px;background:magenta';
          node.parentElement!.style.position = 'relative';
          node.before(below);
          const box = node.getBoundingClientRect();
          const tabs = document
            .querySelector('#workspace-navigation')!
            .getBoundingClientRect();
          const end =
            innerWidth <= 768 ? Math.min(tabs.top, innerHeight) : innerHeight;
          return {
            x: box.left + 40,
            y: box.bottom + 1,
            width: 60,
            // 清單短的時候條沒有黏到底，下面是一般的頁面：只看緊貼著條的那一道。
            height: Math.min(end - box.bottom - 2, 10)
          };
        });
        expect(gap.height, name).toBeGreaterThan(4);
        const shot = await page.screenshot({ clip: gap });
        const magenta = await page.evaluate(async (data) => {
          // 從位元組讀，不經過網址，不受這個網站的 CSP 限制。
          const bytes = Uint8Array.from(atob(data), (one) => one.charCodeAt(0));
          const image = await createImageBitmap(
            new Blob([bytes], { type: 'image/png' })
          );
          const canvas = new OffscreenCanvas(image.width, image.height);
          const pen = canvas.getContext('2d')!;
          pen.drawImage(image, 0, 0);
          const { data: px } = pen.getImageData(
            0,
            0,
            image.width,
            image.height
          );
          let found = 0;
          for (let i = 0; i < px.length; i += 4)
            // 深色主題的陰影會把洋紅壓暗：看紅、藍是不是都比綠多很多。
            if (px[i]! - px[i + 1]! > 40 && px[i + 2]! - px[i + 1]! > 40)
              found += 1;
          return found;
        }, shot.toString('base64'));
        expect(magenta, name).toBe(0);
        await page.evaluate(() => document.querySelector('#below')?.remove());
      }
    });

// 主管的選單項目最多：窄選單裡每一格離邊至少 4px，最下面的「登出」捲得到、按得到。
for (const [height, percent] of [
  [768, 100],
  [600, 100],
  [768, 200]
] as const)
  test(`1024 寬的窄選單：不貼邊，「登出」按得到（高 ${height}，文字 ${percent}%）`, async ({
    page
  }) => {
    await openStaff(page, { width: 1024, height, role: 'admin' });
    if (percent > 100) await doubleText(page, percent);
    const menu = page.locator('.topbar');
    const frame = await box(menu);
    expect(Math.round(frame.width)).toBe(88 * (percent / 100));
    for (const part of await menu
      .locator('.workspace-nav a, .nav-bell, select, .topbar-actions .button')
      .all()) {
      if (!(await part.isVisible())) continue;
      const { x, right } = await box(part);
      expect(x - frame.x).toBeGreaterThanOrEqual(3.9);
      expect(frame.right - right).toBeGreaterThanOrEqual(3.9);
      // 字也不超出自己的框。
      expect(
        await part.evaluate((node) => node.scrollWidth - node.clientWidth),
        (await part.textContent()) ?? ''
      ).toBeLessThanOrEqual(0);
    }
    // 「主題」和其他字一樣置中。
    const word = await page.locator('.theme-picker-label').evaluate((node) => {
      const range = document.createRange();
      range.selectNode(node.firstChild!);
      const { left, right } = range.getBoundingClientRect();
      return (left + right) / 2;
    });
    expect(Math.abs(word - frame.x - frame.width / 2)).toBeLessThanOrEqual(1);
    const out = page.locator('#logout');
    await out.scrollIntoViewIfNeeded();
    await expect(out).toBeInViewport({ ratio: 1 });
    await out.click({ trial: true });
  });

test('320 寬的月曆：一格日期 44px 高，不會被拉長；載好以前佔的位子一樣高', async ({
  page
}) => {
  await openStaff(page, { width: 320 });
  await showPanel(page, 'booking-section');
  const day = page.locator('#slots [data-slot-day]:visible').first();
  await expect(day).toBeVisible();
  expect((await box(day)).height).toBeCloseTo(44, 0);
  const grid = page.locator('#slots .sc-grid');
  // 剛好兩排：兩個 44px 加一個間距。
  expect((await box(grid)).height).toBeLessThanOrEqual(44 * 2 + 9);
});

test('找預約 1024 寬：有沒有諮詢師選單，姓名和電話都一樣靠近', async ({
  page
}) => {
  await openStaff(page, {
    width: 1024,
    seed: {
      rows: [
        ...DAY(),
        booking('appointment_5', '黃怡君', '10:00', {
          status: 'completed',
          followUp: { decision: 'required', dueAt: null, current: true }
        })
      ]
    }
  });
  await showPanel(page, 'appointments-section');
  await expect(row(page, '黃怡君', '#appointments')).toBeVisible();
  const gaps = await page
    .locator('#appointments [data-appointment-card]')
    .evaluateAll((rows) =>
      rows.map((node) => {
        const name = node
          .querySelector('.appt-name-text')!
          .getBoundingClientRect();
        const phone = node
          .querySelector('.appt-phone')!
          .getBoundingClientRect();
        return Math.round(phone.top - name.bottom);
      })
    );
  expect(gaps.length).toBeGreaterThan(3);
  expect(new Set(gaps).size).toBe(1);
  expect(gaps[0]).toBeLessThan(10);
});
