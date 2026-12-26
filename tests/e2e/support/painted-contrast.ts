import { expect, type Locator, type Page } from '@playwright/test';

/**
 * 字色對「畫面上真的畫在字底下的顏色」的最低對比。底是漸層或按鈕自己
 * 沒有底色時，讀 CSS 的 background-color 只會拿到透明，所以把字變透明再截圖，逐點算。
 * 元素裡每一段看得到的字都量（被連結、粗體或 <wbr> 拆開的也算），回傳最低的那一段。
 */
export async function paintedContrast(
  page: Page,
  text: Locator
): Promise<number> {
  const inks = await text.evaluate((node: HTMLElement) => {
    // 只量字：按鈕的邊框、圖示、核取方塊是另一個顏色，不是字的底。
    const words = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    const inks: {
      color: string;
      box: { x: number; y: number; width: number; height: number };
    }[] = [];
    while (words.nextNode()) {
      const part = words.currentNode;
      const owner = part.parentElement!;
      // 只給報讀器的字縮成一個點，畫面上沒有。
      const seen =
        owner.checkVisibility() && owner.getBoundingClientRect().width > 1;
      if (part.textContent!.trim() === '' || !seen) continue;
      const { color } = getComputedStyle(owner);
      const range = document.createRange();
      range.selectNodeContents(part);
      // 折行的字一行一塊：整塊外框會把旁邊別的字也算進來。
      for (const { x, y, width, height } of range.getClientRects())
        if (width > 0 && height > 0)
          inks.push({ color, box: { x, y, width, height } });
    }
    // 整頁的字一起變透明：旁邊的字和這幾個字的外框重疊時，不是這幾個字的底。
    const plain = new CSSStyleSheet();
    plain.replaceSync(
      '* { color: transparent !important; transition: none !important; }'
    );
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, plain];
    return inks;
  });
  const shot = await page.screenshot();
  await page.evaluate(() => {
    // 「減少動態」只把過渡縮成 0.01ms，沒有關掉：顏色一層一層往內還原，WebKit 上最裡面的
    // 字會停在透明。先關著過渡、把每個元素的顏色算完，再放回原本的樣式表。
    const sheets = [...document.adoptedStyleSheets].slice(0, -1);
    const still = new CSSStyleSheet();
    still.replaceSync('*, *::before, *::after { transition: none !important }');
    document.adoptedStyleSheets = [...sheets, still];
    for (const node of document.querySelectorAll('*'))
      void getComputedStyle(node).color;
    document.adoptedStyleSheets = sheets;
  });
  // 截圖只截得到畫面裡的：有一段在畫面外就量不到，直接說，不當成量過了。
  const { width, height } = page.viewportSize()!;
  expect(inks.length, '沒有看得到的字').toBeGreaterThan(0);
  for (const { box } of inks) {
    expect(box.y, '字在畫面上緣外').toBeGreaterThanOrEqual(0);
    expect(box.y + box.height, '字在畫面下緣外').toBeLessThanOrEqual(height);
  }
  // 空白頁沒有這個網站的 CSP，可以直接讀 data: 圖片。
  const reader = await page.context().newPage();
  const worst = await reader.evaluate(
    async ([source, wide, inks]) => {
      const image = new Image();
      image.src = source;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext('2d')!;
      const luminance = (pixel: ArrayLike<number>, at = 0) =>
        [0.2126, 0.7152, 0.0722].reduce((sum, weight, index) => {
          const value = pixel[at + index]! / 255;
          return (
            sum +
            weight *
              (value <= 0.04045
                ? value / 12.92
                : ((value + 0.055) / 1.055) ** 2.4)
          );
        }, 0);
      const scale = image.width / wide;
      let lowest = Infinity;
      for (const { color, box } of inks) {
        // 字色可能是 color-mix() 算出來的，畫成一點再讀回 sRGB。
        context.clearRect(0, 0, 1, 1);
        context.fillStyle = color;
        context.fillRect(0, 0, 1, 1);
        const text = luminance(context.getImageData(0, 0, 1, 1).data);
        context.drawImage(image, 0, 0);
        const from = [box.x, box.y].map((edge) => Math.floor(edge * scale)) as [
          number,
          number
        ];
        const { data } = context.getImageData(
          ...from,
          Math.max(1, Math.floor(box.width * scale)),
          Math.max(1, Math.floor(box.height * scale))
        );
        for (let at = 0; at < data.length; at += 4) {
          // 超出畫面的部分沒有截到：不是字底下的顏色。
          if (data[at + 3] === 0) continue;
          const ground = luminance(data, at);
          lowest = Math.min(
            lowest,
            (Math.max(text, ground) + 0.05) / (Math.min(text, ground) + 0.05)
          );
        }
      }
      return lowest;
    },
    [`data:image/png;base64,${shot.toString('base64')}`, width, inks] as const
  );
  await reader.close();
  return worst;
}
