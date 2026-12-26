import { describe, expect, it } from 'vitest';
import {
  CLAMP_POLICIES,
  definedTokens,
  outsideRootBlocks,
  planTokenReview,
  reviewClamp,
  reviewDebt,
  reviewFontSizeClamp,
  splitArguments,
  splitShorthand,
  unregisteredStylesheets,
  usedTokens,
  withoutComments
} from './check-design-tokens.mjs';

function sheets(entries) {
  return new Map(
    entries.map(({ name, source, scope = [], full = false, breakpoints }) => [
      name,
      { source, scope: new Set(scope), full, breakpoints }
    ])
  );
}

describe('debt ceilings', () => {
  const ceilings = { 間距字面值: { 'a.css': 2 } };
  const debt = (count) => ({
    間距字面值: Array.from({ length: count }, (_, i) => `a.css: ${i}px`)
  });

  it('passes only when the count equals its ceiling', () => {
    expect(reviewDebt(debt(2), ceilings).failures).toEqual([]);
  });

  it('fails above the ceiling and lists the values', () => {
    const { failures } = reviewDebt(debt(3), ceilings);
    expect(failures).toHaveLength(1);
    expect(failures[0].message).toContain('增加了');
    expect(failures[0].entries).toHaveLength(3);
  });

  it.each([1, 0])(
    'fails below the ceiling and names the number to write (%i)',
    (count) => {
      const { failures } = reviewDebt(count === 0 ? {} : debt(count), ceilings);
      expect(failures).toHaveLength(1);
      expect(failures[0].message).toContain(
        `CEILINGS['間距字面值']['a.css'] 改成 ${count}`
      );
    }
  );

  it('fails when the ceiling is not a number', () => {
    const broken = { 間距字面值: { 'a.css': Number.NaN } };
    expect(reviewDebt(debt(1), broken).failures).toHaveLength(1);
  });

  it('treats an unregistered stylesheet as zero', () => {
    const { failures } = reviewDebt({ 間距字面值: ['b.css: 1px'] }, ceilings);
    expect(failures.map(({ message }) => message)).toEqual([
      expect.stringContaining('a.css 的間距字面值減少了'),
      expect.stringContaining('b.css 的間距字面值增加了')
    ]);
  });
});

describe('stylesheet registration', () => {
  it('reports a stylesheet nobody registered', () => {
    const registered = sheets([{ name: 'styles.css', source: '' }]);
    expect(
      unregisteredStylesheets(['styles.css', 'late.css', 'app.js'], registered)
    ).toEqual(['late.css']);
  });
});

describe('token extraction', () => {
  it('keeps non-root targets out of root scope', () => {
    const selectors = [
      'a:not(:root)',
      ':root .card',
      ':root>.card',
      ':root+.card',
      ':root~.card',
      ':root||.card',
      ':root::before',
      ':rooted',
      ':root()',
      '.card[data-claim=":root"]',
      '.\\:root'
    ];
    for (const selector of selectors) {
      const source = `${selector} { --local: 1rem; color: #abcdef; }`;
      expect(definedTokens(source).has('--local')).toBe(false);
      expect(outsideRootBlocks(source)).toContain('color: #abcdef');
    }
  });

  it('does not exempt a mixed root and component selector', () => {
    const source = ':root, .card { --global: 1rem; color: #abcdef; }';
    expect(definedTokens(source).has('--global')).toBe(true);
    expect(outsideRootBlocks(source)).toContain('color: #abcdef');
  });

  it('keeps actual root compound and functional selectors', () => {
    const selectors = [
      ':root[data-theme="dark"]',
      ':root:has(.card)',
      ':is(:root)',
      ':where(html:root, :root.theme)'
    ];
    for (const selector of selectors) {
      const source = `${selector} { --global: 1rem; color: #abcdef; }`;
      expect(definedTokens(source).has('--global')).toBe(true);
      expect(outsideRootBlocks(source)).not.toContain('color: #abcdef');
    }
  });

  it('ignores quoted braces and commented root claims', () => {
    const source = `
      /* :root { --ghost: 1rem; } */
      :root { --json: "🧪}"; --space-a: 1rem; }
      /* @property --registered-ghost { syntax: "*"; } */
    `;
    expect([...definedTokens(source)]).toEqual(['--json', '--space-a']);
  });

  it('rejects root authority inside a component rule', () => {
    const source = '.wrapper { :root { --local: 1rem; color: #abcdef; } }';
    expect(definedTokens(source).has('--local')).toBe(false);
    expect(outsideRootBlocks(source)).toContain('color: #abcdef');
  });

  it('does not promote a nested component token to global', () => {
    const source = `
      :root {
        --global: 1rem;
        .card { --local: 1rem; color: #abcdef; }
      }
    `;
    expect(definedTokens(source).has('--global')).toBe(true);
    expect(definedTokens(source).has('--local')).toBe(false);
    expect(outsideRootBlocks(source)).toContain('color: #abcdef');
  });

  it('collects tokens declared in a :root block', () => {
    expect([
      ...definedTokens(':root {\n  --colour-ink: #111;\n  --space-2: 8px;\n}')
    ]).toEqual(['--colour-ink', '--space-2']);
  });

  // `@property` 是唯一能讓自訂屬性做動畫的宣告方式——沒有型別，瀏覽器不知道
  // `0deg` 到 `360deg` 之間要怎麼內插。只認 `:root` 會把正確的現代寫法報成
  // 「未定義」，把人推回舊寫法，或逼人在 `:root` 再寫一次同一個初始值。
  it('collects tokens declared with @property', () => {
    const source = [
      '@property --clinic-angle {',
      "  syntax: '<angle>';",
      '  inherits: false;',
      '  initial-value: 0deg;',
      '}'
    ].join('\n');
    expect([...definedTokens(source)]).toEqual(['--clinic-angle']);
  });

  it('collects both :root and @property declarations together', () => {
    const source = [
      ':root {\n  --a: 1;\n}',
      '@property --b {\n  syntax: "<number>";\n  inherits: false;\n  initial-value: 0;\n}'
    ].join('\n\n');
    expect([...definedTokens(source)].sort()).toEqual(['--a', '--b']);
  });

  it('collects tokens referenced through var()', () => {
    expect(usedTokens('a { color: var(--colour-ink); }')).toEqual([
      '--colour-ink'
    ]);
  });

  // 註解裡的範例不該被當成宣告或使用，否則作者會不敢在註解裡寫範例。
  it('ignores declarations and usages inside comments', () => {
    const stripped = withoutComments(
      '/* --ghost-token: 1px; var(--other-ghost); */ a { color: red; }'
    );

    expect(stripped).not.toContain('--ghost-token');
    expect(stripped).not.toContain('--other-ghost');
  });

  it('keeps only the content outside a root block', () => {
    const outside = outsideRootBlocks(
      ':root {\n  --ok: 1px;\n}\n.card { --leaked: 2px; }'
    );

    expect(outside).toContain('--leaked');
    expect(outside).not.toContain('--ok');
  });
});

describe('token review', () => {
  it('passes a sheet that only uses tokens in its scope', () => {
    const review = planTokenReview(
      sheets([
        {
          name: 'a.css',
          source: ':root {\n  --ink: #111;\n}\nbody { color: var(--ink); }',
          scope: ['--ink']
        }
      ])
    );

    expect(review.violations).toEqual([]);
  });

  // 用了沒定義的 token，CSS 不會報錯，那條宣告只是靜默失效——正是最難發現的一種。
  it('reports a token that is used but not in scope', () => {
    const review = planTokenReview(
      sheets([
        {
          name: 'a.css',
          source: 'body { color: var(--never-declared); }',
          scope: []
        }
      ])
    );

    expect(review.violations.join('\n')).toContain('--never-declared');
  });

  it('does not report the same undefined token twice in one sheet', () => {
    const review = planTokenReview(
      sheets([
        {
          name: 'a.css',
          source: 'a { color: var(--x); }\nb { border-color: var(--x); }',
          scope: []
        }
      ])
    );

    expect(review.violations).toHaveLength(1);
  });

  it('rejects a breakpoint outside the canonical scale', () => {
    const review = planTokenReview(
      sheets([
        {
          name: 'a.css',
          source: '@media (max-width: 37rem) { a { color: red; } }',
          scope: [],
          breakpoints: true
        }
      ])
    );

    expect(review.violations.join('\n')).toContain('37rem');
  });

  it.each(['64rem', '48rem', '30rem'])(
    'accepts the canonical breakpoint %s',
    (width) => {
      const review = planTokenReview(
        sheets([
          {
            name: 'a.css',
            source: `@media (max-width: ${width}) { a { color: red; } }`,
            scope: [],
            breakpoints: true
          }
        ])
      );

      expect(review.violations).toEqual([]);
    }
  );

  // `full: true` = 參與共用設計系統的樣式表，才套寫死值的規則；
  // `full: false` = 自成一頁（404、隱私權政策、診所官網），沒有共用 token 可用。
  it('applies the hardcoded-value rules only to design-system sheets', () => {
    const hardcoded = 'a { color: #ff0000; font-weight: 700; }';

    const systemSheet = planTokenReview(
      sheets([{ name: 'styles.css', source: hardcoded, full: true }])
    );

    expect(systemSheet.violations.join('\n')).toContain('#ff0000');
    expect(systemSheet.violations.join('\n')).toContain('700');

    const standaloneSheet = planTokenReview(
      sheets([{ name: 'clinic.css', source: hardcoded, full: false }])
    );

    expect(standaloneSheet.violations).toEqual([]);
  });

  it.each([
    'rgba(9, 18, 14, 0.55)',
    'rgb(0 0 0 / 25%)',
    'hsl(160 30% 20%)',
    'oklch(60% 0.1 160)',
    'color(display-p3 1 0 0)',
    'rgb(from white r g b)',
    'black',
    'gray',
    'red'
  ])('rejects the colour %s outside :root', (color) => {
    const review = planTokenReview(
      sheets([
        {
          name: 'styles.css',
          source: `:root { --shade: ${color}; }\na { background: ${color}; }`,
          full: true
        }
      ])
    );
    expect(review.violations).toEqual([expect.stringContaining(color)]);
  });

  it('lets the frozen homepage keep its one colour, once and only there', () => {
    const colour = 'rgb(255 255 255 / 28%)';
    const violations = (name, count) =>
      planTokenReview(
        sheets([
          {
            name,
            source: `a { background: ${colour}; }\n`.repeat(count),
            full: true
          }
        ])
      ).violations.length;
    expect(violations('clinic-site.css', 1)).toBe(0);
    expect(violations('clinic-site.css', 2)).toBe(1);
    expect(violations('styles.css', 1)).toBe(1);
  });

  it('rejects a fixed colour inside color-mix, not a name that only contains one', () => {
    const { violations } = planTokenReview(
      sheets([
        {
          name: 'styles.css',
          source:
            '.white { white-space: nowrap; color: var(--clinic-white); }\na { background: color-mix(in srgb, white 55%, transparent); }',
          scope: ['--clinic-white'],
          full: true
        }
      ])
    );
    expect(violations).toEqual([expect.stringContaining('寫死的顏色 white')]);
  });

  it.each([
    "a { background: url('/img/white.png'); }",
    'a { background: url(black.svg); }',
    "a::before { content: 'white'; }",
    "a:hover [data-x='white'] { color: var(--ink); }",
    'a { background: rgb(from color-mix(in srgb, var(--ink) 50%, transparent) r g b); }',
    'a { animation: snow 1s, gold 2s; }',
    'a { animation-name: snow; will-change: tan; }',
    'a { grid-area: gold; grid-template-columns: [red] 1fr [tan] 2fr; }',
    'a { container-name: gold; }',
    'a { container: gold / inline-size; }',
    'a { counter-reset: red; view-transition-name: gold; }',
    'a { width: calc(1px * tan(30deg)); }',
    'a:hover tan { color: var(--ink); }'
  ])('does not take %s for a fixed colour', (source) => {
    const review = planTokenReview(
      sheets([{ name: 'styles.css', source, scope: ['--ink'], full: true }])
    );
    expect(review.violations).toEqual([]);
  });

  it.each([
    ['red', "a::before { content: '\\''; color: red; } b { content: ''; }"],
    ['red', 'a::before { content: "\\""; color: red; } b { content: ""; }'],
    ['gold', 'a { animation: snow 1s; color: gold; }'],
    ['gold', 'a { grid-area: tan; border-color: gold }'],
    ['tan', 'a { color: tan; width: calc(1px * tan(30deg)); }']
  ])('still rejects %s in %s', (colour, source) => {
    const { violations } = planTokenReview(
      sheets([{ name: 'styles.css', source, full: true }])
    );
    expect(violations).toEqual([
      expect.stringContaining(`寫死的顏色 ${colour}——`)
    ]);
  });

  it('accepts a colour computed from a token', () => {
    const review = planTokenReview(
      sheets([
        {
          name: 'styles.css',
          source:
            'a { background: rgb(from var(--ink) r g b / 0.15); color: color-mix(in srgb, var(--ink) 55%, transparent); }',
          scope: ['--ink'],
          full: true
        }
      ])
    );
    expect(review.violations).toEqual([]);
  });

  // 2026-10-19：brand-tokens.css 是官網與預約頁共用的 token 定義檔，以 full 樣式表
  // 掃描。慣例與 styles.css 相同——色值、圓角、陰影的字面值只能寫在 :root（那裡就是
  // 定義處），元件規則裡出現字面值照樣要擋；而它自成一體（官網也載入它、不載入
  // styles.css），所以作用域只有它自己的 token。
  it('lets a token-definition sheet keep literals inside :root only', () => {
    const definitions = [
      ':root {',
      '  --brand-forest: #184f40;',
      '  --brand-radius-card: 0.75rem;',
      '  --brand-elevation-card: 0 0.8rem 2rem rgb(22 72 58 / 5%);',
      '}'
    ].join('\n');
    const scope = [...definedTokens(definitions)];

    const clean = planTokenReview(
      sheets([
        { name: 'brand-tokens.css', source: definitions, scope, full: true }
      ])
    );
    expect(clean.violations).toEqual([]);

    const leaked = planTokenReview(
      sheets([
        {
          name: 'brand-tokens.css',
          source: `${definitions}\n.card { color: #184f40; border-radius: 12px; }`,
          scope,
          full: true
        }
      ])
    );
    expect(leaked.violations.join('\n')).toContain('#184f40');
    expect(leaked.violations.join('\n')).toContain('12px');
  });

  // scope 規則對兩種樣式表都適用：用了沒定義的 token，宣告一樣會靜默失效。
  it('applies the scope rule to a standalone sheet as well', () => {
    const review = planTokenReview(
      sheets([
        {
          name: 'clinic.css',
          source: 'body { color: var(--standalone); }',
          scope: [],
          full: false
        }
      ])
    );

    expect(review.violations.join('\n')).toContain('--standalone');
  });

  // 2026-08-06 的迴歸：`:root` 區塊的結尾要靠**大括號配對**找，不能靠縮排。
  //
  // 先前 `definedTokens` 與 `outsideRootBlocks` 各自寫了一份找「換行後頂格的
  // `}`」的 regex。`:root` 在最外層時碰巧成立，寫在 `@media` 裡就不成立——那個
  // `:root` 的結尾是縮排的，於是 regex 一路吃到整個 `@media` 的結尾，把中間所有
  // 規則當成 `:root` 的內容排除掉。實測吞掉 clinic-site.css 230 行／44 條 class
  // 規則、workbench.css 114 行／27 條；那些規則裡的寫死值從來沒有被檢查過，
  // 而 gate 一直是綠的。
  it('finds the end of a :root block inside @media by matching braces', () => {
    const source = [
      '@media (max-width: 48rem) {',
      '  :root {',
      '    --shell: 100%;',
      '  }',
      '',
      '  .card {',
      '    font-weight: 650;',
      '    color: #ff0000;',
      '  }',
      '}'
    ].join('\n');

    const body = outsideRootBlocks(source);
    // 巢狀 `:root` 之後的規則必須留在 body 裡，否則它們永遠掃不到。
    expect(body).toContain('font-weight: 650');
    expect(body).toContain('#ff0000');
    // 而 `:root` 自己的宣告仍要被排除，否則 token 定義會被當成違規。
    expect(body).not.toContain('--shell');

    const review = planTokenReview(
      sheets([{ name: 'styles.css', source, full: true }])
    );
    expect(review.violations.join('\n')).toContain('650');
    expect(review.violations.join('\n')).toContain('#ff0000');
  });

  // 區域性自訂屬性不是全域 token：`.word { --index: 0 }` 只在該選擇器內有效，
  // 把它登記成全域會讓「使用了未定義的 token」這條守衛跟著失準。
  it('does not treat scoped custom properties as global tokens', () => {
    const defined = definedTokens(
      ':root {\n  --global: 1;\n}\n\n.word {\n  --scoped: 0;\n}\n'
    );

    expect(defined.has('--global')).toBe(true);
    expect(defined.has('--scoped')).toBe(false);
  });

  // 引數要按括號深度切，不能 `split(',')`——目標寫法本身就有巢狀 `calc()`。
  it('splits function arguments by paren depth, not by comma', () => {
    expect(splitArguments('var(--a), calc(var(--b) + 2vw), var(--c)')).toEqual([
      'var(--a)',
      'calc(var(--b) + 2vw)',
      'var(--c)'
    ]);

    // 帶 fallback 的 var() 裡也有逗號。
    expect(splitArguments('var(--a, 1rem), 2vw')).toEqual([
      'var(--a, 1rem)',
      '2vw'
    ]);
  });

  describe('流體字級', () => {
    // 先前只要包進 clamp() 就整條免檢，於是官網 18 個端點只有 1 個在尺度上，
    // 而 gate 全綠。
    it('accepts endpoints on the scale with a scalable preferred value', () => {
      expect(
        reviewFontSizeClamp(
          'clamp(var(--text-2xl), calc(var(--text-2xl) * 0.5 + 2vw), var(--text-3xl))'
        )
      ).toBeNull();
      // 字面值只要落在尺度上也算數。
      expect(
        reviewFontSizeClamp('clamp(1rem, calc(1rem + 1vw), 1.44rem)')
      ).toBeNull();
    });

    it('rejects endpoints that are off the scale', () => {
      expect(
        reviewFontSizeClamp('clamp(2.6rem, calc(1rem + 4.6vw), 4rem)')
      ).toContain('最小值');
      expect(
        reviewFontSizeClamp('clamp(var(--text-md), calc(1rem + 2vw), 2.65rem)')
      ).toContain('最大值');
    });

    // W3C F94：純 viewport unit 當作主要的字級定義方式，文字可能無法隨使用者
    // 的文字大小設定放大。要求的是「可縮放基底 ＋ 流體單位」，不是禁用 vw。
    it('rejects a preferred value made only of viewport units', () => {
      expect(
        reviewFontSizeClamp('clamp(var(--text-2xl), 4.5vw, var(--text-3xl))')
      ).toContain('SC 1.4.4');
    });

    it('rejects px in the preferred value', () => {
      expect(
        reviewFontSizeClamp(
          'clamp(var(--text-md), calc(12px + 2vw), var(--text-lg))'
        )
      ).toContain('px');
    });

    // 解析不出來就失敗。沉默放行正是舊規則的問題。
    it('fails closed when it cannot parse three arguments', () => {
      expect(reviewFontSizeClamp('clamp(var(--text-md), 2vw)')).toContain(
        '無法判定就不放行'
      );
    });
  });

  // 2026-08-07：非字級的 clamp 先前走另一條豁免——間距檢查看到值裡有括號就
  // 整條 `continue`，所以 28 處完全沒被檢查過。
  describe('非字級的流體值', () => {
    it('splits shorthands at paren depth zero', () => {
      // `split(/\s+/)` 會把這個切成六塊碎片。
      expect(splitShorthand('clamp(4rem, 8vw, 7rem) 0')).toEqual([
        'clamp(4rem, 8vw, 7rem)',
        '0'
      ]);
      expect(splitShorthand('0 auto clamp(2.5rem, 5vw, 4rem)')).toEqual([
        '0',
        'auto',
        'clamp(2.5rem, 5vw, 4rem)'
      ]);
    });

    // **間距與容器寬度沒有 SC 1.4.4 的文字縮放要求**，所以純 vw 的 preferred
    // 完全合法。把字級那條規則套過來會逼人改掉正確的寫法。
    it('accepts a pure viewport preferred value for spacing', () => {
      const { violation } = reviewClamp(
        'clamp(1rem, 2.5vw, 2rem)',
        CLAMP_POLICIES.spacing
      );
      expect(violation).toBeNull();
    });

    it('rejects the same pure viewport preferred value for font-size', () => {
      expect(reviewFontSizeClamp('clamp(1rem, 2.5vw, 1.44rem)')).toContain(
        'SC 1.4.4'
      );
    });

    it('records off-grid spacing endpoints as ratchet debt, not a violation', () => {
      const { violation, debt } = reviewClamp(
        'clamp(1.4rem, 3vw, 2.4rem)',
        CLAMP_POLICIES.spacing
      );
      expect(violation).toBeNull();
      expect(debt).toContain('最小值');
      expect(debt).toContain('最大值');
    });

    it('accepts spacing endpoints that are on the grid', () => {
      expect(
        reviewClamp('clamp(1rem, 2.5vw, 2rem)', CLAMP_POLICIES.spacing).debt
      ).toBeNull();
      expect(
        reviewClamp(
          'clamp(var(--space-md), 2.5vw, var(--space-xl))',
          CLAMP_POLICIES.spacing
        ).debt
      ).toBeNull();
    });

    // 容器寬度用自己的 policy。這個專案還沒有 layout token，所以端點一律記帳
    // ——**不是**拿 SPACING_GRID 去比對。
    it('never treats a layout endpoint as if it were on the spacing grid', () => {
      const onSpacingGrid = 'clamp(1rem, 12vw, 2rem)';
      expect(
        reviewClamp(onSpacingGrid, CLAMP_POLICIES.spacing).debt
      ).toBeNull();
      expect(reviewClamp(onSpacingGrid, CLAMP_POLICIES.layout).debt).toContain(
        'layout token'
      );
    });

    it('fails closed for every category when it cannot parse', () => {
      for (const policy of Object.values(CLAMP_POLICIES)) {
        expect(reviewClamp('clamp(1rem, 2vw)', policy).violation).toContain(
          '無法判定就不放行'
        );
      }
    });

    it('rejects a clamp with no fluid unit at all', () => {
      expect(
        reviewClamp('clamp(1rem, 1.5rem, 2rem)', CLAMP_POLICIES.spacing)
          .violation
      ).toContain('沒有流體單位');
    });
  });
});
