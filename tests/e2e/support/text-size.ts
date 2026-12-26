import { expect, type Page } from '@playwright/test';

/**
 * 把文字放大到 200%（或 `percent`），等整頁都放大完才回來。「減少動態」只把過渡縮成 0.01ms，沒有關掉：
 * 字級與間距一層一層往內傳，WebKit 忙的時候最裡面的按鈕晚很多格才變大，測試就在它
 * 移動的途中按下去，按空了。放大的那一刻先關掉過渡，整頁一次到位。
 */
export async function doubleText(page: Page, percent = 200): Promise<void> {
  await page.evaluate((size) => {
    const still = new CSSStyleSheet();
    still.replaceSync('*, *::before, *::after { transition: none !important }');
    const sheets = [...document.adoptedStyleSheets];
    document.adoptedStyleSheets = [...sheets, still];
    document.documentElement.style.fontSize = `${size}%`;
    // 趁過渡關著，讀每個元素的字級，讓整頁現在就算完。收合的 <details> 裡面平常不算，
    // 只讀版面會漏掉，之後才開始變大。
    for (const node of document.querySelectorAll('*'))
      void getComputedStyle(node).fontSize;
    // 放回原本的樣式表，過渡照舊。上面存的是複本：adoptedStyleSheets 本身會跟著變。
    document.adoptedStyleSheets = sheets;
  }, percent);
  await expect(page.locator('html')).toHaveCSS(
    'font-size',
    `${(16 * percent) / 100}px`
  );
}
