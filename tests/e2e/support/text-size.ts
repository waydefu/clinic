import { expect, type Page } from '@playwright/test';

/**
 * 把文字放大到 200%，等整頁都放大完才回來。「減少動態」只把過渡縮成 0.01ms，沒有關掉：
 * 字級與間距一層一層往內傳，WebKit 忙的時候最裡面的按鈕晚很多格才變大，測試就在它
 * 移動的途中按下去，按空了。放大的那一刻先關掉過渡，整頁一次到位。
 */
export async function doubleText(page: Page): Promise<void> {
  await page.evaluate(() => {
    const still = new CSSStyleSheet();
    still.replaceSync('*, *::before, *::after { transition: none !important }');
    const sheets = [...document.adoptedStyleSheets];
    document.adoptedStyleSheets = [...sheets, still];
    document.documentElement.style.fontSize = '200%';
    // 讀一次版面，新字級在關掉過渡的時候就算完；之後放回原本的樣式表（上面是複本，
    // adoptedStyleSheets 本身會跟著變），過渡照舊。
    document.documentElement.getBoundingClientRect();
    document.adoptedStyleSheets = sheets;
  });
  await expect(page.locator('html')).toHaveCSS('font-size', '32px');
}
