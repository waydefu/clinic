import type { Locator, Page } from '@playwright/test';

/**
 * 字色對「畫面上真的畫在字底下的顏色」的最低對比。底是漸層或按鈕自己
 * 沒有底色時，讀 CSS 的 background-color 只會拿到透明，所以把字變透明再截圖，逐點算。
 */
export async function paintedContrast(
  page: Page,
  text: Locator
): Promise<number> {
  const { color, box } = await text.evaluate((node: HTMLElement) => {
    // 只量字：按鈕的邊框、圖示、核取方塊是另一個顏色，不是字的底。
    const words = document.createTreeWalker(
      node,
      NodeFilter.SHOW_TEXT,
      (part) =>
        part.textContent!.trim() === ''
          ? NodeFilter.FILTER_SKIP
          : NodeFilter.FILTER_ACCEPT
    );
    const range = document.createRange();
    range.selectNode(words.nextNode()!);
    const { x, y, width, height } = range.getBoundingClientRect();
    const owner = range.startContainer as HTMLElement;
    const ink = getComputedStyle(owner).color;
    node.style.setProperty('transition', 'none');
    owner.style.setProperty('transition', 'none');
    owner.style.setProperty('color', 'transparent', 'important');
    return { color: ink, box: { x, y, width, height } };
  });
  const shot = await page.screenshot({ clip: box });
  await text.evaluate((node: HTMLElement) => {
    for (const part of [node, ...node.querySelectorAll<HTMLElement>('*')])
      for (const name of ['color', 'transition'])
        part.style?.removeProperty(name);
  });
  // 空白頁沒有這個網站的 CSP，可以直接讀 data: 圖片。
  const reader = await page.context().newPage();
  const worst = await reader.evaluate(
    async ([source, ink]) => {
      const image = new Image();
      image.src = source!;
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
      // 字色可能是 color-mix() 算出來的，畫成一點再讀回 sRGB。
      context.fillStyle = ink!;
      context.fillRect(0, 0, 1, 1);
      const text = luminance(context.getImageData(0, 0, 1, 1).data);
      context.drawImage(image, 0, 0);
      const { data } = context.getImageData(0, 0, image.width, image.height);
      let lowest = Infinity;
      for (let at = 0; at < data.length; at += 4) {
        const ground = luminance(data, at);
        lowest = Math.min(
          lowest,
          (Math.max(text, ground) + 0.05) / (Math.min(text, ground) + 0.05)
        );
      }
      return lowest;
    },
    [`data:image/png;base64,${shot.toString('base64')}`, color] as const
  );
  await reader.close();
  return worst;
}
