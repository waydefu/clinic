import { expect, type Page } from '@playwright/test';

/**
 * 把文字放大到 200%，等字級真的生效才回來。「減少動態」把過渡縮成 0.01ms，WebKit 要到
 * 下一格才算出新字級；馬上量會量到還沒放大的版面。
 */
export async function doubleText(page: Page): Promise<void> {
  await page.evaluate(() => {
    document.documentElement.style.fontSize = '200%';
  });
  await expect(page.locator('html')).toHaveCSS('font-size', '32px');
}
