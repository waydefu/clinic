import { expect, type Locator, type Page } from '@playwright/test';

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
  // 比數字，不比字串：WebKit 把 20.8px 存成 20.799999px。
  await expect
    .poll(() =>
      page.evaluate(() =>
        parseFloat(getComputedStyle(document.documentElement).fontSize)
      )
    )
    .toBeCloseTo((16 * percent) / 100, 3);
}

/**
 * 只放大文字、間距不變：iPhone Safari 的「aA」就是這樣。要在 `isMobile` 的頁面用，桌面的瀏覽器
 * 不理會 `text-size-adjust`。Playwright 的 WebKit 沒有做這一項，改成把字級的 token 放大。
 * `probe` 是畫面上要跟著變大的一顆按鈕，用它確認真的放大了。
 */
export async function onlyText(probe: Locator, percent: number): Promise<void> {
  await expect(probe).toBeVisible();
  const grown = await probe.evaluate((button, size) => {
    const root = document.documentElement;
    const px = () => parseFloat(getComputedStyle(button).fontSize);
    const still = new CSSStyleSheet();
    still.replaceSync('*, *::before, *::after { transition: none !important }');
    const sheets = [...document.adoptedStyleSheets];
    document.adoptedStyleSheets = [...sheets, still];
    const before = px();
    root.style.setProperty('text-size-adjust', `${size}%`);
    if (px() === before)
      for (const name of ['--text-body', '--text-md', '--text-lg']) {
        const rem = parseFloat(getComputedStyle(root).getPropertyValue(name));
        root.style.setProperty(name, `${(rem * size) / 100}rem`);
      }
    for (const node of document.querySelectorAll('*'))
      void getComputedStyle(node).fontSize;
    document.adoptedStyleSheets = sheets;
    return px() / before;
  }, percent);
  // 真的放大了才算數。
  expect(grown).toBeCloseTo(percent / 100, 1);
}

/**
 * 捲到最底時，手機底部選單上緣下面還有多少內容（0 以下才對）。黏在底部的條也算在內。
 */
export const hiddenByMenu = (page: Page, shell: string) =>
  page.evaluate((scope) => {
    window.scrollTo({
      top: document.documentElement.scrollHeight,
      behavior: 'instant'
    });
    const menu = document
      .querySelector('#workspace-navigation')!
      .getBoundingClientRect();
    if (menu.height === 0) throw new Error('底部選單沒有出現');
    const lowest = Math.max(
      ...[...document.querySelectorAll<HTMLElement>(`${scope} *`)]
        .filter((node) => node.checkVisibility() && node.offsetHeight > 0)
        .map((node) => node.getBoundingClientRect().bottom)
    );
    return Math.round(lowest - menu.top);
  }, shell);
