import type { Locator, Page } from '@playwright/test';

/**
 * 整個一起換行的詞（word-break: keep-all）在 WebKit 會把前面那個字一起帶到下一行，
 * 除非詞的前面有 <wbr>：「臺北市松山／區光復北路112號2樓」。
 *
 * 把元素從窄到寬逐一量一次，回傳前面那個字「上一行明明放得下，卻排到下一行」的寬度
 * 與換行的樣子。沒有就是空的。
 */
export const pulledDown = (target: Locator, phrase: string) =>
  target.evaluate((node, words) => {
    const element = node as HTMLElement;
    const at = element.textContent.indexOf(words);
    if (at < 2) throw new Error(`「${words}」前面要有兩個字`);
    const rectOf = (index: number) => {
      const walk = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      let seen = 0;
      while (walk.nextNode()) {
        const { length } = walk.currentNode as Text;
        if (index < seen + length) {
          const range = document.createRange();
          range.setStart(walk.currentNode, index - seen);
          range.setEnd(walk.currentNode, index - seen + 1);
          // 行首的字在 WebKit 會多一個寬度 0 的框，留在上一行。
          return [...range.getClientRects()].find((rect) => rect.width > 0)!;
        }
        seen += length;
      }
      throw new Error('超出文字長度');
    };
    const before = element.style.cssText;
    // 減少動態時每個元素都有極短的轉場，寬度不會馬上生效。
    element.style.transition = 'none';
    element.style.display = 'block';
    const found: string[] = [];
    let wrapped = 0;
    for (let size = 100; size <= 480; size += 4) {
      element.style.width = `${size}px`;
      const [earlier, last, first, end] = [
        at - 2,
        at - 1,
        at,
        at + words.length - 1
      ].map(rectOf);
      // 詞自己一行都放不下（只有放大文字時才會）：折在哪裡都行。
      if (end!.top - first!.top > first!.height / 2) continue;
      if (first!.top - earlier!.top > earlier!.height / 2) wrapped += 1;
      const room = element.getBoundingClientRect().right - earlier!.right;
      if (
        last!.top - earlier!.top > earlier!.height / 2 &&
        room > last!.width + 1
      )
        found.push(`${size}px：前面還有 ${Math.round(room)}px`);
    }
    element.style.cssText = before;
    if (wrapped === 0) throw new Error(`「${words}」從頭到尾沒有換行過`);
    return found;
  }, phrase);

/** `phrase` 在畫面上折成幾行；找不到就是 0。 */
export const linesOf = (page: Page, scope: string, phrase: string) =>
  page.locator(scope).evaluate((root, wanted) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const places: [Node, number][] = [];
    let text = '';
    while (walker.nextNode())
      for (const [index, letter] of [
        ...(walker.currentNode.nodeValue ?? '')
      ].entries()) {
        text += letter;
        places.push([walker.currentNode, index]);
      }
    const start = text.indexOf(wanted);
    if (start < 0) return 0;
    const tops = new Set<number>();
    for (const [node, index] of places.slice(start, start + wanted.length)) {
      const range = document.createRange();
      range.setStart(node, index);
      range.setEnd(node, index + 1);
      // 行首的字在 WebKit 會多一個寬度 0 的框，留在上一行。
      const box = [...range.getClientRects()].find((rect) => rect.width > 0);
      if (box) tops.add(Math.round(box.top));
    }
    return tops.size;
  }, phrase);

/** 每一段文字畫出來的每一行（同一個高度算一行；只給報讀器的字不算）。 */
export const textLines = (words: Locator): Promise<string[]> =>
  words.evaluateAll((blocks) =>
    blocks.flatMap((block) => {
      const walk = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
      const found = new Map<number, string>();
      while (walk.nextNode()) {
        const text = walk.currentNode as Text;
        if (text.parentElement!.closest('.cp-sr')) continue;
        for (let at = 0; at < text.length; at += 1) {
          const range = document.createRange();
          range.setStart(text, at);
          range.setEnd(text, at + 1);
          // 行首的字在 WebKit 會多一個寬度 0 的框，留在上一行。
          const box = [...range.getClientRects()].find(
            ({ width }) => width > 0
          );
          if (!box) continue;
          const line = Math.round(box.bottom / 8);
          found.set(line, (found.get(line) ?? '') + text.data[at]);
        }
      }
      return [...found.values()];
    })
  );

/** 每一段文字裡被拆成兩行的詞；沒有就是空的。同一個詞出現幾次就數幾次。 */
export async function splitWords(
  blocks: Locator,
  words: readonly string[]
): Promise<string[]> {
  const found: string[] = [];
  for (const block of await blocks.all()) {
    if (!(await block.isVisible())) continue;
    const lines = await textLines(block);
    const whole = lines.join('');
    for (const word of words) {
      const kept = lines.reduce(
        (sum, line) => sum + line.split(word).length - 1,
        0
      );
      if (kept < whole.split(word).length - 1)
        found.push(`${word}：${lines.join('／')}`);
    }
  }
  return found;
}
