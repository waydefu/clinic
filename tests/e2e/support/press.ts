import type { Locator, Page } from '@playwright/test';

import { expect, test } from './test';
import { settle } from './text-size';

// 手按著按鈕：workbench-press 與 workbench-own-write 共用。

export type Press = { down: () => Promise<void>; up: () => Promise<void> };
export type Hand = '滑鼠' | '手指' | '手指，click 晚 25ms 到';

/**
 * 在這顆按鈕中間按下、放開。手指在 Chromium 用 CDP 送真的觸控，但電腦上 pointerup 和 click
 * 幾乎同時到，看不出手機上「放開後隔一下才有 click」的問題；WebKit 也沒有 CDP。所以另外在頁面裡
 * 照手機的順序模擬（不是真的觸控）：pointerup，隔 25ms，再對那個位置當時的東西送 click。
 */
export async function pressOn(
  page: Page,
  target: Locator,
  hand: Hand
): Promise<Press> {
  // 捲到中間：停在最上緣會被黏在頂端的訊息蓋住。
  await target.evaluate((node) =>
    node.scrollIntoView({ block: 'center', behavior: 'instant' })
  );
  await settle(page);
  const box = (await target.boundingBox())!;
  const x = Math.round(box.x + box.width / 2);
  const y = Math.round(box.y + box.height / 2);
  // 一開始就被別的東西蓋住，後面量到的都不算數。
  expect(
    await target.evaluate(
      (node, at) => node.contains(document.elementFromPoint(at.x, at.y)),
      { x, y }
    )
  ).toBe(true);
  if (hand === '滑鼠') {
    await page.mouse.move(x, y);
    return { down: () => page.mouse.down(), up: () => page.mouse.up() };
  }
  if (hand === '手指' && test.info().project.name.startsWith('chromium')) {
    const cdp = await page.context().newCDPSession(page);
    const touch = async (type: 'touchStart' | 'touchEnd') => {
      await cdp.send('Input.dispatchTouchEvent', {
        type,
        touchPoints: type === 'touchStart' ? [{ x, y }] : []
      });
    };
    return { down: () => touch('touchStart'), up: () => touch('touchEnd') };
  }
  const fire = (type: 'pointerdown' | 'pointerup') =>
    page.evaluate(
      async ([name, left, top]) => {
        const at = () => document.elementFromPoint(left, top)!;
        at().dispatchEvent(
          new PointerEvent(name, {
            bubbles: true,
            pointerId: 7,
            pointerType: 'touch'
          })
        );
        if (name === 'pointerdown') return;
        await new Promise((resolve) => setTimeout(resolve, 25));
        const button = at();
        button.closest<HTMLElement>('button, a, input')?.focus();
        button.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true })
        );
      },
      [type, x, y] as const
    );
  return { down: () => fire('pointerdown'), up: () => fire('pointerup') };
}

/** 記下 click 落在哪一顆。 */
export async function watchClicks(page: Page, target: Locator) {
  await target.evaluate((node) => {
    const seen: boolean[] = [];
    Object.assign(window, { clicksOnTarget: seen });
    document.addEventListener(
      'click',
      ({ target: hit }) => seen.push(node.contains(hit as Node)),
      true
    );
  });
  return () =>
    page.evaluate(
      () => (window as unknown as { clicksOnTarget: boolean[] }).clicksOnTarget
    );
}
