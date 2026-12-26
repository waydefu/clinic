import type { Locator } from '@playwright/test';

/**
 * 「沒有事情要處理」的畫面（工作臺今天頁、回診頁與日曆審核同一套）長什麼樣：樹在上、
 * 大字與小字在下，都置中；沒有框線也沒有陰影，淡彩從透明淡出，不會像可以按的卡片。
 */
export const clearLook = (clear: Locator) =>
  clear.evaluate((node) => {
    const box = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    const tree = getComputedStyle(node, '::before');
    const title = node.querySelector('strong, h1')!;
    const textOf = (element: Element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return range.getBoundingClientRect();
    };
    const words = textOf(title);
    const note = textOf(node.lastElementChild!);
    const middle = box.left + box.width / 2;
    const washes = style.backgroundImage.match(/radial-gradient/g) ?? [];
    return {
      tree: tree.backgroundImage !== 'none' && parseFloat(tree.width) >= 48,
      treeAboveTitle:
        box.top + parseFloat(style.paddingTop) + parseFloat(tree.height) <=
        words.top + 1,
      titleAboveNote: words.bottom <= note.top + 8,
      centered: [words, note].every(
        (text) => Math.abs(text.left + text.width / 2 - middle) <= 2
      ),
      inside: [words, note].every(
        (text) => text.left >= box.left - 0.5 && text.right <= box.right + 0.5
      ),
      serif: /serif/i.test(getComputedStyle(title).fontFamily.split(',')[0]!),
      card:
        parseFloat(style.borderTopWidth) > 0 ||
        style.boxShadow !== 'none' ||
        style.backgroundColor !== 'rgba(0, 0, 0, 0)',
      washes: washes.length,
      overflow:
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth
    };
  });

export const CLEAR_LOOK = {
  tree: true,
  treeAboveTitle: true,
  titleAboveNote: true,
  centered: true,
  inside: true,
  serif: true,
  card: false,
  washes: 3,
  overflow: 0
};
