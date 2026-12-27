import type { Page } from '@playwright/test';

import { expect, test } from './test';

// 報讀名稱和畫面文字一樣：短詞用 inline-block 或 <wbr> 排版時，瀏覽器會在報讀名稱裡多塞空格
// （「9月4日 （三）」），看畫面看不出來。

type Named = { id: string; words: string[] };

/** 標題、欄位名、摘要、按鈕、連結裡，用到短詞換行的每一段文字。 */
const mark = (page: Page, skip: string) =>
  page.evaluate((ignored) => {
    const PIECE = '.phrase, .cut, .nowrap, wbr, .cp-when, .cp-line';
    const read = (node: Node): string => {
      if (node instanceof Text) return node.data;
      if (
        !(node instanceof HTMLElement) ||
        node.ariaHidden === 'true' ||
        node.matches('select, input, textarea') ||
        getComputedStyle(node).display === 'none'
      )
        return '';
      return [...node.childNodes].map(read).join('');
    };
    const found: { id: string; words: string[] }[] = [];
    for (const node of document.querySelectorAll<HTMLElement>(
      'h1, h2, h3, h4, summary, button, a[href], fieldset, input, select, textarea, [aria-labelledby]'
    )) {
      if (node.ariaLabel || !node.checkVisibility()) continue;
      if (ignored && node.matches(ignored)) continue;
      const by = node.getAttribute('aria-labelledby');
      const from: (Element | null)[] = by
        ? by.split(' ').map((id) => document.getElementById(id))
        : node.matches('fieldset')
          ? [node.querySelector(':scope > legend')]
          : 'labels' in node
            ? node.matches('button')
              ? [node]
              : [...((node as HTMLInputElement).labels ?? [])]
            : [node];
      const words = new Set<string>();
      for (const source of from)
        for (const piece of source?.querySelectorAll(PIECE) ?? []) {
          let line = piece;
          // 橫排的格子（flex）裡一塊一塊本來就分開，各自比對。
          while (
            line !== source &&
            line.matches(PIECE) &&
            !getComputedStyle(line.parentElement!).display.includes('flex')
          )
            line = line.parentElement!;
          const text = read(line).replace(/\s+/g, ' ').trim();
          if (text) words.add(text);
        }
      if (words.size === 0) continue;
      const id = String(found.length);
      node.dataset.spoken = id;
      found.push({ id, words: [...words] });
    }
    return found;
  }, skip);

/** 瀏覽器自己算出來的名稱（無障礙樹），不是 Playwright 算的。 */
async function browserNames(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('DOM.enable');
  const names = new Map<string, string>();
  const { nodes: tree } = await cdp.send('Accessibility.getFullAXTree');
  const byNode = new Map(
    tree.map((node) => [node.backendDOMNodeId, String(node.name?.value ?? '')])
  );
  const { nodes } = await cdp.send('DOM.getFlattenedDocument', { depth: -1 });
  for (const { attributes = [], backendNodeId } of nodes) {
    const at = attributes.indexOf('data-spoken');
    if (at % 2 === 0)
      names.set(attributes[at + 1]!, byNode.get(backendNodeId) ?? '');
  }
  await cdp.detach();
  return names;
}

/** 回傳看過幾個名稱；有一個和畫面文字不一樣就失敗。`skip` 是別處在改的。 */
export async function expectSpokenAsShown(page: Page, skip = '') {
  const shown: Named[] = await mark(page, skip);
  if (test.info().project.name.startsWith('chromium')) {
    const names = await browserNames(page);
    const wrong = shown.flatMap(({ id, words }) => {
      const name = (names.get(id) ?? '').replace(/\s+/g, ' ').trim();
      return words
        .filter((text) => !name.includes(text))
        .map((text) => ({ 畫面: text, 報讀: name }));
    });
    expect(wrong).toEqual([]);
  } else {
    // 別的瀏覽器讀不到無障礙樹，用 Playwright 照規格算的；看不見的換行點不算字。
    for (const { id, words } of shown)
      for (const text of words)
        await expect
          .soft(page.locator(`[data-spoken="${id}"]`))
          .toHaveAccessibleName(
            new RegExp(
              [...text]
                .map((letter) =>
                  letter === ' ' ? '\\s' : letter.replace(/[^\w]/, '\\$&')
                )
                .join('\u200b*')
            )
          );
  }
  await page.evaluate(() => {
    for (const node of document.querySelectorAll<HTMLElement>('[data-spoken]'))
      delete node.dataset.spoken;
  });
  return shown.length;
}
