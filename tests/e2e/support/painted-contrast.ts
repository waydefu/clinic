import { expect, type Locator, type Page } from '@playwright/test';

/** 一段字：最低對比、是不是漸層字、算不算大字（24px，或粗體 18.66px 以上）。 */
export type PaintedWords = {
  words: string;
  ratio: number;
  gradient: boolean;
  large: boolean;
};

/**
 * 字色對「畫面上真的畫在字底下的顏色」的最低對比。底是漸層或按鈕自己
 * 沒有底色時，讀 CSS 的 background-color 只會拿到透明，所以把字變透明再截圖，逐點算。
 * 元素裡每一段看得到的字都量（被連結、粗體或 <wbr> 拆開的也算），回傳最低的那一段。
 */
export async function paintedContrast(
  page: Page,
  text: Locator
): Promise<number> {
  const all = await paintedWords(page, text);
  return Math.min(...all.map(({ ratio }) => ratio));
}

/** 同上，每一段字各自回報。漸層字的每一個顏色都對整塊底量，取最低的。 */
export async function paintedWords(
  page: Page,
  text: Locator
): Promise<PaintedWords[]> {
  const inks = await text.evaluate((node: HTMLElement) => {
    // 剛換主題時字色還在慢慢變（漸層字換成實色的途中字是半透明的）：關掉過場，直接量最後的
    // 樣子。
    const before = document.adoptedStyleSheets;
    const still = new CSSStyleSheet();
    still.replaceSync('*, *::before, *::after { transition: none !important }');
    document.adoptedStyleSheets = [...before, still];
    // 只量字：按鈕的邊框、圖示、核取方塊是另一個顏色，不是字的底。
    const words = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    const inks: {
      words: string;
      gradient: boolean;
      large: boolean;
      colors: string[];
      box: { x: number; y: number; width: number; height: number };
    }[] = [];
    // 漸層字：字本身透明，顏色是（自己或外層）只畫在字上的那一層背景。
    const tinted = (node: Element) =>
      getComputedStyle(node).backgroundClip.startsWith('text');
    const clear = (node: Element) =>
      /^rgba\(.*, 0\)$/.test(getComputedStyle(node).webkitTextFillColor);
    const mix = (from: number[], to: number[], part: number) =>
      `rgb(${from.map((value, at) => value + (to[at]! - value) * part).join(' ')})`;
    while (words.nextNode()) {
      const part = words.currentNode;
      const owner = part.parentElement!;
      // 只給報讀器的字縮成一個點或一條線，畫面上沒有。
      const space = owner.getBoundingClientRect();
      const seen =
        owner.checkVisibility() && space.width > 1 && space.height > 1;
      if (part.textContent!.trim() === '' || !seen) continue;
      const { color, fontSize, fontWeight } = getComputedStyle(owner);
      let colors = [color];
      const gradient = clear(owner);
      if (gradient) {
        let painter: Element | null = owner;
        while (painter && !tinted(painter)) painter = painter.parentElement;
        if (!painter) throw new Error(`透明的字沒有人畫：${part.textContent}`);
        const layer = getComputedStyle(painter).backgroundImage;
        const stops = (
          /^linear-gradient\((?:[^()]|\([^()]*\))*\)/
            .exec(layer)?.[0]
            .replaceAll('currentcolor', getComputedStyle(painter).color)
            .match(/(?:rgba?|color)\([^()]*\)/g) ?? []
        ).map((stop) =>
          stop
            .match(/[\d.]+/g)!
            .slice(0, 3)
            // color-mix() 算出來的是 color(srgb 0–1)。
            .map((part) => Number(part) * (stop.startsWith('color') ? 255 : 1))
        );
        if (stops.length === 0) throw new Error(`讀不到漸層：${layer}`);
        colors = stops
          .slice(0, -1)
          .flatMap((from, at) =>
            [0, 0.25, 0.5, 0.75, 1].map((step) =>
              mix(from, stops[at + 1]!, step)
            )
          );
      }
      const size = parseFloat(fontSize);
      const large = size >= 24 || (size >= 18.66 && Number(fontWeight) >= 700);
      const said = part.textContent!.trim().slice(0, 20);
      const range = document.createRange();
      range.selectNodeContents(part);
      // 折行的字一行一塊：整塊外框會把旁邊別的字也算進來。
      for (const { x, y, width, height } of range.getClientRects())
        if (width > 0 && height > 0)
          inks.push({
            words: said,
            gradient,
            large,
            colors,
            // 外框比字高（字型自己的行高）：上下多出來的那一截不是字，可能疊到旁邊的線。
            box: {
              x,
              y: y + Math.max(0, height - size) / 2,
              width,
              height: Math.min(height, size)
            }
          });
    }
    // 截圖裡只留底：畫在字上的那一層拿掉，按鈕自己的底圖（--face）留著。
    for (const painter of document.querySelectorAll('*'))
      if (tinted(painter)) painter.setAttribute('data-measuring-ink', '');
    // 整頁的字一起變透明：旁邊的字和這幾個字的外框重疊時，不是這幾個字的底。
    const plain = new CSSStyleSheet();
    plain.replaceSync(
      `* { color: transparent !important; -webkit-text-fill-color: transparent !important;
        transition: none !important; }
      [data-measuring-ink] { background-clip: border-box !important;
        background-image: var(--face) !important; }`
    );
    document.adoptedStyleSheets = [...before, plain];
    return inks;
  });
  const shot = await page.screenshot();
  await page.evaluate(() => {
    // 有過渡的話，顏色一層一層往內還原，WebKit 上最裡面的字會停在透明。先關著過渡、把每個
    // 元素的顏色算完，再放回原本的樣式表（「減少動態」時頁面自己已經關掉，這裡不靠它）。
    const sheets = [...document.adoptedStyleSheets].slice(0, -1);
    const still = new CSSStyleSheet();
    still.replaceSync('*, *::before, *::after { transition: none !important }');
    document.adoptedStyleSheets = [...sheets, still];
    for (const node of document.querySelectorAll('*'))
      void getComputedStyle(node).color;
    document.adoptedStyleSheets = sheets;
    for (const painter of document.querySelectorAll('[data-measuring-ink]'))
      painter.removeAttribute('data-measuring-ink');
  });
  // 截圖只截得到畫面裡的：有一段在畫面外就量不到，直接說，不當成量過了。
  const { width, height } = page.viewportSize()!;
  expect(inks.length, '沒有看得到的字').toBeGreaterThan(0);
  for (const { box, words } of inks) {
    expect(box.y, `字在畫面上緣外：${words}`).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height, `字在畫面下緣外：${words}`).toBeLessThanOrEqual(
      height
    );
  }
  // 在原頁解圖：不另開空白分頁，CI 的 WebKit 開一個分頁有時要四秒多。直接從位元組讀，
  // 不經過網址，不受這個網站的 CSP 限制。
  return page.evaluate(
    async ([source, wide, inks]) => {
      const bytes = Uint8Array.from(atob(source), (one) => one.charCodeAt(0));
      const image = await createImageBitmap(
        new Blob([bytes], { type: 'image/png' })
      );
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
      const inkOf = (color: string) => {
        // 字色可能是 color-mix() 算出來的，畫成一點再讀回 sRGB。
        context.clearRect(0, 0, 1, 1);
        context.fillStyle = color;
        context.fillRect(0, 0, 1, 1);
        return luminance(context.getImageData(0, 0, 1, 1).data);
      };
      const shades = inks.map(({ colors }) => colors.map(inkOf));
      context.drawImage(image, 0, 0);
      return inks.map(({ words, gradient, large, box }, index) => {
        const from = [box.x, box.y].map((edge) => Math.floor(edge * scale)) as [
          number,
          number
        ];
        const { data } = context.getImageData(
          ...from,
          Math.max(1, Math.floor(box.width * scale)),
          Math.max(1, Math.floor(box.height * scale))
        );
        let ratio = Infinity;
        for (let at = 0; at < data.length; at += 4) {
          // 超出畫面的部分沒有截到：不是字底下的顏色。
          if (data[at + 3] === 0) continue;
          const ground = luminance(data, at);
          for (const ink of shades[index]!)
            ratio = Math.min(
              ratio,
              (Math.max(ink, ground) + 0.05) / (Math.min(ink, ground) + 0.05)
            );
        }
        return { words, gradient, large, ratio };
      });
    },
    [shot.toString('base64'), width, inks] as const
  );
}
