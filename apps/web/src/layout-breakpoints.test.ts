import { globSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const LENGTH = String.raw`[\d.]+(?:px|r?em)`;
/** 寬度條件的三種寫法：`max-width: 48rem`、`width <= 48rem`、`48rem >= width`。 */
const EDGE = `(?:max|min)-width:\\s*${LENGTH}|width\\s*[<>]=\\s*${LENGTH}|${LENGTH}\\s*[<>]=\\s*width`;

const withoutComments = (text: string) =>
  text.replace(/\/\*[\s\S]*?\*\/|<!--[\s\S]*?-->|^\s*\/\/.*$/gm, '');

/** 一段樣式或程式裡，「到這個寬度為止」與「從這個寬度開始」各寫了哪些值。 */
function edges(source: string, file: string) {
  const text = withoutComments(source);
  const queries = [
    ...text.matchAll(/@(media|container)\s+([^{;]+)\{/g),
    // 程式裡的寬度條件寫在字串裡，有的先存成常數才交給 matchMedia。
    ...text.matchAll(
      new RegExp(`(['"\`])([^'"\`\\n]*\\((?:${EDGE})[^'"\`\\n]*)['"\`]`, 'g')
    )
  ];
  return queries.flatMap(([, rule, query]) => {
    // 容器各量各的：同一份樣式、同一個名字才比，em 與 rem 也不一樣大。
    const box = rule === 'container';
    const of = box ? `${file} ${/^[\w-]*/.exec(query!)![0]} ` : '';
    // `not all and (max-width: X)` 從 X 之後才成立，和 `(max-width: X)` 剛好互補；只給列印的
    // 和螢幕上的不會同時成立。
    const parts = query!
      .split(',')
      .filter((part) => !/\bnot\b|^\s*(?:only\s+)?print\b/.test(part));
    return parts.flatMap((part) =>
      // 兩頭都有的（30rem <= width <= 48rem）共用中間的 width，所以往後看、不吃掉。
      [...part.matchAll(new RegExp(`(?<![\\w.])(?=(${EDGE}))`, 'g'))].map(
        ([, edge]) => {
          const [, amount, unit] = /([\d.]+)(px|r?em)/.exec(edge!)!;
          const upTo = /^max|^width\s*<|>=\s*width$/.test(edge!);
          return {
            width: `${of}${unit === 'px' ? Number(amount) / 16 : Number(amount)}${box ? unit : 'rem'}`,
            side: upTo ? 'max' : 'min'
          };
        }
      )
    );
  });
}

/** 同一個寬度兩邊都成立的地方：值 →「從這個寬度開始」的檔案。 */
function doubled(files: Record<string, string>): string[] {
  const all = Object.entries(files).flatMap(([file, text]) =>
    edges(text, file).map((edge) => ({ ...edge, file }))
  );
  const upTo = new Set(
    all.filter(({ side }) => side === 'max').map(({ width }) => width)
  );
  return all
    .filter(({ side, width }) => side === 'min' && upTo.has(width))
    .map(({ file, width }) => `${file} ${width}`)
    .sort();
}

const read = (...patterns: string[]) =>
  Object.fromEntries(
    patterns
      .flatMap((pattern) => globSync(pattern))
      .map((file) => file.replaceAll('\\', '/'))
      .filter((file) => !/\/vendor\/|\.test\./.test(file))
      .map((file) => [file, readFileSync(file, 'utf8')])
  );

describe('寬度的分界：剛好那一格只有一邊成立', () => {
  it('同一個寬度不能同時有 max-width 與 min-width', () => {
    const files = read(
      'apps/web/public/**/*.{css,js,html}',
      'apps/web/src/*.js'
    );
    expect(Object.keys(files).length).toBeGreaterThan(50);
    // 要「比這個寬」時寫 `not all and (max-width: X)`。下面兩處是既有的規則：在剛好那一格，
    // 沒有相反的規則作用在同一個元素上，兩邊都成立也不會壞。預約頁的樣子不動，所以留著。
    expect(doubled(files)).toEqual([
      'apps/web/public/clinic-booking.css 64rem',
      'apps/web/public/patient-brand.css 48rem'
    ]);
  });

  it('抓得到：樣式與字串裡的 max-width／min-width、width <=／>=、數字在前面，px 與 rem；不算：互補、註解、只給列印的', () => {
    const css = '@media (min-width: 48rem) { a { color: red } }';
    for (const other of [
      '@media (max-width: 48rem) { b { color: red } }',
      '@media screen and (max-width: 768px) {}',
      '@media (width <= 48rem) {}',
      '@media (48rem >= width) {}',
      '@media (30rem <= width <= 48rem) {}',
      '@media print, (max-width: 48rem) {}',
      "const phone = matchMedia('(max-width: 48rem)');",
      "const phone = matchMedia('(width <= 48rem)');",
      "const phone = matchMedia('(48rem >= width)');"
    ])
      expect(doubled({ 'a.css': css, b: other }), other).toEqual([
        'a.css 48rem'
      ]);
    for (const other of [
      '@media not all and (min-width: 48rem) {}',
      '@media (width < 48rem) {}',
      '@media (max-width: 47rem) {}',
      '@media (48rem > width) {}',
      '@media print and (max-width: 48rem) {}',
      '/* @media (max-width: 48rem) {} */',
      "// matchMedia('(max-width: 48rem)')",
      "const phone = matchMedia('(width < 48rem)');",
      '@container cards (max-width: 48rem) {}'
    ])
      expect(doubled({ 'a.css': css, b: other }), other).toEqual([]);
  });
});

it('同一個容器也一樣', () => {
  const box = (query: string) => `@container list (${query}) {}`;
  expect(
    doubled({ 'a.css': box('min-width: 14rem') + box('max-width: 14rem') })
  ).toHaveLength(1);
  expect(
    doubled({ 'a.css': box('width >= 14rem') + box('width < 14rem') })
  ).toEqual([]);
});

/** 直接改根字級：放大文字要用 support/text-size.ts，等整頁都放大完才量。 */
const ROOT_FONT_SIZE = [
  /documentElement(?:\s*as\s+\w+\))?\s*\.style\s*(?:\.fontSize\s*=|\.setProperty\(\s*['"`]font-size)/,
  /\.style\s*\.fontSize\s*=\s*['"`][^'"`]*%/,
  /\b(?:root|html)\s*\.style\s*\.fontSize\s*=/,
  /(?:html|:root)\s*(?:,[^{}]*)?\{[^}]*\bfont-size\s*:/,
  /documentElement\s*\.(?:style\s*\.cssText\s*=|setAttribute\(\s*['"`]style)[^;]*font-size/
];
const setsRootFontSize = (text: string) =>
  ROOT_FONT_SIZE.some((pattern) => pattern.test(text));

describe('瀏覽器測試放大文字，一律用共用的函式', () => {
  it('spec 不能直接改根字級', () => {
    const files = read('tests/e2e/**/*.ts');
    expect(Object.keys(files).length).toBeGreaterThan(40);
    expect(
      Object.keys(files).filter((file) => setsRootFontSize(files[file]!))
    ).toEqual(['tests/e2e/support/text-size.ts']);
  });

  it('幾種寫法都抓得到，量字級的不算', () => {
    for (const text of [
      "document.documentElement.style.fontSize = '200%';",
      'document.documentElement.style.fontSize = `${size}%`;',
      "document.documentElement.style.setProperty('font-size', '200%')",
      "root.style.fontSize = '200%';",
      "root.style.fontSize = '32px';",
      "sheet.replaceSync('html { font-size: 200% }')",
      "sheet.replaceSync('html, body { font-size: 32px }')",
      "sheet.replaceSync('body, html { font-size: 32px }')"
    ])
      expect(setsRootFontSize(text), text).toBe(true);
    for (const text of [
      'probe.style.fontSize = style.fontSize;',
      'getComputedStyle(document.documentElement).fontSize',
      'await doubleText(page, 130);'
    ])
      expect(setsRootFontSize(text), text).toBe(false);
  });
});
