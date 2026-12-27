import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';
import {
  DOMAIN_RULES_FORBIDDEN_IN_BROWSER,
  FIRESTORE_OPENERS,
  firestoreBypasses,
  forbiddenBrowserPatterns,
  importSpecifiers,
  isBareSpecifier,
  layerViolations,
  opaqueDynamicImports,
  reachableRelativeModules,
  serverOnlyBoundaryViolations,
  staleDomainRules,
  stripComments
} from './architecture-rules.mjs';

// 這道守衛擋的是型別檢查與單元測試都擋不住的東西：方向寫反的依賴、瀏覽器端偷偷
// 重寫一份 domain 規則。它自己失效時不會報錯——只會安靜地不再擋任何東西，然後
// 一路綠燈。以下每一個案例都對準一種「守衛還在、但已經不守了」的情境。

describe('stripComments', () => {
  it('removes line and block comments', () => {
    expect(stripComments('a; // 說明\nb;')).toBe('a; \nb;');
    expect(stripComments('a; /* 說明\n跨行 */ b;')).toBe('a;  b;');
  });

  // 剝掉字串會讓守衛漏掉真正寫在程式碼裡的規則，那是它唯一要抓的東西。
  it('keeps string contents, including comment-like text inside them', () => {
    expect(stripComments(`const s = '// 不是註解';`)).toBe(
      `const s = '// 不是註解';`
    );
    expect(stripComments('const s = "/* 也不是 */";')).toBe(
      'const s = "/* 也不是 */";'
    );
    expect(stripComments('const s = `模板 // 內`;')).toBe(
      'const s = `模板 // 內`;'
    );
  });

  it('does not end a string at an escaped quote', () => {
    expect(stripComments(`const s = 'a\\'b'; // 尾`)).toBe(
      `const s = 'a\\'b'; `
    );
  });

  it('leaves a division operator alone', () => {
    expect(stripComments('const half = total / 2;')).toBe(
      'const half = total / 2;'
    );
  });
});

describe('importSpecifiers', () => {
  it.each([
    ["import x from 'a';", 'a'],
    ["import { x } from 'b';", 'b'],
    ["export { x } from 'c';", 'c'],
    ["import 'd';", 'd'],
    ["const m = await import('e');", 'e'],
    ["import type { T } from 'f';", 'f']
  ])('finds the specifier in %s', (source, expected) => {
    expect(importSpecifiers(source)).toContain(expected);
  });

  // 註解裡的 import 字樣不是依賴。把它算進去會製造無法修的假違規。
  it('ignores import-like text inside comments', () => {
    expect(importSpecifiers("// import x from 'ghost';\n")).toEqual([]);
  });

  it('finds every specifier in a file, not just the first', () => {
    const source = ["import a from 'alpha';", "import b from 'beta';"].join(
      '\n'
    );
    expect(importSpecifiers(source)).toEqual(['alpha', 'beta']);
  });
});

describe('reachableRelativeModules', () => {
  it('walks real imports but ignores comments and decoy strings', () => {
    const sources = new Map([
      [
        'apps/web/public/patient-app.js',
        [
          "import './modules/api-client.js';",
          "// import './modules/workbench-scope-policy.js';",
          'const decoy = "import \'./modules/workbench-scope-policy.js\'";'
        ].join('\n')
      ],
      [
        'apps/web/public/modules/api-client.js',
        "export { api } from '../store.js';"
      ],
      ['apps/web/public/store.js', 'export const api = true;'],
      [
        'apps/web/public/modules/workbench-scope-policy.js',
        'export const enabled = false;'
      ]
    ]);

    expect(
      reachableRelativeModules('apps/web/public/patient-app.js', sources)
    ).toEqual(
      new Set([
        'apps/web/public/patient-app.js',
        'apps/web/public/modules/api-client.js',
        'apps/web/public/store.js'
      ])
    );
  });
});

describe('isBareSpecifier', () => {
  it.each(['./x', '../x', '/x'])('treats %s as relative', (specifier) => {
    expect(isBareSpecifier(specifier)).toBe(false);
  });

  it.each(['zod', 'node:fs', '@scope/pkg'])(
    'treats %s as bare',
    (specifier) => {
      expect(isBareSpecifier(specifier)).toBe(true);
    }
  );
});

describe('layerViolations', () => {
  const browser = {
    label: 'apps/web/public',
    allowedBare: [],
    why: '瀏覽器是原生 ESM，沒有解析裸名的打包器——裸名匯入會在使用者端 404。'
  };

  it('accepts relative imports', () => {
    const files = [{ path: 'a.js', source: "import x from './x.js';" }];
    expect(layerViolations(browser, files)).toEqual([]);
  });

  it('rejects a bare import and explains why the layer forbids it', () => {
    const files = [{ path: 'a.js', source: "import x from 'lodash';" }];
    const [violation] = layerViolations(browser, files);
    expect(violation.path).toBe('a.js');
    expect(violation.specifier).toBe('lodash');
    expect(violation.detail).toContain('404');
  });

  it('permits only the bare names the layer allows', () => {
    const contracts = { label: 'c', allowedBare: ['zod'], why: 'x' };
    const files = [
      { path: 'a.ts', source: "import { z } from 'zod';" },
      { path: 'b.ts', source: "import d from 'domain';" }
    ];
    expect(layerViolations(contracts, files).map((v) => v.specifier)).toEqual([
      'domain'
    ]);
  });

  it('treats a missing allowedBare list as allowing nothing', () => {
    const files = [{ path: 'a.ts', source: "import x from 'anything';" }];
    expect(layerViolations({ label: 'l', why: 'w' }, files)).toHaveLength(1);
  });

  it('reports every violating file, not only the first', () => {
    const files = [
      { path: 'a.js', source: "import x from 'one';" },
      { path: 'b.js', source: "import y from 'two';" }
    ];
    expect(layerViolations(browser, files)).toHaveLength(2);
  });
});

describe('server-only domain import boundary', () => {
  const nodeEntry = {
    path: 'packages/domain/src/patient-lookup-identity.node.ts',
    source: "import { patientPhoneDigits } from './patient-identity.js';"
  };
  const pureIdentity = {
    path: 'packages/domain/src/patient-identity.ts',
    source: 'export function patientPhoneDigits(value) { return value; }'
  };

  it('rejects a direct server-only re-export from the domain barrel', () => {
    const files = [
      {
        path: 'packages/domain/src/index.ts',
        source:
          "export { opaqueLookupIdentity } from './patient-lookup-identity.node.js';"
      },
      nodeEntry,
      pureIdentity
    ];

    expect(serverOnlyBoundaryViolations(files)).toMatchObject([
      {
        path: 'packages/domain/src/index.ts',
        target: 'packages/domain/src/patient-lookup-identity.node.ts'
      }
    ]);
  });

  it('rejects a server-only import reached through an ordinary module', () => {
    const files = [
      {
        path: 'packages/domain/src/index.ts',
        source: "export { lookup } from './calendar-helper.js';"
      },
      {
        path: 'packages/domain/src/calendar-helper.ts',
        source:
          "import { opaqueLookupIdentity } from './patient-lookup-identity.node.js';\nexport { opaqueLookupIdentity as lookup };"
      },
      nodeEntry,
      pureIdentity
    ];

    expect(serverOnlyBoundaryViolations(files)).toContainEqual(
      expect.objectContaining({
        path: 'packages/domain/src/index.ts',
        target: 'packages/domain/src/patient-lookup-identity.node.ts',
        chain: [
          'packages/domain/src/index.ts',
          'packages/domain/src/calendar-helper.ts',
          'packages/domain/src/patient-lookup-identity.node.ts'
        ]
      })
    );
  });

  it('allows the server-only entry to import a pure domain module', () => {
    expect(serverOnlyBoundaryViolations([nodeEntry, pureIdentity])).toEqual([]);
  });

  it('allows ordinary pure domain imports', () => {
    expect(
      serverOnlyBoundaryViolations([
        {
          path: 'packages/domain/src/index.ts',
          source: "export { parse } from './calendar-sync.js';"
        },
        {
          path: 'packages/domain/src/calendar-sync.ts',
          source: "import { patientPhoneDigits } from './patient-identity.js';"
        },
        pureIdentity
      ])
    ).toEqual([]);
  });

  it.each([
    [
      "const target = './patient-lookup-identity.node.js'; await import(target);",
      'import('
    ],
    ['const require = createRequire(import.meta.url);', 'createRequire(...)'],
    ['const label = `${await import(target)}`;', 'import(']
  ])(
    'rejects unresolved module loads in a browser-shared source: %s',
    (source, expected) => {
      expect(
        serverOnlyBoundaryViolations([
          { path: 'packages/domain/src/index.ts', source },
          nodeEntry,
          pureIdentity
        ])
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: 'packages/domain/src/index.ts',
            detail: expect.stringContaining(expected)
          })
        ])
      );
    }
  );

  it('follows literal dynamic imports to pure modules', () => {
    expect(
      serverOnlyBoundaryViolations([
        {
          path: 'packages/domain/src/index.ts',
          source: "await import('./calendar-helper.js');"
        },
        {
          path: 'packages/domain/src/calendar-helper.ts',
          source: 'export const ready = true;'
        },
        nodeEntry,
        pureIdentity
      ])
    ).toEqual([]);
  });

  it('ignores opaque-load examples in comments and string literals', () => {
    expect(
      serverOnlyBoundaryViolations([
        {
          path: 'packages/domain/src/index.ts',
          source: [
            '// await import(target); createRequire(import.meta.url);',
            'const quoted = "await import(target); createRequire(";',
            'const templated = `example import(target) createRequire(`;'
          ].join('\n')
        },
        nodeEntry,
        pureIdentity
      ])
    ).toEqual([]);
  });

  it('ignores comments and decoy strings that mention server-only imports', () => {
    expect(
      serverOnlyBoundaryViolations([
        {
          path: 'packages/domain/src/index.ts',
          source: [
            "// export { lookup } from './patient-lookup-identity.node.js';",
            'const decoy = "import { lookup } from \'./patient-lookup-identity.node.js\';";'
          ].join('\n')
        },
        nodeEntry,
        pureIdentity
      ])
    ).toEqual([]);
  });
});

describe('forbiddenBrowserPatterns', () => {
  const rules = [
    { pattern: /timeZone:\s*['"]Asia\/Taipei['"]/u, detail: '寫死時區' }
  ];

  it('reports a rule rewritten in browser code', () => {
    const source = "const opts = { timeZone: 'Asia/Taipei' };";
    expect(forbiddenBrowserPatterns(source, rules)).toEqual(['寫死時區']);
  });

  // 一段解釋「為什麼要走 domain」的註解會引用到規則本身。把它判成違規，會讓人
  // 為了讓 gate 變綠而刪掉正確的說明——守衛因此變成扣分項。
  it('does not report the same text appearing only in a comment', () => {
    const source =
      "// 不要寫 timeZone: 'Asia/Taipei'，改用 taipei-time.js\nx();";
    expect(forbiddenBrowserPatterns(source, rules)).toEqual([]);
  });

  it('returns nothing for clean source', () => {
    expect(forbiddenBrowserPatterns('export const a = 1;', rules)).toEqual([]);
  });
});

describe('domain 規則單一來源', () => {
  const caught = (source) =>
    DOMAIN_RULES_FORBIDDEN_IN_BROWSER.filter(
      (rule) => forbiddenBrowserPatterns(source, [rule]).length > 0
    ).map(({ constant }) => constant);

  it.each([
    ['TAIPEI_TIME_ZONE', "const zone = 'Asia/Taipei';"],
    ['TAIPEI_TIME_ZONE', 'const o = { timeZone: "Asia/Taipei" };'],
    ['DOMESTIC_MOBILE_DIGITS', String.raw`/^09\d{8}$/.test(v);`],
    ['DOMESTIC_MOBILE_DIGITS', String.raw`new RegExp('^09\\d{8}$');`],
    ['DOMESTIC_MOBILE_DIGITS', '/^09[0-9]{8}$/.test(v);'],
    ['DOMESTIC_PHONE_CHARACTERS', String.raw`/^[0-9\- ]{10,20}$/.test(v);`],
    ['DOMESTIC_PHONE_CHARACTERS', String.raw`/^[\d -]{10,20}$/.test(v);`],
    ['PHONE_PATTERN', String.raw`/^[0-9+\-() ]{8,20}$/.test(v);`],
    ['PHONE_PATTERN', String.raw`/^[+\d()\s-]{8,20}$/.test(v);`],
    ['NAME_PATTERN', '/^.{1,30}$/u.test(v);'],
    ['MONTH_DAY_PATTERN', String.raw`/^--\d{2}-\d{2}$/.test(v);`],
    ['MONTH_DAY_PATTERN', '/^--([0-9]{2})-([0-9]{2})$/.exec(v);'],
    ['MONTH_DAY_PATTERN', String.raw`/^--\d\d-\d\d$/.test(v);`],
    ['MONTH_DAY_PATTERN', String.raw`/^--(?:\d{2})-(?:\d{2})$/.test(v);`],
    ['MONTH_DAY_PATTERN', String.raw`/^--(?<m>\d{2})-(?<d>\d{2})$/.exec(v);`],
    ['MONTH_DAY_PATTERN', String.raw`/^--(\d{2})-(\d{2})$/.exec(v);`]
  ])('catches a browser copy of %s: %s', (constant, source) => {
    expect(caught(source)).toEqual([constant]);
  });

  it.each([
    // 接手預填的電話是線路格式（只有數字），不是輸入欄位的電話規則。
    String.raw`/^\d{8,20}$/.test(digits);`,
    '/^[0-9]{8,20}$/.test(digits);',
    '/^[0-9]{10,20}$/.test(digits);',
    String.raw`/^\d{4}-\d{2}-\d{2}$/.test(day);`,
    'const birthDate = `--${month}-${day}`;',
    String.raw`// 規則是 /^--\d{2}-\d{2}$/，在 domain` + '\nx();'
  ])('leaves %s alone', (source) => {
    expect(caught(source)).toEqual([]);
  });

  const domainSources = () =>
    new Map(
      DOMAIN_RULES_FORBIDDEN_IN_BROWSER.map(({ owner }) => [
        owner,
        readFileSync(new URL(`../${owner}`, import.meta.url), 'utf8')
      ])
    );

  it('still matches every rule in the domain source', () => {
    expect(
      staleDomainRules(DOMAIN_RULES_FORBIDDEN_IN_BROWSER, domainSources())
    ).toEqual([]);
  });

  it.each(DOMAIN_RULES_FORBIDDEN_IN_BROWSER)(
    'reports $constant when the domain renames, changes or moves it',
    (rule) => {
      const sources = domainSources();
      const original = sources.get(rule.owner);
      const declaration = new RegExp(`const ${rule.constant} = .*;`);
      expect(original).toMatch(declaration);
      for (const replacement of [
        `const RENAMED = ${original.match(declaration)[0].split(' = ')[1]}`,
        `const ${rule.constant} = /^changed$/;`,
        // 只剩註解提到舊規則也不算數。
        `// ${original.match(declaration)[0]}`
      ]) {
        sources.set(
          rule.owner,
          original.replace(declaration, () => replacement)
        );
        const stale = staleDomainRules([rule], sources);
        expect(stale, replacement).toHaveLength(1);
        expect(stale[0]).toContain(rule.constant);
      }
      sources.delete(rule.owner);
      expect(staleDomainRules([rule], sources)).toHaveLength(1);
    }
  );
});

// 2026-08-06 對抗測試的結果。可達性走訪是靜態比對，只認得字面值；當時在
// `main.ts` 加一行計算後的 `import(target)`，`check:architecture` 依然全綠，而
// 目標檔案仍列在 unrouted-inventory.json 裡宣稱「未接線」——實際上 `probe()`
// 已經把它載進來了。整個「被決策擋住的能力到不了」的論述都靠這道走訪。
//
// 因此這裡釘住兩件事：能靜態解析的照常解析；不能解析的**必須被回報**，而不是
// 安靜地當成沒有依賴。
describe('opaqueDynamicImports', () => {
  it('accepts the two forms the walk can actually resolve', () => {
    expect(opaqueDynamicImports("await import('./a.js');")).toEqual([]);
    expect(opaqueDynamicImports('await import(`./a.js`);')).toEqual([]);
  });

  // 這一條就是當時真的繞過去的那個寫法。
  it('reports a computed specifier', () => {
    const source = "const t = './a.js';\nawait import(t);";
    expect(opaqueDynamicImports(source)).toHaveLength(1);
  });

  it('reports an interpolated template specifier', () => {
    expect(opaqueDynamicImports('await import(`./${name}.js`);')).toHaveLength(
      1
    );
  });

  it('reports a concatenated specifier', () => {
    expect(opaqueDynamicImports("await import('./a' + '.js');")).toHaveLength(
      1
    );
  });

  // `createRequire` 直接跳出 ESM 圖，走訪連一條邊都看不到。
  it('reports createRequire', () => {
    const source = 'const require = createRequire(import.meta.url);';
    expect(opaqueDynamicImports(source)).toEqual(['createRequire(...)']);
  });

  // `import.meta` 是 `import` 後面接 `.`，不是呼叫，不該被誤判。
  it('does not report import.meta on its own', () => {
    expect(opaqueDynamicImports('const u = import.meta.url;')).toEqual([]);
  });

  // 註解裡示範「不要這樣寫」的那一行，不該讓 gate 變紅——否則作者只好刪掉說明。
  it('ignores an occurrence that appears only in a comment', () => {
    expect(opaqueDynamicImports('// 不要寫 import(target)\nx();')).toEqual([]);
  });

  it('returns nothing for a file with only static imports', () => {
    expect(opaqueDynamicImports("import x from './a.js';")).toEqual([]);
  });
});

// 無插值樣板字串是可以靜態解析的，走訪應該真的跟著走進去，而不是只「容忍」它。
describe('importSpecifiers 對樣板字串', () => {
  it('resolves a no-substitution template specifier', () => {
    expect(importSpecifiers('await import(`./a.js`);')).toEqual(['./a.js']);
  });
});

// 還原後靠 FIRESTORE_DATABASE_ID 換資料庫；漏掉一處就會同時寫兩個。
describe('Firestore 只能從共用函式開', () => {
  const opener = {
    path: 'synthetic/opener.ts',
    source: `import { getFirestore } from 'firebase-admin/firestore';
      export const open = () => getFirestore(app, id);`
  };
  const bypasses = (source) =>
    firestoreBypasses(
      [opener, { path: 'synthetic/other.ts', source }],
      [opener.path]
    );

  it.each([
    ['直接呼叫', 'const db = getFirestore();'],
    ['指明資料庫也不行', "const db = getFirestore(app, 'restore');"],
    ['initializeFirestore', 'initializeFirestore(app, {});'],
    [
      '整包匯入',
      "import * as firestore from 'firebase-admin/firestore';\nfirestore.getFirestore();"
    ],
    [
      '動態匯入',
      "const { getFirestore } = await import('firebase-admin/firestore');\ngetFirestore();"
    ],
    [
      '改名匯入',
      "import { getFirestore as open } from 'firebase-admin/firestore';\nopen();"
    ],
    [
      '改名解構',
      "const { getFirestore: open } = await import('firebase-admin/firestore');\nopen();"
    ],
    ['當成值傳出去', 'export const open = getFirestore;'],
    ['轉匯出', "export { getFirestore } from 'firebase-admin/firestore';"],
    ['用字串取', "firestore['getFirestore']();"],
    ['自己建 client', 'const db = new Firestore({ projectId });'],
    ['低階 client', 'const db = new v1.FirestoreClient();'],
    ['舊的整包 SDK', "import admin from 'firebase-admin';"],
    ['底層套件', "const sdk = await import('@google-cloud/firestore');"],
    [
      '底層套件的子路徑',
      "import { Firestore } from '@google-cloud/firestore/build/src/index.js';"
    ],
    [
      '改名匯入 client',
      "import { Firestore as Database } from 'firebase-admin/firestore';\nnew Database();"
    ],
    [
      '改名解構 client',
      'const { FirestoreClient: Client } = v1;\nnew Client();'
    ],
    ['繼承 client', 'class Store extends Firestore {}'],
    ['用字串取 client', "new sdk['Firestore']();"],
    ['整包轉匯出', "export * from 'firebase-admin/firestore';"],
    ['整包轉匯出底層套件', "export * as sdk from '@google-cloud/firestore';"],
    [
      '改名轉匯出 client',
      "export { Firestore as Database } from 'firebase-admin/firestore';"
    ],
    ['require', "require('firebase-admin').firestore();"],
    ['import = require', "import admin = require('firebase-admin');"]
  ])('擋下%s', (_name, source) => {
    expect(bypasses(source).join()).toContain('synthetic/other.ts:');
  });

  it.each([
    ['型別', "import type { Firestore } from 'firebase-admin/firestore';"],
    [
      '不開資料庫的匯入',
      "import { FieldValue } from 'firebase-admin/firestore';"
    ],
    ['底層套件的型別', "import type { Query } from '@google-cloud/firestore';"],
    [
      '改名的型別',
      "import { type Firestore as Db } from 'firebase-admin/firestore';\nimport type { Firestore as Store } from 'firebase-admin/firestore';"
    ],
    [
      '型別的轉匯出',
      "export type { Firestore } from 'firebase-admin/firestore';\nexport type * from '@google-cloud/firestore';"
    ],
    ['自己的介面', 'interface Store extends Firestore {}'],
    ['共用函式', 'const db = openFirestore();'],
    ['註解', '// 不要寫 getFirestore()\nrun();'],
    ['說明文字', "throw new Error('getFirestore is refused');"],
    ['自己的類別', 'const store = new SyntheticFirestore();']
  ])('不誤擋%s', (_name, source) => {
    expect(bypasses(source)).toEqual([]);
  });

  it.each([
    'getFirestore(app);',
    // 第二個參數是設定，第三個才是資料庫。
    'initializeFirestore(app, { preferRest: true });'
  ])('擋下共用函式自己漏寫資料庫：%s', (source) => {
    expect(
      firestoreBypasses([{ path: opener.path, source }], [opener.path])[0]
    ).toContain('沒有指明資料庫');
  });

  it('共用函式搬走之後要跟著改清單', () => {
    expect(firestoreBypasses([], [opener.path])).toEqual([
      expect.stringContaining('FIRESTORE_OPENERS')
    ]);
  });

  it('清單只有三個共用函式和還原複本的唯讀檢查', () => {
    expect(FIRESTORE_OPENERS).toEqual([
      'apps/api/src/platform/runtime/firebase-admin-app.ts',
      'apps/worker/src/firestore-database.ts',
      'scripts/firestore-database.mjs',
      'scripts/recovery-clone-verify.mjs'
    ]);
  });
});
