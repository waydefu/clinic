import type { Page } from '@playwright/test';
import { expect, test } from './support/test';

import { PERMISSIONS } from '../../apps/web/public/modules/constants.js';
import { permissionsFor } from '../../apps/web/public/modules/permissions.js';
import { ROLES } from '../../apps/web/public/vendor/domain/roles.js';

import {
  CALENDAR_NOTICE_LISTS,
  openCorrection
} from './support/calendar-review.js';
import {
  clickDelete,
  chooseCalendarSlot,
  createBooking,
  login,
  openBooked,
  openCard,
  showPanel,
  suppressDailyNotice
} from './support/workbench.js';

// 三個主題必須真的覆蓋整個頁面。
//
// 這個測試的存在是因為一個實際發生過的缺陷：hero 漸層、公告帶、頁尾與環境標籤
// 的顏色是寫死的深綠，完全不隨主題變。切到護眼或深色時，版面上最大的一塊維持
// 原樣——主題只換了一半，而且沒有任何自動化把關會發現，因為對比一直是過的。
//
// 所以這裡不只驗「對比有沒有過」，還驗「換主題之後顏色有沒有真的變」。前者
// 那個缺陷是通過的，後者才抓得到。

type Rgb = { r: number; g: number; b: number };

const THEMES = ['light', 'warm', 'dark'] as const;

test.describe('預設主題與顯式偏好', () => {
  // 2026-10-19（業主「官網與預約頁風格要相同」）：預約頁的預設改為 light，由
  // <html data-default-theme="light"> 宣告；2026-12-17 工作臺改版也宣告 light。
  // 隱私權政策與 404 沒有宣告，仍是 warm。兩半都要釘：只釘其中一邊，另一邊被連帶
  // 改掉也不會有人發現。
  test('fresh browser：預約頁與工作臺預設 light，其餘 active surfaces 維持 warm', async ({
    page
  }) => {
    await page.goto('/booking');
    await page.evaluate(() =>
      window.localStorage.removeItem('beauessence_theme')
    );

    for (const [url, theme] of [
      ['/staff', 'light'],
      ['/booking', 'light'],
      ['/privacy', 'warm'],
      ['/404.html', 'warm']
    ]) {
      await page.goto(url);
      await expect(page.locator('html'), url).toHaveAttribute(
        'data-theme',
        theme
      );
    }
  });

  test('使用者存過的偏好永遠優先於頁面預設', async ({ page }) => {
    await page.goto('/booking');
    await page.evaluate(() =>
      window.localStorage.setItem('beauessence_theme', 'warm')
    );
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'warm');
    await expect(page.locator('#theme-picker')).toHaveValue('warm');
  });

  test('light、dark 與 auto 都可顯式選取並在重新載入後保留', async ({
    page
  }) => {
    await page.goto('/booking');
    await page.evaluate(() =>
      window.localStorage.removeItem('beauessence_theme')
    );
    await page.reload();

    const picker = page.locator('#theme-picker');
    await expect(picker).toHaveValue('light');

    for (const preference of ['dark', 'warm', 'auto', 'light']) {
      await picker.selectOption(preference);
      await page.reload();
      await expect(page.locator('#theme-picker')).toHaveValue(preference);
      await expect
        .poll(() =>
          page.evaluate(() => window.localStorage.getItem('beauessence_theme'))
        )
        .toBe(preference);
    }
  });

  test('另一個 shared-theme surface respect a saved explicit preference', async ({
    page
  }) => {
    await page.goto('/booking');
    await page.locator('#theme-picker').selectOption('dark');
    await page.goto('/staff');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  });
});

function parseRgb(value: string): Rgb {
  const parts = value.match(/[\d.]+/g);
  if (parts === null) throw new Error(`無法解析顏色：${value}`);
  return { r: Number(parts[0]), g: Number(parts[1]), b: Number(parts[2]) };
}

function relativeLuminance({ r, g, b }: Rgb): number {
  const channel = (raw: number) => {
    const v = raw / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrast(foreground: string, background: string): number {
  const a = relativeLuminance(parseRgb(foreground));
  const b = relativeLuminance(parseRgb(background));
  const [hi, lo] = a > b ? [a, b] : [b, a];
  return (hi + 0.05) / (lo + 0.05);
}

/** theme.js 在首次繪製前讀這個鍵，所以要先寫入再重新載入。 */
async function applyTheme(page: Page, url: string, theme: string) {
  await page.goto(url);
  await page.evaluate(
    (value) => window.localStorage.setItem('beauessence_theme', value),
    theme
  );
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
}

async function paintedStyle(page: Page, selector: string) {
  return page.locator(selector).evaluate((element) => {
    const style = window.getComputedStyle(element);
    return { background: style.backgroundColor, color: style.color };
  });
}

test.describe('三個主題', () => {
  test('患者頁的深底區塊會隨主題改變，且維持 AA 對比', async ({ page }) => {
    const footers = new Map<string, string>();

    for (const theme of THEMES) {
      await applyTheme(page, '/booking', theme);
      const footer = await paintedStyle(page, '.patient-footer');
      footers.set(theme, footer.background);

      expect(
        contrast(footer.color, footer.background),
        `${theme} 頁尾文字對比`
      ).toBeGreaterThanOrEqual(4.5);
    }

    // 三個主題必須產生三種不同的深底——相同就代表顏色又被寫死了。
    const painted = [...footers]
      .map(([theme, background]) => `${theme}=${background}`)
      .join(', ');
    expect(new Set(footers.values()).size, `實際值：${painted}`).toBe(3);
  });

  test('工作臺側欄的淡彩底會隨主題改變', async ({ page }) => {
    const sidebars = new Map<string, string>();

    for (const theme of THEMES) {
      await applyTheme(page, '/staff', theme);
      // 側欄是淡彩漸層（background-image），三個主題各有一組色。
      const background = await page
        .locator('.topbar')
        .evaluate(
          (element) => window.getComputedStyle(element).backgroundImage
        );
      sidebars.set(theme, background);
      expect(background).toContain('linear-gradient');
    }

    const painted = [...sidebars]
      .map(([theme, gradient]) => `${theme}=${gradient}`)
      .join(' | ');
    expect(new Set(sidebars.values()).size, `實際值：${painted}`).toBe(3);
  });

  test('品牌標誌與健保標章都真的載入了', async ({ page }) => {
    await applyTheme(page, '/booking', 'light');

    // `complete` 對載入失敗的圖片一樣是 true——naturalWidth 才分得出「載到了」
    // 與「路徑壞掉，瀏覽器安靜地放棄了」。後者在版面上只是少一塊，很容易出貨。
    // 健保標章第一步在標題帶的資訊卡裡（48rem 以下不顯示）、頁尾另有一枚（延遲載入）；
    // 視窗 1280 寬，量資訊卡那一枚。
    for (const selector of [
      '.patient-header .brand img',
      '.booking-facts .patient-credentials img'
    ]) {
      const natural = await page
        .locator(selector)
        .evaluate((element: HTMLImageElement) => element.naturalWidth);
      expect(natural, `${selector} 沒有載入`).toBeGreaterThan(0);
    }
  });

  test('品牌標誌在深色主題下會提亮', async ({ page }) => {
    const filterFor = async (theme: string) => {
      await applyTheme(page, '/booking', theme);
      return page
        .locator('.patient-header .brand img')
        .evaluate((element) => window.getComputedStyle(element).filter);
    };

    // 標誌是中明度的鼠尾草綠線稿。淺色與護眼底下不動它；深色底下若不提亮就會
    // 沉進背景——那不會被對比檢查抓到，因為標誌不是文字。
    expect(await filterFor('light')).toBe('none');
    expect(await filterFor('warm')).toBe('none');
    expect(await filterFor('dark')).not.toBe('none');
  });

  test('深色主題的深底不會比內容卡片還亮', async ({ page }) => {
    await applyTheme(page, '/booking', 'dark');

    const luminanceOfToken = (token: string) =>
      page.locator('body').evaluate((element, name) => {
        const value = window
          .getComputedStyle(element)
          .getPropertyValue(name)
          .trim()
          .replace('#', '');
        return [0, 2, 4].map((offset) =>
          parseInt(value.slice(offset, offset + 2), 16)
        );
      }, token);

    const [canvas, surface] = await Promise.all([
      luminanceOfToken('--canvas'),
      luminanceOfToken('--surface')
    ]);
    const footer = await paintedStyle(page, '.patient-footer');

    const toRgb = ([r, g, b]: number[]) => ({ r, g, b });
    const canvasLuminance = relativeLuminance(toRgb(canvas));
    const surfaceLuminance = relativeLuminance(toRgb(surface));
    const footerLuminance = relativeLuminance(parseRgb(footer.background));

    // 深色介面用亮度分層：畫布最暗、內容卡片最亮。這些裝飾性的深底必須落在
    // 兩者之間——比畫布亮才有「浮起來」的層次，但不可以亮過真正的內容，
    // 否則頁尾與 hero 會比預約卡片更搶眼。
    expect(footerLuminance).toBeGreaterThan(canvasLuminance);
    expect(footerLuminance).toBeLessThan(surfaceLuminance);
  });
});

// 階段 5：品牌層。這一組驗的是三條**最容易安靜壞掉**的界線。
test.describe('品牌層（香檳金與系統字體）', () => {
  test('一個字型檔都不下載，字型請求為零', async ({ page }) => {
    const fontRequests: string[] = [];
    page.on('request', (request) => {
      const url = request.url();
      if (
        request.resourceType() === 'font' ||
        /\.(woff2?|ttf|otf)(\?|$)/i.test(url) ||
        /fonts\.(googleapis|gstatic)\.com|use\.typekit\.net/i.test(url)
      )
        fontRequests.push(url);
    });

    for (const url of ['/booking', '/staff']) {
      await page.goto(url);
      await page.waitForLoadState('networkidle');
    }

    // 負責人 2026-07-25 拍板：不載入任何中文字型，預算永遠 0 KiB。
    expect(
      fontRequests,
      `不應有任何字型請求：${fontRequests.join(', ')}`
    ).toHaveLength(0);

    // 標記裡也不該出現為字型而設的 preload／preconnect。
    const fontHints = await page
      .locator('link[rel="preload"][as="font"], link[rel="preconnect"]')
      .count();
    expect(fontHints).toBe(0);
  });

  // web-css-15（art-layout-standard.md 第 9 節裁決 3）：漢字的標題不用負字距，標籤不
  // 拉開。預約頁的大標題與面板標題用 --tracking-wide，標準容許 0 到 +0.02em。
  test('中文標題字距在 0 到 0.02em，工作臺的標題與標籤是 0', async ({
    page
  }) => {
    const spacing = (selector: string) =>
      page.locator(selector).evaluateAll((nodes) =>
        nodes
          .filter((node) => /\p{Script=Han}/u.test(node.textContent ?? ''))
          .map((node) => ({
            text: node.textContent?.trim().slice(0, 12),
            em:
              (parseFloat(getComputedStyle(node).letterSpacing) || 0) /
              parseFloat(getComputedStyle(node).fontSize)
          }))
      );
    await page.goto('/booking');
    const booking = await spacing('h1, h2, h3');
    expect(booking.length).toBeGreaterThan(5);
    expect(booking.filter(({ em }) => em < 0 || em > 0.0201)).toEqual([]);
    const footer = await spacing('.booking-footer h2');
    expect(footer.length).toBeGreaterThan(0);
    expect(footer.filter(({ em }) => em !== 0)).toEqual([]);

    await login(page);
    const workbench = await spacing('h1, h2, h3, legend, th, .result-summary');
    expect(workbench.length).toBeGreaterThan(10);
    expect(workbench.filter(({ em }) => em !== 0)).toEqual([]);
  });

  test('香檳金三個主題各自不同，且預約頁標題對底色維持 AA 對比', async ({
    page
  }) => {
    const seen = new Map<string, string>();

    for (const theme of THEMES) {
      await applyTheme(page, '/booking', theme);

      const token = await page
        .locator('body')
        .evaluate((element) =>
          window
            .getComputedStyle(element)
            .getPropertyValue('--brand-metallic-text')
            .trim()
        );
      seen.set(theme, token);

      // 預約頁已沒有英文眉題；標題帶上的字改量標題本身對實際底色過 AA。金色 token
      // 在三個主題各不相同，由下面的斷言守住。
      const title = await paintedStyle(page, '.patient-hero h1');

      // The redesigned hero is unboxed. Resolve the opaque painted ancestor
      // rather than mistaking a transparent background for black.
      const background = await page
        .locator('.patient-hero')
        .evaluate((element) => {
          for (
            let current: Element | null = element;
            current;
            current = current.parentElement
          ) {
            const style = getComputedStyle(current);
            if (style.backgroundImage !== 'none')
              throw new Error(
                'Measure gradient stops before adding an image background'
              );
            const parts = style.backgroundColor.match(/[\d.]+/g) ?? [];
            if (
              parts.length === 3 ||
              (parts.length === 4 && Number(parts[3]) === 1)
            )
              return style.backgroundColor;
          }
          throw new Error('No opaque hero background found');
        });
      expect(
        contrast(title.color, background),
        `${theme} 標題對實際底色`
      ).toBeGreaterThanOrEqual(4.5);
    }

    // 三個主題必須是三個不同的金——直接沿用淺色值在深色底上只有 2.5:1。
    const painted = [...seen]
      .map(([theme, gold]) => `${theme}=${gold}`)
      .join(', ');
    expect(new Set(seen.values()).size, `三主題的金色重複了：${painted}`).toBe(
      3
    );
  });

  test('香檳金不得出現在狀態或互動元件上', async ({ page }) => {
    await applyTheme(page, '/booking', 'light');

    const leaked = await page.evaluate(() => {
      const root = window.getComputedStyle(document.documentElement);
      const gold = [
        '--brand-metallic-text',
        '--brand-metallic-line',
        '--brand-metallic-on-inverse',
        '--brand-metallic-surface'
      ].map((t) => root.getPropertyValue(t).trim().toLowerCase());
      const toHex = (value: string) => {
        const parts = value.match(/[\d.]+/g);
        return parts === null
          ? value
          : `#${parts
              .slice(0, 3)
              .map((p) => Math.round(Number(p)).toString(16).padStart(2, '0'))
              .join('')}`;
      };
      // 這些元件一旦帶上金色，金色就從裝飾變成了狀態。
      const guarded =
        'button, .button, a[href], input, .status-chip, .booking-stepper li';
      const hits: string[] = [];
      for (const element of document.querySelectorAll(guarded)) {
        const style = window.getComputedStyle(element);
        for (const property of ['color', 'backgroundColor', 'borderTopColor'])
          if (gold.includes(toHex(style[property as 'color'])))
            hits.push(
              `${element.tagName.toLowerCase()}.${String(element.className).trim().split(/\s+/)[0]} [${property}]`
            );
      }
      return hits;
    });

    expect(
      leaked,
      `香檳金洩漏到互動或狀態元件：${leaked.join(', ')}`
    ).toHaveLength(0);
  });
});

// 階段 6：Motion System。
//
// 風格是 IBM Carbon 所謂的 **productive**——快、克制、不 overshoot。這是資料密集
// 的營運工具，櫃台整天在掃描表格，任何彈跳都會拖慢視線。動效**只用來解釋狀態
// 變化**，不做裝飾。
test.describe('動效系統', () => {
  test.describe('一般情況（未要求減少動效）', () => {
    test('處置後那一列會閃一下，讓人知道剛才動的是哪一筆', async ({ page }) => {
      // 用 emulateMedia 明確設定，不靠 test.use()——實測後者在這個設定檔下
      // **沒有生效**（頁面裡量到的 matchMedia 仍是 false），測試會因此驗錯前提。
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await suppressDailyNotice(page);
      await applyTheme(page, '/staff', 'light');
      await page.locator('#login-account').fill('admin');
      await page.locator('#login-password').fill('beauessence-admin');
      await page.locator('#login-view button[type="submit"]').click();
      await expect(page.locator('#logout')).toBeVisible();

      await page.goto('/staff#booking-section');
      await page.locator('#booking-name').fill('動效測試');
      await page.locator('#booking-phone').fill('0912345678');
      await page.locator('#booking-birth-month').fill('05');
      await page.locator('#booking-birth-day').fill('20');
      await page.locator('#booking-nationality [value="domestic"]').check();
      await page
        .locator('#booking-notice-channel [value="front_desk"]')
        .check();
      await page.locator('#booking-kind [value="initial"]').check();
      // 療程自 2026-07-27 起可複選，且至少要一項（W5）。
      await page.locator('#booking-items [data-booking-item]').first().check();
      await chooseCalendarSlot(page.locator('#slots'));
      await page.locator('#booking-form button[type="submit"]').click();
      await openBooked(page, '動效測試');
      await page.locator('#appointment-status-filter').selectOption('all');

      const row = page.locator('.appt-row').first();
      // 這段先前壞過：選擇器與標記脫節，動畫再也沒播過，而且不會報錯。列現在是
      // `.appt-row`，動畫掛在列自己身上。
      const animations = await row.evaluate((element) => {
        element.classList.add('is-flash');
        return element.getAnimations().map((animation) => ({
          name: (animation as CSSAnimation).animationName,
          duration: Number(animation.effect?.getTiming().duration ?? 0)
        }));
      });

      expect(
        animations.map((animation) => animation.name),
        '列變更提示沒有播放——選擇器可能又跟標記脫節了'
      ).toContain('appt-flash');
      // 停留要夠久才看得到；與 admin-bootstrap.js 移除 class 的計時器同值。
      expect(animations[0]?.duration).toBe(1600);
    });

    test('緩動一律來自 token，維持同一種個性', async ({ page }) => {
      await applyTheme(page, '/booking', 'light');
      const easings = await page.evaluate(() => {
        const found = new Set<string>();
        for (const sheet of document.styleSheets) {
          let rules: CSSRuleList;
          try {
            rules = sheet.cssRules;
          } catch {
            continue;
          }
          for (const rule of rules) {
            const style = (rule as CSSStyleRule).style;
            if (style === undefined) continue;
            for (const property of [
              'transitionTimingFunction',
              'animationTimingFunction'
            ]) {
              const value = style[property as 'transitionTimingFunction'];
              if (value !== undefined && value !== '') found.add(value);
            }
          }
        }
        return [...found];
      });

      // `ease`／`ease-in-out`／`linear` 是**另一套曲線**；混用會讓動效的個性不一致。
      // 系統只有 --ease-standard 與 --ease-decelerate 兩條。
      const literals = easings.filter((value) =>
        /^(ease|ease-in|ease-out|ease-in-out|linear)$/.test(value.trim())
      );
      expect(literals, `樣式表裡有寫死的緩動：${literals.join(', ')}`).toEqual(
        []
      );
    });
  });

  test.describe('要求減少動效時', () => {
    test('動效關掉，但「哪一列變了」這個資訊不能跟著消失', async ({ page }) => {
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await suppressDailyNotice(page);
      await applyTheme(page, '/staff', 'light');
      await page.locator('#login-account').fill('admin');
      await page.locator('#login-password').fill('beauessence-admin');
      await page.locator('#login-view button[type="submit"]').click();
      await expect(page.locator('#logout')).toBeVisible();

      await page.goto('/staff#booking-section');
      await page.locator('#booking-name').fill('動效測試');
      await page.locator('#booking-phone').fill('0912345678');
      await page.locator('#booking-birth-month').fill('05');
      await page.locator('#booking-birth-day').fill('20');
      await page.locator('#booking-nationality [value="domestic"]').check();
      await page
        .locator('#booking-notice-channel [value="front_desk"]')
        .check();
      await page.locator('#booking-kind [value="initial"]').check();
      // 療程自 2026-07-27 起可複選，且至少要一項（W5）。
      await page.locator('#booking-items [data-booking-item]').first().check();
      await chooseCalendarSlot(page.locator('#slots'));
      await page.locator('#booking-form button[type="submit"]').click();
      await openBooked(page, '動效測試');
      await page.locator('#appointment-status-filter').selectOption('all');

      // 工作臺自己那次提示（按「看這一筆」）到期時會收掉清單上所有列的，等它收完再加。
      await expect(page.locator('.appt-row.is-flash')).toHaveCount(0);
      await page
        .locator('.appt-row')
        .first()
        .evaluate((element) => element.classList.add('is-flash'));
      // 加上 class 之後要讓瀏覽器重算一次樣式再讀。在同一個 tick 裡讀
      // `backgroundColor` 會拿到還沒套用的值（`animation-name` 這種會即時反映、
      // 顏色卻不會），先前就是因此誤判成「reduced-motion 下沒有標示」。
      await page.waitForTimeout(120);

      const cellBackground = await page
        .locator('.appt-row')
        .first()
        .evaluate(
          (element) => window.getComputedStyle(element).backgroundColor
        );

      // 全域的 reduced-motion 規則把動畫壓成 0.01ms，等於看不到閃動。所以這裡改用
      // **靜態底色**——不會動，但「是這一列」仍然看得出來。
      expect(
        cellBackground,
        'reduced-motion 下那一列必須仍然有可見的標示'
      ).not.toBe('rgba(0, 0, 0, 0)');
    });
  });
});

// E2a：欄位邊框（1.4.11）、深色列內按鈕與危險鍵（1.4.3）、焦點框（1.4.11）。
// 三主題 × 三介面（/booking、/staff、/staff?calendarPilot=1），手機寬度 320／390／600，
// 工作臺另加 1024。主題用 data-theme 屬性直接切換（工作臺登入會清 localStorage）。

const WIDTHS = [320, 390, 600] as const;
const STAFF_WIDTHS = [...WIDTHS, 1024] as const;

type Measured = {
  color: string;
  background: string;
  parentBackground: string;
  border: string;
  outlineColor: string;
  outlineWidth: string;
};

/** 往上找第一個不透明的底色；找不到就當白底。 */
async function measure(page: Page, selector: string): Promise<Measured> {
  return page
    .locator(selector)
    .first()
    .evaluate((element) => {
      const opaque = (node: Element | null): string => {
        for (let n = node; n !== null; n = n.parentElement) {
          const value = window.getComputedStyle(n).backgroundColor;
          const alpha = value.match(/[\d.]+/g)?.[3];
          if (alpha === undefined || Number(alpha) > 0.95) {
            if (!value.startsWith('rgba(0, 0, 0, 0)')) return value;
          }
        }
        return 'rgb(255, 255, 255)';
      };
      const style = window.getComputedStyle(element);
      return {
        color: style.color,
        background: opaque(element),
        parentBackground: opaque(element.parentElement),
        border: style.borderTopColor,
        outlineColor: style.outlineColor,
        outlineWidth: style.outlineWidth
      };
    });
}

async function setTheme(page: Page, theme: string) {
  await page.evaluate(
    (value) => document.documentElement.setAttribute('data-theme', value),
    theme
  );
}

const calendarBookingRole = ROLES.map((role) => {
  const accountId = `e2e-role-${role}`;
  const permissions = permissionsFor({
    workspace: {
      authenticated: true,
      currentAccountId: accountId,
      accounts: [{ id: accountId, role, status: 'active' }]
    }
  });
  return { role, permissions };
})
  .filter(({ permissions }) => permissions.includes(PERMISSIONS.CREATE_BOOKING))
  .sort(
    (left, right) => left.permissions.length - right.permissions.length
  )[0]?.role;

async function mockCalendarPilot(
  page: Page,
  sessionRole: string | undefined = calendarBookingRole
) {
  await suppressDailyNotice(page);
  await page.addInitScript((role) => {
    sessionStorage.setItem('calPilotCsrf', 'csrf_test_token');
    sessionStorage.setItem('calPilotRole', role);
  }, sessionRole);
  await page.route('**/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const json: Record<string, unknown> | unknown[] =
      path === '/v1/calendar-session/me'
        ? { actorId: 'opaque_server_staff', actorRole: sessionRole }
        : path === '/v1/calendar-session/client-config'
          ? {
              apiKey: 'test-api-key',
              authDomain: 'example.invalid',
              projectId: 'test-project',
              appId: 'test-app-id'
            }
          : path === '/v1/calendar/status'
            ? {
                health: 'healthy',
                activeSource: null,
                lastSuccessfulSyncAt: null,
                nextScheduledSyncAt: null,
                pendingCandidateCount: 0,
                conflictCount: 0,
                expiresAt: '2030-09-30T00:00:00.000Z'
              }
            : path === '/v1/calendar/candidates'
              ? [
                  {
                    candidateId: 'candidate_invalid_001',
                    kind: 'invalid_format',
                    status: 'pending',
                    displayLabel: '格式需修正',
                    startsAt: null,
                    endsAt: null,
                    sourceVersion: 1,
                    expectedVersion: 0,
                    validationErrors: ['title_format_invalid'],
                    createdAt: '2026-08-31T04:00:00.000Z',
                    before: null
                  }
                ]
              : path === '/v1/calendar/synthetic-patients'
                ? [{ patientCode: 'A17' }]
                : path === '/v1/calendar/availability'
                  ? {
                      generatedAt: '2026-08-31T04:00:00.000Z',
                      sourceVersion: 1,
                      blocks: []
                    }
                  : CALENDAR_NOTICE_LISTS.test(path)
                    ? { items: [], truncated: false }
                    : [];
    await route.fulfill({ json });
  });
}

function expectField(m: Measured, label: string) {
  expect(
    contrast(m.border, m.background),
    `${label} 邊框對欄內底`
  ).toBeGreaterThanOrEqual(3);
  expect(
    contrast(m.border, m.parentBackground),
    `${label} 邊框對外圍底`
  ).toBeGreaterThanOrEqual(3);
}

function expectFocus(m: Measured, label: string) {
  expect(parseFloat(m.outlineWidth), `${label} 焦點框寬度`).toBeGreaterThan(0);
  expect(
    contrast(m.outlineColor, m.parentBackground),
    `${label} 焦點框對相鄰底色`
  ).toBeGreaterThanOrEqual(3);
}

async function focusByKeyboard(
  page: Page,
  selector: string
): Promise<Measured> {
  await page.keyboard.press('Shift'); // 讓程式focus 走 :focus-visible
  await page.locator(selector).first().focus();
  return measure(page, selector);
}

for (const theme of THEMES) {
  test.describe(`E2a 對比與焦點：${theme}`, () => {
    test('/booking：欄位邊框、危險鍵、焦點框', async ({ page }) => {
      await applyTheme(page, '/booking', theme);
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: 800 });
        for (const selector of [
          '#patient-name',
          '#patient-phone',
          '#patient-note'
        ])
          expectField(await measure(page, selector), `${width} ${selector}`);
        await page.evaluate(() => {
          const host = document.createElement('div');
          host.className = 'confirm-dialog';
          host.id = 'e2a-danger-host';
          host.innerHTML =
            '<button class="button button-danger" type="button">確認取消</button>';
          document.body.append(host);
        });
        const danger = await measure(page, '#e2a-danger-host .button-danger');
        expect(
          contrast(danger.color, danger.background),
          `${width} 確認取消`
        ).toBeGreaterThanOrEqual(4.5);
        await page.locator('#e2a-danger-host').evaluate((el) => el.remove());
        expectFocus(
          await focusByKeyboard(page, '[data-booking-type="initial"]'),
          `${width} 預約頁按鈕`
        );
        expectFocus(
          await focusByKeyboard(page, '.patient-footer a'),
          `${width} 頁尾連結（深底）`
        );
      }
    });

    test('/staff：欄位邊框、列內按鈕、重新整理鈕、焦點框', async ({ page }) => {
      await login(page);
      await createBooking(page);
      await page.goto('/staff#appointments-section');
      await page.locator('#appointment-status-filter').selectOption('all');
      await expect(
        page.locator('[data-appointment-card]').first()
      ).toBeVisible();
      // 月曆只在打開建立預約時才載入。
      await showPanel(page, 'booking-section');
      await expect(page.locator('#slots .sc-day').first()).toBeVisible();
      await setTheme(page, theme);
      await page.evaluate(() => {
        document
          .querySelector<HTMLElement>('#sync-line')
          ?.removeAttribute('hidden');
      });
      for (const width of STAFF_WIDTHS) {
        await page.setViewportSize({ width, height: 800 });
        // 建立預約與找預約是兩個面板，一次只有一個看得到：各量各的。
        await showPanel(page, 'booking-section');
        for (const selector of [
          '#booking-name',
          '#booking-phone',
          '#booking-nationality .tag-option'
        ])
          expectField(await measure(page, selector), `${width} ${selector}`);
        // 可約的日子是淡綠底、淡框加粗字：量字和底色。
        const day = await measure(page, '#slots .sc-day:not(.is-empty)');
        expect(
          contrast(day.color, day.background),
          `${width} 可約的日子`
        ).toBeGreaterThanOrEqual(4.5);
        await showPanel(page, 'appointments-section');
        for (const selector of [
          '#appointment-search',
          '#appointment-status-filter'
        ])
          expectField(await measure(page, selector), `${width} ${selector}`);
        // 找預約：列上的「打開」，展開後卡片裡的「到診」。
        await openCard(page.locator('[data-appointment-card]').first());
        const arrivalSelector = '[data-appointment-action="arrive"]';
        for (const selector of [
          arrivalSelector,
          'button.appt-open',
          '#sync-refresh'
        ]) {
          const m = await measure(page, selector);
          expect(
            contrast(m.color, m.background),
            `${width} ${selector}`
          ).toBeGreaterThanOrEqual(4.5);
        }
        const arrival = page.locator(arrivalSelector).first();
        await arrival.scrollIntoViewIfNeeded();
        await arrival.hover();
        const hover = await measure(page, arrivalSelector);
        expect(
          contrast(hover.color, hover.background),
          `${width} 到診 :hover`
        ).toBeGreaterThanOrEqual(4.5);
        expectFocus(
          await focusByKeyboard(page, arrivalSelector),
          `${width} 到診`
        );
        expectFocus(
          await focusByKeyboard(page, 'button.appt-open'),
          `${width} 打開`
        );
        // 淡彩漸層底的側欄／頂列內的可聚焦元素：焦點框對該底色要 >=3:1。
        for (const selector of ['#nav-bell', '.workspace-nav a.is-active'])
          expectFocus(
            await focusByKeyboard(page, selector),
            `${width} 外框 ${selector}`
          );
      }
    });

    test('/staff?calendarPilot=1：欄位邊框與焦點框', async ({ page }) => {
      await mockCalendarPilot(page);
      await applyTheme(page, '/staff?calendarPilot=1', theme);
      await expect(
        page.getByRole('heading', { name: '待確認的 Google 日曆變更' })
      ).toBeVisible();
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: 800 });
        // 篩選是一排膠囊按鈕：未選的那顆邊框對底色要看得出來。
        const chip = '[data-candidate-filter] .cp-chip[aria-pressed="false"]';
        expectField(await measure(page, chip), `${width} 篩選膠囊`);
        const field = await measure(page, chip);
        expect(
          parseFloat(
            await page
              .locator(chip)
              .first()
              .evaluate((el) => getComputedStyle(el).fontSize)
          ),
          `${width} 篩選膠囊字級`
        ).toBeGreaterThanOrEqual(16);
        // CAL-UI-2 A10：審核頁跟著主題，膠囊底色就是該主題的卡片底色（手機頁首是漸層，不能拿來比）。
        expect(field.background).toBe(
          await page.evaluate(() => {
            const probe = document.createElement('i');
            probe.style.background = 'var(--surface)';
            document.body.append(probe);
            const { backgroundColor } = getComputedStyle(probe);
            probe.remove();
            return backgroundColor;
          })
        );
        if (theme === 'dark')
          expect(field.background).not.toBe('rgb(255, 255, 255)');
        expectFocus(
          await focusByKeyboard(page, '[data-candidate-filter] .cp-chip'),
          `${width} 篩選膠囊`
        );
      }
    });

    // MAINTAINER-ROLE-2026-12-15：合成預約表單搬到維護者頁，欄位規則跟著搬。
    test('維護者頁：欄位邊框、字級與焦點框', async ({ page }) => {
      await mockCalendarPilot(page, 'system_admin');
      await applyTheme(page, '/staff?calendarPilot=1&view=maintainer', theme);
      await expect(
        page.getByRole('heading', { name: '建立合成預約' })
      ).toBeVisible();
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: 800 });
        const field = await measure(page, '.cp-form select');
        expectField(field, `${width} 合成預約欄位`);
        expect(
          parseFloat(
            await page
              .locator('.cp-form input, .cp-form select')
              .first()
              .evaluate((el) => getComputedStyle(el).fontSize)
          ),
          `${width} .cp-form 字級`
        ).toBeGreaterThanOrEqual(16);
        const label = await measure(page, '.cp-form label');
        expect(
          contrast(label.color, label.background),
          `${width} .cp-form label 文字`
        ).toBeGreaterThanOrEqual(4.5);
        expect(field.background).toBe(
          (await measure(page, '.cp-card')).background
        );
        expectFocus(
          await focusByKeyboard(page, '.cp-form select'),
          `${width} 合成預約下拉`
        );
      }
    });
  });
}

for (const theme of THEMES) {
  test.describe(`E2a 補強：${theme}`, () => {
    test('確認框（真的 showModal）的理由下拉邊框 >=3:1', async ({ page }) => {
      await login(page);
      await createBooking(page);
      await page.goto('/staff#appointments-section');
      await page.locator('#appointment-status-filter').selectOption('all');
      await setTheme(page, theme);
      const card = page.locator('[data-appointment-card]').first();
      await openCard(card);
      await clickDelete(card);
      const select = page.locator(
        'dialog.confirm-dialog[open] .confirm-dialog-reason select'
      );
      await expect(select).toBeVisible();
      expectField(
        await measure(page, '.confirm-dialog-reason select'),
        'confirm 理由下拉'
      );
    });

    test('審核頁跟著主題：頁面底色、標籤與篩選 >=4.5:1，對話框標題與欄位字級 >=16px', async ({
      page
    }) => {
      await mockCalendarPilot(page);
      await applyTheme(page, '/staff?calendarPilot=1', theme);
      await expect(
        page.getByRole('heading', { name: '待確認的 Google 日曆變更' })
      ).toBeVisible();
      // CAL-UI-2 A10：頁面底色就是該主題的畫布，不再寫死淺色。
      expect(
        await page
          .locator('.calendar-pilot-root')
          .evaluate((node) => getComputedStyle(node).backgroundColor)
      ).toBe(
        await page.evaluate(
          () => getComputedStyle(document.documentElement).backgroundColor
        )
      );
      for (const selector of ['.cp-chip']) {
        const m = await measure(page, selector);
        expect(
          contrast(m.color, m.background),
          `${selector} 文字`
        ).toBeGreaterThanOrEqual(4.5);
      }
      const dialog = await openCorrection(page);
      await expect(dialog).toBeVisible();
      const label = await measure(page, '.cp-correction .cp-form > label');
      expect(
        contrast(label.color, label.background),
        '.cp-correction .cp-form > label'
      ).toBeGreaterThanOrEqual(4.5);
      // 深色主題下對話框標題曾只有 1.41:1（對話框是暗底、標題沿用淺色字）。
      const title = await measure(page, '.cp-correction h2');
      expect(
        contrast(title.color, title.background),
        '.cp-correction h2'
      ).toBeGreaterThanOrEqual(4.5);
      const sizes = await dialog
        .locator('.cp-correction select, .cp-correction input')
        .evaluateAll((els) =>
          els.map((el) => ({
            name: el.getAttribute('name'),
            size: parseFloat(getComputedStyle(el).fontSize)
          }))
        );
      expect(sizes.length).toBeGreaterThan(0);
      for (const { name, size } of sizes)
        expect(size, `欄位 ${name} 字級`).toBeGreaterThanOrEqual(16);
    });
  });
}
