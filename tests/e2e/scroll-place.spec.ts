import type { Page } from '@playwright/test';
import { hours, contact, serve, taipeiDay, visit } from './support/followup';
import { openBooking } from './support/online-booking';
import { expect, test } from './support/test';
import {
  chooseWho,
  login,
  openRescheduleFromCard,
  settingsReady,
  showAllAppointments,
  showPanel,
  waitForScrollIdle
} from './support/workbench';

// 畫面內容換掉、長高或變矮時，正在看的地方留在原來的位置。Safari 有兩件事和 Chromium 不同：
// 用自己寬度排版的內容換掉時，第一次排版會先當它是空的，頁面短了一下，捲動位置就被拉回上面；
// 瀏覽器自己補捲動也晚一拍，程式再補一次就捲過頭。每一條都在兩個瀏覽器跑。

const VIEWS = [
  [390, 600],
  [1280, 400]
] as const;
// 週日休診：今天是週日就用週一，本週頁才看得到這一天。
const DAY = taipeiDay(
  new Date(`${taipeiDay()}T00:00Z`).getUTCDay() === 0 ? 1 : 0
);
const at = (time: string) => new Date(`${DAY}T${time}:00+08:00`);
const booking = (id: number, time: string, name: string, extra = {}) =>
  visit(`appointment_${id}`, {
    startsAt: at(time).toISOString(),
    endsAt: at(time).toISOString(),
    patient: { name, phone: '0912345678', birthMonthDay: '05-20' },
    status: 'confirmed',
    ...extra
  });

async function openStaff(page: Page, width: number, height: number) {
  await page.setViewportSize({ width, height });
  await page.clock.setFixedTime(at('14:05'));
  const served = await serve(page, {
    rows: [
      booking(1, '12:30', '劉建國', { status: 'completed' }),
      booking(2, '14:30', '蔡雅婷', { status: 'arrived' }),
      booking(3, '15:00', '陳小安'),
      booking(4, '16:00', '黃俊傑'),
      booking(5, '17:00', '方冠廷')
    ],
    contacts: [
      contact('appointment_a'),
      contact('appointment_b'),
      contact('appointment_c')
    ]
  });
  await login(page, 'admin', { path: '/staff?internalTestBooking=1' });
  await expect(page.locator('#sync-text')).toContainText('14:05');
  return served;
}

/** 從現在起，捲動位置到過哪些地方。 */
const watch = (page: Page) =>
  page.evaluate(() => {
    const seen = [Math.round(window.scrollY)];
    Object.assign(window, { seenScroll: seen });
    window.addEventListener('scroll', () =>
      seen.push(Math.round(window.scrollY))
    );
  });
const seen = (page: Page) =>
  page.evaluate(() => [
    ...new Set((window as unknown as { seenScroll: number[] }).seenScroll)
  ]);
/** 每一頁打開才載自己的樣式與程式，載好才畫：內容出來了才算到了這一頁。 */
const CONTENT: Record<string, string> = {
  overview: '#today-list [data-appointment-card]',
  'week-section': '[data-week-event]',
  'appointments-section': '#appointments [data-appointment-card]',
  'follow-up-section': '#contact-list [data-contact-row]',
  'booking-section': '#booking-workflow'
};
async function drawn(page: Page, panel: string) {
  await settingsReady(page);
  const content = CONTENT[panel];
  if (content !== undefined)
    await expect(page.locator(content).first()).toBeVisible();
}
/** 停在最下面。剛換頁時內容還在載、頁面也會自己回到最上面：真的停在那裡才算。 */
const toBottom = (page: Page) =>
  expect(async () => {
    await page.evaluate(() =>
      window.scrollTo({ top: 1e6, behavior: 'instant' })
    );
    await waitForScrollIdle(page);
    await waitForScrollIdle(page);
    expect(
      await page.evaluate(
        () =>
          document.documentElement.scrollHeight -
          window.innerHeight -
          window.scrollY
      )
    ).toBeLessThan(1);
  }).toPass();
/** 焦點在哪裡：重畫過的是新的節點，用它自己的標記認。 */
const focused = (page: Page) =>
  page.evaluate(() => {
    const node = document.activeElement as HTMLElement;
    return [node.localName, node.id, JSON.stringify(node.dataset)].join(' ');
  });

const REFRESH = {
  按重新整理: async (page: Page) => {
    await page.locator('#sync-refresh').evaluate((button: HTMLElement) => {
      button.focus({ preventScroll: true });
      button.click();
    });
  },
  背景更新: async (page: Page, panel: string) => {
    await page.evaluate((id) => {
      const list = document.getElementById(id)!;
      [...list.querySelectorAll<HTMLElement>('button, a[href], input')]
        .findLast((node) => node.getClientRects().length > 0)
        ?.focus({ preventScroll: true });
    }, panel);
    await page.evaluate(() =>
      document.dispatchEvent(new Event('visibilitychange'))
    );
  }
};

for (const [width, height] of VIEWS)
  for (const [how, refresh] of Object.entries(REFRESH))
    test(`工作臺每一頁 ${width} 寬，捲到最下面時${how}：捲動位置與焦點不變`, async ({
      page
    }) => {
      await openStaff(page, width, height);
      const panels = await page.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>('[data-workspace-panel]')]
          .filter((panel) => panel.dataset['restricted'] !== 'true')
          .map((panel) => panel.id)
      );
      expect(panels).toEqual(
        expect.arrayContaining([
          'overview',
          'week-section',
          'appointments-section',
          'follow-up-section'
        ])
      );
      let minute = 5;
      let scrolled = 0;
      for (const panel of panels) {
        // 「更多」只有手機有。
        if (panel === 'more-section' && width > 1000) continue;
        await showPanel(page, panel);
        await drawn(page, panel);
        await page.waitForLoadState('networkidle');
        await toBottom(page);
        minute += 3;
        const time = `14:${String(minute).padStart(2, '0')}`;
        await page.clock.setFixedTime(at(time));
        await watch(page);
        await refresh(page, panel);
        const focus = await focused(page);
        await expect(page.locator('#sync-text')).toContainText(time);
        await page.waitForLoadState('networkidle');
        await waitForScrollIdle(page);
        const places = await seen(page);
        expect(places, `${panel} 的捲動位置`).toHaveLength(1);
        expect(await focused(page), `${panel} 的焦點`).toBe(focus);
        if (places[0]! > 0) scrolled += 1;
      }
      // 至少有七頁真的捲得動，不然等於沒量到。
      expect(scrolled).toBeGreaterThanOrEqual(7);
    });

for (const [width, height] of VIEWS)
  test(`找預約 ${width} 寬，更新後清單變短：停在新的最下面，不留空白`, async ({
    page
  }) => {
    const { rows } = await openStaff(page, width, height);
    await showPanel(page, 'appointments-section');
    // 清單等它的樣式下載完才畫：沒出來之前，「最下面」和筆數都還不算。
    const lines = page.locator('#appointments [data-appointment-card]');
    await expect(lines).toHaveCount(rows.length);
    await toBottom(page);
    const before = await page.evaluate(() => window.scrollY);
    rows.splice(1, 3);
    await REFRESH.按重新整理(page);
    await expect(lines).toHaveCount(rows.length);
    await waitForScrollIdle(page);
    const now = await page.evaluate(() => ({
      scroll: Math.round(window.scrollY),
      end: Math.round(
        document.documentElement.scrollHeight - window.innerHeight
      ),
      held: document.querySelectorAll('[data-workspace-panel][style*="height"]')
        .length
    }));
    expect(now.scroll).toBeLessThan(before);
    expect(now.scroll).toBe(Math.max(0, now.end));
    expect(now.held).toBe(0);
  });

// 改期填到一半，上面的標題列因為「更新不了」「有新資料」長高又變矮：月曆不能動，下一次按就有效。
// 28 種版面（四種高度、下面多七種空白）分成四條，慢的機器上每一條也都做得完。
const layouts = [600, 660, 720, 800].flatMap((height) =>
  [true, false].map((own) => ({ height, own }))
);
for (const { height, own } of layouts)
  test(`標題列長高又變矮，${height} 高的 7 種版面，${own ? '瀏覽器自己會補捲動' : '瀏覽器不會補捲動'}：日期不動，第一次按就有效`, async ({
    page
  }) => {
    // 兩天要在同一個月的月曆上：隔天已經是下個月，就用前一天。
    const month = taipeiDay(3).slice(0, 7);
    const ahead = taipeiDay(4).startsWith(month) ? 4 : 2;
    await serve(page, {
      rows: [
        visit('appointment_move', {
          status: 'confirmed',
          bookingKind: 'follow_up',
          startsAt: hours(24),
          endsAt: hours(24.5)
        })
      ],
      moreFollowUpSlots: [ahead * 24]
    });
    await page.setViewportSize({ width: 1280, height });
    await login(page, 'front', { path: '/staff?internalTestBooking=1' });
    if (!own)
      await page.evaluate(() => {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync('html, body { overflow-anchor: none !important; }');
        document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
      });
    await showPanel(page, 'appointments-section');
    await showAllAppointments(page);
    const form = await openRescheduleFromCard(
      page,
      page.locator('#appointments [data-appointment-card="appointment_move"]')
    );
    await chooseWho(form, 'clinic');
    const days = form.locator('[data-slot-day]:not(.is-empty)');
    await expect(days.first()).toBeVisible();
    let broken = false;
    await page.route('**/v1/bookings?**', (route) =>
      broken ? route.abort() : route.fallback()
    );
    await page.evaluate(() => {
      const hits: string[] = [];
      Object.assign(window, { hits });
      document.addEventListener('click', (event) => {
        const day = (event.target as Element).closest<HTMLElement>(
          '[data-slot-day]'
        );
        if (day) hits.push(day.dataset['slotDay']!);
      });
    });
    const heading = page.locator('#appointments-section .section-heading');
    const text = page.locator('#sync-text');
    const pressed: string[] = [];
    const heights = new Set<number>();
    for (const below of [0, 24, 48, 72, 96, 140, 220]) {
      const turn = pressed.length;
      const day = days.nth(turn % 2);
      await page.evaluate((space) => {
        document.body.style.paddingBottom = `${space}px`;
      }, below);
      await day.evaluate((node) =>
        node.scrollIntoView({ block: 'center', behavior: 'instant' })
      );
      await waitForScrollIdle(page);
      const top = () =>
        day.evaluate((node) => node.getBoundingClientRect().top);
      const before = await top();
      broken = turn % 2 === 0;
      await page
        .locator('#sync-refresh')
        .evaluate((button: HTMLElement) => button.click());
      await expect(text).toContainText(broken ? '可能不是最新的' : '有新資料');
      const where = `${height} 高、下面多 ${below}px`;
      // 換好的那一刻、停好之後、按下去的時候，都在同一個地方。
      expect(Math.abs((await top()) - before), where).toBeLessThan(1.5);
      const box = (await day.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      expect(Math.abs((await top()) - before), where).toBeLessThan(1.5);
      await page.mouse.up();
      pressed.push((await day.getAttribute('data-slot-day'))!);
      expect(
        await page.evaluate(
          () => (window as unknown as { hits: string[] }).hits
        ),
        where
      ).toEqual(pressed);
      heights.add(Math.round((await heading.boundingBox())!.height));
    }
    // 標題列真的有變高變矮。
    expect(heights.size).toBeGreaterThan(1);
  });

for (const [width, height] of VIEWS)
  test(`客人選日期 ${width} 寬，捲在下面時換一天：頁面留在原來的位置`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height });
    await openBooking(page);
    await page.locator('[data-booking-type="initial"]').click();
    await page.locator('#patient-services [data-service]').first().click();
    const others = page.locator(
      '#patient-slot-dates [data-slot-date][aria-selected="false"]'
    );
    await expect(others.first()).toBeVisible();
    await waitForScrollIdle(page);
    const turns = Math.min(4, await others.count());
    expect(turns).toBeGreaterThan(0);
    for (let turn = 0; turn < turns; turn += 1) {
      const day = others.nth(turn);
      // 捲到日期剛好還在畫面上緣，下面能捲的最少。
      await day.evaluate((node) =>
        window.scrollBy({
          top: node.getBoundingClientRect().top - 120,
          behavior: 'instant'
        })
      );
      await waitForScrollIdle(page);
      const before = await page.evaluate(() => window.scrollY);
      const key = (await day.getAttribute('data-slot-date'))!;
      await day.click();
      const chosen = page.locator(
        `#patient-slot-dates [data-slot-date="${key}"]`
      );
      await expect(chosen).toHaveAttribute('aria-selected', 'true');
      await waitForScrollIdle(page);
      const now = await page.evaluate(() => ({
        scroll: window.scrollY,
        end: document.documentElement.scrollHeight - window.innerHeight
      }));
      expect(Math.abs(now.scroll - Math.min(before, now.end))).toBeLessThan(
        1.5
      );
    }
  });
