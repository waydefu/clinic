import { describe, expect, it } from 'vitest';

import { phraseBreaks, phraseHtml } from '../public/modules/ui-format.js';

const blocks = (...parts: string[]) =>
  parts
    .map(
      (part) =>
        `<span class="phrase">${part.trimEnd()}</span>${part.endsWith(' ') ? ' ' : ''}`
    )
    .join('');

describe('短詞整組換行的標記', () => {
  it.each([
    ['下次打電話：1月6日（三）', blocks('下次打電話：', '1月6日', '（三）')],
    [
      '2026年12月30日（三）12:30 看完，止鼾',
      blocks('2026年', '12月30日', '（三）', '12:30 ', '看完，', '止鼾')
    ],
    // 括號後面接標點或結尾：不能從那裡換行，標點會掉到行首。
    [
      '已結束 3 位（1 位還沒登錄回診），',
      blocks('已結束 3 位', '（1 位還沒登錄回診），')
    ],
    ['過了時間還沒處理的', blocks('過了時間', '還沒處理的')],
    // 標籤不從中間切開；寫好的 <wbr> 也是切點。
    [
      '<b>10</b> 位，<i>休診，下午</i>不開放',
      blocks('<b>10</b> 位，', '<i>休診，下午</i>不開放')
    ],
    ['有底色的日期<wbr>才能約', blocks('有底色的日期', '才能約')],
    ['休診', '休診']
  ])('phraseBreaks：%s', (text, html) => {
    expect(phraseBreaks(text)).toBe(html);
  });

  it.each([
    [
      '初診是整點或 30 分，回診是 15 分',
      '初診是整點或 <span class="nowrap">30 分</span>，回診是 <span class="nowrap">15 分</span>'
    ],
    ['請按「發布」。', '請按<span class="phrase">「發布」。</span>'],
    [
      '2026年12月3日',
      '<span class="nowrap">2026年</span><wbr><span class="nowrap">12月3日</span>'
    ],
    ['一週前的只列還沒處理完的', '一週前的只列還沒處理完的'],
    // 別人打的字也走這裡：要跳脫。
    ['改成「<b>」&', '改成<span class="phrase">「&lt;b&gt;」</span>&amp;'],
    [undefined, '']
  ])('phraseHtml：%s', (text, html) => {
    expect(phraseHtml(text)).toBe(html);
  });
});
