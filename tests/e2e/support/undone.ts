import { expect, type Locator, type Page } from '@playwright/test';

import { settle } from './text-size';

/** 每一處可能寫著「沒做到」的地方，現在寫什麼、整句是不是真的看得到。 */
async function said(page: Page) {
  await settle(page);
  return page.evaluate(() =>
    [
      ...document.querySelectorAll<HTMLElement>(
        '#status, .form-status, #schedule-publish-blocked, main[aria-labelledby^="session"]'
      )
    ]
      .filter((node) => node.checkVisibility() && node.textContent.trim())
      .map((node) => {
        const { left, right, top, bottom, height } =
          node.getBoundingClientRect();
        const hit = (y: number) =>
          y >= 0 &&
          y <= innerHeight &&
          node.contains(document.elementFromPoint((left + right) / 2, y));
        // 字比框長、在框裡往下捲的：看得到開頭，也看得出還有。
        const more = node.closest('[data-more]') !== null;
        const words = node.cloneNode(true) as HTMLElement;
        for (const button of words.querySelectorAll('button')) button.remove();
        return {
          where: node.id,
          text: words.textContent.replaceAll('\u00a0', ' ').trim(),
          seen: height > 2 && hit(top + 2) && (more || hit(bottom - 2))
        };
      })
  );
}
export type Said = Awaited<ReturnType<typeof said>>;

const NOT_DONE =
  /^(營業時間)?(：)?(未|還沒|還不能|不能|公告沒有存到)|^(營業時間：)?別人先發布了新版，你剛才改的沒有留下/;

/**
 * 按了、沒照按的做到，畫面就要有一句：按之前沒有的、開頭說得出沒做到、真的看得到（沒有捲出去、
 * 沒有被底部那一塊或選單蓋住）。每一格都用這一個檢查。`before` 是按之前的 `said()`；
 * `also` 是同時也要看得到的另一件事（例如「營業時間已發布」）。
 */
export async function saysUndone(
  page: Page,
  cell: string,
  before: Said,
  also: string[] = []
) {
  const verdict = async () => {
    const now = await said(page);
    const good = now.filter(
      ({ where, text, seen }) =>
        seen &&
        NOT_DONE.test(text) &&
        !before.some((old) => old.where === where && old.text === text)
    );
    const missing = also.filter(
      (words) => !now.some(({ text, seen }) => seen && text.includes(words))
    );
    if (good.length > 0 && missing.length === 0) return '說了';
    return `沒說。現在：${
      now
        .map(
          ({ where, text, seen }) =>
            `${where}「${text}」${seen ? '' : '（看不到）'}`
        )
        .join('；') || '什麼都沒有'
    }`;
  };
  await expect
    .configure({ soft: true })
    .poll(verdict, { message: cell, timeout: 2_500 })
    .toBe('說了');
}
export { said };

/**
 * 另一個方向：做到了，頂端最後就是綠框的那一句，看得到，也不夾著別件沒做到的。「還沒發布」
 * 「未發布營業時間變更已捨棄」說的就是做好的這一件，不算。
 */
export async function saysDone(page: Page, cell: string, words: string) {
  const verdict = async () => {
    const top = (await said(page)).find(({ where }) => where === 'status');
    const tone = await page.locator('#status').getAttribute('data-state');
    const text = top?.text ?? '';
    const rest = text
      .replace('，還沒發布。', '')
      .replace('未發布營業時間變更已捨棄。', '');
    return tone === 'success' &&
      top?.seen === true &&
      text.includes(words) &&
      !/未|還沒|沒有存到|讀不到/.test(rest)
      ? '說了'
      : `頂端是${tone}「${text}」${top?.seen ? '' : '（看不到）'}`;
  };
  await expect
    .configure({ soft: true })
    .poll(verdict, { message: cell, timeout: 2_500 })
    .toBe('說了');
}

/** 把按鈕捲到貼著看得到的最底下（底部那一塊或選單的上緣），用真的座標按下去。 */
export async function pressAtFloor(button: Locator) {
  const { x, y } = await button.evaluate((node) => {
    const floor = () =>
      Math.min(
        innerHeight,
        ...['#schedule-dock', '#workspace-navigation']
          .map((name) => document.querySelector<HTMLElement>(name)!)
          .filter(
            (one) =>
              !one.contains(node) &&
              one.offsetHeight > 0 &&
              ['sticky', 'fixed'].includes(getComputedStyle(one).position) &&
              one.getBoundingClientRect().top > innerHeight / 3
          )
          .map((one) => one.getBoundingClientRect().top)
      );
    if (node.closest('#schedule-dock') === null)
      for (let again = 0; again < 3; again += 1)
        scrollBy({
          top: node.getBoundingClientRect().bottom - floor(),
          behavior: 'instant'
        });
    const box = node.getBoundingClientRect();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  });
  await button.page().mouse.click(x, y);
}
