import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// 樣式檔一載到就會自己生效，正按著的按鈕當場移走，那一下就按到別的。工作臺登入後和
// 日曆審核頁才載入的每一個樣式檔，都要交給 press.js 的 styleWhenFree()，放開才打開。

/** 不用等放開的，和原因。 */
const EXCEPT: Readonly<Record<string, string>> = {
  'intake-print.css': '只有列印時才套用，不會動到畫面',
  'calendar-pilot.css':
    '連伺服器時，開機檔先等它載好才往下走，工作臺還沒出現；沒載過才由重新登入的視窗補上'
};

// 日曆審核頁打包後的檔案；查的是打包前的 src/calendar-pilot-entry.js。
const BUILT = '/calendar-pilot-client.js';

const starts = [
  new URL('../public/admin-bootstrap.js', import.meta.url),
  new URL('./calendar-pilot-entry.js', import.meta.url),
  // 連伺服器時的開機檔，工作臺和日曆審核頁都經過它。
  new URL('../public/calendar-pilot-entry.js', import.meta.url)
];

/** 從工作臺和日曆審核頁的程式開始，凡是 import 得到的檔案（一開始就載的和用到才載的都算）。 */
function reachable(): Map<string, string> {
  const found = new Map<string, string>();
  const waiting = [...starts];
  for (let url = waiting.pop(); url; url = waiting.pop()) {
    if (
      found.has(url.href) ||
      url.pathname.includes('/vendor/') ||
      url.pathname.endsWith(BUILT)
    )
      continue;
    const source = readFileSync(url, 'utf8');
    found.set(url.href, source);
    for (const [, path] of source.matchAll(
      /(?:from|import)\s*\(?\s*'(\.{1,2}\/[^']+\.js)'/g
    ))
      waiting.push(new URL(path!, url));
  }
  return found;
}

/** 每一個用程式加進頁面的樣式檔：檔名，和有沒有交給 styleWhenFree。 */
const added = [...reachable().values()].flatMap((source) =>
  [...source.matchAll(/(\w+)\.rel = 'stylesheet'/g)].map((match) => {
    const link = match[1]!;
    const rest = source.slice(match.index);
    return {
      file: new RegExp(
        `^[^]*?\\b${link}\\.href = '[^']*?([\\w-]+\\.css)'`
      ).exec(rest)![1]!,
      waits: new RegExp(
        `^[^]*?\\bstyleWhenFree\\(${link}\\)[^]*?\\.append\\(`
      ).test(rest.slice(0, rest.indexOf('.append(') + '.append('.length))
    };
  })
);

describe('工作臺與日曆審核頁登入後才載入的樣式檔', () => {
  it('找得到每一個，沒有用別的寫法加進來的', () => {
    const mentions = [...reachable().values()]
      .join('\n')
      .match(/stylesheet['"]/g);
    expect(added).toHaveLength(mentions!.length);
    expect(added.map(({ file }) => file)).toEqual(
      expect.arrayContaining([
        'workbench-daily.css',
        'calendar-steps.css',
        'clear-banner.css',
        'consultant-ui.css',
        'slot-calendar.css',
        'workbench-booking.css',
        'workbench-followup.css',
        'workbench-settings.css',
        'workbench-week.css'
      ])
    );
  });

  it('都等手放開才生效，例外的寫明原因', () => {
    expect(
      added
        .filter(({ file, waits }) => !waits && !(file in EXCEPT))
        .map(({ file }) => file)
    ).toEqual([]);
  });

  it('例外的名單沒有多寫', () => {
    expect(
      Object.keys(EXCEPT).filter(
        (name) => !added.some(({ file, waits }) => file === name && !waits)
      )
    ).toEqual([]);
  });
});
