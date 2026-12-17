import { expect, test, type Page } from '@playwright/test';

import { initialState } from '../../apps/web/public/modules/state-schema.js';

import {
  chooseNationality,
  fillBirthDate,
  openPatientRescheduleControls,
  submitBooking
} from './support/patient.js';
import {
  createBooking,
  login,
  openStaffRescheduleForm,
  settingsReady
} from './support/workbench.js';

export const PUBLIC_PAGE_SCAN_ROUTES = ['/staff', '/booking'] as const;
const [WORKBENCH_ROUTE, BOOKING_ROUTE] = PUBLIC_PAGE_SCAN_ROUTES;

// 手機版版面的迴歸守門員。
//
// 2026-07-26 的實機排查抓到兩個嚴重問題，而既有測試**兩個都沒抓到**，原因值得
// 記下來，因為那是同一種盲點：
//
//   1. `responsive.spec.ts` 只量登入後的預設分頁；
//   2. `workbench-lifecycle.spec.ts` 的水平捲軸測試逐一切過工作區，但清單裡
//      **沒有 `#appointments-section`**，而且它在沒有任何預約資料的狀態下執行。
//
// 也就是說「有資料的預約清單 × 手機寬度」這個組合從來沒有被檢查過——而那正是
// 櫃台每天實際看的畫面。這一組專門補上那個組合。

const PHONE = { width: 375, height: 812 };
const NARROW = { width: 320, height: 568 };

async function pageOverflow(page: Page): Promise<number> {
  return page.evaluate(() => {
    const root = document.documentElement;
    return root.scrollWidth - root.clientWidth;
  });
}

for (const route of PUBLIC_PAGE_SCAN_ROUTES) {
  test(`manifest public page 在手機寬度不產生水平捲軸：${route}`, async ({
    page
  }) => {
    await page.setViewportSize(PHONE);
    await page.goto(route);

    if (route === WORKBENCH_ROUTE) {
      await login(page);
      await expect(page.locator('#workspace-title')).toBeVisible();
    } else if (route === BOOKING_ROUTE) {
      await expect(page.locator('[data-booking-type="initial"]')).toBeVisible();
    } else {
      await expect(page.locator('h1')).toBeVisible();
    }

    expect(await pageOverflow(page)).toBeLessThanOrEqual(1);
  });
}

test.describe('工作臺手機版版面', () => {
  test.use({ viewport: PHONE });

  // 處置鍵先前是 flex-wrap: nowrap，一列三個鍵需要 427px。實測在 375px 螢幕上
  // 把整個頁面推出 52px 的水平捲軸，展開「更多處置」時 112px。
  test('有預約資料時，預約清單不得把頁面推出水平捲軸', async ({ page }) => {
    await login(page);
    await createBooking(page);
    await page.goto(`${WORKBENCH_ROUTE}#appointments-section`);
    await page.locator('#appointment-status-filter').selectOption('all');
    await expect(page.locator('[data-appointment-card]').first()).toBeVisible();

    expect(await pageOverflow(page), '收合時').toBeLessThanOrEqual(1);

    // 展開「更多處置」是先前溢出最嚴重的狀態。
    const menu = page.locator('details.action-menu').first();
    await menu.evaluate((el) => {
      (el as HTMLDetailsElement).open = true;
    });
    expect(await pageOverflow(page), '展開處置選單時').toBeLessThanOrEqual(1);

    // 選單本身也要留在畫面內，不能有一半在視窗外。
    const box = await page.locator('.action-menu-list').first().boundingBox();
    const width = page.viewportSize()?.width ?? 0;
    expect(box?.x ?? 0).toBeGreaterThanOrEqual(-1);
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(width + 1);
  });

  // 患者姓名先前被同格的「電話 · 生日 · 身分證」擠到 27px，中文因此一字一行
  // 排成直書。姓名是櫃台掃描清單時第一個要看的欄位。
  test('患者姓名不得被擠成一字一行', async ({ page }) => {
    await login(page);
    await createBooking(page, { name: '歐陽測試' });
    await page.goto(`${WORKBENCH_ROUTE}#appointments-section`);
    await page.locator('#appointment-status-filter').selectOption('all');

    const name = page
      .locator('[data-appointment-card] td', { hasText: '歐陽測試' })
      .locator('strong')
      .first();
    await expect(name).toBeVisible();

    const box = await name.boundingBox();
    // 一行約 26px。四個字若逐字換行會是四行（>100px）。
    expect(box?.height ?? 0).toBeLessThan(40);
    // 而且寬度要放得下四個字，不是被壓成一個字寬。
    expect(box?.width ?? 0).toBeGreaterThan(40);
  });

  test('篩選、卡片處置與批次操作使用緊湊但可點擊的格線', async ({ page }) => {
    // 固定在關診後（週五 23:30，週六 10:00 開診，state-schema.js）：第一個可選時段
    // 落在隔天，到診還沒到時間。不固定的話，台北開診日的白天跑時第一個時段在當天，
    // 到診已可記，這裡要量的「未到時間」提示就不存在。
    await page.clock.setFixedTime(new Date('2030-10-18T23:30:00+08:00'));
    await login(page);
    await createBooking(page);
    await page.goto(`${WORKBENCH_ROUTE}#appointments-section`);
    await page.locator('#appointment-status-filter').selectOption('all');
    await expect(page.locator('[data-appointment-card]').first()).toBeVisible();

    const filterBoxes = await page
      .locator('.appointment-filters > label')
      .evaluateAll((labels) =>
        labels.map((label) => {
          const box = label.getBoundingClientRect();
          return { x: box.x, y: box.y, width: box.width };
        })
      );
    expect(filterBoxes).toHaveLength(3);
    expect(filterBoxes[0].width).toBeGreaterThan(filterBoxes[1].width * 1.8);
    expect(Math.abs(filterBoxes[1].y - filterBoxes[2].y)).toBeLessThan(2);
    expect(Math.abs(filterBoxes[1].width - filterBoxes[2].width)).toBeLessThan(
      2
    );

    const controls = page
      .locator('[data-appointment-card] .appointment-controls')
      .first();
    const actionBoxes = await controls
      .locator(':scope > :not(.visit-not-due-hint)')
      .evaluateAll((items) =>
        items.map((item) => {
          const box = item.getBoundingClientRect();
          return { y: box.y, width: box.width };
        })
      );
    // 到診還沒到時間時，原因（.visit-not-due-hint，P3）直接寫在到診鍵下面，不是處置鍵；
    // 這裡只數處置鍵，並確認原因緊接在到診鍵之後。
    await expect(
      controls.locator(
        '[data-appointment-action="arrive"] + .visit-not-due-hint'
      )
    ).toHaveCount(1);
    // 處置鍵一個一列、同寬：「更多處置」就地展開，和修改備註並排的話展開時會換列
    // 跳動，所以開關自己佔一整列（E2b 第三輪 #4）。
    expect(actionBoxes).toHaveLength(3);
    for (const box of actionBoxes.slice(1))
      expect(Math.abs(box.width - actionBoxes[0].width)).toBeLessThan(2);
    expect(actionBoxes[1].y).toBeGreaterThan(actionBoxes[0].y);
    expect(actionBoxes[2].y).toBeGreaterThan(actionBoxes[1].y);

    await page.locator('.row-select').first().check();
    await expect(page.locator('#appointment-batch-bar')).toBeVisible();

    // 這裡先前要求三顆批次按鈕**必須在同一列**。那個要求在 390px 是做不到的：
    // 三欄各只剩 103px，而「批次確認取消」六個中文字要 96px＋內距，於是標籤被
    // 折成兩行（實測按鈕高度 42px 的文字範圍）。介面規則書 R-4 不准逐字斷行，
    // R-5 也明說空間不足時**應該**換行——所以該改的是這條斷言，不是版面。
    //
    // 現在要求的是：標籤維持單行、觸控目標仍 ≥44px、同一列的按鈕等寬、頁面不
    // 溢出。欄數由 `auto-fit` 依可用空間決定。
    const batchActions = await page
      .locator('.batch-actions > *')
      .evaluateAll((items) =>
        items.map((item) => {
          const box = item.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(item);
          const rects = [...range.getClientRects()];
          const extent =
            rects.length === 0
              ? 0
              : Math.max(...rects.map((rect) => rect.bottom)) -
                Math.min(...rects.map((rect) => rect.top));
          const fontSize = Number.parseFloat(
            window.getComputedStyle(item).fontSize
          );
          return {
            y: Math.round(box.y),
            width: Math.round(box.width),
            height: box.height,
            wrapped: extent > fontSize * 2
          };
        })
      );

    expect(batchActions.every((item) => !item.wrapped)).toBe(true);
    expect(
      Math.min(...batchActions.map(({ height }) => height))
    ).toBeGreaterThanOrEqual(44);
    // 同一列的按鈕等寬（grid 的欄是均分的）。
    for (const row of new Set(batchActions.map(({ y }) => y))) {
      const widths = batchActions
        .filter((item) => item.y === row)
        .map(({ width }) => width);
      expect(Math.max(...widths) - Math.min(...widths)).toBeLessThan(2);
    }
    expect(await pageOverflow(page)).toBeLessThanOrEqual(1);
  });

  test('每週時段的開始與結束欄位並排填滿表單', async ({ page }) => {
    await login(page);
    await page.goto(`${WORKBENCH_ROUTE}#schedule-section`);
    await expect(page.locator('#weekly-form')).toBeVisible();

    const group = page.locator('#weekly-form .inline-fields');
    const groupBox = await group.boundingBox();
    const inputBoxes = await group.locator('input').evaluateAll((inputs) =>
      inputs.map((input) => {
        const box = input.getBoundingClientRect();
        return { y: box.y, width: box.width };
      })
    );
    expect(inputBoxes).toHaveLength(2);
    expect(Math.abs(inputBoxes[0].y - inputBoxes[1].y)).toBeLessThan(2);
    expect(Math.abs(inputBoxes[0].width - inputBoxes[1].width)).toBeLessThan(2);
    expect(inputBoxes[0].width).toBeGreaterThan((groupBox?.width ?? 0) * 0.4);
    expect(await pageOverflow(page)).toBeLessThanOrEqual(1);
  });

  test('通知面板完整留在視窗內，離開面板即收合', async ({ page }) => {
    await login(page);
    const bell = page.locator('#nav-bell');
    const popover = page.locator('#notification-popover');

    await bell.click();
    await expect(popover).toBeVisible();
    await expect(popover).toHaveAttribute('role', 'dialog');
    await expect(page.locator('#notification-heading')).toBeVisible();
    await expect(page.locator('#notification-close')).toBeFocused();

    const box = await popover.boundingBox();
    const viewport = page.viewportSize();
    expect(box?.x ?? -1).toBeGreaterThanOrEqual(0);
    expect(box?.y ?? -1).toBeGreaterThanOrEqual(0);
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(
      viewport?.width ?? 0
    );
    expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(
      viewport?.height ?? 0
    );

    await page.getByRole('button', { name: '工作區導覽', exact: true }).focus();
    await expect(popover).toBeHidden();
    await expect(bell).toHaveAttribute('aria-expanded', 'false');
  });

  test('每個工作區在 375px 都不產生水平捲軸', async ({ page }) => {
    await login(page);
    await createBooking(page);
    for (const panel of [
      '#overview',
      '#appointments-section',
      '#schedule-section',
      '#accounts-section',
      '#audit-section'
    ]) {
      await page.goto(`${WORKBENCH_ROUTE}${panel}`);
      await settingsReady(page);
      // 建立的預約多半不落在今天（診所週日至週二休診），預設的「當日」篩選
      // 看不到它。不切成「全部狀態」的話預約清單是空的——而空清單本來就不會
      // 溢出，這一輪就白跑了。既有測試漏掉這個面板的原因之一正是這個。
      if (panel === '#appointments-section') {
        await page.locator('#appointment-status-filter').selectOption('all');
        await expect(
          page.locator('[data-appointment-card]').first()
        ).toBeVisible();
      }
      expect(
        await pageOverflow(page),
        `${panel} 不應該有水平捲軸`
      ).toBeLessThanOrEqual(1);
    }
  });
});

test.describe('工作臺在最窄的常見螢幕', () => {
  test.use({ viewport: NARROW });

  test('320px 下有資料的預約清單仍不溢出', async ({ page }) => {
    await login(page);
    await createBooking(page);
    await page.goto(`${WORKBENCH_ROUTE}#appointments-section`);
    await page.locator('#appointment-status-filter').selectOption('all');
    await expect(page.locator('[data-appointment-card]').first()).toBeVisible();

    expect(await pageOverflow(page)).toBeLessThanOrEqual(1);
  });
});

test.describe('手機建立預約後結果訊息留在視窗內', () => {
  for (const size of [
    { width: 390, height: 664 },
    { width: 320, height: 568 },
    { width: 600, height: 800 }
  ]) {
    test(`${size.width}×${size.height}：#status 在視窗內且不產生水平捲軸`, async ({
      page
    }) => {
      await page.setViewportSize(size);
      await login(page);
      await createBooking(page);
      const box = await page.locator('#status').boundingBox();
      expect(box, '#status 沒有版面').not.toBeNull();
      expect(box!.y, '#status 頂端').toBeGreaterThanOrEqual(0);
      expect(box!.y + box!.height, '#status 底端').toBeLessThanOrEqual(
        size.height
      );
      expect(await pageOverflow(page)).toBeLessThanOrEqual(1);
    });
  }
});

test.describe('手機 sticky #status 不蓋住焦點與下一個可點目標', () => {
  test('320×568 建立預約後 Shift+Tab 回捲，焦點元素在 #status 之下', async ({
    page
  }) => {
    await page.setViewportSize(NARROW);
    await login(page);
    await createBooking(page);
    const covered = async (label: string) => {
      // 程式捲動預設平滑（modules/scroll-motion.js），等捲動停穩再量。
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            let last = -1;
            let stable = 0;
            const tick = () => {
              const y = window.scrollY;
              stable = y === last ? stable + 1 : 0;
              last = y;
              if (stable >= 5) resolve();
              else requestAnimationFrame(tick);
            };
            tick();
          })
      );
      const result = await page.evaluate(() => {
        const status = document
          .querySelector('#status')!
          .getBoundingClientRect();
        const el = document.activeElement as HTMLElement;
        const r = el.getBoundingClientRect();
        const sticky =
          getComputedStyle(document.querySelector('#status')!).position ===
          'sticky';
        // 退到第一個控制項之前焦點會落在 <body>，那是離開頁面，不是被遮住。
        // 「被遮住」是 #status 畫在焦點元素上面：取兩者重疊區的中心點，看最上層是不是
        // #status。只比矩形會把疊在它上面的元素（例如 fixed、z-index 較高的「跳至主要
        // 內容」）也算成被遮住；焦點繞過頁尾回到它時頁面仍停在底部，#status 正黏在頂端。
        const top = Math.max(r.top, status.top);
        const bottom = Math.min(r.bottom, status.bottom);
        const left = Math.max(r.left, status.left);
        const right = Math.min(r.right, status.right);
        const hit =
          bottom > top && right > left
            ? document.elementFromPoint((left + right) / 2, (top + bottom) / 2)
            : null;
        const overlaps =
          sticky &&
          el !== document.body &&
          r.height > 0 &&
          hit !== null &&
          document.querySelector('#status')!.contains(hit);
        return {
          overlaps,
          tag: el.tagName + '#' + el.id,
          top: r.top,
          statusBottom: status.bottom
        };
      });
      expect(result.overlaps, `${label}：${JSON.stringify(result)}`).toBe(
        false
      );
    };
    for (let i = 0; i < 8; i++) {
      await page.keyboard.press('Shift+Tab');
      await page.waitForTimeout(150);
      await covered(`Shift+Tab ${i}`);
    }
    for (let i = 0; i < 4; i++) {
      await page.keyboard.press('Tab');
      await page.waitForTimeout(150);
      await covered(`Tab ${i}`);
    }
  });
});

test.describe('改期表面在 360 與 390 不溢位', () => {
  for (const width of [360, 390] as const) {
    test(`/staff 改期表單在 ${width}px 不產生水平捲軸`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await openStaffRescheduleForm(page);
      expect(
        await pageOverflow(page),
        `/staff 改期表單 @ ${width}px`
      ).toBeLessThanOrEqual(1);
    });

    test(`/booking 自助改期在 ${width}px 不產生水平捲軸`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await openPatientRescheduleControls(page);
      await expect(
        page.getByRole('heading', { name: '查詢／取消回診' })
      ).toBeVisible();
      expect(
        await pageOverflow(page),
        `/booking 自助改期 @ ${width}px`
      ).toBeLessThanOrEqual(1);
    });
  }
});

test.describe('患者預約頁手機版', () => {
  test.use({ viewport: PHONE });

  // 頁首先前把品牌、健保標章、主題選單、環境徽章各排一列，佔掉 260px；
  // 患者要捲到螢幕 80% 的位置才看得到第一個問題。
  test('頁首不得把第一個問題推到首屏之外', async ({ page }) => {
    await page.goto(BOOKING_ROUTE);
    await expect(page.locator('[data-booking-type="initial"]')).toBeVisible();

    const viewportHeight = page.viewportSize()?.height ?? 812;
    const headerHeight = await page
      .locator('.patient-header')
      .evaluate((el) => el.getBoundingClientRect().height);
    // 上限 28% → 30%（2026-07-27 併站）→ **25%（2026-07-27 P13）**。
    //
    // 併站時導覽獨佔一列、環境徽章再一列，實測 235px（29%），門檻因此暫時放到
    // 30%，並在註解裡記下「正確做法是改成漢堡選單」。P13 就是把那件事做掉：
    // 導覽收進帶文字標籤的漢堡按鈕（不是藏起來——展開後內容一個都沒少），
    // 徽章與漢堡併成同一列，於是那一整列 44px 回到了預約流程。
    //
    // 門檻跟著實作在**同一個變更**收緊，不是放著等下次順便。
    expect(headerHeight).toBeLessThan(viewportHeight * 0.25);

    // 真正重要的是「患者要捲多久才看得到第一個問題」。修好前 651px（螢幕的
    // 80%），修好後 592px（73%）。
    const contentTop = await page
      .locator('.booking-stepper')
      .evaluate((el) => el.getBoundingClientRect().top + window.scrollY);
    expect(contentTop).toBeLessThan(viewportHeight * 0.72);
  });

  test('320×568 頁首換列不得吃掉首屏，第一個操作仍可到達', async ({ page }) => {
    await page.setViewportSize(NARROW);
    await page.goto(BOOKING_ROUTE);
    const firstVisit = page.locator('[data-booking-type="initial"]');
    await expect(firstVisit).toBeVisible();
    const viewportHeight = page.viewportSize()?.height ?? 568;
    const headerHeight = await page
      .locator('.patient-header')
      .evaluate((el) => el.getBoundingClientRect().height);
    expect(headerHeight).toBeLessThan(viewportHeight * 0.25);
    await expect(page.locator('#patient-preview-warning')).toBeVisible();
    await expect(page.locator('#patient-status')).toBeVisible();
    await expect(page.locator('.booking-stepper strong')).toHaveCount(3);
    await firstVisit.scrollIntoViewIfNeeded();
    await expect(firstVisit).toBeInViewport();
    const box = await firstVisit.boundingBox();
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
    expect(await pageOverflow(page)).toBeLessThanOrEqual(1);
  });

  // 英文副標先前在 48rem 以下被 display:none 收掉，患者頁的品牌在手機上因此只剩
  // 中文——而患者頁正是對外的那一面。2026-10-19 起頁首的品牌是官網標誌圖，中英文
  // 名稱都在圖裡；這條改守「圖載到了、看得見、帶著中英文名稱、沒被擠掉」。
  test('頁首的品牌標誌在手機看得見、載入成功並帶著中英文名稱', async ({
    page
  }) => {
    await page.goto(BOOKING_ROUTE);
    const logo = page.locator('.patient-header .brand img');
    await expect(logo).toBeVisible();
    // 只釘品牌名，不釘完整句子：那是文案決定，這條要擋的是名稱整個消失。
    await expect(logo).toHaveAttribute('alt', /一森渼診所/);
    await expect(logo).toHaveAttribute('alt', /Beau Essence/);
    expect(
      await logo.evaluate((element: HTMLImageElement) => element.naturalWidth),
      '標誌沒有載入'
    ).toBeGreaterThan(0);

    const box = await logo.boundingBox();
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(32);
    expect(await pageOverflow(page)).toBeLessThanOrEqual(1);
  });

  // 2026-10-19：標誌連到官網（業主要求兩邊風格一致，出口只有頁首的標誌與「回官網」）。
  // 醫師頁與工作臺根路徑仍不得出現，也不得長出導覽或漢堡選單。
  test('booking 頁首只有官網出口，不暴露醫師或工作臺導覽', async ({ page }) => {
    await page.goto(BOOKING_ROUTE);
    await expect(page.locator('.patient-header .brand')).toHaveAttribute(
      'href',
      'https://www.beauessence.com.tw/'
    );
    await expect(page.locator('.patient-menu-button')).toHaveCount(0);
    await expect(page.locator('#patient-nav')).toHaveCount(0);
    await expect(
      page.locator('a[href="https://www.beauessence.com.tw/"]')
    ).toHaveCount(2);
    await expect(
      page.locator('.patient-header a[href="https://www.beauessence.com.tw/"]')
    ).toHaveCount(2);
    await expect(page.locator('a[href="/clinic/doctors"]')).toHaveCount(0);
    await expect(page.locator('a[href="/"]')).toHaveCount(0);
    expect(await pageOverflow(page)).toBeLessThanOrEqual(1);
  });

  // 2026-10-25：手機原本把「回官網」收掉，負責人要求補回。styles.css 在手機替頁首
  // 項目排了 order，沒排到的「回官網」一度跑到標誌前面，所以位置也要守。
  test('手機頁首的「回官網」看得見、排在標誌之後', async ({ page }) => {
    await page.goto(BOOKING_ROUTE);
    const link = page.locator('.patient-header .patient-site-link');
    await expect(link).toBeVisible();
    const logoBox = await page.locator('.patient-header .brand').boundingBox();
    const linkBox = await link.boundingBox();
    expect(linkBox?.x ?? 0).toBeGreaterThanOrEqual(
      (logoBox?.x ?? 0) + (logoBox?.width ?? 0) - 1
    );
    expect(linkBox?.height ?? 0).toBeGreaterThanOrEqual(44);
    expect(await pageOverflow(page)).toBeLessThanOrEqual(1);
  });

  // 「類型與項目」先前因為 overflow-wrap: anywhere 被排成「類型與項／目」，
  // 最後一個字自己一行。中文可以在任何字之間斷行，所以這不是邊界情況。
  test('步驟標籤不得把最後一個字擠到第二行', async ({ page }) => {
    await page.goto(BOOKING_ROUTE);
    const label = page.locator('.booking-stepper li.is-active strong');
    await expect(label).toBeVisible();

    const box = await label.boundingBox();
    expect(box?.height ?? 0).toBeLessThan(32);
  });

  // 成功結果頁把頁首收起來過一次：showBookingResult 沿用了 showStep(3) 留下的
  // data-booking-flow-step='3'，於是手機版「只留當下操作」的規則連結果頁一起命中，
  // 「查詢／取消回診」在 375px 消失，患者剛訂完就找不到取消入口。步驟二、三的
  // 斷言都停在步驟三，看不到這個狀態，所以補在這裡。
  test('成功結果頁在 375px 要把頁首與查詢入口交還給患者', async ({ page }) => {
    await page.goto(BOOKING_ROUTE);
    await page.locator('[data-booking-type="initial"]').click();
    await page.locator('#patient-services [data-service]').first().click();
    await page.locator('[data-patient-slot]').first().click();
    await expect(page.locator('#confirmation-heading')).toBeVisible();

    await page.locator('#patient-name').fill('合成測試患者');
    await page.locator('#patient-phone').fill('0912345678');
    await fillBirthDate(page, { month: '05', day: '20' });
    await chooseNationality(page);
    await page.locator('#privacy-consent').check();
    await page.locator('#synthetic-confirmation').check();
    await submitBooking(page);

    await expect(page.locator('body')).toHaveAttribute(
      'data-booking-flow-step',
      'result'
    );
    await expect(page.locator('.patient-header')).toBeVisible();
    await expect(page.locator('#booking-management-open')).toBeVisible();
    expect(await pageOverflow(page), 'result').toBeLessThanOrEqual(1);
  });

  test('三個步驟在 375px 都不產生水平捲軸', async ({ page }) => {
    await page.goto(BOOKING_ROUTE);
    expect(await pageOverflow(page), 'step 1').toBeLessThanOrEqual(1);

    await page.locator('[data-booking-type="initial"]').click();
    await page.locator('[data-service]').first().click();
    await expect(page.locator('[data-patient-slot]').first()).toBeVisible();
    await expect(page.locator('body')).toHaveAttribute(
      'data-booking-flow-step',
      '2'
    );
    await expect(page.locator('.patient-header')).toBeHidden();
    await expect(page.locator('.patient-announcement')).toBeHidden();
    await expect(page.locator('.booking-stepper')).toBeHidden();
    expect(await pageOverflow(page), 'step 2').toBeLessThanOrEqual(1);

    await page.locator('[data-patient-slot]').first().click();
    await expect(page.locator('#patient-name')).toBeVisible();
    await expect(page.locator('body')).toHaveAttribute(
      'data-booking-flow-step',
      '3'
    );
    await expect(page.locator('.patient-header')).toBeHidden();
    await expect(page.locator('.patient-announcement')).toBeHidden();
    await expect(page.locator('.booking-stepper')).toBeHidden();
    await expect(page.locator('.patient-contact-link')).toHaveCount(5);
    await expect(
      page.locator('.patient-contact-link', { hasText: '02-2577-1314' })
    ).toHaveAttribute('href', 'tel:+886225771314');
    const socialLinks = page.locator(
      '.patient-contact-socials .patient-contact-link'
    );
    expect(
      await socialLinks.evaluateAll((links) =>
        links.map((link) => link.getAttribute('aria-label'))
      )
    ).toEqual(['LINE', 'Instagram', 'Messenger', 'Facebook']);
    const socialBoxes = await socialLinks.evaluateAll((links) =>
      links.map((link) => {
        const box = link.getBoundingClientRect();
        return { height: box.height, width: box.width, x: box.x, y: box.y };
      })
    );
    expect(socialBoxes).toHaveLength(4);
    await expect(page.locator('.patient-contact-socials')).toHaveAttribute(
      'data-contact-layout',
      'icons'
    );
    // 只顯示圖示：連結內不得有文字，名稱靠 aria-label／title。
    await expect(socialLinks).toHaveText(['', '', '', '']);
    for (const box of socialBoxes) {
      expect(Math.abs(box.width - box.height)).toBeLessThan(2);
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBeGreaterThanOrEqual(44);
    }
    expect(Math.abs(socialBoxes[0].y - socialBoxes[3].y)).toBeLessThan(2);
    expect(await pageOverflow(page), 'step 3').toBeLessThanOrEqual(1);
  });

  test('必填星號緊跟欄名，資料欄位維持同寬', async ({ page }) => {
    await page.goto(BOOKING_ROUTE);
    await page.locator('[data-booking-type="initial"]').click();
    await page.locator('[data-service]').first().click();
    await page.locator('[data-patient-slot]').first().click();
    await expect(page.locator('#patient-name')).toBeVisible();

    // 只量**目前看得到的必填**身分欄位。表單自 2026-07-27 起還有選填的備註
    // （textarea）、標籤分組，以及一個平時收起來的護照欄——用
    // `:not(.consent-preview)` 會把它們一起撈進來，於是這條測試會因為「新增了一個
    // 選填欄位」而紅，卻與它要守的事（星號位置與各欄同寬）完全無關。
    // 生日（月日）與國籍（兩個單選鈕）都是 <fieldset>，不在這一組裡；它們有自己
    // 的欄寬規則。2026-09-22 起身分證欄已移除（BOOKING-MINIMIZATION-2026-09-22），
    // 剩下姓名與電話。
    const labels = page.locator(
      '.patient-form-section-fields > label:has(.required-mark):not([hidden])'
    );
    await expect(labels).toHaveCount(2);
    const labelRows = await labels.locator('.field-label').evaluateAll((rows) =>
      rows.map((row) => {
        const mark = row.querySelector('.required-mark');
        const box = row.getBoundingClientRect();
        const markBox = mark?.getBoundingClientRect();
        return {
          display: getComputedStyle(row).display,
          height: box.height,
          markY: markBox?.y ?? -1,
          rowY: box.y
        };
      })
    );
    for (const row of labelRows) {
      expect(row.display).toBe('flex');
      expect(row.height).toBeLessThan(32);
      expect(Math.abs(row.markY - row.rowY)).toBeLessThan(4);
    }

    const inputAndLabelWidths = await labels.evaluateAll((items) =>
      items.map((label) => {
        const input = label.querySelector('input');
        return {
          input: input?.getBoundingClientRect().width ?? 0,
          label: label.getBoundingClientRect().width
        };
      })
    );
    const inputWidths = inputAndLabelWidths.map((item) => item.input);
    expect(Math.max(...inputWidths) - Math.min(...inputWidths)).toBeLessThan(2);
    for (const widths of inputAndLabelWidths)
      expect(widths.input).toBeGreaterThan(widths.label - 2);
    expect(await pageOverflow(page)).toBeLessThanOrEqual(1);
  });
});

test.describe('患者預約頁在最窄的常見螢幕', () => {
  test.use({ viewport: NARROW });

  // 320px 是頁首最擠的寬度：標誌與「查詢／取消回診」都必須完整留在畫面內，而且
  // 不得把頁面推出水平捲軸（2026-10-19 前這裡守的是英文副標不消失）。
  test('320px 下頁首的標誌與查詢入口都完整在畫面內', async ({ page }) => {
    await page.goto(BOOKING_ROUTE);
    for (const selector of [
      '.patient-header .brand img',
      '#booking-management-open'
    ]) {
      const box = await page.locator(selector).boundingBox();
      expect(box, selector).not.toBeNull();
      expect(box?.x ?? -1, selector).toBeGreaterThanOrEqual(0);
      expect((box?.x ?? 0) + (box?.width ?? 0), selector).toBeLessThanOrEqual(
        320
      );
    }
    expect(await pageOverflow(page)).toBeLessThanOrEqual(1);
  });
});

// 2026-11-16：導覽分成「每日」「設定與管理」兩組，個管指派移進每日組，Tab 順序跟著 DOM。
const WORKSPACE_DESTINATIONS = [
  'overview',
  'appointments-section',
  'case-section',
  'schedule-section',
  'accounts-section',
  'communications-section',
  'audit-section',
  'business-section'
];

for (const width of [320, 360, 375, 390, 768]) {
  test(`Staff disclosure ${width}px exposes every native destination`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: width === 320 ? 568 : 900 });
    await login(page);
    const trigger = page.getByRole('button', {
      name: '工作區導覽',
      exact: true
    });
    const nav = page.getByRole('navigation', {
      name: '管理工作臺導覽',
      includeHidden: true
    });
    await expect(trigger).toHaveAttribute(
      'aria-controls',
      'workspace-navigation'
    );
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect((await trigger.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await page.locator('.topbar-tools > summary').focus();
    await page.keyboard.press('Tab');
    await expect(trigger).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await expect(nav.locator('a')).toHaveCount(9);
    for (const id of WORKSPACE_DESTINATIONS) {
      const link = nav.locator(`a[href="#${id}"]`);
      await page.keyboard.press('Tab');
      await expect(link).toBeFocused();
      await expect(link).toBeInViewport();
      const box = await link.boundingBox();
      expect(box!.height).toBeGreaterThanOrEqual(44);
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(width);
      expect(
        await link.evaluate((el) => el.scrollWidth - el.clientWidth)
      ).toBeLessThanOrEqual(1);
      if (id === 'case-section') {
        // 「日曆審核」是整頁連結（不在 WORKSPACE_DESTINATIONS），緊接在個管指派之後。
        const calendarLink = nav.locator('a[href="/staff?calendarPilot=1"]');
        await page.keyboard.press('Tab');
        await expect(calendarLink).toBeFocused();
        await expect(calendarLink).toBeInViewport();
        const calendarBox = await calendarLink.boundingBox();
        expect(calendarBox!.height).toBeGreaterThanOrEqual(44);
        expect(calendarBox!.x).toBeGreaterThanOrEqual(0);
        expect(calendarBox!.x + calendarBox!.width).toBeLessThanOrEqual(width);
      }
    }
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    for (const id of WORKSPACE_DESTINATIONS.slice(1).concat('overview')) {
      await trigger.click();
      const link = nav.locator(`a[href="#${id}"]`);
      await link.focus();
      await page.keyboard.press('Enter');
      await expect(page).toHaveURL(new RegExp(`#${id}$`));
      await expect(link).toHaveAttribute('aria-current', 'page');
      await expect(link).toHaveClass(/is-active/);
      const panel = page.locator(`#${id}`);
      await expect(panel).toBeVisible();
      const headingId = await panel.getAttribute('aria-labelledby');
      await expect(page.locator(`#${headingId}`)).toBeFocused();
      await expect(trigger).toHaveAttribute('aria-expanded', 'false');
      expect(await pageOverflow(page)).toBeLessThanOrEqual(1);
    }
  });
}

test('Staff disclosure preserves deep links, refresh and browser history', async ({
  page
}) => {
  await page.setViewportSize(NARROW);
  await login(page);
  await page.goto('/staff#audit-section');
  const trigger = page.getByRole('button', { name: '工作區導覽', exact: true });
  const assertCurrent = async (id: string) => {
    const panel = page.locator(`#${id}`);
    await expect(panel).toBeVisible();
    await expect(
      page.locator(`[data-workspace-nav][href="#${id}"]`)
    ).toHaveAttribute('aria-current', 'page');
    await expect(
      page.locator(`#${await panel.getAttribute('aria-labelledby')}`)
    ).toBeFocused();
  };
  await assertCurrent('audit-section');
  await page.reload();
  await assertCurrent('audit-section');
  await trigger.click();
  await page.locator('[data-workspace-nav][href="#schedule-section"]').click();
  await assertCurrent('schedule-section');
  await page.goBack();
  await assertCurrent('audit-section');
  await page.goForward();
  await assertCurrent('schedule-section');
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
});

test('Staff disclosure preserves permission redirects', async ({ page }) => {
  await page.setViewportSize(NARROW);
  await login(page, 'front');
  for (const id of [
    'schedule-section',
    'accounts-section',
    'communications-section',
    'audit-section'
  ]) {
    await page.goto(`/staff#${id}`);
    await expect(page).toHaveURL(/#overview$/);
    await expect(page.locator('#overview')).toBeVisible();
    await expect(
      page.locator('[data-workspace-nav][href="#overview"]')
    ).toHaveAttribute('aria-current', 'page');
    await page.getByRole('button', { name: '工作區導覽', exact: true }).click();
    await expect(
      page.locator(`[data-workspace-nav][href="#${id}"]`)
    ).toBeHidden();
    await expect(
      page.locator('[data-workspace-nav][href="#overview"]')
    ).toBeVisible();
  }
});

for (const blurBeforeMedia of [false, true]) {
  test(`Staff disclosure keeps focus reachable across tablet and rail boundaries (${blurBeforeMedia ? 'blur-before-media' : 'native'})`, async ({
    page
  }) => {
    if (blurBeforeMedia) {
      // Chromium can blur a CSS-hidden trigger before delivering the media event.
      // Force that ordering as well as testing the browser's native ordering.
      await page.addInitScript(() => {
        window
          .matchMedia('(max-width: 48rem)')
          .addEventListener('change', (event) => {
            if (!event.matches)
              document
                .querySelector<HTMLElement>('.workspace-nav-toggle')
                ?.blur();
          });
      });
    }
    await page.setViewportSize({ width: 768, height: 900 });
    await login(page);
    const trigger = page.getByRole('button', {
      name: '工作區導覽',
      exact: true
    });
    await trigger.focus();
    await expect(trigger).toBeFocused();
    await page.setViewportSize({ width: 1024, height: 900 });
    const active = page.locator('[data-workspace-nav][aria-current="page"]');
    await expect(active).toBeFocused();
    await expect(active).toBeVisible();
    await expect(trigger).toBeHidden();
    await page.setViewportSize({ width: 768, height: 900 });
    await expect(trigger).toBeFocused();
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await page.keyboard.press('Space');
    await page.keyboard.press('Tab');
    await expect(active).toBeFocused();
    const heading = page.locator('#overview-heading');
    await heading.focus();
    await page.setViewportSize({ width: 1024, height: 900 });
    await expect(heading).toBeFocused();
  });
}

test.describe('internal-test booking on a phone', () => {
  test.use({ viewport: PHONE });

  async function failClosedV1(page: Page, allowReads = false): Promise<void> {
    await page.route('**/v1/**', async (route) => {
      if (allowReads && route.request().method() === 'GET') {
        const replies: Record<string, unknown> = {
          '/v1/slots': { slots: [] },
          '/v1/bookings': { appointments: [] },
          '/v1/schedule': {
            publishedVersion: 1,
            publishedAt: '2030-01-01T00:00:00.000Z',
            schedule: initialState().schedule
          }
        };
        const reply = replies[new URL(route.request().url()).pathname];
        if (reply !== undefined) {
          await route.fulfill({ json: reply });
          return;
        }
      }
      await route.fulfill({
        status: 404,
        json: { error: { code: 'NOT_FOUND' } }
      });
    });
  }

  test('opt-in /booking labels INTERNAL TEST and does not overflow', async ({
    page
  }) => {
    await failClosedV1(page);
    await page.goto('/booking?internalTestBooking=1');
    await page.evaluate(() => window.localStorage.clear());
    await page.reload();

    await expect(
      page.locator('.patient-notice .environment-badge')
    ).toContainText('INTERNAL TEST');
    await expect(page.locator('#patient-env-boundary')).toHaveText(
      '內部測試路由 · 非正式上線'
    );
    expect(await pageOverflow(page)).toBeLessThanOrEqual(1);
  });

  test('opt-in /staff labels 內部測試 and does not overflow', async ({
    page
  }) => {
    await failClosedV1(page, true);
    await login(page, 'admin', {
      fresh: true,
      path: '/staff?internalTestBooking=1'
    });
    await expect(page.locator('#environment-label')).toHaveText('內部測試');
    expect(await pageOverflow(page)).toBeLessThanOrEqual(1);
  });
});
