import { expect, test, type Locator, type Page } from '@playwright/test';

import { serve, visit } from './support/followup.js';

import {
  STORAGE_KEY,
  chooseCalendarSlot,
  createBooking,
  login,
  openCard,
  setWorkbenchTime,
  showAllAppointments,
  showPanel
} from './support/workbench.js';

// W12 工作臺外觀修正（F-W12-18、19、20、21、28、29）的回歸斷言。合成資料，無真實個資。

const WIDTHS = [320, 390, 600, 961, 1280] as const;

for (const width of WIDTHS) {
  test.describe(`工作臺外觀 ${width}px`, () => {
    test.use({ viewport: { width, height: 900 } });

    test('F-W12-21／29 空狀態沒有 ○、沒有「合成資料」字樣', async ({
      page
    }) => {
      await login(page);
      await page.goto('/staff#appointments-section');
      const empty = page.locator('#appointments .empty-state');
      await expect(empty).toBeVisible();
      await page.goto('/staff#case-section');
      const caseEmpty = page.locator('#case-section .empty-state').first();
      await expect(caseEmpty).toBeVisible();
      for (const box of [empty, caseEmpty]) {
        const icon = box.locator('.empty-state-icon');
        await expect(icon.locator('svg')).toHaveCount(1);
        expect(await icon.textContent()).not.toContain('○');
        expect(await box.textContent()).not.toContain('合成資料');
      }
    });

    test('營業時間：沒有修改時不顯示發布列，有修改才出現並列出差異', async ({
      page
    }) => {
      await login(page);
      await page.goto('/staff#schedule-section');
      await expect(page.locator('#weekly-form')).toBeVisible();
      await expect(page.locator('#schedule-dock')).toBeHidden();
      await page.locator('#exception-date').fill('2030-12-31');
      await page.locator('#date-exception-form button[type="submit"]').click();
      await expect(page.locator('#schedule-dock')).toBeVisible();
      await expect(page.locator('#schedule-draft-status')).toHaveText(
        '有還沒發布的修改'
      );
      await page.locator('#schedule-diff summary').click();
      await expect(page.locator('#schedule-diff-list')).toContainText(
        '12月31日（二） 休診'
      );
    });
  });
}

test.describe('F-W12-19 桌機每週橫條列高一致', () => {
  test.use({ viewport: { width: 1280, height: 900 } });
  test('七列一樣高', async ({ page }) => {
    await login(page);
    await page.goto('/staff#schedule-section');
    await expect(page.locator('#weekly-form')).toBeVisible();
    const heights = await page.evaluate(() =>
      [...document.querySelectorAll('#schedule-weekly .st-day')].map(
        (row) => row.getBoundingClientRect().height
      )
    );
    expect(heights).toHaveLength(7);
    expect(Math.max(...heights) - Math.min(...heights)).toBeLessThanOrEqual(2);
  });
});

test.describe('F-W12-20 側欄過高時自己捲動', () => {
  test.use({ viewport: { width: 1280, height: 480 } });
  test('矮視窗裡聚焦最後一項會捲入可視範圍', async ({ page }) => {
    await login(page);
    const sidebar = page.locator('.topbar');
    // 側欄是滿高、可單獨捲動：內容比視窗高時才有得捲。
    expect(
      await sidebar.evaluate((el) => el.scrollHeight > el.clientHeight)
    ).toBe(true);
    const last = page.locator('[data-workspace-nav][href="#business-section"]');
    await last.focus();
    await expect(last).toBeInViewport();
  });
});

test.describe('F-W12-30 深色主題停用的到診鈕', () => {
  test.use({ viewport: { width: 1280, height: 900 } });
  test('不透明度提高到 0.75', async ({ page }) => {
    // 固定在關診後（週五 23:30，週六 10:00 開診，state-schema.js）：第一個可選時段
    // 落在隔天，到診還沒到時間。不固定的話，台北開診日的白天跑時第一個時段在當天，
    // 到診已可記，這裡要量的「未到時間」提示就不存在。
    await page.clock.setFixedTime(new Date('2030-10-18T23:30:00+08:00'));
    await login(page);
    await createBooking(page);
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'dark';
    });
    await showAllAppointments(page);
    await openCard(page.locator('[data-appointment-card]').first());
    const disabled = page
      .locator('[data-appointment-card] [aria-disabled="true"]')
      .first();
    await expect(disabled).toBeVisible();
    expect(await disabled.evaluate((el) => getComputedStyle(el).opacity)).toBe(
      '0.75'
    );
  });
});

// 手機的捷徑／書籤帶 hash 開啟：標題是程式聚焦的落點，不畫鍵盤焦點框；
// 鍵盤快捷鍵提示在觸控裝置上用不到（ui-ux-rules R-11 的聚焦照舊）。
for (const width of [320, 390]) {
  test.describe(`觸控裝置 ${width}px`, () => {
    test.use({
      hasTouch: true,
      isMobile: true,
      viewport: { width, height: 800 }
    });

    test('帶 hash 重載：標題仍取得焦點但不畫外框', async ({ page }) => {
      await login(page);
      await page.goto('/staff#overview');
      await page.reload();
      const heading = page.locator('#overview-heading');
      await expect(heading).toBeFocused();
      await expect(heading).toHaveCSS('outline-style', 'none');
    });
  });
}

test('桌機（非觸控）：標題由程式取得焦點，同樣不畫外框', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await login(page);
  await page.goto('/staff#overview');
  await page.reload();
  const heading = page.locator('#overview-heading');
  await expect(heading).toBeFocused();
  // 標題不是可操作的東西；真正的按鈕被鍵盤走到時照樣有焦點框。
  await expect(heading).toHaveCSS('outline-style', 'none');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  const focused = page.locator(':focus-visible').first();
  await expect(focused).toBeVisible();
});

test('「跳至主要內容」只移動焦點，不改網址、不離開目前工作區', async ({
  page
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await login(page);
  await page.goto('/staff#appointments-section');
  await expect(page.locator('#appointments-section')).toBeVisible();
  const skipLink = page.locator('.skip-link');
  // 側欄黏在同一個角落：連結有焦點時要疊在側欄上面，整個看得到。窄桌機也量。
  for (const width of [800, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    // 登入用滑鼠點過，直接給焦點不算鍵盤焦點，連結不會滑出來；先按一次 Tab。
    await skipLink.focus();
    await page.keyboard.press('Tab');
    await skipLink.focus();
    await expect
      .poll(() =>
        skipLink.evaluate((element) => {
          const box = element.getBoundingClientRect();
          return [0.1, 0.5, 0.9].every((x) =>
            [0.2, 0.5, 0.8].every(
              (y) =>
                document.elementFromPoint(
                  box.left + box.width * x,
                  box.top + box.height * y
                ) === element
            )
          );
        })
      )
      .toBe(true);
  }
  await page.keyboard.press('Enter');
  await expect(page.locator('#main-content')).toBeFocused();
  await expect(page).toHaveURL(/#appointments-section$/);
  await expect(page.locator('#appointments-section')).toBeVisible();
});

// C-07：患者自行取消會亮鈴鐺並出現首頁待辦卡；點卡後清單看得到那一筆。
// 本機合成狀態直接寫入 patientCancelledAt（線上模式由伺服器清單帶入）。
test('患者自行取消：鈴鐺亮、首頁有待辦卡，點卡後清單篩到已取消', async ({
  page
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await login(page);
  await createBooking(page);
  await page.evaluate((key) => {
    const state = JSON.parse(window.localStorage.getItem(key) ?? 'null');
    state.appointments[0].status = 'cancelled';
    state.appointments[0].patientCancelledAt = new Date().toISOString();
    window.localStorage.setItem(key, JSON.stringify(state));
  }, STORAGE_KEY);
  await page.goto('/staff#overview');
  await page.reload();
  await expect(page.locator('#nav-bell')).toHaveClass(/has-alert/);
  const card = page.locator('[data-task-key="patientCancellations"]');
  await expect(card).toContainText('客人取消');
  await expect(card).toHaveAttribute('aria-label', /客人自己取消 1/);
  await expect(page.locator('#task-list .task-pill')).toHaveCount(2);
  await card.click();
  await expect(page.locator('#appointment-status-filter')).toHaveValue('self');
  await expect(page.locator('[data-appointment-card]')).toHaveCount(1);
  // 批次列兩顆按鈕同高、上緣對齊（勾選後才出現；「清除選取」是文字鍵）。
  await page.locator('#appointment-select-all').check();
  await expect(page.locator('.batch-actions')).toBeVisible();
  const boxes = await page
    .locator('.batch-actions > .button')
    .evaluateAll((nodes) =>
      nodes.map((node) => {
        const { top, height } = node.getBoundingClientRect();
        return `${top}/${height}`;
      })
    );
  expect(boxes).toHaveLength(2);
  expect(new Set(boxes).size).toBe(1);
});

test('下一位：點下去在今天頁原地展開那一筆', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await login(page);
  await createBooking(page);
  // 預約排在第一個可約時段；把時鐘撥到它開始前兩小時，今天才有「下一位」。
  const start = await page.evaluate((key) => {
    const state = JSON.parse(window.localStorage.getItem(key) ?? 'null');
    return Date.parse(state.appointments[0].startsAt);
  }, STORAGE_KEY);
  await setWorkbenchTime(page, start - 2 * 3_600_000);
  await page.goto('/staff#appointments-section');
  await page.goto('/staff#overview');
  await page.locator('#next-up [data-next-up-open]').click();
  await expect(page.locator('[data-appointment-card].is-open')).toHaveCount(1);
});

test('確認視窗一直載入不完：10 秒後說明，按鈕不會像沒反應', async ({
  page
}) => {
  await page.route('**/modules/confirm-dialog*.js', () => {
    // 網路卡住：永遠不回應。
  });
  await login(page);
  await createBooking(page);
  // 晚上當天沒有空檔，預約會落在之後的日子，預設的「今日」清單看不到。
  await showAllAppointments(page);
  const before = await page.evaluate(() => performance.now());
  const first = page.locator('[data-appointment-card]').first();
  await openCard(first);
  await first
    .locator('[data-appointment-action="delete"]')
    .evaluate((button: HTMLElement) => button.click());
  await expect(page.locator('#status')).toHaveText(
    '確認視窗載入失敗，請檢查網路後再試一次。',
    { timeout: 20_000 }
  );
  expect(
    (await page.evaluate(() => performance.now())) - before
  ).toBeGreaterThan(9_000);
  await expect(page.locator('dialog[open]')).toHaveCount(0);
});

test('F-W12-42 狀態列清空後看不見、不擋點擊，報讀器仍聽得到下一則', async ({
  page
}) => {
  await login(page);
  const status = page.locator('#status');
  await expect(status).not.toBeEmpty();
  await status.evaluate((node) => node.replaceChildren());
  await expect(status).toHaveCSS('opacity', '0');
  await expect(status).toHaveCSS('pointer-events', 'none');
  await expect(status).toHaveCSS('visibility', 'visible');
  await status.evaluate((node) => (node.textContent = '已儲存。'));
  await expect(status).toHaveCSS('opacity', '1');
  await expect(
    page.getByRole('status').filter({ hasText: '已儲存。' })
  ).toHaveCount(1);
});

// ---- 樣式修正（#863 web-css-1～13）：線上模式、今天 14:00、十二筆預約 ----

const ROW_NAMES =
  '王美玲 陳志豪 林淑芬 黃俊傑 張雅婷 李建國 吳佩珊 劉家豪 蔡宜君 楊文彬 許惠雯 鄭明哲'.split(
    ' '
  );

const row = (id: string, name: string, startsAt: string, status: string) =>
  visit(id, {
    status,
    startsAt: new Date(startsAt).toISOString(),
    endsAt: new Date(Date.parse(startsAt) + 30 * 60_000).toISOString(),
    patient: { name, phone: '0912345678' }
  });

/** 第一筆未到、第二筆已到診（可換），其餘已約；明天 15:00 有兩筆長名字重疊。 */
async function openOnline(
  page: Page,
  panel: string,
  theme = 'light',
  second = 'arrived'
) {
  await page.clock.setFixedTime(new Date('2030-10-16T14:00:00+08:00'));
  await page.addInitScript(
    (value) => window.localStorage.setItem('beauessence_theme', value),
    theme
  );
  const first = Date.parse('2030-10-16T13:00:00+08:00');
  await serve(page, {
    rows: [
      ...ROW_NAMES.map((name, index) =>
        row(
          `appointment_${index}`,
          name,
          new Date(first + index * 30 * 60_000).toISOString(),
          index === 1 ? second : 'confirmed'
        )
      ),
      ...['歐陽測試一二', '司馬相如佳偶天成'].map((name, index) =>
        row(
          `appointment_long_${index}`,
          name,
          '2030-10-17T15:00:00+08:00',
          'confirmed'
        )
      )
    ]
  });
  await login(page, 'front', {
    fresh: true,
    path: '/staff?internalTestBooking=1'
  });
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
  await showPanel(page, panel);
}

/** 每一段字對它底下的底色，漸層取最差的一端；回傳不到 4.5:1 的。 */
const lowContrast = (scope: Locator) =>
  scope.evaluate((root) => {
    const canvas = document.createElement('canvas').getContext('2d')!;
    const parse = (value: string) => {
      canvas.clearRect(0, 0, 1, 1);
      canvas.fillStyle = value;
      canvas.fillRect(0, 0, 1, 1);
      return [...canvas.getImageData(0, 0, 1, 1).data];
    };
    const light = (rgb: number[]) => {
      const [r, g, b] = rgb.map((value) => {
        const part = value / 255;
        return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const ratio = (a: number[], b: number[]) => {
      const [high, low] = [light(a), light(b)].sort((m, n) => n - m);
      return (high! + 0.05) / (low! + 0.05);
    };
    const under = (start: Element): number[][] => {
      for (let node: Element | null = start; node; node = node.parentElement) {
        const { backgroundImage, backgroundColor } = getComputedStyle(node);
        const stops = backgroundImage.includes('gradient')
          ? (backgroundImage.match(/(?:rgba?|color)\([^)]*\)/g) ?? [])
          : [];
        if (stops.length > 0) return stops.map(parse);
        const color = parse(backgroundColor);
        if (color[3]! > 250) return [color];
      }
      return [[255, 255, 255, 255]];
    };
    return [root, ...root.querySelectorAll('*')].flatMap((node) => {
      const text = [...node.childNodes]
        .filter((child) => child.nodeType === Node.TEXT_NODE)
        .map((child) => child.textContent!.trim())
        .join('');
      const box = node.getBoundingClientRect();
      // 停用的按鈕不在對比規則內。
      if (
        text === '' ||
        box.width < 2 ||
        box.height < 2 ||
        !node.checkVisibility() ||
        node.closest(':disabled') !== null
      )
        return [];
      const color = parse(getComputedStyle(node).color);
      const worst = Math.min(...under(node).map((base) => ratio(color, base)));
      return worst < 4.5 ? [`${text} ${worst.toFixed(2)}`] : [];
    });
  });

for (const [width, height] of [
  [320, 568],
  [375, 667],
  [667, 375]
] as const)
  test(`勾選預約後批次列三顆按鈕同一列，不蓋住鍵盤焦點 ${width}×${height}`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height });
    await openOnline(page, 'appointments-section');
    await page.locator('.row-select').first().check();
    const bar = page.locator('#appointment-batch-bar');
    await expect(bar).toBeVisible();
    const tops = await bar
      .locator('.batch-actions button')
      .evaluateAll((buttons) =>
        buttons.map((button) => Math.round(button.getBoundingClientRect().top))
      );
    expect(tops).toHaveLength(3);
    expect(new Set(tops).size).toBe(1);

    await page.locator('.row-select').first().focus();
    for (let step = 0; step < 24; step += 1) {
      await page.keyboard.press('Tab');
      // 讓開的捲動在下一格畫面才發生。
      await expect
        .poll(
          () =>
            page.evaluate(() => {
              const focused = document.activeElement!;
              const batch = document.querySelector('#appointment-batch-bar')!;
              if (batch.contains(focused)) return '';
              const a = focused.getBoundingClientRect();
              const b = batch.getBoundingClientRect();
              return a.bottom > b.top + 1 && a.top < b.bottom
                ? focused.outerHTML.slice(0, 120)
                : '';
            }),
          { message: '焦點被批次列蓋住' }
        )
        .toBe('');
    }
  });

test('電腦版「今日提醒」彈窗在清單上面，每一處都點得到彈窗', async ({
  page
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openOnline(page, 'overview');
  await page.evaluate(() => window.scrollTo(0, 250));
  await page.locator('#nav-bell').click();
  const popover = page.locator('#notification-popover');
  await expect(popover).toBeVisible();
  const missed = await popover.evaluate((pop) => {
    const box = pop.getBoundingClientRect();
    const out: string[] = [];
    for (let x = box.left + 16; x < box.right - 16; x += 16)
      for (let y = box.top + 16; y < box.bottom - 16; y += 16) {
        const hit = document.elementFromPoint(x, y);
        if (!pop.contains(hit)) out.push(`${x},${y}`);
      }
    return out;
  });
  expect(missed).toEqual([]);
});

for (const theme of ['light', 'warm', 'dark'])
  test(`今天與本週：漸層底上的字都有 4.5:1（${theme}）`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await openOnline(page, 'overview', theme);
    const low = (scope: Locator) =>
      // 換色有過場：等顏色停下來。
      expect.poll(() => lowContrast(scope)).toEqual([]);
    await low(page.locator('#overview'));
    // 「還沒指派」下拉要看得出是欄位：用和其他欄位一樣的框線色（theme.spec 量過 3:1）。
    const edge = await page
      .locator('#today-list .consultant-select[data-current=""]')
      .first()
      .evaluate((select) => {
        const token = document.createElement('i');
        token.style.color = 'var(--field-border)';
        select.after(token);
        const want = getComputedStyle(token).color;
        token.remove();
        return [getComputedStyle(select).borderTopColor, want];
      });
    expect(edge[0]).toBe(edge[1]);
    for (const index of [0, 1, 4]) {
      const card = page.locator(
        `#today-list [data-appointment-card="appointment_${index}"]`
      );
      await openCard(card);
      await low(card);
    }
    await showPanel(page, 'week-section');
    for (const index of [0, 1, 4]) {
      await page
        .locator(`[data-week-event="appointment_${index}"]`)
        .first()
        .click();
      await low(page.locator('.wk-open'));
    }
  });

for (const width of [375, 1280])
  test(`「還沒指派」：能改的是下拉，不能改的只是灰字、沒有框和底（${width}px）`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await openOnline(page, 'overview', 'light', 'completed');
    await page.locator('#today-list [data-ended] > summary').click();
    for (const [panel, list] of [
      ['overview', '#today-list'],
      ['appointments-section', '#appointments']
    ] as const) {
      await showPanel(page, panel);
      const card = (index: number) =>
        page.locator(`${list} [data-appointment-card="appointment_${index}"]`);
      // 1 已看完診，不能再指派；2 還能。手機上已結束的列、找預約的列打開才看得到。
      if (width === 375) await openCard(card(1));
      const text = card(1).locator('.consultant-name').first();
      await expect(text).toHaveText('還沒指派');
      await expect(text).toBeVisible();
      const plain = await text.evaluate((node) => {
        const { backgroundColor, borderTopWidth } = getComputedStyle(node);
        return [backgroundColor, borderTopWidth];
      });
      expect(plain, panel).toEqual(['rgba(0, 0, 0, 0)', '0px']);
      if (panel === 'appointments-section' && width === 375)
        await openCard(card(2));
      const pick = card(2).locator('.consultant-select').first();
      await expect(pick).toBeVisible();
      expect(
        await pick.evaluate((node) => getComputedStyle(node).borderTopWidth)
      ).toBe('1px');
    }
  });

for (const width of [375, 1280])
  test(`已到診、還沒看完：諮詢師和還沒到診的一樣可以補選（${width}px）`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await openOnline(page, 'overview');
    const pick = (index: number) =>
      page
        .locator(`#today-list [data-appointment-card="appointment_${index}"]`)
        .locator('.consultant-select')
        .first();
    await expect(pick(1)).toBeVisible();
    await expect(pick(1)).toHaveValue('');
    const place = (locator: Locator) =>
      locator.evaluate((node) => {
        const { x, width: wide } = node.getBoundingClientRect();
        return [Math.round(x), Math.round(wide)];
      });
    expect(await place(pick(1))).toEqual(await place(pick(2)));
    expect(
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth
      )
    ).toBeLessThanOrEqual(0);
  });

test('電腦版找預約：清單不橫捲，打開的卡片沒有被切掉；側欄滑過有底色、字不移動', async ({
  page
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openOnline(page, 'appointments-section');
  await openCard(page.locator('#appointments [data-appointment-card]').nth(2));
  // 卡片刻意往左右各多出一點；容器只要會捲動，多出來的就被切掉。
  await expect(page.locator('#appointments')).toHaveCSS(
    'overflow-x',
    'visible'
  );
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth
    )
  ).toBeLessThanOrEqual(0);

  const link = page.locator('.workspace-nav a:visible', { hasText: '本週' });
  const look = () =>
    link.evaluate((element) => ({
      background: getComputedStyle(element).backgroundColor,
      left: element.firstElementChild!.getBoundingClientRect().left
    }));
  const before = await look();
  await link.hover();
  await expect
    .poll(async () => (await look()).background)
    .not.toBe(before.background);
  expect((await look()).left).toBe(before.left);
});

test('320 寬找預約：打開後姓名仍有整欄寬，諮詢師下拉在自己的一列', async ({
  page
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await openOnline(page, 'appointments-section');
  const card = page.locator('#appointments [data-appointment-card]').nth(2);
  const width = () =>
    card
      .locator('.appt-name-text')
      .evaluate((element) => element.getBoundingClientRect().width);
  const before = await width();
  await openCard(card);
  await expect(card.locator('.consultant-select')).toBeVisible();
  expect(await width()).toBeGreaterThanOrEqual(before - 1);
});

test('本週兩筆重疊、名字放不下時寫「…」，不會少了字卻看不出來', async ({
  page
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openOnline(page, 'week-section');
  const names = page.locator(
    '[data-week-event^="appointment_long_"] .wk-ev-name'
  );
  await expect(names).toHaveCount(2);
  for (const name of await names.all()) {
    const seen = await name.evaluate((element) => {
      const box = element.parentElement!.getBoundingClientRect();
      const own = element.getBoundingClientRect();
      return {
        clamp: getComputedStyle(element).webkitLineClamp,
        cut: element.scrollHeight > element.clientHeight,
        inside: own.top >= box.top && own.bottom <= box.bottom
      };
    });
    expect(seen).toEqual({ clamp: '2', cut: true, inside: true });
  }
});

test('直接列印工作臺：不留白頁，只印一行說明，也不印出清單', async ({
  page
}) => {
  await openOnline(page, 'overview');
  await page.emulateMedia({ media: 'print' });
  const printed = await page.evaluate(() => ({
    note: getComputedStyle(document.body, '::after').content,
    text: document.body.innerText.trim()
  }));
  expect(printed).toEqual({
    note: '"這一頁不能列印，請用卡片上的列印到診單"',
    text: ''
  });
});

test('矮螢幕：建立預約與營業時間讓出底部導覽的高度，離開營業時間後不再多留空間', async ({
  page
}) => {
  await page.setViewportSize({ width: 667, height: 375 });
  await login(page);
  const room = () =>
    page.evaluate(() => {
      const nav = document.querySelector('#workspace-navigation')!;
      return (
        parseFloat(
          getComputedStyle(document.documentElement).scrollPaddingBottom
        ) - nav.getBoundingClientRect().height
      );
    });
  await showPanel(page, 'booking-section');
  expect(await room()).toBeGreaterThanOrEqual(0);

  await showPanel(page, 'overview');
  const usual = await room();
  await showPanel(page, 'schedule-section');
  await page.locator('#schedule-dock').evaluate((dock) => {
    (dock as HTMLElement).hidden = false;
  });
  expect(await room()).toBeGreaterThanOrEqual(0);
  await page.setViewportSize({ width: 375, height: 800 });
  await showPanel(page, 'overview');
  expect(await room()).toBe(usual);
});

test('高對比：要按的東西有框，月曆分得出不能約的日子與選到的那天', async ({
  page
}) => {
  await page.emulateMedia({ forcedColors: 'active' });
  await page.setViewportSize({ width: 1280, height: 900 });
  await openOnline(page, 'overview');
  const line = (selector: string) =>
    page
      .locator(selector)
      .first()
      .evaluate((element) => {
        const style = getComputedStyle(element);
        return {
          border:
            style.borderTopStyle === 'none'
              ? 0
              : parseFloat(style.borderTopWidth),
          outline:
            style.outlineStyle === 'none' ? 0 : parseFloat(style.outlineWidth)
        };
      });
  expect((await line('.next-up-open')).border).toBeGreaterThan(0);
  await showPanel(page, 'appointments-section');
  expect((await line('#appointments .appt-open')).border).toBeGreaterThan(0);
  await openCard(page.locator('#appointments [data-appointment-card]').first());
  expect(
    (await line('#appointments .is-open .appt-open')).border
  ).toBeGreaterThan(0);

  await page.unrouteAll();
  await login(page);
  await showPanel(page, 'booking-section');
  await chooseCalendarSlot(page.locator('#slots'));
  await page.locator('#booking-name').focus();
  expect((await line('#slots .sc-day.is-empty')).border).toBe(0);
  expect(
    (await line('#slots .sc-day:not(.is-empty):not(.is-selected)')).border
  ).toBeGreaterThan(0);
  expect(
    (await line('#slots .sc-day.is-selected')).outline
  ).toBeGreaterThanOrEqual(2);
  expect(
    (await line('#booking-section .chip-set > .tag-option:has(:checked)'))
      .outline
  ).toBeGreaterThanOrEqual(2);
});
