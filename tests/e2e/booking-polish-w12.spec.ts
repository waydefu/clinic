import { expect, test, type Page } from '@playwright/test';

import { createPatientInitialBooking } from './support/patient';

// W12 booking-page polish (F-W12-22/23/30 + reduced-motion result heading).
// Synthetic values only.

const THEMES = ['light', 'warm', 'dark'] as const;
const WIDTHS = [320, 390, 600] as const;

async function applyTheme(page: Page, theme: string) {
  await page.goto('/booking');
  await page.evaluate(
    (value) => window.localStorage.setItem('beauessence_theme', value),
    theme
  );
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
}

/** Contrast of an element's text colour against the first opaque ancestor background. */
async function hintContrast(page: Page, selector: string): Promise<number> {
  return page.evaluate((sel) => {
    const parse = (value: string) =>
      (value.match(/[\d.]+/g) ?? []).map(Number) as number[];
    const lum = ([r, g, b]: number[]) => {
      const ch = (v: number) => {
        const c = v / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
    };
    const el = document.querySelector(sel) as HTMLElement;
    const style = getComputedStyle(el);
    const fg = parse(style.color);
    const alpha = Number(style.opacity);
    let node: HTMLElement | null = el;
    let bg = [255, 255, 255];
    while (node !== null) {
      const c = parse(getComputedStyle(node).backgroundColor);
      if (c.length >= 3 && (c[3] ?? 1) === 1) {
        bg = c;
        break;
      }
      node = node.parentElement;
    }
    const mixed = fg.slice(0, 3).map((v, i) => v * alpha + bg[i] * (1 - alpha));
    const [hi, lo] = [lum(mixed), lum(bg)].sort((a, b) => b - a);
    return (hi + 0.05) / (lo + 0.05);
  }, selector);
}

for (const theme of THEMES) {
  test(`F-W12-23: hint text contrast >= 4.5 (${theme})`, async ({ page }) => {
    await applyTheme(page, theme);
    for (const selector of ['#patient-test-note', '#patient-note-hint']) {
      expect(
        await hintContrast(page, selector),
        selector
      ).toBeGreaterThanOrEqual(4.5);
    }
  });
}

for (const width of WIDTHS) {
  test(`F-W12-22: footer hours range stays on one line at ${width}px`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/booking');
    const ranges = page.locator('#patient-hours-footer .hours-range');
    await expect(ranges.first()).toBeVisible();
    for (const range of await ranges.all()) {
      const { height, lineHeight } = await range.evaluate((el) => ({
        height: el.getBoundingClientRect().height,
        lineHeight: parseFloat(getComputedStyle(el).lineHeight)
      }));
      expect(height).toBeLessThan(lineHeight * 1.5);
    }
  });
}

test('F-W12-30: non-selected slot chips share one border width; dark footer has a divider', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await applyTheme(page, 'dark');
  await expect(page.locator('.patient-footer')).toHaveCSS(
    'border-top-width',
    '1px'
  );
  await page.locator('[data-booking-type="initial"]').click();
  await page.locator('#patient-services [data-service]').first().click();
  const chips = page.locator('[data-patient-slot]:not(.is-selected)');
  await expect(chips.first()).toBeVisible();
  const widths = await chips.evaluateAll((els) =>
    els.map((el) => getComputedStyle(el).borderTopWidth)
  );
  expect(new Set(widths).size).toBe(1);
});

test('reduced motion: result heading is not covered by the header', async ({
  page
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto('/booking');
  await createPatientInitialBooking(page, {
    name: '測試患者',
    phone: '0912000000',
    birth: { month: '3', day: '15' }
  });
  const heading = page.locator('#booking-complete-heading');
  await expect(heading).toBeVisible();
  await expect
    .poll(async () =>
      page.evaluate(() => {
        const header = document.querySelector('.patient-header');
        const h = document.getElementById('booking-complete-heading');
        const headerBottom =
          header !== null &&
          getComputedStyle(header).position === 'sticky' &&
          header.getBoundingClientRect().height > 0
            ? header.getBoundingClientRect().bottom
            : 0;
        return (h?.getBoundingClientRect().top ?? -1) - headerBottom;
      })
    )
    .toBeGreaterThanOrEqual(0);
});
