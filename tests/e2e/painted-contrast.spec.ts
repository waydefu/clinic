import { expect, test } from '@playwright/test';

import { paintedContrast } from './support/painted-contrast';

/** 量測工具自己的測試：後半段看不清楚時，不能因為前半段清楚就過。 */
test.describe('painted contrast', () => {
  for (const [name, rest] of [
    ['a link', '後面接<a class="faint">淡字連結</a>'],
    ['a line break point', '後面<wbr><span class="faint">淡字</span>']
  ] as const)
    test(`measures the words after ${name}, not only the first piece`, async ({
      page
    }) => {
      await page.setContent(
        `<style>.faint { color: #aaa }</style><p id="words">黑字，${rest}</p>`
      );
      const words = page.locator('#words');
      // #aaa 在白底上是 2.32。
      expect(await paintedContrast(page, words)).toBeCloseTo(2.32, 1);
      // 量完把顏色還回去，下一次量到的一樣。
      expect(await paintedContrast(page, words)).toBeCloseTo(2.32, 1);
    });

  test('a dark piece on a dark patch counts, a hidden piece does not', async ({
    page
  }) => {
    await page.setContent(
      `<style>b { background: #000; color: #222 }</style><p id="words">黑字<b>黑底</b><i hidden style="color:#fff">藏起來</i></p>`
    );
    const ratio = await paintedContrast(page, page.locator('#words'));
    expect(ratio).toBeGreaterThan(1);
    expect(ratio).toBeLessThan(1.5);
    await page.locator('b').evaluate((node) => node.remove());
    expect(await paintedContrast(page, page.locator('#words'))).toBeCloseTo(
      21,
      0
    );
  });
});
