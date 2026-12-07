import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

import {
  BOOKING,
  CALENDAR_REVIEW,
  NOT_FOUND,
  PRIVACY,
  THEMES,
  WORKBENCH
} from './support/surfaces.js';

// 稽核 D1.1：axe 在三個主題下都要 0 個 serious／critical 違規。
// 不放寬規則、不排除節點。若某「介面@主題」現在就有違規，把鍵名加進 KNOWN_FAILING
// （會改標 test.fail()）並回報違規內容——不要改規則。
const KNOWN_FAILING = new Set<string>([]);

const SURFACES = [BOOKING, WORKBENCH, CALENDAR_REVIEW, PRIVACY, NOT_FOUND];
const TAGS = [
  'wcag2a',
  'wcag2aa',
  'wcag21a',
  'wcag21aa',
  'wcag22a',
  'wcag22aa'
];

for (const surface of SURFACES) {
  for (const theme of surface.themes ?? THEMES) {
    const key = `${surface.id}@${theme}`;
    test(`axe 0 serious／critical：${key}`, async ({ page }) => {
      test.fail(KNOWN_FAILING.has(key), '已知違規，見回報');
      await surface.open(page, theme);
      const results = await new AxeBuilder({ page }).withTags(TAGS).analyze();
      const serious = results.violations
        .filter((v) => v.impact === 'serious' || v.impact === 'critical')
        .map((v) => ({
          id: v.id,
          impact: v.impact,
          targets: v.nodes.map((n) => n.target.join(' '))
        }));
      expect(serious, `${key} axe violations`).toEqual([]);
    });
  }
}
