import type { Page } from '@playwright/test';
import { expect, test } from './support/test';

import { styled } from './support/patient.js';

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
  await styled(page, 'patient-brand');
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
}

/** Contrast of an element's text colour against the first opaque ancestor background. */
async function hintContrast(page: Page, selector: string): Promise<number> {
  return page.evaluate((sel) => {
    const parse = (value: string) => (value.match(/[\d.]+/g) ?? []).map(Number);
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
  test(`F-W12-22: footer hours stay on one line per range, no overflow at ${width}px`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/booking');
    // Seed a two-interval day so the 、-joined summary is exercised too. The
    // booking page never persists state itself, so go through its own schema
    // module (content-hashed in the build, so find it among loaded resources).
    await page.evaluate(async () => {
      const url = performance
        .getEntriesByType('resource')
        .map((entry) => entry.name)
        .find((name) => /\/state-schema[^/]*\.js$/.test(name));
      if (url === undefined) throw new Error('state-schema module not loaded');
      const { loadState, saveState } = await import(url);
      const state = loadState();
      state.schedule.weeklyAvailability[0].intervals = [
        { startLocalTime: '09:00', endLocalTime: '12:00' },
        { startLocalTime: '14:00', endLocalTime: '18:00' }
      ];
      saveState(state);
    });
    await page.reload();
    const ranges = page.locator('#patient-hours-footer .hours-range');
    await expect(ranges).toHaveCount(4);
    for (const range of await ranges.all()) {
      const tops = await range.evaluate((el) => {
        const r = document.createRange();
        r.selectNodeContents(el);
        return [...r.getClientRects()].map((rect) => Math.round(rect.top));
      });
      expect(new Set(tops).size).toBe(1);
    }
    const overflow = await page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth
    );
    expect(overflow).toBeLessThanOrEqual(0);
  });
}

test.describe('F-W12-30: touch hover does not darken a non-selected slot', () => {
  test.use({ hasTouch: true, isMobile: true });
  test('tapped non-selected chip keeps the same border colour', async ({
    page
  }) => {
    // Late in the Taipei evening today's remaining slots run out, so pin the
    // wall clock (same fixture time as patient-booking.spec.ts) to keep at
    // least two chips on the first day. Keep timers live.
    await page.clock.setFixedTime(new Date('2030-10-15T09:00:00+08:00'));
    await page.goto('/booking');
    await styled(page, 'patient-brand');
    await page.locator('[data-booking-type="initial"]').tap();
    await page.locator('#patient-services [data-service]').first().tap();
    const chips = page.locator('[data-patient-slot]');
    await expect(chips.nth(1)).toBeVisible();
    // Under (hover: none) a lingering :hover must not darken an unselected chip;
    // hover without selecting so every chip stays in the unselected state.
    await chips.nth(0).hover();
    const colours = await chips.evaluateAll((els) =>
      els
        .filter((el) => !el.classList.contains('is-selected'))
        .map((el) => getComputedStyle(el).borderTopColor)
    );
    expect(colours.length).toBeGreaterThan(1);
    expect(new Set(colours).size).toBe(1);
  });
});

test('F-W12-30: dark footer has a divider', async ({ page }) => {
  await applyTheme(page, 'dark');
  await expect(page.locator('.patient-footer')).toHaveCSS(
    'border-top-width',
    '1px'
  );
  // 頁尾與頁面底色幾乎相同，只靠這條線分隔：對兩邊底色都要看得出來。
  const ratios = await page.locator('.patient-footer').evaluate((el) => {
    const lum = (value: string) => {
      const [r, g, b] = (value.match(/[\d.]+/g) ?? []).map((part) => {
        const c = Number(part) / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const line = getComputedStyle(el).borderTopColor;
    return [el, document.body].map((side) => {
      const [hi, lo] = [line, getComputedStyle(side).backgroundColor]
        .map(lum)
        .sort((a, b) => b - a);
      return (hi! + 0.05) / (lo! + 0.05);
    });
  });
  for (const ratio of ratios) expect(ratio).toBeGreaterThanOrEqual(2);
});

test('month pills wrap instead of being clipped at 320px', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  // Mid-month, so the three-month horizon always spans four month pills.
  await page.clock.setFixedTime(new Date('2030-10-15T09:00:00+08:00'));
  await page.goto('/booking');
  await styled(page, 'patient-brand');
  await page.locator('[data-booking-type="initial"]').click();
  await page.locator('#patient-services [data-service]').first().click();
  const pills = page.locator('.patient-slot-month');
  await expect(pills).toHaveCount(4);
  const box = await page.locator('#patient-slot-months').evaluate((el) => ({
    right: el.getBoundingClientRect().right,
    overflow: el.scrollWidth - el.clientWidth,
    pills: [...el.children].map((pill) => pill.getBoundingClientRect().right)
  }));
  expect(box.overflow).toBeLessThanOrEqual(0);
  for (const right of box.pills) expect(right).toBeLessThanOrEqual(box.right);
});

test('switching month brings the selected day back into view', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.clock.setFixedTime(new Date('2030-10-15T09:00:00+08:00'));
  await page.goto('/booking');
  await styled(page, 'patient-brand');
  await page.locator('[data-booking-type="initial"]').click();
  await page.locator('#patient-services [data-service]').first().click();
  const strip = page.locator('#patient-slot-dates');
  await strip.evaluate((el) => {
    el.scrollLeft = el.scrollWidth;
  });
  const pills = page.locator('.patient-slot-month');
  const widths = () =>
    pills.evaluateAll((list) =>
      list.map((el) => Math.round(el.getBoundingClientRect().width * 10))
    );
  const before = await widths();
  // Every month button has the same width, picked or not, so none moves.
  expect(new Set(before).size).toBe(1);
  await pills.nth(1).click();
  await expect(pills.nth(1)).toBeFocused();
  expect(await widths()).toEqual(before);
  await expect(strip.locator('[aria-selected="true"]')).toBeInViewport({
    ratio: 0.99
  });

  // The height kept for the month switch goes away with the next list.
  const slots = page.locator('#patient-slots');
  await expect(slots).toHaveAttribute('style', /min-height/);
  await page.locator('[data-patient-slot]').first().click();
  expect(await slots.evaluate((el) => el.style.minHeight)).toBe('');
});
