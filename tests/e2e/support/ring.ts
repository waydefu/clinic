import type { Locator } from '@playwright/test';

/**
 * 畫在元件外面的圈或陰影，在「只重畫旁邊一小條」和「整個畫面一起重畫」時是不是一樣。
 *
 * WebKit 27.2 會漏掉「有設欄寬的 grid」畫在外面的部分，只有重畫旁邊時才看得到，所以
 * 整頁截圖看不出來。`differ` 是不一樣的點數（要是 0）；`shades` 是那一條裡有幾種顏色，
 * 只有一種代表那裡根本沒有圈，量了等於沒量。
 */
export async function outsideRepainted(target: Locator, depth = 4) {
  const page = target.page();
  const box = (await target.boundingBox())!;
  const at = { x: Math.round(box.x + box.width / 2) - 20, width: 40 };
  const strips = {
    above: { ...at, y: Math.floor(box.y) - depth, height: depth },
    below: { ...at, y: Math.ceil(box.y + box.height), height: depth }
  };
  const whole = (await page.screenshot()).toString('base64');
  const read = async (clip: (typeof strips)['above']) => {
    const alone = (await page.screenshot({ clip })).toString('base64');
    return page.evaluate(
      async ([all, part, { x, y }]) => {
        // 從位元組讀，不經過網址，不受這個網站的 CSP 限制。
        const pixels = async (data: string, left = 0, top = 0) => {
          const bytes = Uint8Array.from(atob(data), (one) => one.charCodeAt(0));
          const image = await createImageBitmap(
            new Blob([bytes], { type: 'image/png' })
          );
          const canvas = new OffscreenCanvas(image.width, image.height);
          const context = canvas.getContext('2d')!;
          context.drawImage(image, -left, -top);
          return { image, context };
        };
        const strip = await pixels(part);
        const { width, height } = strip.image;
        const scale = devicePixelRatio;
        const same = await pixels(all, x * scale, y * scale);
        const one = strip.context.getImageData(0, 0, width, height).data;
        const two = same.context.getImageData(0, 0, width, height).data;
        let differ = 0;
        const shades = new Set<string>();
        for (let i = 0; i < one.length; i += 4) {
          if ([0, 1, 2].some((c) => Math.abs(one[i + c]! - two[i + c]!) > 1))
            differ += 1;
          shades.add([two[i], two[i + 1], two[i + 2]].join());
        }
        return { differ, shades: shades.size };
      },
      [whole, alone, clip] as const
    );
  };
  return { above: await read(strips.above), below: await read(strips.below) };
}
